/// <reference types="node" />
// A test clock: timers run only when a test advances it, in time order, with pending promise
// work settled between them. No test sleeps (also used by relay/test/e2e.test.ts).
import type { Clock } from '../../src/connect/socket-core.ts';

interface Timer { at: number; seq: number; run: () => void }

/** Lets every queued promise job and I/O callback run (crypto.subtle answers there); no wall-clock wait. */
export async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

export class TestClock implements Clock {
  private timers = new Map<number, Timer>();
  private seq = 0;
  private seed: number;

  current: number;

  constructor(current = 1_800_000_000_000, seed = 7) {
    this.current = current;
    this.seed = seed;
  }

  now = () => this.current;

  setTimeout = (run: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.timers.set(id, { at: this.current + Math.max(0, ms), seq: id, run });
    return id;
  };

  clearTimeout = (timer: unknown) => {
    this.timers.delete(timer as number);
  };

  /** Deterministic (a small LCG), so a run is repeatable. */
  random = () => {
    this.seed = (this.seed * 1103515245 + 12345) % 2147483648;
    return this.seed / 2147483648;
  };

  /** Timers due within `ms` from now. */
  pending(ms = Infinity): number {
    return [...this.timers.values()].filter(t => t.at <= this.current + ms).length;
  }

  /** Moves time forward by `ms`, running each timer that falls due at its moment. */
  async advance(ms: number): Promise<void> {
    const end = this.current + ms;
    await settle();
    for (;;) {
      const next = [...this.timers.values()].filter(t => t.at <= end).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (!next) break;
      this.timers.delete(next.seq);
      this.current = Math.max(this.current, next.at);
      next.run();
      await settle();
    }
    this.current = end;
    await settle();
  }
}
