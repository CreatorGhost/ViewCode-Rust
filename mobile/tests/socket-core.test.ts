/// <reference types="node" />
import assert from 'node:assert/strict';
import test from 'node:test';
import { jitter, MAX_BACKOFF_MS } from '../src/store/backoff.ts';
import { BACKGROUND_MS, CONNECT_MS, CONNECTING, OPEN, PING_MS, PONG_MS, PROBE_MS, RelaySocketCore, type WebSocketLike } from '../src/connect/socket-core.ts';
import { TestClock } from './support/test-clock.ts';

class FakeSocket implements WebSocketLike {
  readyState = CONNECTING;
  sent: string[] = [];
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onerror: WebSocketLike['onerror'] = null;
  onclose: WebSocketLike['onclose'] = null;
  /** A half-open socket: writes vanish and nothing ever arrives or errors. */
  silent = false;
  readonly url: string;
  readonly token: string;
  constructor(url: string, token: string) { this.url = url; this.token = token; }
  send(text: string) { if (!this.silent) this.sent.push(text); }
  close() { this.readyState = 3; }
  accept() { this.readyState = OPEN; this.onopen?.(); }
  receive(data: string) { if (!this.silent) this.onmessage?.({ data }); }
  drop(code = 1006, reason = '') { this.readyState = 3; this.onclose?.({ code, reason }); }
}

function rig(opts: { background?: () => boolean } = {}) {
  const clock = new TestClock();
  const sockets: FakeSocket[] = [];
  const log: string[] = [];
  let token: string | null = 'token-1';
  const core = new RelaySocketCore({
    token: () => token,
    url: () => 'wss://relay.example/v1/connect?host=0',
    onOpen: () => log.push('open'),
    onClose: () => log.push('close'),
    onText: text => log.push(`text:${text}`),
    onRefused: (used, revoked, reason) => log.push(`refused:${used}:${revoked}:${reason}`),
  }, {
    clock,
    connect: (url, t) => { const ws = new FakeSocket(url, t); sockets.push(ws); return ws; },
    background: opts.background ?? (() => false),
  });
  return { clock, sockets, log, core, last: () => sockets[sockets.length - 1], signOut: () => { token = null; } };
}

test('a socket that goes silent (half-open) is found within one ping and its deadline', async () => {
  const { clock, core, last, sockets } = rig();
  core.start();
  last().accept();
  // Answered pings keep it.
  await clock.advance(PING_MS);
  assert.deepEqual(last().sent, ['ping']);
  last().receive('pong');
  await clock.advance(PONG_MS);
  assert.equal(sockets.length, 1);
  // Now it stops answering without ever erroring.
  last().silent = true;
  await clock.advance(PING_MS + PONG_MS);
  assert.equal(sockets.length, 2, 'reconnected at most PING_MS + PONG_MS after the last answer');
  assert.ok(PING_MS + PONG_MS <= 35_000);
});

test('reconnects back off 1 s, 2 s, 4 s… with jitter, capped at a minute, and reset after a stable socket', async () => {
  const { clock, core, last, sockets } = rig();
  core.start();
  last().drop(); // never opened: the first retry is at once
  assert.equal(sockets.length, 2);
  const waits: number[] = [];
  for (let i = 0; i < 9; i++) {
    const before: number = clock.now(), count: number = sockets.length;
    last().drop();
    while (sockets.length === count) await clock.advance(50);
    waits.push(clock.now() - before);
  }
  const bases = [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000];
  waits.forEach((wait, i) => assert.ok(wait >= bases[i] * 0.75 - 50 && wait <= bases[i] * 1.25 + 50, `retry ${i}: ${wait} for ${bases[i]}`));
  assert.ok(waits.every(wait => wait <= MAX_BACKOFF_MS * 1.25 + 50));
  // Up for 30 s: the next drop retries at once.
  last().accept();
  await clock.advance(30_000);
  last().receive('x');
  const count = sockets.length;
  last().drop(1001);
  assert.equal(sockets.length, count + 1);
});

test('jitter spreads a wait over 75–125 %', () => {
  assert.equal(jitter(1000, 0), 750);
  assert.equal(jitter(1000, 0.5), 1000);
  assert.equal(jitter(1000, 1), 1250);
  assert.equal(jitter(1000, 7), 1250);
});

test('4001 stops retrying and reports the reason; 4000 waits a minute', async () => {
  const { clock, core, last, sockets, log } = rig();
  core.start();
  last().accept();
  last().drop(4000);
  assert.equal(sockets.length, 1);
  const replacedAt = clock.now();
  while (sockets.length === 1) await clock.advance(250);
  assert.ok(clock.now() - replacedAt >= MAX_BACKOFF_MS * 0.75 && clock.now() - replacedAt <= MAX_BACKOFF_MS * 1.25 + 250);
  last().accept();
  last().drop(4001, 'expired');
  assert.ok(log.includes('refused:token-1:true:expired'));
  await clock.advance(10 * MAX_BACKOFF_MS);
  assert.equal(sockets.length, 2, 'no retry after a revoke or a lapsed pairing');
  assert.equal(core.waiting, false);
});

test('a connect that hangs is given up and retried; nothing is opened while signed out or in the background', async () => {
  let background = false;
  const { clock, core, sockets, signOut } = rig({ background: () => background });
  core.start();
  await clock.advance(CONNECT_MS);
  assert.equal(sockets.length, 2, 'the stuck connect was closed and retried at once');
  background = true;
  await clock.advance(CONNECT_MS + 2000);
  assert.equal(sockets.length, 2, 'no connect in the background');
  background = false;
  signOut();
  core.appState('active');
  assert.equal(sockets.length, 2, 'no connect without a token');
});

test('foreground after a short background probes the socket; a long one reconnects at once', async () => {
  const { clock, core, last, sockets } = rig();
  core.start();
  last().accept();
  core.appState('background');
  await clock.advance(5000);
  core.appState('active');
  assert.deepEqual(last().sent, ['ping']);
  await clock.advance(PROBE_MS);
  assert.equal(sockets.length, 2, 'the probe went unanswered: reconnected');
  last().accept();
  core.appState('background');
  await clock.advance(BACKGROUND_MS);
  assert.equal(core.open, false, 'closed after 30 s in the background');
  core.appState('active');
  assert.equal(sockets.length, 3);
});

test('timers are bounded: one ping timer, one retry, nothing left after stop', async () => {
  const { clock, core, last } = rig();
  core.start();
  last().accept();
  for (let i = 0; i < 20; i++) { await clock.advance(PING_MS); last().receive('pong'); }
  assert.equal(last().sent.length, 20, 'one ping every PING_MS (not every PING_MS + PONG_MS)');
  assert.ok(clock.pending() <= 2, `${clock.pending()} timers`);
  core.stop();
  await clock.advance(PING_MS * 4);
  assert.equal(clock.pending(), 0);
});
