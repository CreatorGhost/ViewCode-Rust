// An in-process stand-in for the Cloudflare edge, enough to run the relay Worker's real code
// (src/index.ts and the Durable Object in src/account.ts) under node with a test clock:
// - the Durable Object's storage: SQLite (node:sqlite), key-value, the alarm;
// - hibernatable WebSockets: tags, attachments, the ping/pong auto-response and its timestamp;
// - WebSocket upgrades (`new Response(null, { status: 101, webSocket })`);
// - faults: a dropped connection, a half-open one that never errors, the object evicted from
//   memory (sockets kept), and a redeploy (every socket closed, a fresh object).
// Nothing here opens a port or touches the network. `Date.now` follows the test clock while the
// edge is installed, because the relay's code reads the time from it.
import { DatabaseSync } from "node:sqlite";
import type { TestClock } from "../../../mobile/tests/support/test-clock.ts";
import type { WebSocketLike } from "../../../mobile/src/connect/socket-core.ts";

const OPEN = 1;
const CLOSED = 3;

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** The Durable Object's end of a connection. */
export class ServerSocket {
  readyState = OPEN;
  tags: string[] = [];
  pipe: Pipe | null = null;
  /** The client half of the WebSocketPair this came from. */
  partner: ClientSocket | null = null;
  /** Frames sent before the upgrade reached the device (the join's presence): delivered first. */
  outbox: string[] = [];
  private attachment: unknown = null;
  serializeAttachment(value: unknown) { this.attachment = structuredClone(value); }
  deserializeAttachment() { return this.attachment === null ? null : structuredClone(this.attachment); }
  send(data: string) {
    if (this.readyState !== OPEN) throw new Error("socket closed");
    if (this.pipe) this.pipe.toClient(data);
    else this.outbox.push(data);
  }
  close(code = 1000, reason = "") {
    if (this.pipe) this.pipe.closeFromServer(code, reason);
    else this.readyState = CLOSED;
  }
}

/** The device's end, shaped like the WebSocket the phone and desktop clients use. */
export class ClientSocket implements WebSocketLike {
  readyState = 0;
  onopen: WebSocketLike["onopen"] = null;
  onmessage: WebSocketLike["onmessage"] = null;
  onerror: WebSocketLike["onerror"] = null;
  onclose: WebSocketLike["onclose"] = null;
  pipe: Pipe | null = null;
  /** Set before the upgrade finished: the socket was closed while connecting. */
  abandoned = false;
  send(text: string) {
    if (this.readyState !== OPEN || !this.pipe) throw new Error("not open");
    this.pipe.toServer(text);
  }
  close(code = 1000) {
    if (!this.pipe) { this.abandoned = true; this.readyState = CLOSED; return; }
    this.pipe.closeFromClient(code);
  }
}

/** One connection between a device and the object. */
export class Pipe {
  /** Half-open: frames in both directions vanish, and nothing errors or closes. */
  silent = false;
  closed = false;
  private chain: Promise<void> = Promise.resolve();
  readonly edge: Edge;
  readonly client: ClientSocket;
  readonly server: ServerSocket;
  constructor(edge: Edge, client: ClientSocket, server: ServerSocket) {
    this.edge = edge;
    this.client = client;
    this.server = server;
    client.pipe = this;
    server.pipe = this;
  }

  toClient(data: string) {
    if (this.silent || this.closed) return;
    queueMicrotask(() => { if (!this.closed && !this.silent) this.client.onmessage?.({ data }); });
  }

  toServer(text: string) {
    if (this.silent || this.closed) return;
    this.edge.frames += 1;
    // The runtime answers the auto-response pair itself, without waking the object.
    if (this.edge.state.autoResponse && text === this.edge.state.autoResponse.request) {
      this.edge.state.pinged.set(this.server, new Date(this.edge.clock.now()));
      return this.toClient(this.edge.state.autoResponse.response);
    }
    this.chain = this.chain.then(() => this.edge.account.webSocketMessage(this.server as Any, text)).catch(error => { this.edge.errors.push(error); });
  }

  private end(code: number, reason: string) {
    if (this.closed) return false;
    this.closed = true;
    this.client.readyState = CLOSED;
    this.server.readyState = CLOSED;
    return true;
  }

  closeFromServer(code: number, reason: string) {
    if (!this.end(code, reason)) return;
    const silent = this.silent;
    queueMicrotask(() => { if (!silent) this.client.onclose?.({ code, reason }); });
    this.chain = this.chain.then(() => this.edge.account.webSocketClose(this.server as Any, code, reason, true)).catch(error => { this.edge.errors.push(error); });
  }

  closeFromClient(code: number) {
    if (!this.end(code, "")) return;
    this.chain = this.chain.then(() => this.edge.account.webSocketClose(this.server as Any, code, "", true)).catch(error => { this.edge.errors.push(error); });
  }

  /** The network drops it: both ends see 1006, with no close frame. */
  drop() {
    if (!this.end(1006, "")) return;
    queueMicrotask(() => this.client.onclose?.({ code: 1006, reason: "" }));
    this.chain = this.chain.then(() => this.edge.account.webSocketClose(this.server as Any, 1006, "", false)).catch(error => { this.edge.errors.push(error); });
  }
}

class Cursor<T> {
  private readonly rows: T[];
  constructor(rows: T[]) { this.rows = rows; }
  toArray() { return this.rows; }
  one() {
    if (this.rows.length !== 1) throw new Error(`expected one row, got ${this.rows.length}`);
    return this.rows[0];
  }
}

/** `DurableObjectState` for one object: what account.ts calls, kept across evictions. */
export class ObjectState {
  db = new DatabaseSync(":memory:");
  kv = new Map<string, unknown>();
  sockets: ServerSocket[] = [];
  autoResponse: { request: string; response: string } | null = null;
  pinged = new WeakMap<ServerSocket, Date>();
  alarmAt: number | null = null;
  private alarmTimer: unknown = null;
  private readonly edge: Edge;
  constructor(edge: Edge) { this.edge = edge; }

  storage = {
    sql: {
      exec: (query: string, ...bindings: unknown[]) => new Cursor(this.db.prepare(query).all(...(bindings as (string | number | null)[])) as Any[]),
    },
    get: async (key: string) => structuredClone(this.kv.get(key)),
    put: async (key: string, value: unknown) => { this.kv.set(key, structuredClone(value)); },
    deleteAll: async () => { this.kv.clear(); this.db = new DatabaseSync(":memory:"); await this.storage.deleteAlarm(); },
    setAlarm: async (at: number | Date) => {
      await this.storage.deleteAlarm();
      this.alarmAt = typeof at === "number" ? at : at.getTime();
      this.alarmTimer = this.edge.clock.setTimeout(() => {
        this.alarmAt = null;
        this.alarmTimer = null;
        void this.edge.account.alarm().catch((error: unknown) => this.edge.errors.push(error));
      }, this.alarmAt - this.edge.clock.now());
    },
    getAlarm: async () => this.alarmAt,
    deleteAlarm: async () => {
      if (this.alarmTimer !== null) this.edge.clock.clearTimeout(this.alarmTimer);
      this.alarmTimer = null;
      this.alarmAt = null;
    },
  };

  acceptWebSocket(ws: ServerSocket, tags: string[] = []) {
    ws.tags = tags;
    this.sockets.push(ws);
  }

  getWebSockets(tag?: string) {
    this.sockets = this.sockets.filter(ws => ws.readyState !== CLOSED);
    return this.sockets.filter(ws => tag === undefined || ws.tags.includes(tag));
  }

  setWebSocketAutoResponse(pair: { request: string; response: string }) { this.autoResponse = pair; }
  getWebSocketAutoResponseTimestamp(ws: ServerSocket) { return this.pinged.get(ws) ?? null; }
  waitUntil(promise: Promise<unknown>) { promise.catch(error => this.edge.errors.push(error)); }
}

const RealResponse = globalThis.Response;
const RealWebSocket = (globalThis as Any).WebSocket;
const realNow = Date.now;

/** The runtime's `new Response(null, { status: 101, webSocket })`, which node's Response refuses. */
class EdgeResponse extends RealResponse {
  override webSocket: WebSocket | null = null;
  private upgraded = false;
  constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
    if (init?.status === 101) {
      super(null, { status: 200 });
      this.upgraded = true;
      this.webSocket = (init.webSocket ?? null) as WebSocket | null;
    } else super(body, init);
  }
  override get status() { return this.upgraded ? 101 : super.status; }
}

class EdgeWebSocketPair {
  0: ClientSocket;
  1: ServerSocket;
  constructor() {
    this[0] = new ClientSocket();
    this[1] = new ServerSocket();
    this[1].partner = this[0];
  }
}

class EdgeWebSocketRequestResponsePair {
  request: string;
  response: string;
  constructor(request: string, response: string) { this.request = request; this.response = response; }
}

export interface Worker { fetch(request: Request, env: Any): Promise<Response> }

export class Edge {
  readonly clock: TestClock;
  readonly env: Any;
  state: ObjectState;
  account!: Any;
  worker!: Worker;
  private AccountClass!: new (state: Any, env: Any) => Any;
  pipes: Pipe[] = [];
  errors: unknown[] = [];
  /** Device frames that reached the edge (pings included). */
  frames = 0;

  constructor(clock: TestClock, env: Record<string, unknown>) {
    this.clock = clock;
    this.state = new ObjectState(this);
    this.env = { ...env, ACCOUNT: { idFromName: (name: string) => name, get: () => ({ fetch: (input: Request | string, init?: RequestInit) => this.account.fetch(input instanceof Request ? input : new Request(input, init)) }) } };
  }

  /** Puts the runtime's globals in place and loads the Worker. Call `uninstall` when done. */
  async install(): Promise<this> {
    Object.assign(globalThis, { Response: EdgeResponse, WebSocketPair: EdgeWebSocketPair, WebSocketRequestResponsePair: EdgeWebSocketRequestResponsePair });
    (globalThis as Any).WebSocket = { READY_STATE_CONNECTING: 0, READY_STATE_OPEN: OPEN, READY_STATE_CLOSING: 2, READY_STATE_CLOSED: CLOSED };
    Date.now = () => this.clock.now();
    const worker = await import("../../src/index.ts");
    this.worker = worker.default as Worker;
    this.AccountClass = worker.Account as Any;
    this.account = new this.AccountClass(this.state, this.env);
    return this;
  }

  uninstall() {
    Object.assign(globalThis, { Response: RealResponse });
    (globalThis as Any).WebSocket = RealWebSocket;
    Date.now = realNow;
  }

  /** The object is evicted from memory: a fresh instance over the same storage and sockets. */
  evict() {
    this.account = new this.AccountClass(this.state, this.env);
  }

  /** A redeploy: every socket is closed (1012, service restart) and a fresh object starts. */
  redeploy(env: Record<string, unknown> = {}) {
    Object.assign(this.env, env);
    for (const ws of this.state.getWebSockets()) ws.close(1012, "service restart");
    this.evict();
  }

  /** An HTTP request to the Worker, as the phone's or desktop's fetch makes it. */
  fetch = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const response = await this.worker.fetch(new Request(url, init), this.env);
    return { status: response.status, json: () => response.json() };
  };

  /** Opens a WebSocket to the Worker with the bearer token in the upgrade, as the clients do. */
  connect = (url: string, token: string): ClientSocket => {
    const client = new ClientSocket();
    const http = url.replace(/^wss:/, "https:");
    queueMicrotask(async () => {
      let response: Response;
      try {
        response = await this.worker.fetch(new Request(http, { headers: { Authorization: `Bearer ${token}`, Upgrade: "websocket" } }), this.env);
      } catch (error) {
        this.errors.push(error);
        response = new RealResponse(null, { status: 500 });
      }
      const server = (response as EdgeResponse).webSocket as unknown as ClientSocket | null;
      if (response.status !== 101 || !server || client.abandoned) {
        client.readyState = CLOSED;
        // A refused upgrade reaches a React Native WebSocket as an abnormal close.
        if (!client.abandoned) client.onclose?.({ code: 1006, reason: "" });
        return;
      }
      // The pair's client half came back in the response: join its object half to this device's socket.
      const accepted = this.state.sockets.find(ws => ws.partner === server) ?? null;
      if (!accepted) throw new Error("upgrade without an accepted socket");
      if (accepted.readyState !== OPEN) {
        client.readyState = CLOSED;
        client.onclose?.({ code: 4000, reason: "replaced by a newer connection" });
        return;
      }
      const pipe = new Pipe(this, client, accepted);
      this.pipes.push(pipe);
      client.readyState = OPEN;
      client.onopen?.();
      for (const data of accepted.outbox.splice(0)) pipe.toClient(data);
    });
    return client;
  };

  /** The open connection of a device, by the device id its object socket is tagged with. */
  pipeOf(device: string): Pipe | undefined {
    return this.pipes.filter(p => !p.closed && p.server.tags.includes(device)).at(-1);
  }
}
