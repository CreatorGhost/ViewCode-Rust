/// <reference types="node" />
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  CODE_ENDED, cleanRelay, DEVICE_LIMIT, deviceIdFor, hostCode, KEY_CHANGED, linkFromParams, linkState, NEWER_LINK, NOT_A_LINK, pairWithRelay, parseComputer, parseLink,
  redeemOnHost, refusal, relayCode, tokenExpiry, Unreachable, upsertComputer, type Fetch, type QuickComputer, type QuickLink,
} from '../src/connect/quick-connect.ts';
import { LOST, OFFLINE } from '../src/connect/rpc.ts';

// The vector shared with the relay and the desktop: 32 bytes of 0x07, never a real pairing.
const vector = JSON.parse(readFileSync(new URL('../../relay/test/fixtures/quick-connect-pairing.json', import.meta.url), 'utf8'));
const HOST = '3f2b8c1e-9a4d-4e0b-8c55-0a1b2c3d4e5f';
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(1)));
const enc = encodeURIComponent;
// Written the way the desktop writes it (quick_connect/pairing.rs `link`).
const LINK = `pandacode://quick-connect?v=1&relay=${enc('https://pandacode-quick-connect.example.workers.dev')}&token=${vector.token}&host=${HOST}&key=${enc(KEY)}&name=${enc("Ada's Mac")}`;

test('the codes match the vector the relay and the desktop check', () => {
  assert.equal(relayCode(vector.token), vector.relayCode);
  assert.equal(hostCode(vector.token), vector.hostCode);
});

test('a pairing link is read field by field; anything else is refused', () => {
  const link = parseLink(`  ${LINK}\n`) as QuickLink;
  assert.deepEqual(link, { relay: 'https://pandacode-quick-connect.example.workers.dev', token: vector.token, host: HOST, key: KEY, name: "Ada's Mac" });
  // As expo-router hands the route its (decoded) params.
  assert.deepEqual(linkFromParams({ v: '1', relay: link.relay, token: link.token, host: HOST.toUpperCase(), key: KEY, name: "Ada's Mac" }), link);
  assert.deepEqual(parseLink(LINK.replace('v=1', 'v=2')), { error: NEWER_LINK });
  for (const bad of [
    '', 'https://example.com', 'pandacode://quick-connect', 'pandacode://other?v=1',
    LINK.replace(enc('https://'), enc('http://')), LINK.replace('workers.dev', 'workers.dev%2Fpath'), LINK.replace(vector.token, 'short'),
    LINK.replace(HOST, 'not-a-uuid'), LINK.replace(enc(KEY), 'AAAA'), LINK.replace('v=1&', ''),
  ]) assert.deepEqual(parseLink(bad), { error: NOT_A_LINK }, bad.slice(0, 60));
  assert.equal((parseLink(LINK.replace(enc("Ada's Mac"), enc('Bad\u0007'))) as QuickLink).name, 'Computer');
  assert.equal(cleanRelay('https://user:pw@relay.example'), null);
  assert.equal(cleanRelay('https://Relay.Example:8443/'), 'https://relay.example:8443');
});

const link = parseLink(LINK) as QuickLink;
const device = { id: '7a1c9d2e-5b6f-4a3b-9c8d-1e2f3a4b5c6d', name: 'Phone', platform: 'ios', publicKey: KEY };
const reply = (status: number, body: unknown) => ({ status, json: async () => body });

test('pairing with the relay sends the relay code (never the token) and maps each refusal', async () => {
  const seen: { url: string; body: string }[] = [];
  const ok: Fetch = async (url, init) => { seen.push({ url, body: init.body }); return reply(200, { token: 'a.b' }); };
  assert.equal(await pairWithRelay(link, device, ok), 'a.b');
  assert.equal(seen[0].url, 'https://pandacode-quick-connect.example.workers.dev/v1/self/pair');
  assert.deepEqual(JSON.parse(seen[0].body), { code: vector.relayCode, device });
  assert.ok(!seen[0].body.includes(vector.token) && !seen[0].body.includes(vector.hostCode));
  const fails = async (status: number) => pairWithRelay(link, device, async () => reply(status, { error: 'x' })).then(() => 'ok', (e: Error) => e);
  assert.equal(((await fails(401)) as Error).message, CODE_ENDED);
  assert.equal(((await fails(409)) as Error).message, KEY_CHANGED);
  assert.equal(((await fails(403)) as Error).message, DEVICE_LIMIT);
  assert.ok((await fails(502)) instanceof Unreachable, 'a broken relay can be retried');
  assert.ok((await pairWithRelay(link, device, async () => { throw new TypeError('Network request failed'); }).catch(e => e)) instanceof Unreachable);
});

test('the host code is retried while the computer is offline or the reply is lost, and a refusal is final', async () => {
  let now = 0;
  const wait = async (ms: number) => { now += ms; };
  const answers: unknown[] = [new Error(OFFLINE), new Error(LOST), { scope: 'full' }];
  const codes: string[] = [];
  const scope = await redeemOnHost(hostCode(link.token), async code => { codes.push(code); const a = answers.shift(); if (a instanceof Error) throw a; return a as { scope: string }; }, wait, () => now, 60_000);
  assert.equal(scope, 'full');
  assert.deepEqual(codes, [vector.hostCode, vector.hostCode, vector.hostCode]);
  await assert.rejects(redeemOnHost(hostCode(link.token), async () => { throw new Error('That pairing code is not valid or has expired.'); }, wait, () => now, 60_000), /not valid/);
  now = 0;
  await assert.rejects(redeemOnHost(hostCode(link.token), async () => { throw new Error(OFFLINE); }, wait, () => now, 10_000), new RegExp(OFFLINE));
  assert.ok(now >= 10_000 && now < 20_000, 'gave up at the deadline');
});

const token = (expS: number) => `${btoa(JSON.stringify({ acct: 'self', dev: device.id, iat: 1, exp: expS })).replace(/=+$/, '')}.sig`;

test('the same computer keeps its record and device id; a second computer gets its own', () => {
  const first = upsertComputer([], link, token(2_000_000), deviceIdFor([], link, () => device.id), 1000, () => 'c1');
  assert.deepEqual([first.id, first.deviceId, first.state, first.expiresAt, first.hostCode], ['c1', device.id, 'pairing', 2_000_000_000, vector.hostCode]);
  const { hostCode: _spent, ...rest } = first;
  const paired: QuickComputer = { ...rest, state: 'paired' };
  assert.equal(deviceIdFor([paired], link, () => 'fresh'), device.id);
  const again = upsertComputer([paired], link, token(3_000_000), device.id, 5000, () => 'c2');
  assert.deepEqual([again.id, again.pairedAt, again.expiresAt], ['c1', 5000, 3_000_000_000]);
  const other = { ...link, host: '9b2d0e3f-6c7a-4b4c-8d9e-2f3a4b5c6d7e' };
  assert.equal(deviceIdFor([paired], other, () => 'fresh'), 'fresh');
  assert.equal(upsertComputer([paired], other, token(1), 'fresh', 0, () => 'c2').id, 'c2');
  // Stored records are checked again when read.
  assert.deepEqual(parseComputer(JSON.stringify(paired)), paired);
  for (const bad of ['', 'null', '{}', JSON.stringify({ ...paired, relay: 'http://x' }), JSON.stringify({ ...paired, state: 'weird' })]) assert.equal(parseComputer(bad), null);
  assert.equal(tokenExpiry('garbage'), null);
});

test('a 4001 means the pairing ended or the phone was removed; the state words follow the socket', () => {
  assert.equal(refusal({ expiresAt: 10_000 }, 10_000), 'ended');
  assert.equal(refusal({ expiresAt: 10_000_000 }, 10_000, 'expired'), 'ended');
  assert.equal(refusal({ expiresAt: 10_000_000 }, 10_000, 'revoked'), 'removed');
  assert.equal(linkState({ open: false, presence: false, everConnected: false }), 'connecting');
  assert.equal(linkState({ open: true, presence: false, everConnected: false }), 'connecting');
  assert.equal(linkState({ open: true, presence: true, everConnected: true, hostOnline: true }), 'connected');
  assert.equal(linkState({ open: true, presence: true, everConnected: true, hostOnline: false }), 'offline');
  assert.equal(linkState({ open: false, presence: false, everConnected: true }), 'reconnecting');
  assert.equal(linkState({ open: true, presence: true, everConnected: true, ended: 'removed' }), 'removed');
});
