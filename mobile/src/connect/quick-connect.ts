// Quick connect on the phone (docs/remote-access.md, "Quick connect"): a computer deployed the
// relay into its owner's own Cloudflare account and shows a one-time link as a QR code. The
// phone reads the link, registers itself with that relay (`POST /v1/self/pair` with the relay
// code), then proves to the computer, end-to-end encrypted to the key the link pins, that it
// scanned the code (`pair.redeem` with the host code). Pure: no React Native, so node tests and
// relay/test/e2e.test.ts use it as it is. Links, tokens and codes are never logged.
import { sha256 } from '@noble/hashes/sha2.js';
import { fromBase64 } from './crypto.ts';
import { LOST, NOT_CONNECTED, OFFLINE, TIMED_OUT } from './rpc.ts';

export const LINK_PREFIX = 'pandacode://quick-connect';
const RELAY_LABEL = 'pandacode quick connect relay v1';
const HOST_LABEL = 'pandacode quick connect host v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL = /[\u0000-\u001f\u007f]/;

/** What a pairing link carries. `token` is the one-time secret: kept in memory only. */
export interface QuickLink { relay: string; token: string; host: string; key: string; name: string }

export const NOT_A_LINK = 'That is not a PandaCode pairing link. On your computer open Connect phone → Quick connect and scan its code.';
export const NEWER_LINK = 'This pairing link is from a newer PandaCode. Update this app, then scan the code again.';
export const CODE_ENDED = 'This code has expired or was already used. Make a new code on your computer and scan it again.';
export const KEY_CHANGED = 'The relay has another key for this phone.';
export const DEVICE_LIMIT = 'That computer already has the most devices it can pair. Remove one on the computer first.';

const b64url = (bytes: Uint8Array) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const derive = (label: string, token: string) => b64url(sha256(new TextEncoder().encode(`${label}\n${token}`)));

/** What the phone shows the relay to be registered (the relay keeps only its SHA-256). */
export const relayCode = (token: string) => derive(RELAY_LABEL, token);
/** What the phone sends the computer in `pair.redeem`; never shown to the relay. */
export const hostCode = (token: string) => derive(HOST_LABEL, token);

function isKey(value: string): boolean {
  try {
    return value.length === 44 && fromBase64(value).length === 32;
  } catch {
    return false;
  }
}

/** `https://host[:port]` with no path, query, user or fragment, the way the computer writes it. */
export function cleanRelay(value: string): string | null {
  let url: URL;
  try { url = new URL(value.trim()); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) return null;
  if (!/^[A-Za-z0-9.-]+$/.test(url.hostname)) return null;
  return `https://${url.host}`.toLowerCase();
}

type Params = Record<string, string | string[] | undefined>;
const one = (params: Params, name: string) => {
  const value = params[name];
  return typeof value === 'string' ? value : Array.isArray(value) && typeof value[0] === 'string' ? value[0] : '';
};

/** Checks every field of a link's parameters (as expo-router hands them to the route, or parsed from text). */
export function linkFromParams(params: Params): QuickLink | { error: string } {
  const version = one(params, 'v');
  if (version && version !== '1') return { error: NEWER_LINK };
  const relay = cleanRelay(one(params, 'relay'));
  const token = one(params, 'token'), host = one(params, 'host').toLowerCase(), key = one(params, 'key');
  const name = one(params, 'name').trim();
  if (version !== '1' || !relay || !/^[A-Za-z0-9_-]{43}$/.test(token) || !UUID.test(host) || !isKey(key)) return { error: NOT_A_LINK };
  const clean = [...(name || 'Computer')].slice(0, 64).join('');
  return { relay, token, host, key, name: CONTROL.test(clean) ? 'Computer' : clean };
}

/** A link pasted or opened as text. Surrounding spaces (a paste) are fine. */
export function parseLink(text: string): QuickLink | { error: string } {
  const trimmed = text.trim();
  const at = trimmed.indexOf('?');
  const base = (at < 0 ? trimmed : trimmed.slice(0, at)).replace(/\/+$/, '').toLowerCase();
  if (at < 0 || (base !== LINK_PREFIX && base !== 'pandacode:///quick-connect')) return { error: NOT_A_LINK };
  const params: Params = {};
  try {
    for (const [name, value] of new URLSearchParams(trimmed.slice(at + 1))) params[name] ??= value;
  } catch {
    return { error: NOT_A_LINK };
  }
  return linkFromParams(params);
}

export const isLink = (value: QuickLink | { error: string }): value is QuickLink => !('error' in value);

// ---- Step 1: the relay ----

export interface PairDevice { id: string; name: string; platform: string; publicKey: string }

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; json(): Promise<unknown> }>;

/** Thrown when the relay could not be reached (try again: redeeming twice is safe). */
export class Unreachable extends Error {}

/** Registers this phone with the link's relay. Returns the device token; its claims say when the pairing ends. */
export async function pairWithRelay(link: QuickLink, device: PairDevice, fetch: Fetch): Promise<string> {
  let reply: { status: number; json(): Promise<unknown> };
  try {
    reply = await fetch(`${link.relay}/v1/self/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: relayCode(link.token), device }) });
  } catch {
    throw new Unreachable(`Could not reach ${link.name}'s relay. Check your connection and try again.`);
  }
  const body = (await reply.json().catch(() => null)) as { token?: unknown; error?: unknown } | null;
  if (reply.status === 200 && typeof body?.token === 'string' && body.token.length <= 4096) return body.token;
  if (reply.status === 401) throw new Error(CODE_ENDED);
  if (reply.status === 409) throw new Error(KEY_CHANGED);
  if (reply.status === 403) throw new Error(DEVICE_LIMIT);
  if (reply.status >= 500) throw new Unreachable(`${link.name}'s relay is not answering properly (HTTP ${reply.status}). Try again in a moment.`);
  throw new Error(typeof body?.error === 'string' ? `Relay: ${body.error.slice(0, 200)}` : `The relay returned HTTP ${reply.status}.`);
}

// ---- Step 2: the computer ----

/** Errors where the request surely never ran, or may be repeated safely: `pair.redeem` is idempotent per device. */
export const transient = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  return message === OFFLINE || message === NOT_CONNECTED || message === LOST || message === TIMED_OUT;
};

/** Sends the host code; retries while the computer is offline or the reply is lost, until `deadline`.
 * Resolves with the scope the computer granted. */
export async function redeemOnHost(link: Pick<QuickLink, 'token'>, call: (code: string) => Promise<{ scope?: unknown }>, wait: (ms: number) => Promise<void>, now: () => number, deadline: number): Promise<string> {
  const code = hostCode(link.token);
  for (let attempt = 0; ; attempt++) {
    try {
      const reply = await call(code);
      return typeof reply?.scope === 'string' ? reply.scope : 'full';
    } catch (error) {
      if (!transient(error) || now() >= deadline) throw error;
      await wait(Math.min(1000 * 2 ** attempt, 8000));
    }
  }
}

// ---- Paired computers ----

/** One computer this phone paired with through its own relay. Stored in the secure store. */
export interface QuickComputer {
  id: string;
  relay: string;
  /** The computer's device id and the public key the link pinned. */
  host: string;
  hostKey: string;
  name: string;
  /** This phone's device id on that relay (reused when the same phone pairs again). */
  deviceId: string;
  token: string;
  pairedAt: number;
  /** When the pairing ends (ms), from the token. */
  expiresAt: number;
  /** `pairing`: registered with the relay, waiting for the computer's yes (the host code is kept until then). */
  state: 'pairing' | 'paired' | 'ended' | 'removed';
  hostCode?: string;
  scope?: string;
}

/** Claims of a relay token (exp in seconds), or null. */
export function tokenExpiry(token: string): number | null {
  try {
    const part = token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, '=')));
    return typeof claims?.exp === 'number' ? claims.exp * 1000 : null;
  } catch {
    return null;
  }
}

/** Secure-store content is untrusted input: anything malformed is dropped. */
export function parseComputer(raw: string | null): QuickComputer | null {
  try {
    const c = JSON.parse(raw ?? 'null');
    const ok = c && typeof c.id === 'string' && cleanRelay(c.relay ?? '') === c.relay && UUID.test(c.host ?? '') && isKey(c.hostKey ?? '') && typeof c.name === 'string'
      && UUID.test(c.deviceId ?? '') && typeof c.token === 'string' && typeof c.pairedAt === 'number' && typeof c.expiresAt === 'number' && ['pairing', 'paired', 'ended', 'removed'].includes(c.state);
    return ok ? c : null;
  } catch {
    return null;
  }
}

/** The record for a pairing with `link`: the same computer (relay and host) keeps its id and this
 * phone's device id there, so pairing the same phone again renews it instead of adding a second. */
export function upsertComputer(list: readonly QuickComputer[], link: QuickLink, token: string, deviceId: string, now: number, newId: () => string): QuickComputer {
  const same = list.find(c => c.relay === link.relay && c.host === link.host);
  return {
    id: same?.id ?? newId(), relay: link.relay, host: link.host, hostKey: link.key, name: link.name, deviceId, token,
    pairedAt: now, expiresAt: tokenExpiry(token) ?? now + 30 * 24 * 3600_000, state: 'pairing', hostCode: hostCode(link.token),
  };
}

/** Which device id to pair with: the one already used with this computer, or a fresh one. */
export const deviceIdFor = (list: readonly QuickComputer[], link: QuickLink, fresh: () => string) =>
  list.find(c => c.relay === link.relay && c.host === link.host)?.deviceId ?? fresh();

/** A 4001 close (or a refused token) on a paired computer: its 30 days ran out, or it was removed. */
export const refusal = (computer: Pick<QuickComputer, 'expiresAt'>, now: number, reason = ''): 'ended' | 'removed' =>
  reason === 'expired' || computer.expiresAt <= now + 60_000 ? 'ended' : 'removed';

/** What the phone says about its connection, in the words the screens show. */
export type Link = 'connecting' | 'connected' | 'reconnecting' | 'ended' | 'removed' | 'offline';

export function linkState(s: { ended?: 'ended' | 'removed' | null; open: boolean; presence: boolean; everConnected: boolean; hostOnline?: boolean }): Link {
  if (s.ended) return s.ended;
  if (!s.open || !s.presence) return s.everConnected ? 'reconnecting' : 'connecting';
  return s.hostOnline === false ? 'offline' : 'connected';
}

export const LINK_TEXT: Record<Link, string> = {
  connecting: 'Connecting…',
  connected: 'Connected',
  reconnecting: 'Reconnecting…',
  offline: 'The computer is offline',
  ended: 'Pairing ended after 30 days. Make a new code on the computer and scan it to pair again.',
  removed: 'This phone was removed on the computer. Make a new code there and scan it to pair again.',
};
