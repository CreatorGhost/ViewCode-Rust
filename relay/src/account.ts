import { DurableObject } from "cloudflare:workers";
import { deleteAccountState, deleteSelfState, SIGNING_KEY } from "./account-delete.ts";
import { type Bucket, fullBucket, take } from "./bucket.ts";
import { type Env, fail, json } from "./env.ts";
import { type DeviceView, errorFrame, forwardFrame, parseClientFrame, presenceFrame, undeliverableFrame } from "./frames.ts";
import { MAX_DEVICES, MAX_PUSH_TOKENS_PER_DEVICE, RATE_LIMITED_PARSE_CHARS } from "./limits.ts";
import { hostChanged, isStale, keyChanged, tokenCurrent } from "./policy.ts";
import { deliverPush, parseNotifyBody, parsePushRegistration, shouldNotify, type NotifyBody } from "./push.ts";
import { credentialExpired, deviceExpiry, isSigningKey, mayAdminister, mayPairAs, mayRevoke, newSigningKey, nextExpiryMs, offerPairing, redeemer, redeemPairing, relayMode, type PairingRow, type PairingStore } from "./self.ts";
import { type DeviceInput, isUuid, parseDevice } from "./validate.ts";

interface Attachment extends Bucket {
  device: string;
  /** When the device's credential lapses (unix seconds); 0 or absent for none. */
  exp?: number;
  /** Join time; counts as the last activity until the first ping is answered. */
  joinedAt: number;
}

const SCHEMA_VERSION = 6;

interface Row {
  id: string;
  name: string;
  platform: string;
  public_key: string;
  host: number;
  last_seen: number;
  registered_at: number;
  gen: number;
  /** 1 for the desktop that proved the host secret of a self-hosted deployment; 0 everywhere else. */
  admin: number;
  /** Unix seconds after which a paired device of a self-hosted deployment is no longer paired; 0 = no fixed end. */
  expires_at: number;
  [column: string]: SqlStorageValue;
}

interface PushRow {
  device_id: string;
  platform: string;
  token: string;
  created_at: number;
  [column: string]: SqlStorageValue;
}

/** One per account (`idFromName("gh:<id>")`). Only the Worker reaches it, after checking the token. */
export class Account extends DurableObject<Env> {
  // Frame buckets per device id, so a reconnect does not refill the burst. After hibernation the socket attachment seeds it.
  private readonly buckets = new Map<string, Bucket>();
  // Sockets this wake already closed or saw leave, so close + error (or revoke + close) broadcast once.
  private readonly departed = new WeakSet<WebSocket>();
  // Last notify frame this object forwarded to the bridge, so a burst costs one push (push.ts).
  private lastNotify?: { kind: NotifyBody["kind"] | ""; at: number };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.migrate();
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private migrate(): void {
    const sql = this.ctx.storage.sql;
    let version: number;
    try {
      version = Number(sql.exec<{ user_version: number }>("PRAGMA user_version").one().user_version);
    } catch {
      version = -1; // PRAGMA refused: fall back to the idempotent path below.
    }
    if (version >= SCHEMA_VERSION) return;
    sql.exec(
      `CREATE TABLE IF NOT EXISTS devices (
         id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, public_key TEXT NOT NULL,
         host INTEGER NOT NULL DEFAULT 0, last_seen INTEGER NOT NULL DEFAULT 0)`,
    );
    // Accounts created before registered_at existed get the column once.
    if (!sql.exec<{ name: string }>("PRAGMA table_info(devices)").toArray().some((c) => c.name === "registered_at")) {
      sql.exec("ALTER TABLE devices ADD COLUMN registered_at INTEGER NOT NULL DEFAULT 0");
    }
    // gen (schema 2): existing rows get 0; tokens without a gen claim still use the iat check.
    if (!sql.exec<{ name: string }>("PRAGMA table_info(devices)").toArray().some((c) => c.name === "gen")) {
      sql.exec("ALTER TABLE devices ADD COLUMN gen INTEGER NOT NULL DEFAULT 0");
    }
    // push_tokens (schema 3): phone-to-relay push registrations (relay/src/push.ts).
    if (sql.exec<{ name: string }>("PRAGMA table_info(push_tokens)").toArray().length === 0) {
      sql.exec(`CREATE TABLE push_tokens (
          device_id TEXT NOT NULL, platform TEXT NOT NULL, token TEXT NOT NULL, created_at INTEGER NOT NULL,
          PRIMARY KEY (device_id, token))`);
    }
    // admin + pairings (schema 4): self-hosted deployments (relay/src/self.ts). Unused by the shared relay.
    if (!sql.exec<{ name: string }>("PRAGMA table_info(devices)").toArray().some((c) => c.name === "admin")) {
      sql.exec("ALTER TABLE devices ADD COLUMN admin INTEGER NOT NULL DEFAULT 0");
    }
    // expires_at (schema 5): a paired device's fixed end on a self-hosted deployment.
    if (!sql.exec<{ name: string }>("PRAGMA table_info(devices)").toArray().some((c) => c.name === "expires_at")) {
      sql.exec("ALTER TABLE devices ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0");
    }
    sql.exec("CREATE TABLE IF NOT EXISTS pairings (code_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, used_at INTEGER, used_by TEXT)");
    // used_by (schema 6): the device that spent a code may redeem it again after a lost reply.
    if (!sql.exec<{ name: string }>("PRAGMA table_info(pairings)").toArray().some((c) => c.name === "used_by")) {
      sql.exec("ALTER TABLE pairings ADD COLUMN used_by TEXT");
    }
    if (version >= 0) sql.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/internal/register") return this.register(await request.json());
    // Reached only from the Worker's self-hosted routes, after it checked the host secret or shaped the pairing.
    if (pathname.startsWith("/internal/self/")) return this.selfRoute(pathname, request);
    // Every request is checked against the registered devices, so a revoked token stops working at once.
    if (this.expire()) this.broadcastPresence();
    const device = request.headers.get("x-device-id") ?? "";
    const row = this.row(device);
    if (!row) return fail(401, "device is not registered");
    const gen = request.headers.get("x-token-gen");
    if (!tokenCurrent({ iat: Number(request.headers.get("x-token-iat")), gen: gen === null ? undefined : Number(gen) }, row)) {
      return fail(401, "token was issued before the device registered");
    }

    if (pathname === "/v1/account") {
      if (request.method !== "DELETE") return fail(405, "method not allowed");
      return mayAdminister(this.mode, row) ? this.deleteAccount() : fail(403, "only the host computer can do that");
    }
    if (pathname === "/v1/connect") return this.join(request, device);
    // The Worker signs the fresh token after this 200; reaching here means the device is still registered.
    // A paired device's refreshed token ends when the device does: refreshing never extends a pairing.
    if (pathname === "/v1/token") return request.method === "POST" ? json({ ok: true, gen: row.gen, expiresAt: row.expires_at }) : fail(405, "method not allowed");
    if (pathname === "/v1/push/devices") return request.method === "POST" ? this.pushRegister(request, device) : fail(405, "method not allowed");
    if (pathname === "/v1/devices" && request.method === "GET") {
      if (this.reap()) this.broadcastPresence();
      return json({ devices: this.devices() });
    }
    const id = /^\/v1\/devices\/([^/]+)$/.exec(pathname)?.[1];
    if (id && request.method === "DELETE") {
      return mayRevoke(this.mode, row, id.toLowerCase()) ? this.revoke(id) : fail(403, "only the host computer can remove another device");
    }
    return fail(id || pathname === "/v1/devices" ? 405 : 404, id || pathname === "/v1/devices" ? "method not allowed" : "not found");
  }

  private get mode(): "shared" | "self" {
    return relayMode(this.env);
  }

  private pairings(): PairingStore {
    const sql = this.ctx.storage.sql;
    return {
      get: (hash) => sql.exec<PairingRow & Record<string, SqlStorageValue>>("SELECT * FROM pairings WHERE code_hash = ?", hash).toArray()[0],
      insert: (row) => void sql.exec("INSERT INTO pairings (code_hash, expires_at, used_at) VALUES (?, ?, ?)", row.code_hash, row.expires_at, row.used_at),
      markUsed: (hash, at, by) => void sql.exec("UPDATE pairings SET used_at = ?, used_by = ? WHERE code_hash = ?", at, by, hash),
      prune: (before) => void sql.exec("DELETE FROM pairings WHERE expires_at < ?", before),
      pending: (now) => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pairings WHERE used_at IS NULL AND expires_at > ?", now).one().n,
      cancel: () => void sql.exec("DELETE FROM pairings WHERE used_at IS NULL"),
    };
  }

  private async selfRoute(pathname: string, request: Request): Promise<Response> {
    if (this.mode !== "self") return fail(404, "not found");
    const now = Date.now();
    if (pathname === "/internal/self/key") return json({ key: await this.signingKey() });
    if (pathname === "/internal/self/host") return this.register(await request.json(), 1);
    if (pathname === "/internal/self/pairings") {
      if (request.method === "DELETE") {
        this.pairings().cancel();
        return json({ ok: true });
      }
      const error = offerPairing(this.pairings(), (await request.json()) as PairingRow, now);
      return error ? fail(409, error) : json({ ok: true });
    }
    if (pathname === "/internal/self/pair") {
      const { codeHash, device } = (await request.json()) as { codeHash: string; device: DeviceInput };
      // Checked before the code is spent: a refused device must not burn the pairing.
      const existing = this.row(device.id);
      if (!mayPairAs(existing) || keyChanged(existing?.public_key, device.publicKey)) return fail(409, "device key changed");
      if (!existing && this.rows().length >= MAX_DEVICES) return fail(403, `device limit reached (${MAX_DEVICES})`);
      const verdict = redeemPairing(this.pairings(), codeHash, now, redeemer(device));
      // The same phone again (its first reply was lost): the same registration, its end unchanged.
      // Gone since (revoked, or lapsed) means it is no longer paired: a new code is needed.
      if (verdict === "again") return existing ? json({ ok: true, gen: existing.gen, expiresAt: existing.expires_at }) : fail(401, "pairing code is not valid or has expired");
      if (verdict !== "ok") return fail(401, "pairing code is not valid or has expired");
      const registered = this.register(device, 0, deviceExpiry(Math.floor(now / 1000)));
      await this.scheduleExpiry();
      return registered;
    }
    return fail(404, "not found");
  }

  /** The deployment's token-signing key: made on first use, then never changed (not by a host-secret rotation either). */
  private async signingKey(): Promise<string> {
    const stored = await this.ctx.storage.get(SIGNING_KEY);
    if (isSigningKey(stored)) return stored;
    const key = newSigningKey();
    await this.ctx.storage.put(SIGNING_KEY, key);
    return key;
  }

  /** Wakes the object when the next pairing ends, so a phone that stays connected (its pings
   * never wake the object) is cut off on time instead of at the next frame anyone sends. */
  private async scheduleExpiry(): Promise<void> {
    if (this.mode !== "self") return;
    const next = nextExpiryMs(this.ctx.storage.sql.exec<{ expires_at: number }>("SELECT expires_at FROM devices WHERE expires_at > 0").toArray(), Math.floor(Date.now() / 1000));
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }

  async alarm(): Promise<void> {
    if (this.expire()) this.broadcastPresence();
    await this.scheduleExpiry();
  }

  /** Paired devices whose 30 days are over stop being devices: row gone, socket closed like a revoke. */
  private expire(): boolean {
    if (this.mode !== "self") return false;
    const now = Math.floor(Date.now() / 1000);
    const lapsed = this.ctx.storage.sql.exec<{ id: string }>("SELECT id FROM devices WHERE expires_at > 0 AND expires_at <= ?", now).toArray();
    for (const { id } of lapsed) {
      this.ctx.storage.sql.exec("DELETE FROM devices WHERE id = ?", id);
      this.ctx.storage.sql.exec("DELETE FROM push_tokens WHERE device_id = ?", id);
      this.buckets.delete(id);
      for (const ws of this.ctx.getWebSockets(id)) this.close(ws, 4001, "expired");
    }
    return lapsed.length > 0;
  }

  private register(input: unknown, admin = 0, expiresAt = 0): Response {
    const d = parseDevice(input);
    if (typeof d === "string") return fail(400, d);
    const existing = this.row(d.id);
    if (keyChanged(existing?.public_key, d.publicKey)) return fail(409, "device key changed");
    if (!existing && this.rows().length >= MAX_DEVICES) return fail(403, `device limit reached (${MAX_DEVICES})`);
    // gen is set only on a fresh insert (the row is gone after a revoke). A plain re-sign-in of a registered device keeps it,
    // so that device's other valid tokens keep working; they carry the same key and are the same device.
    const gen = crypto.getRandomValues(new Uint32Array(1))[0];
    this.ctx.storage.sql.exec(
      // A device that pairs again gets a fresh 30 days; any other re-registration leaves the end where it was (0).
      `INSERT INTO devices (id, name, platform, public_key, last_seen, registered_at, gen, admin, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, platform = excluded.platform, expires_at = excluded.expires_at`,
      d.id, d.name, d.platform, d.publicKey, Date.now(), Math.floor(Date.now() / 1000), gen, admin, expiresAt,
    );
    return json({ ok: true, gen: this.row(d.id)?.gen ?? gen, expiresAt });
  }

  private revoke(raw: string): Response {
    const id = raw.toLowerCase();
    if (!isUuid(id)) return fail(400, "device id must be a UUID");
    if (!this.row(id)) return fail(404, "device not found");
    this.ctx.storage.sql.exec("DELETE FROM devices WHERE id = ?", id);
    this.ctx.storage.sql.exec("DELETE FROM push_tokens WHERE device_id = ?", id);
    this.buckets.delete(id);
    for (const ws of this.ctx.getWebSockets(id)) this.close(ws, 4001, "revoked");
    this.broadcastPresence();
    return json({ ok: true });
  }

  /** Phone-to-relay registration: `{ platform, token }` from the signed-in device. The token is
   * account data, never shared with other devices; a reinstall makes a new row, old ones fall
   * off the per-device cap. */
  private async pushRegister(request: Request, device: string): Promise<Response> {
    const read = await this.body(request);
    if (typeof read === "string") return fail(400, read);
    const registration = parsePushRegistration(read);
    if (typeof registration === "string") return fail(400, registration);
    const sql = this.ctx.storage.sql;
    if (sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM push_tokens WHERE device_id = ? AND platform = ? AND token != ?",
      device, registration.platform, registration.token).one().n >= MAX_PUSH_TOKENS_PER_DEVICE) {
      sql.exec(`DELETE FROM push_tokens WHERE device_id = ? AND platform = ? AND token != ?
                AND created_at <= (SELECT MIN(created_at) FROM (SELECT created_at FROM push_tokens
                WHERE device_id = ? AND platform = ? AND token != ? ORDER BY created_at DESC LIMIT ?))`,
        device, registration.platform, registration.token, device, registration.platform, registration.token, MAX_PUSH_TOKENS_PER_DEVICE - 1);
    }
    sql.exec(
      "INSERT INTO push_tokens (device_id, platform, token, created_at) VALUES (?, ?, ?, ?)" +
      " ON CONFLICT(device_id, token) DO UPDATE SET created_at = excluded.created_at",
      device, registration.platform, registration.token, Date.now(),
    );
    return json({ ok: true });
  }

  /** A host's notify frame arrived on the socket: coalesce, then push every registered token of
   * the account. Only a device with `host = 1` may send it, and the payload carries counts,
   * never task text. */
  private notify(frame: { kind: "notify"; body: NotifyBody }, ws: WebSocket, device: string): void {
    const row = this.row(device);
    if (!row || row.host !== 1) return this.send(ws, errorFrame("only hosts notify"));
    if (!shouldNotify(Date.now(), this.lastNotify, frame.body)) return;
    this.lastNotify = { kind: frame.body.kind, at: Date.now() };
    const tokens = this.ctx.storage.sql.exec<PushRow>("SELECT * FROM push_tokens").toArray();
    if (tokens.length > 0) {
      this.ctx.waitUntil((async () => {
        const results = await Promise.allSettled(tokens.map((t) => deliverPush(this.env, { platform: t.platform as "ios" | "android", token: t.token }, frame.body)));
        const failed = results.filter((r) => r.status === "rejected").length;
        if (failed > 0) console.log(`push: ${failed}/${tokens.length} deliveries failed`);
      })());
    }
  }

  private async body(request: Request): Promise<Record<string, unknown> | string> {
    const raw = await request.json().catch(() => null);
    if (typeof raw !== "object" || raw === null) return "body must be an object";
    return raw as Record<string, unknown>;
  }

  private async deleteAccount(): Promise<Response> {
    await (this.mode === "self" ? deleteSelfState : deleteAccountState)(this.ctx, (ws, code, reason) => this.close(ws, code, reason));
    return json({ ok: true });
  }

  private join(request: Request, device: string): Response {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return fail(426, "WebSocket upgrade required");
    const hostParam = new URL(request.url).searchParams.get("host");
    // On a self-hosted deployment only the desktop that proved the host secret hosts.
    const host = hostParam === "1" ? (mayAdminister(this.mode, this.row(device) ?? { admin: 0 }) ? 1 : 0) : hostParam === "0" ? 0 : null;
    const now = Date.now();
    // Seed from the old socket before closing it, so a reconnect after hibernation does not refill the burst.
    const old = this.ctx.getWebSockets(device);
    const prior = old.map((ws) => ws.deserializeAttachment() as Attachment | null).find((a) => a !== null);
    const bucket = this.buckets.get(device) ?? (prior ? { tokens: prior.tokens, at: prior.at } : fullBucket(now));
    for (const ws of old) this.close(ws, 4000, "replaced by a newer connection");
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [device]);
    pair[1].serializeAttachment({ device, ...bucket, joinedAt: now, exp: this.row(device)?.expires_at ?? 0 } satisfies Attachment);
    this.ctx.storage.sql.exec("UPDATE devices SET last_seen = ?, host = COALESCE(?, host) WHERE id = ?", now, host, device);
    this.broadcastPresence();
    // A paired phone connected: its end is on the alarm (also for pairings made before the alarm existed).
    if ((this.row(device)?.expires_at ?? 0) > 0) this.ctx.waitUntil(this.scheduleExpiry());
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = ws.deserializeAttachment() as Attachment | null;
    if (!att) return ws.close(1011, "missing attachment");
    const now = Date.now();
    // An open socket does not outlive its device's credential (the attachment carries the end, so this costs no query).
    if (credentialExpired({ expires_at: att.exp ?? 0 }, Math.floor(now / 1000))) {
      if (this.expire()) this.broadcastPresence();
      return;
    }
    const spent = take(this.buckets.get(att.device) ?? att, now);
    this.buckets.set(att.device, spent.bucket);
    ws.serializeAttachment({ device: att.device, joinedAt: att.joinedAt, exp: att.exp, ...spent.bucket } satisfies Attachment);

    // Parsed before the bucket check so a small rate-limited send can still name its `to` and `ref`; a large one is not parsed at all.
    if (!spent.ok && (typeof message !== "string" || message.length > RATE_LIMITED_PARSE_CHARS)) return this.send(ws, errorFrame("rate limit exceeded"));
    const frame = parseClientFrame(message);
    if (!spent.ok) {
      return this.send(ws, frame.kind === "send" ? undeliverableFrame(frame.to, "rate", frame.ref) : errorFrame("rate limit exceeded"));
    }
    if (frame.kind === "invalid") return this.send(ws, errorFrame(frame.error));
    if (frame.kind === "host") {
      const sender = this.row(att.device);
      if (frame.enabled && !mayAdminister(this.mode, sender ?? { admin: 0 })) return this.send(ws, errorFrame("only the host computer hosts"));
      if (!hostChanged(sender?.host, frame.enabled)) return;
      this.ctx.storage.sql.exec("UPDATE devices SET host = ? WHERE id = ?", frame.enabled ? 1 : 0, att.device);
      return this.broadcastPresence();
    }
    if (frame.kind === "notify") return this.notify(frame, ws, att.device);
    if (this.reap(frame.to)) this.broadcastPresence();
    // A target whose pairing ended before the alarm ran gets nothing more: it is cut off now.
    const nowS = Math.floor(now / 1000);
    const lapsed = this.ctx.getWebSockets(frame.to).some((s) => credentialExpired({ expires_at: (s.deserializeAttachment() as Attachment | null)?.exp ?? 0 }, nowS));
    if (lapsed && this.expire()) this.broadcastPresence();
    const targets = this.ctx.getWebSockets(frame.to).filter((s) => this.live(s, now));
    if (targets.length === 0) return this.send(ws, undeliverableFrame(frame.to, "offline", frame.ref));
    const out = forwardFrame(att.device, frame.to, frame.body);
    for (const t of targets) this.send(t, out);
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    if (this.departed.has(ws)) return; // we closed it (revoke, replace, stale): already handled
    this.departed.add(ws);
    // Reciprocate the peer's close (a no-op when the runtime already auto-replied).
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, "closed"); } catch { /* already closed */ }
    this.left(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    if (this.departed.has(ws)) return;
    this.departed.add(ws);
    this.left(ws);
  }

  private left(ws: WebSocket): void {
    const device = (ws.deserializeAttachment() as Attachment | null)?.device;
    if (!device) return;
    this.markGone(device);
    this.broadcastPresence();
  }

  /** Close once; later close/error events for this socket are ignored. */
  private close(ws: WebSocket, code: number, reason: string): void {
    this.departed.add(ws);
    if (ws.readyState !== WebSocket.READY_STATE_OPEN) return;
    try { ws.close(code, reason); } catch { /* already closed */ }
  }

  private markGone(device: string): void {
    if (!this.online(device)) this.ctx.storage.sql.exec("UPDATE devices SET host = 0, last_seen = ? WHERE id = ?", Date.now(), device);
  }

  private live(ws: WebSocket, now: number): boolean {
    if (ws.readyState !== WebSocket.READY_STATE_OPEN || this.departed.has(ws)) return false;
    const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime();
    return !isStale(pinged ?? (ws.deserializeAttachment() as Attachment | null)?.joinedAt ?? 0, now);
  }

  /** Close sockets that stopped answering pings. Returns true when presence changed, so the caller broadcasts. */
  private reap(tag?: string): boolean {
    const now = Date.now();
    const gone = new Set<string>();
    for (const ws of this.ctx.getWebSockets(tag)) {
      if (ws.readyState !== WebSocket.READY_STATE_OPEN || this.departed.has(ws) || this.live(ws, now)) continue;
      this.close(ws, 4002, "no ping");
      const device = (ws.deserializeAttachment() as Attachment | null)?.device;
      if (device) gone.add(device);
    }
    for (const device of gone) this.markGone(device);
    return gone.size > 0;
  }

  private online(id: string): boolean {
    const now = Date.now();
    return this.ctx.getWebSockets(id).some((s) => this.live(s, now));
  }

  private devices(): DeviceView[] {
    return this.rows().map((r) => {
      const online = this.online(r.id);
      const view: DeviceView = { id: r.id, name: r.name, platform: r.platform, publicKey: r.public_key, host: online && r.host === 1, online, lastSeen: r.last_seen };
      return r.expires_at > 0 ? { ...view, expiresAt: r.expires_at * 1000 } : view;
    });
  }

  private broadcastPresence(): void {
    this.expire();
    this.reap();
    const frame = presenceFrame(this.devices());
    const now = Date.now();
    for (const s of this.ctx.getWebSockets()) if (this.live(s, now)) this.send(s, frame);
  }

  private send(ws: WebSocket, data: string): void {
    try { ws.send(data); } catch { /* peer is gone; its close handler runs separately */ }
  }

  private rows(): Row[] {
    return this.ctx.storage.sql.exec<Row>("SELECT * FROM devices ORDER BY name").toArray();
  }

  private row(id: string): Row | undefined {
    return this.ctx.storage.sql.exec<Row>("SELECT * FROM devices WHERE id = ?", id).toArray()[0];
  }
}

