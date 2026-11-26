// Peer-to-peer multiplayer transport (WebRTC via PeerJS). Host-authoritative:
// the host holds the one true game state, applies every action (its own and
// remote), and broadcasts the resulting state to all clients. Clients never
// mutate state locally — they send actions to the host and render whatever
// state the host pushes back.
//
// This module is transport-only. The host's game logic (applying actions, AI,
// persistence) lives in the UI via the callbacks passed to useGameSession, so
// the engine stays completely unaware of the network.
import { useCallback, useEffect, useRef, useState } from 'react';
import Peer, { type DataConnection, type PeerOptions } from 'peerjs';
import type { Roster } from './roles';
import { getLocalPlayerId } from './identity';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no easily-confused chars
export function newGameCode(len = 5): string {
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  return s;
}

export interface NetOptions {
  /** Short prefix for PeerJS ids, to avoid clashes with other games/apps
   *  sharing the public PeerJS cloud broker (e.g. `'sctbg-'`, `'meq-'`). */
  idPrefix: string;
  /** Namespace passed to getLocalPlayerId (usually the same as idPrefix
   *  without the trailing dash), so persisted identities don't collide
   *  across games sharing a browser's localStorage. */
  identityNamespace: string;
  /** `globalThis` key an app can set to point at a local/self-hosted PeerJS
   *  broker instead of the public cloud one (great for tests and offline
   *  dev). Defaults to a per-game key derived from `identityNamespace` if
   *  omitted, e.g. `__MEQ_PEER__`. */
  globalOverrideKey?: string;
  /** Additional PeerJS options resolution, e.g. reading Vite env vars. Called
   *  once per connection attempt; return undefined to fall back to the
   *  public PeerJS cloud broker. */
  resolvePeerOptions?: () => PeerOptions | undefined;
}

function peerOptions(opts: NetOptions): PeerOptions | undefined {
  const key = opts.globalOverrideKey ?? `__${opts.identityNamespace.toUpperCase()}_PEER__`;
  const g = (globalThis as unknown as Record<string, { host?: string; port?: number; path?: string; secure?: boolean } | undefined>)[key];
  if (g?.host) return { host: g.host, port: g.port ?? 9000, path: g.path ?? '/', secure: !!g.secure };
  return opts.resolvePeerOptions?.();
}

export type NetRole = 'off' | 'host' | 'client';

export interface PeerInfo { playerId: string; name: string }

/** Wire protocol, generic over the game's state/action/seat types. */
export type Msg<TState, TAction, TSeat extends string> =
  | { type: 'hello'; name: string; playerId: string }
  | { type: 'state'; state: TState }
  | { type: 'roster'; roster: Roster<TSeat> }
  | { type: 'action'; action: TAction }
  | { type: 'claim'; seat: TSeat }
  | { type: 'release'; seat: TSeat }
  | { type: 'kicked' }
  // Heartbeat both ways: an abrupt drop (network cut, sleeping laptop) is otherwise only noticed
  // after WebRTC's ICE consent timeout. Older peers simply ignore it.
  | { type: 'ping' };

/** Heartbeat period and the silence after which a connection is considered dropped. */
export const HEARTBEAT_MS = 2000;
export const HEARTBEAT_TIMEOUT_MS = 9000;
/** A join attempt that has not reached the host within this time fails (so callers can retry). */
export const JOIN_TIMEOUT_MS = 12000;

export interface SessionCallbacks<TState, TAction, TSeat extends string> {
  /** Host: a client (or the host UI) submitted an action. Apply + rebroadcast. */
  onRemoteAction?: (playerId: string, action: TAction) => void;
  /** Client: the host pushed a new authoritative state. */
  onState?: (state: TState) => void;
  /** Client: the host pushed the seated-players roster. */
  onRoster?: (roster: Roster<TSeat>) => void;
  /** Host: a client asked to (un)claim a seat. */
  onClaim?: (playerId: string, name: string, seat: TSeat, release: boolean) => void;
  /** Host: a player connected — `playerId` is their STABLE persistent id (see
   *  identity.ts), so a reconnecting player is recognized as the same person
   *  even though PeerJS gave their new connection a different network peer
   *  id underneath. */
  onJoin?: (playerId: string, name: string) => void;
  /** Host: a player disconnected (network-level) — `playerId` is their stable
   *  persistent id. Does NOT necessarily mean they're gone for good; the UI
   *  pairs this with a grace-period timer before fully releasing their seat(s). */
  onLeave?: (playerId: string) => void;
  /** Client: the host kicked us. */
  onKicked?: () => void;
}

export interface Net<TState, TAction, TSeat extends string> {
  role: NetRole;
  gameId: string | null;
  playerId: string;
  connected: boolean;
  error: string | null;
  peers: PeerInfo[];
  /** Host a game. `code` reuses an existing game code (host migration: a client takes over the
   *  game after the host dropped — the broker's peer id is the lock, so only one peer can win);
   *  `playerId` overrides the host's player id (default `'host'`). Fails if the id is taken. */
  createHost: (opt?: { code?: string; playerId?: string }) => Promise<string>;
  /** Join a game. `playerId` overrides the stable local identity (e.g. a former host coming
   *  back as a client under the id its seats are registered to). */
  join: (code: string, name: string, playerId?: string) => Promise<void>;
  leave: () => void;
  /** Client → host: submit an action. On host this is a no-op (host applies directly). */
  sendAction: (action: TAction) => void;
  /** Client → host: (un)claim a seat. */
  claimSeat: (seat: TSeat, release?: boolean) => void;
  /** Host → clients: push the authoritative state. */
  broadcastState: (state: TState) => void;
  /** Host → clients: push the roster. */
  broadcastRoster: (roster: Roster<TSeat>) => void;
  /** Host: disconnect a player. */
  kick: (playerId: string) => void;
}

/**
 * React hook owning the PeerJS session. `cbs` may change every render; we read
 * it through a ref so connection handlers always see the latest callbacks.
 */
export function useGameSession<TState, TAction, TSeat extends string>(
  opts: NetOptions, cbs: SessionCallbacks<TState, TAction, TSeat>,
): Net<TState, TAction, TSeat> {
  type M = Msg<TState, TAction, TSeat>;
  const [role, setRole] = useState<NetRole>('off');
  const [gameId, setGameId] = useState<string | null>(null);
  const [playerId, setPlayerId] = useState('');
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [peers, setPeers] = useState<PeerInfo[]>([]);

  const toPeerId = (code: string) => opts.idPrefix + code.trim().toUpperCase();

  const peerRef = useRef<Peer | null>(null);
  const connsRef = useRef<Map<string, DataConnection>>(new Map()); // host: network peer-id → conn
  // Host: stable persistent playerId (see identity.ts) ↔ current live
  // network peer-id. A reconnecting client gets a NEW network peer-id every
  // time (PeerJS assigns it randomly), but sends its unchanging persistent id
  // in `hello` — this map is how we recognize "the same person is back" and
  // route messages to whichever connection they currently hold.
  const personaToConnRef = useRef<Map<string, string>>(new Map());  // persistent id → network peer-id
  const connToPersonaRef = useRef<Map<string, string>>(new Map());  // network peer-id → persistent id
  const hostConnRef = useRef<DataConnection | null>(null);          // client: conn to host
  const lastSeenRef = useRef<Map<string, number>>(new Map());       // host: network peer-id → last message time
  const hostSeenRef = useRef(0);                                     // client: last message from the host
  const cbsRef = useRef(cbs);
  cbsRef.current = cbs;

  const send = (conn: DataConnection, msg: M) => { try { conn.send(msg); } catch { /* dropped */ } };

  const broadcast = useCallback((msg: M) => {
    for (const conn of connsRef.current.values()) send(conn, msg);
  }, []);

  const createHost = useCallback(async (opt?: { code?: string; playerId?: string }): Promise<string> => {
    const code = opt?.code ?? newGameCode();
    const migrating = !!opt?.code;
    const peer = new Peer(toPeerId(code), peerOptions(opts));
    if (!migrating) { peerRef.current?.destroy(); peerRef.current = peer; }
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => fail(new Error('Could not reach the broker (timeout).')), JOIN_TIMEOUT_MS);
      function fail(e: unknown) {
        if (settled) return; settled = true; clearTimeout(timer);
        // A failed takeover leaves the current (client) session untouched.
        if (migrating) peer.destroy(); else setError(String(e));
        reject(e);
      }
      peer.on('open', () => {
        if (settled) return; settled = true; clearTimeout(timer);
        if (migrating) {
          const hc = hostConnRef.current; hostConnRef.current = null; hc?.close();
          if (peerRef.current !== peer) peerRef.current?.destroy();
          peerRef.current = peer;
        }
        setRole('host');
        setGameId(code);
        setPlayerId(opt?.playerId ?? 'host');
        setConnected(true);
        setError(null);
        resolve(code);
      });
      peer.on('error', (e) => fail(e));
      peer.on('connection', (conn) => {
        conn.on('open', () => {
          connsRef.current.set(conn.peer, conn);
          lastSeenRef.current.set(conn.peer, Date.now());
        });
        conn.on('data', (raw) => {
          const msg = raw as M;
          lastSeenRef.current.set(conn.peer, Date.now());
          if (msg.type === 'ping') return;
          if (msg.type === 'hello') {
            personaToConnRef.current.set(msg.playerId, conn.peer);
            connToPersonaRef.current.set(conn.peer, msg.playerId);
            setPeers((p) => [...p.filter((x) => x.playerId !== msg.playerId), { playerId: msg.playerId, name: msg.name }]);
            cbsRef.current.onJoin?.(msg.playerId, msg.name);
          } else if (msg.type === 'action') {
            const pid = connToPersonaRef.current.get(conn.peer) ?? conn.peer;
            cbsRef.current.onRemoteAction?.(pid, msg.action);
          } else if (msg.type === 'claim' || msg.type === 'release') {
            const pid = connToPersonaRef.current.get(conn.peer) ?? conn.peer;
            const name = peersNameOf(pid);
            cbsRef.current.onClaim?.(pid, name, msg.seat, msg.type === 'release');
          }
        });
        conn.on('close', () => {
          if (!connsRef.current.has(conn.peer) && !connToPersonaRef.current.has(conn.peer)) return; // already handled
          connsRef.current.delete(conn.peer);
          lastSeenRef.current.delete(conn.peer);
          const pid = connToPersonaRef.current.get(conn.peer);
          connToPersonaRef.current.delete(conn.peer);
          // Only if the persona's current connection is THIS (now-closed) one: a fast reconnect
          // may already have registered a newer one via a fresh 'hello', and the old connection's
          // late close must not mark the player as gone.
          if (pid && personaToConnRef.current.get(pid) === conn.peer) {
            personaToConnRef.current.delete(pid);
            setPeers((p) => p.filter((x) => x.playerId !== pid));
            cbsRef.current.onLeave?.(pid);
          }
        });
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const peersNameOf = (pid: string): string => {
    for (const info of peersRef.current) if (info.playerId === pid) return info.name;
    return pid;
  };
  const peersRef = useRef<PeerInfo[]>([]);
  peersRef.current = peers;

  const join = useCallback(async (code: string, name: string, asId?: string): Promise<void> => {
    const myId = asId ?? getLocalPlayerId(opts.identityNamespace);
    setPlayerId(myId); // stable identity, known immediately — no round trip needed
    // Joining again (a reconnect) replaces the previous peer; the role is kept meanwhile.
    hostConnRef.current = null;
    peerRef.current?.destroy();
    const peer = new Peer(undefined as unknown as string, peerOptions(opts));
    peerRef.current = peer;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (e: unknown) => { if (settled) return; settled = true; clearTimeout(timer); reject(e); };
      const timer = setTimeout(() => fail(new Error('Could not reach the host (timeout).')), JOIN_TIMEOUT_MS);
      peer.on('open', () => {
        const conn = peer.connect(toPeerId(code), { reliable: true });
        hostConnRef.current = conn;
        conn.on('error', (e) => fail(e));
        conn.on('open', () => {
          if (hostConnRef.current !== conn || settled) return;
          settled = true; clearTimeout(timer);
          hostSeenRef.current = Date.now();
          setRole('client');
          setGameId(code);
          setConnected(true);
          setError(null);
          send(conn, { type: 'hello', name, playerId: myId });
          resolve();
        });
        conn.on('data', (raw) => {
          const msg = raw as M;
          if (hostConnRef.current === conn) hostSeenRef.current = Date.now();
          if (msg.type === 'ping') return;
          if (msg.type === 'state') cbsRef.current.onState?.(msg.state);
          else if (msg.type === 'roster') cbsRef.current.onRoster?.(msg.roster);
          else if (msg.type === 'kicked') { cbsRef.current.onKicked?.(); leave(); }
        });
        conn.on('close', () => {
          fail(new Error('Connection to the host closed.'));
          if (hostConnRef.current !== conn) return; // an older connection, already replaced
          setConnected(false); setError('Disconnected from host.');
        });
      });
      peer.on('error', (e) => { setError(String(e)); fail(e); });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const leave = useCallback(() => {
    connsRef.current.forEach((c) => c.close());
    connsRef.current.clear();
    personaToConnRef.current.clear();
    connToPersonaRef.current.clear();
    const hc = hostConnRef.current;
    hostConnRef.current = null;
    hc?.close();
    lastSeenRef.current.clear();
    peerRef.current?.destroy();
    peerRef.current = null;
    setRole('off'); setGameId(null); setConnected(false); setPeers([]);
  }, []);

  const sendAction = useCallback((action: TAction) => {
    const conn = hostConnRef.current;
    if (conn) send(conn, { type: 'action', action });
  }, []);

  const claimSeat = useCallback((seat: TSeat, release = false) => {
    const conn = hostConnRef.current;
    if (conn) send(conn, { type: release ? 'release' : 'claim', seat });
  }, []);

  const broadcastState = useCallback((state: TState) => {
    broadcast({ type: 'state', state });
  }, [broadcast]);

  const broadcastRoster = useCallback((roster: Roster<TSeat>) => {
    broadcast({ type: 'roster', roster });
  }, [broadcast]);

  const kick = useCallback((pid: string) => {
    const connId = personaToConnRef.current.get(pid);
    const conn = connId ? connsRef.current.get(connId) : undefined;
    if (conn) { send(conn, { type: 'kicked' }); conn.close(); connsRef.current.delete(conn.peer); }
    if (connId) { personaToConnRef.current.delete(pid); connToPersonaRef.current.delete(connId); }
    setPeers((p) => p.filter((x) => x.playerId !== pid));
    cbsRef.current.onLeave?.(pid);
  }, []);

  // Heartbeat: ping every HEARTBEAT_MS; a peer silent for HEARTBEAT_TIMEOUT_MS is dropped (host:
  // its connection is closed → onLeave; client: the host link is marked lost so the app can rejoin).
  useEffect(() => {
    if (role === 'off') return;
    const id = setInterval(() => {
      const now = Date.now();
      if (role === 'host') {
        for (const [peerId, conn] of [...connsRef.current]) {
          send(conn, { type: 'ping' });
          if (now - (lastSeenRef.current.get(peerId) ?? now) > HEARTBEAT_TIMEOUT_MS) conn.close();
        }
      } else {
        const conn = hostConnRef.current;
        if (!conn) return;
        send(conn, { type: 'ping' });
        if (now - hostSeenRef.current > HEARTBEAT_TIMEOUT_MS) {
          hostConnRef.current = null;
          conn.close();
          setConnected(false); setError('Disconnected from host.');
        }
      }
    }, HEARTBEAT_MS);
    return () => clearInterval(id);
  }, [role]);

  useEffect(() => () => { peerRef.current?.destroy(); }, []);

  return {
    role, gameId, playerId, connected, error, peers,
    createHost, join, leave, sendAction, claimSeat, broadcastState, broadcastRoster, kick,
  };
}
