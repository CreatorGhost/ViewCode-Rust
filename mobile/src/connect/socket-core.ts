// The relay socket's logic, with the clock, the WebSocket and the app's foreground state
// passed in, so node tests drive it with a test clock (tests/socket-core.test.ts and the
// end-to-end test in relay/test/e2e.test.ts). src/connect/socket.ts wires it to React Native.
// Mirrors src-tauri/src/remote/socket.rs: a ping every 25 s that anything must answer within
// 10 s, reconnects with capped exponential backoff and jitter, reset after a stable socket.
import { backoff, jitter, REVOKED } from '../store/backoff.ts';

export const PING_MS = 25_000;
/** A ping must be answered (by anything from the relay) this soon, or the socket is dead. */
export const PONG_MS = 10_000;
/** Background longer than this closes the socket; foreground reconnects. */
export const BACKGROUND_MS = 30_000;
/** A socket kept through a short background must answer a ping this fast, else it reconnects (iOS may have dropped it). */
export const PROBE_MS = 4_000;
/** A socket still connecting after this (captive portal, blackholed route) is closed and retried with backoff. */
export const CONNECT_MS = 12_000;

export const CONNECTING = 0;
export const OPEN = 1;

/** The part of a WebSocket this uses (React Native's, or a test's). */
export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event?: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  onclose: ((event: { code: number; reason?: string }) => void) | null;
  send(text: string): void;
  close(code?: number, reason?: string): void;
}

export interface Clock {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
  /** In [0, 1): spreads reconnects (jitter). */
  random(): number;
}

export interface SocketDeps {
  clock: Clock;
  /** Opens a socket to `url` sending `Authorization: Bearer <token>` with the upgrade. */
  connect(url: string, token: string): WebSocketLike;
  /** The app is in the background now (no socket is opened then). */
  background(): boolean;
}

export interface SocketHandlers {
  /** The current token, or null when signed out (stops the socket). */
  token(): string | null;
  url(): string;
  onOpen(): void;
  onClose(): void;
  onText(text: string): void;
  /** Close code 4001 (`revoked` true, with the relay's reason), or a socket that never opened:
   * the owner decides whether this is the end. */
  onRefused(token: string, revoked: boolean, reason: string): void;
}

export class RelaySocketCore {
  private ws: WebSocketLike | null = null;
  private delay = 0;
  private retry: unknown = null;
  private ping: unknown = null;
  private backgroundTimer: unknown = null;
  private backgroundAt = 0;
  private heard = 0;
  private running = false;
  /** Sockets opened so far (tests and the reconnect count). */
  opened = 0;

  private readonly handlers: SocketHandlers;
  private readonly deps: SocketDeps;

  constructor(handlers: SocketHandlers, deps: SocketDeps) {
    this.handlers = handlers;
    this.deps = deps;
  }

  get open() { return this.ws?.readyState === OPEN; }
  /** Opening now (not waiting out a backoff). */
  get connecting() { return this.ws?.readyState === CONNECTING; }
  /** Waiting out a backoff before the next try. */
  get waiting() { return this.retry !== null; }

  start() {
    this.running = true;
    if (!this.ws && this.retry === null) this.connect();
  }

  stop() {
    this.running = false;
    this.clearRetry();
    this.drop();
  }

  send(text: string): boolean {
    if (!this.open) return false;
    try {
      this.ws!.send(text);
      return true;
    } catch {
      return false;
    }
  }

  /** Reconnects at once, skipping any backoff (the network came back, the user asked). */
  reconnectNow() {
    this.drop();
    this.clearRetry();
    this.delay = 0;
    this.connect();
  }

  private clearRetry() {
    if (this.retry !== null) this.deps.clock.clearTimeout(this.retry);
    this.retry = null;
  }

  private clearPing() {
    if (this.ping !== null) this.deps.clock.clearTimeout(this.ping);
    this.ping = null;
  }

  private drop() {
    const ws = this.ws;
    this.ws = null;
    this.clearPing();
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try { ws.close(1000); } catch { /* already closed */ }
      this.handlers.onClose();
    }
  }

  /** Every PING_MS a ping; when nothing at all arrived within PONG_MS of it, the socket is dead. */
  private schedulePing(ws: WebSocketLike, wait = PING_MS) {
    const { clock } = this.deps;
    this.ping = clock.setTimeout(() => {
      if (this.ws !== ws) return;
      const sent = clock.now();
      try { ws.send('ping'); } catch { return this.reconnectNow(); }
      this.ping = clock.setTimeout(() => {
        if (this.ws !== ws) return;
        if (this.heard < sent) return this.reconnectNow();
        // The next ping goes PING_MS after this one, not after its deadline.
        this.schedulePing(ws, PING_MS - PONG_MS);
      }, PONG_MS);
    }, wait);
  }

  private connect() {
    this.retry = null;
    const token = this.handlers.token();
    if (!this.running || !token || this.deps.background()) return;
    const { clock } = this.deps;
    const ws = this.deps.connect(this.handlers.url(), token);
    this.ws = ws;
    this.opened += 1;
    let openedAt = 0;
    const stuck = clock.setTimeout(() => { if (ws.readyState === CONNECTING) closed(1006, ''); }, CONNECT_MS);
    ws.onopen = () => {
      clock.clearTimeout(stuck);
      if (this.ws !== ws) return;
      openedAt = this.heard = clock.now();
      this.schedulePing(ws);
      this.handlers.onOpen();
    };
    ws.onmessage = event => {
      if (this.ws !== ws) return;
      this.heard = clock.now();
      if (typeof event.data === 'string' && event.data !== 'pong') this.handlers.onText(event.data);
    };
    const closed = (code: number, reason: string) => {
      clock.clearTimeout(stuck);
      if (this.ws !== ws) return;
      this.drop();
      const outcome = { opened: openedAt > 0, upMs: openedAt ? clock.now() - openedAt : 0, code };
      if (outcome.code === REVOKED || !outcome.opened) this.handlers.onRefused(token, outcome.code === REVOKED, reason);
      const next = backoff(this.delay, outcome);
      if (!next || !this.running) return;
      this.delay = next[1];
      // A first retry goes at once (no timer turn either).
      if (next[0] === 0) return this.connect();
      this.retry = clock.setTimeout(() => this.connect(), jitter(next[0], clock.random()));
    };
    ws.onclose = event => closed(event.code, typeof event.reason === 'string' ? event.reason : '');
  }

  /** The app moved to `state` ('active', 'background' or another). */
  appState(state: string) {
    const { clock } = this.deps;
    if (state === 'background') {
      this.backgroundAt = clock.now();
      this.backgroundTimer ??= clock.setTimeout(() => { this.backgroundTimer = null; this.drop(); this.clearRetry(); }, BACKGROUND_MS);
      return;
    }
    if (state !== 'active') return;
    if (this.backgroundTimer !== null) clock.clearTimeout(this.backgroundTimer);
    this.backgroundTimer = null;
    if (!this.running) return;
    // Timers may not have run while suspended: a long absence means the socket is likely dead.
    const away = this.backgroundAt ? clock.now() - this.backgroundAt : 0;
    this.backgroundAt = 0;
    // No backoff here: the first try after foregrounding goes at once.
    if (!this.ws || away >= BACKGROUND_MS) return this.reconnectNow();
    if (away > 0 && this.open) this.probe();
  }

  /** Pings a socket kept through a short background; no frame within PROBE_MS → reconnect now
   * instead of waiting for the keepalive to notice. */
  private probe() {
    const ws = this.ws!;
    const { clock } = this.deps;
    const sent = clock.now();
    try { ws.send('ping'); } catch { return this.reconnectNow(); }
    clock.setTimeout(() => { if (this.ws === ws && this.heard < sent) this.reconnectNow(); }, PROBE_MS);
  }
}
