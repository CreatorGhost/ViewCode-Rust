// Quick connect end to end, with no network: the relay Worker's real code (src/index.ts and the
// Durable Object in src/account.ts) runs in process on test/harness/edge.ts, and both ends use
// the phone app's real client logic, which is plain TypeScript: the socket (heartbeat, backoff),
// the crypto (byte-compatible with src-tauri/src/remote/crypto.rs), the RPC framing and replay
// checks, the event cursors and replay paging, and the Quick connect pairing steps. The desktop
// here is a stand-in that speaks the host's side of the protocol (pair.redeem, subscribe with
// epoch/afterSeq replay, agent.events with seq); the Rust host is covered by its own tests,
// including the loopback relay in src-tauri/src/remote/quick_connect_stream_tests.rs.
// Time is a test clock: nothing sleeps. Fixtures are fake; nothing here is a real secret.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { decodeSecret, generateSecret, open, pairKey, publicKey, randomBytes, seal, uuid } from "../../mobile/src/connect/crypto.ts";
import { CODE_ENDED, hostCode, isLink, linkState, pairWithRelay, parseLink, redeemOnHost, refusal, relayCode, tokenExpiry, type QuickLink } from "../../mobile/src/connect/quick-connect.ts";
import { LOST, NOT_CONNECTED, OFFLINE, Pending, Replay, request, type Method } from "../../mobile/src/connect/rpc.ts";
import { PING_MS, PONG_MS, RelaySocketCore } from "../../mobile/src/connect/socket-core.ts";
import { Cursors, followReplay } from "../../mobile/src/store/replay.ts";
import { TestClock } from "../../mobile/tests/support/test-clock.ts";
import { SELF_DEVICE_TTL_SECONDS } from "../src/limits.ts";
import { sha256Hex } from "../src/self.ts";
import { Edge } from "./harness/edge.ts";

const RELAY = "https://pandacode-quick-connect.example.workers.dev";
const HOST_SECRET = "test-host-secret-not-real-0123456789abcdef";
const DAY = 24 * 3600_000;

type Device = { id: string; name: string; platform: string; publicKey: string; host: boolean; online: boolean; expiresAt?: number };
type Event = { sessionId: string; kind: string; text: string; seq?: number };

const clock = new TestClock(1_800_000_000_000);
const edge = new Edge(clock, { RELAY_MODE: "self", HOST_SECRET });

/** Lets queued work run (the Worker's crypto.subtle answers on node's thread pool) until `done`. No clock time passes. */
async function eventually(done: () => boolean, what: string) {
  for (let i = 0; i < 20_000; i++) {
    if (done()) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  throw new Error(`never happened: ${what}; edge errors: ${edge.errors.map(String).join(" / ").slice(0, 600)}`);
}

/** Advances the test clock in steps until `promise` settles. */
async function drive<T>(promise: Promise<T>, step = 250, max = 120_000): Promise<T> {
  let state: { ok: true; value: T } | { ok: false; error: unknown } | null = null;
  promise.then(value => { state = { ok: true, value }; }, error => { state = { ok: false, error }; });
  for (let spent = 0; !state; spent += step) {
    if (spent > max) throw new Error("did not settle in time");
    await clock.advance(step);
  }
  const done = state as { ok: true; value: T } | { ok: false; error: unknown };
  if (!done.ok) throw done.error;
  return done.value;
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const nonce = () => Array.from(randomBytes(16), b => b.toString(16).padStart(2, "0")).join("");
const socketDeps = { clock, connect: edge.connect, background: () => false };

/** The computer: attaches with the host secret, offers pairings and answers the phone as the Rust host does. */
class Desktop {
  readonly id = uuid();
  readonly secret = decodeSecret(generateSecret())!;
  readonly name = "Test Mac";
  token = "";
  devices: Device[] = [];
  epoch = "epoch-1";
  seqs = new Map<string, number>();
  journal = new Map<string, Event[]>();
  subscribers = new Map<string, Set<string>>();
  /** SHA-256 of each host code offered → its end and who spent it (`pairing.rs` Ledger). */
  ledger = new Map<string, { expiresAt: number; usedBy?: string }>();
  grants = new Map<string, string>();
  replay = new Replay();
  received: { from: string; method: string; params: any }[] = [];
  socket = new RelaySocketCore({
    token: () => this.token || null,
    url: () => `${RELAY.replace(/^https:/, "wss:")}/v1/connect?host=1`,
    onOpen: () => {},
    onClose: () => {},
    onText: text => void this.frame(text),
    onRefused: () => {},
  }, socketDeps);

  async attach(secret = HOST_SECRET): Promise<number> {
    const res = await edge.fetch(`${RELAY}/v1/self/host`, { method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body: JSON.stringify({ device: { id: this.id, name: this.name, platform: "macos", publicKey: publicKey(this.secret) } }) });
    if (res.status === 200) {
      this.token = ((await res.json()) as { token: string }).token;
      this.socket.start();
    }
    return res.status;
  }

  /** A new one-time link, as `quick_connect_pairing_create` makes it. */
  async offer(ttlSeconds = 300): Promise<string> {
    const token = b64url(randomBytes(32));
    const res = await edge.fetch(`${RELAY}/v1/self/pairings`, { method: "POST", headers: { Authorization: `Bearer ${HOST_SECRET}`, "Content-Type": "application/json" }, body: JSON.stringify({ codeHash: await sha256Hex(relayCode(token)), ttlSeconds }) });
    assert.equal(res.status, 200);
    this.ledger.set(await sha256Hex(hostCode(token)), { expiresAt: clock.now() + ttlSeconds * 1000 });
    const e = encodeURIComponent;
    return `pandacode://quick-connect?v=1&relay=${e(RELAY)}&token=${token}&host=${this.id}&key=${e(publicKey(this.secret))}&name=${e(this.name)}`;
  }

  async revoke(device: string): Promise<number> {
    return (await edge.fetch(`${RELAY}/v1/devices/${device}`, { method: "DELETE", headers: { Authorization: `Bearer ${this.token}` } })).status;
  }

  online(device: string) { return this.devices.some(d => d.id === device && d.online); }

  private send(to: string, message: object) {
    const device = this.devices.find(d => d.id === to);
    if (!device) return;
    const body = seal(pairKey(this.secret, this.id, device.publicKey, to), this.id, to, JSON.stringify({ ...message, ts: clock.now(), nonce: nonce() }));
    this.socket.send(JSON.stringify({ to, body }));
  }

  private async frame(text: string) {
    const value = JSON.parse(text);
    if (value.kind === "presence") {
      this.devices = value.devices;
      return;
    }
    if (value.kind) return;
    const device = this.devices.find(d => d.id === value.from);
    if (!device) return;
    const message = JSON.parse(open(pairKey(this.secret, this.id, device.publicKey, device.id), value.from, this.id, value.body));
    if (message.type !== "req" || !this.replay.check(message.ts, message.nonce)) return;
    const reply = (result: unknown) => this.send(device.id, { type: "res", id: message.id, ok: true, result });
    const refuse = (error: string) => this.send(device.id, { type: "res", id: message.id, ok: false, error });
    this.received.push({ from: device.id, method: message.method, params: message.params });
    if (message.method === "pair.redeem") {
      const entry = this.ledger.get(await sha256Hex(String(message.params?.code ?? "")));
      // Spent by this device already: the same answer again (its reply was lost). Anyone else: refused.
      if (!entry || (entry.usedBy !== undefined && entry.usedBy !== device.id) || (entry.usedBy === undefined && entry.expiresAt <= clock.now())) return refuse("That pairing code is not valid or has expired.");
      entry.usedBy = device.id;
      this.grants.set(device.id, "full");
      return reply({ scope: "full" });
    }
    if (!this.grants.has(device.id)) return refuse(`Waiting for approval on ${this.name}.`);
    if (message.method === "subscribe") {
      const { sessionIds, epoch, afterSeq } = message.params as { sessionIds: string[]; epoch?: string; afterSeq?: Record<string, number> };
      const subs = this.subscribers.get(device.id) ?? new Set<string>();
      sessionIds.forEach(id => subs.add(id));
      this.subscribers.set(device.id, subs);
      const tasks = sessionIds.map(id => {
        const task: Record<string, unknown> = { sessionId: id, status: "running", lastId: 0, title: id, pending: [], seq: this.seqs.get(id) ?? 0 };
        if (epoch === this.epoch && typeof afterSeq?.[id] === "number") task.events = (this.journal.get(id) ?? []).filter(e => (e.seq ?? 0) > afterSeq[id]);
        else if (epoch !== undefined && epoch !== this.epoch) task.gap = true;
        return task;
      });
      return reply({ tasks, missing: [], epoch: this.epoch });
    }
    if (message.method === "task.send") {
      reply({ queued: false });
      return this.emit(message.params.sessionId, `reply to ${message.params.text}`);
    }
    refuse("Unknown method.");
  }

  /** An agent event of a task, journalled with its seq and pushed to every subscriber. */
  emit(sessionId: string, text: string) {
    const seq = (this.seqs.get(sessionId) ?? 0) + 1;
    this.seqs.set(sessionId, seq);
    const event: Event = { sessionId, kind: "text", text, seq };
    this.journal.set(sessionId, [...(this.journal.get(sessionId) ?? []), event]);
    for (const [device, sessions] of this.subscribers) {
      if (sessions.has(sessionId) && this.online(device)) this.send(device, { type: "event", name: "agent.events", data: { events: [event], epoch: this.epoch } });
    }
  }

  /** The app restarts: a new journal epoch, and subscribers forgotten (as host.rs). */
  restart() {
    this.socket.stop();
    this.epoch = `epoch-${uuid()}`;
    this.seqs.clear();
    this.journal.clear();
    this.subscribers.clear();
    this.socket.start();
  }
}

/** The phone, made of the app's client modules (what src/connect/client.ts wires together). */
class Phone {
  readonly secret = decodeSecret(generateSecret())!;
  readonly deviceId = uuid();
  readonly name: string;
  link: QuickLink | null = null;
  token: string | null = null;
  expiresAt = 0;
  devices: Device[] = [];
  presence = false;
  everConnected = false;
  ended: "ended" | "removed" | null = null;
  scope = "";
  pending = new Pending(clock);
  inbound = new Replay();
  cursors = new Cursors();
  watched = new Set<string>();
  seen = new Map<string, string[]>();
  gaps: string[] = [];
  private subscribing: Promise<void> | null = null;
  private again = false;
  socket = new RelaySocketCore({
    token: () => this.token,
    url: () => `${this.link!.relay.replace(/^https:/, "wss:")}/v1/connect?host=0`,
    onOpen: () => { this.everConnected = true; },
    onClose: () => { this.presence = false; this.pending.failAll(LOST); },
    onText: text => this.frame(text),
    onRefused: (_token, revoked, reason) => {
      if (!revoked) return;
      this.ended = refusal({ expiresAt: this.expiresAt }, clock.now(), reason);
      this.socket.stop();
    },
  }, socketDeps);

  constructor(name: string) { this.name = name; }

  get host() { return this.link ? this.devices.find(d => d.id === this.link!.host) : undefined; }
  get state() { return linkState({ ended: this.ended, open: this.socket.open, presence: this.presence, everConnected: this.everConnected, hostOnline: this.host?.online }); }
  get device() { return { id: this.deviceId, name: this.name, platform: "ios", publicKey: publicKey(this.secret) }; }

  /** Scans the link: the relay, then the computer. Resolves with the scope granted. */
  async pair(text: string): Promise<string> {
    const link = parseLink(text);
    if (!isLink(link)) throw new Error(link.error);
    this.link = link;
    this.token = await pairWithRelay(link, this.device, edge.fetch);
    this.expiresAt = tokenExpiry(this.token) ?? 0;
    this.ended = null;
    this.socket.start();
    this.scope = await redeemOnHost(hostCode(link.token), code => this.call("pair.redeem", { code }) as Promise<{ scope?: unknown }>, ms => new Promise(resolve => clock.setTimeout(resolve, ms)), clock.now, clock.now() + 60_000);
    return this.scope;
  }

  call(method: Method, params: unknown): Promise<any> {
    const host = this.host;
    if (!this.token || !host) return Promise.reject(new Error(NOT_CONNECTED));
    // The key the link pinned, and nothing else, may answer.
    if (host.publicKey !== this.link!.key) return Promise.reject(new Error("This computer's key changed. Pair again."));
    if (!host.online) return Promise.reject(new Error(OFFLINE));
    const message = request(method, params, clock.now());
    const body = seal(pairKey(this.secret, this.deviceId, host.publicKey, host.id), this.deviceId, host.id, JSON.stringify(message));
    const reply = this.pending.wait(host.id, message.id, 20_000);
    if (!this.socket.send(JSON.stringify({ to: host.id, body, ref: message.id }))) this.pending.fail(host.id, message.id, NOT_CONNECTED);
    return reply;
  }

  watch(sessionId: string) {
    this.watched.add(sessionId);
    return this.subscribe();
  }

  /** One subscribe at a time; changes meanwhile go out in one more, as client.ts subscribeHost. */
  subscribe(): Promise<void> {
    if (this.subscribing) { this.again = true; return this.subscribing; }
    this.subscribing = (async () => {
      do {
        this.again = false;
        const host = this.link!.host;
        if (!this.watched.size || !this.host?.online) break;
        const followed = await followReplay(this.cursors, host, [...this.watched], params => this.call("subscribe", params), (list, epoch) => this.events(list, epoch, false));
        for (const entry of followed.held.entries) this.events(entry.events, entry.epoch, false);
        for (const task of followed.tasks) if (task.gap) this.gaps.push(task.sessionId);
      } while (this.again);
    })().finally(() => { this.subscribing = null; });
    return this.subscribing;
  }

  private events(raw: unknown, epoch: unknown, live = true) {
    if (!Array.isArray(raw)) return;
    const host = this.link!.host;
    if (live && this.cursors.keep(host, epoch, raw)) return;
    for (const event of this.cursors.fresh(host, epoch, raw) as Event[]) {
      if (!this.watched.has(event.sessionId)) continue;
      this.seen.set(event.sessionId, [...(this.seen.get(event.sessionId) ?? []), event.text]);
    }
  }

  private frame(text: string) {
    const value = JSON.parse(text);
    if (value.kind === "presence") {
      this.devices = value.devices;
      this.presence = true;
      // Every presence frame subscribes again (a host that restarted forgot its subscribers).
      void this.subscribe().catch(() => undefined);
      return;
    }
    if (value.kind === "undeliverable") return this.pending.fail(value.to, value.ref, value.reason === "rate" ? "rate" : OFFLINE);
    if (value.kind) return;
    const host = this.host;
    if (!host || value.from !== host.id || host.publicKey !== this.link!.key) return;
    const message = JSON.parse(open(pairKey(this.secret, this.deviceId, host.publicKey, host.id), value.from, this.deviceId, value.body));
    if (!this.inbound.check(message.ts, message.nonce, clock.now())) return;
    if (message.type === "res") this.pending.resolve(value.from, message);
    else if (message.type === "event" && message.name === "agent.events") this.events(message.data?.events, message.data?.epoch);
  }
}

const desktop = new Desktop();
const phone = new Phone("Test Phone");
const second = new Phone("Second Phone");

before(async () => { await edge.install(); });
after(() => {
  phone.socket.stop();
  second.socket.stop();
  desktop.socket.stop();
  edge.uninstall();
});

test("pair: the phone scans the link, registers with the relay and is granted by the computer", async () => {
  assert.equal(await desktop.attach(), 200);
  await eventually(() => desktop.devices.some(d => d.id === desktop.id && d.online), "the desktop joins");
  const link = await desktop.offer();
  assert.equal(await drive(phone.pair(link)), "full");
  assert.equal(phone.state, "connected");
  assert.equal(desktop.grants.get(phone.deviceId), "full");
  // A pairing lasts 30 days from now, whatever the token refresh says later.
  assert.ok(Math.abs(phone.expiresAt - (clock.now() + SELF_DEVICE_TTL_SECONDS * 1000)) <= 2000, "30 days from pairing");
  assert.ok(edge.state.alarmAt !== null && edge.state.alarmAt <= phone.expiresAt, "the object's alarm is set for the pairing's end");
  assert.deepEqual(edge.errors, []);
});

test("messages flow both ways once paired", async () => {
  await drive(phone.watch("task-1"));
  desktop.emit("task-1", "one");
  desktop.emit("task-1", "two");
  await eventually(() => phone.seen.get("task-1")?.length === 2, "live events");
  const sent = await drive(phone.call("task.send", { sessionId: "task-1", text: "hi" }));
  assert.deepEqual(sent, { queued: false });
  await eventually(() => phone.seen.get("task-1")?.length === 3, "the reply's event");
  assert.deepEqual(phone.seen.get("task-1"), ["one", "two", "reply to hi"]);
  assert.deepEqual(desktop.received.filter(r => r.method === "task.send").map(r => r.params.text), ["hi"]);
});

const texts = (session = "task-1") => (desktop.journal.get(session) ?? []).map(e => e.text);

test("the phone's connection drops: it reconnects and replays what it missed, nothing lost or twice", async () => {
  const before = phone.socket.opened;
  edge.pipeOf(phone.deviceId)!.drop();
  // Events while the phone is away are undeliverable at the relay.
  desktop.emit("task-1", "while away 1");
  desktop.emit("task-1", "while away 2");
  await eventually(() => phone.socket.opened > before && phone.state === "connected", "reconnected");
  await drive(new Promise<void>(resolve => { const check = () => (phone.seen.get("task-1")?.length === texts().length ? resolve() : clock.setTimeout(check, 100)); check(); }));
  assert.deepEqual(phone.seen.get("task-1"), texts());
  desktop.emit("task-1", "after");
  await eventually(() => phone.seen.get("task-1")?.at(-1) === "after", "live again");
  assert.deepEqual(phone.seen.get("task-1"), texts());
});

test("the desktop's connection drops: the phone sees it offline, then catches up when it is back", async () => {
  // It loses its network for a while: the connection drops and it cannot reconnect yet.
  edge.pipeOf(desktop.id)!.drop();
  desktop.socket.stop();
  await eventually(() => phone.host?.online === false, "presence says offline");
  assert.equal(phone.state, "offline");
  await assert.rejects(phone.call("task.send", { sessionId: "task-1", text: "x" }), new RegExp(OFFLINE));
  desktop.emit("task-1", "while the desktop reconnects");
  desktop.socket.start();
  await drive(new Promise<void>(resolve => { const check = () => (phone.host?.online && phone.seen.get("task-1")?.length === texts().length ? resolve() : clock.setTimeout(check, 100)); check(); }));
  assert.equal(phone.state, "connected");
  assert.deepEqual(phone.seen.get("task-1"), texts());
});

test("a half-open socket that never errors is caught by the heartbeat in seconds", async () => {
  const pipe = edge.pipeOf(phone.deviceId)!;
  const before = phone.socket.opened, start = clock.now();
  pipe.silent = true;
  desktop.emit("task-1", "into the void");
  while (phone.socket.opened === before) await clock.advance(500);
  assert.ok(clock.now() - start <= PING_MS + PONG_MS + 500, `noticed after ${clock.now() - start} ms`);
  await drive(new Promise<void>(resolve => { const check = () => (phone.seen.get("task-1")?.length === texts().length ? resolve() : clock.setTimeout(check, 100)); check(); }));
  assert.deepEqual(phone.seen.get("task-1"), texts(), "the event sent into the dead socket was replayed");
});

test("the Durable Object is evicted (sockets kept), then the Worker is redeployed (sockets closed): both carry on", async () => {
  edge.evict();
  desktop.emit("task-1", "after eviction");
  await eventually(() => phone.seen.get("task-1")?.at(-1) === "after eviction", "frames through the fresh object");
  const before = phone.socket.opened;
  edge.redeploy();
  desktop.emit("task-1", "during the redeploy");
  await drive(new Promise<void>(resolve => { const check = () => (phone.socket.opened > before && phone.state === "connected" && phone.seen.get("task-1")?.length === texts().length ? resolve() : clock.setTimeout(check, 100)); check(); }));
  assert.deepEqual(phone.seen.get("task-1"), texts());
});

test("the host secret is rotated: the phone stays paired and connected", async () => {
  edge.redeploy({ HOST_SECRET: "rotated-host-secret-not-real-0123456789ab" });
  assert.equal(await desktop.attach(HOST_SECRET), 401, "the old secret no longer works");
  assert.equal(await desktop.attach("rotated-host-secret-not-real-0123456789ab"), 200);
  desktop.emit("task-1", "after rotation");
  await drive(new Promise<void>(resolve => { const check = () => (phone.state === "connected" && phone.seen.get("task-1")?.at(-1) === "after rotation" ? resolve() : clock.setTimeout(check, 100)); check(); }));
  assert.equal(phone.ended, null);
  assert.deepEqual(phone.seen.get("task-1"), texts());
  edge.env.HOST_SECRET = HOST_SECRET; // later offers use the first secret again
});

test("codes: a used code is refused for anyone else, the same phone may repeat both steps, an expired one is refused", async () => {
  const link = await desktop.offer();
  const parsed = parseLink(link) as QuickLink;
  const intruder = new Phone("Intruder");
  // The same phone redeems twice (its first reply was lost): same answer, no second registration.
  const first = await pairWithRelay(parsed, second.device, edge.fetch);
  const again = await pairWithRelay(parsed, second.device, edge.fetch);
  assert.equal(tokenExpiry(first), tokenExpiry(again));
  await assert.rejects(pairWithRelay(parsed, intruder.device, edge.fetch), new RegExp(CODE_ENDED.slice(0, 20)));
  // An expired code.
  const late = parseLink(await desktop.offer(60)) as QuickLink;
  await clock.advance(61_000);
  await assert.rejects(pairWithRelay(late, intruder.device, edge.fetch), new RegExp(CODE_ENDED.slice(0, 20)));
  await assert.rejects(drive(intruder.pair(await desktop.offer(1).then(async l => { await clock.advance(2000); return l; }))), new RegExp(CODE_ENDED.slice(0, 20)));
  // The second phone finishes pairing with the code it already registered with, and the host code twice.
  assert.equal(await drive(second.pair(link)), "full");
  assert.equal(await drive(redeemOnHost(hostCode(parsed.token), code => second.call("pair.redeem", { code }), async () => {}, clock.now, clock.now())), "full", "repeating pair.redeem is answered the same");
});

test("a second phone: both get events; removing one leaves the other", async () => {
  await drive(second.watch("task-1"));
  desktop.emit("task-1", "to both");
  await eventually(() => phone.seen.get("task-1")?.at(-1) === "to both" && second.seen.get("task-1")?.at(-1) === "to both", "both phones");
  assert.equal(await desktop.revoke(second.deviceId), 200);
  await eventually(() => second.ended !== null, "the second phone hears it");
  assert.equal(second.state, "removed");
  const opened = second.socket.opened;
  await clock.advance(5 * 60_000);
  assert.equal(second.socket.opened, opened, "a removed phone stops retrying");
  // Its old token is refused over HTTP too.
  assert.equal((await edge.fetch(`${RELAY}/v1/devices`, { method: "GET", headers: { Authorization: `Bearer ${second.token}` } })).status, 401);
  desktop.emit("task-1", "only the first");
  await eventually(() => phone.seen.get("task-1")?.at(-1) === "only the first", "the first phone carries on");
  assert.equal(phone.state, "connected");
});

test("the desktop restarts: a new epoch, and the phone is told to copy messages (gap) instead of replaying", async () => {
  desktop.restart();
  await drive(new Promise<void>(resolve => { const check = () => (phone.gaps.includes("task-1") ? resolve() : clock.setTimeout(check, 100)); check(); }));
  desktop.emit("task-1", "first of the new launch");
  await eventually(() => phone.seen.get("task-1")?.at(-1) === "first of the new launch", "events of the new epoch");
});

test("the pairing reaches its 30-day end while connected: cut off on time, told why, no retry storm", async () => {
  const end = phone.expiresAt;
  // The month passes in one step (each client's timers are simply due again), then the last minute runs in real steps.
  clock.current = end - 60_000;
  await clock.advance(30_000);
  assert.equal(phone.ended, null);
  await clock.advance(31_000);
  await eventually(() => phone.ended !== null, "the alarm ended the pairing");
  assert.equal(phone.state, "ended");
  assert.ok(!desktop.devices.some(d => d.id === phone.deviceId), "presence no longer lists it");
  const opened = phone.socket.opened;
  await clock.advance(10 * 60_000);
  assert.equal(phone.socket.opened, opened);
  assert.equal((await edge.fetch(`${RELAY}/v1/devices`, { method: "GET", headers: { Authorization: `Bearer ${phone.token}` } })).status, 401);
  // Pairing again with a new code starts a fresh 30 days on the same device id.
  assert.equal(await drive(phone.pair(await desktop.offer())), "full");
  assert.equal(phone.state, "connected");
  assert.ok(phone.expiresAt > end);
  assert.deepEqual(edge.errors, []);
});

test("frames stay bounded: pings are answered by the runtime, never by the object", async () => {
  const before = edge.frames;
  const messages = desktop.received.length;
  await clock.advance(10 * PING_MS);
  assert.ok(edge.frames - before >= 18, `both clients kept pinging (${edge.frames - before} frames, phone ${phone.state} open ${phone.socket.open}, desktop open ${desktop.socket.open})`);
  assert.equal(desktop.received.length, messages, "no request went out on its own while idle");
  assert.ok(clock.pending() < 40, `${clock.pending()} timers pending`);
});
