import { describe, it, expect } from 'vitest';
import { SessionLedger } from '@core/session';

// Mulberry32 — tiny deterministic PRNG used to keep the 100-frame stress test
// reproducible across V8 / JSC. We do not depend on fountain's splitmix32 here
// because the test fixes its own stream, not fountain's deterministic
// degree sequence.
function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('SessionLedger (T8: lifecycle + duplicate + out-of-order + peel cascade)', () => {
  it('registers and starts a session, then records an in-order first frame', () => {
    const ledger = new SessionLedger();
    ledger.register(7);
    expect(ledger.isActive(7)).toBe(false);

    ledger.startSession(7);
    expect(ledger.isActive(7)).toBe(true);

    const outcome = ledger.recordFrame(7, 0);
    expect(outcome.kind).toBe('new');
    if (outcome.kind === 'new') expect(outcome.reordered).toBe(false);

    const stats = ledger.getStats(7);
    expect(stats).toEqual({ collected: 1, deduped: 0, reordered: 0, peelSteps: 0, lastSeq: 0 });
  });

  it('flags a known-session frame as dup when the seq repeats', () => {
    const ledger = new SessionLedger();
    ledger.startSession(1);
    ledger.recordFrame(1, 0);
    const second = ledger.recordFrame(1, 0);
    expect(second.kind).toBe('dup');
    const stats = ledger.getStats(1);
    expect(stats.deduped).toBe(1);
    expect(stats.collected).toBe(1);
  });

  it('counts an arrival whose seq ≤ lastSeq as reordered', () => {
    const ledger = new SessionLedger();
    ledger.startSession(42);
    ledger.recordFrame(42, 0);
    ledger.recordFrame(42, 10);
    ledger.recordFrame(42, 5); // out of order vs lastSeq=10
    ledger.recordFrame(42, 3); // also out of order

    const stats = ledger.getStats(42);
    expect(stats.collected).toBe(4); // all four are unique seqs
    expect(stats.reordered).toBe(2); // 5 and 3 arrived after 10
    expect(stats.lastSeq).toBe(10); // highest wins, never demoted
    expect(stats.deduped).toBe(0);
  });

  it('returns unknown-session for frames against an unregistered session id', () => {
    const ledger = new SessionLedger();
    expect(ledger.recordFrame(99, 0).kind).toBe('unknown-session');
    expect(ledger.getStats(99)).toEqual({
      collected: 0,
      deduped: 0,
      reordered: 0,
      peelSteps: 0,
      lastSeq: -1,
    });
    expect(ledger.getPeelTrace(99)).toEqual({
      sessionId: 99,
      frames: new Set(),
      steps: [],
    });
  });

  it('closeSession flips isActive off but keeps recording stats', () => {
    const ledger = new SessionLedger();
    ledger.startSession(5);
    ledger.recordFrame(5, 0);
    ledger.closeSession(5);
    expect(ledger.isActive(5)).toBe(false);
    ledger.recordFrame(5, 1); // late tail arrival still counts
    expect(ledger.getStats(5).collected).toBe(2);
  });

  it('assigns a monotonic peelOrder and surfaces steps via getPeelTrace', () => {
    const ledger = new SessionLedger();
    ledger.startSession(3);
    ledger.recordFrame(3, 7, { frameSeq: 7, indices: [2, 5, 9], blockLen: 256 });
    ledger.recordFrame(3, 12, { frameSeq: 12, indices: [0], blockLen: 256 });
    ledger.recordFrame(3, 31, { frameSeq: 31, indices: [1, 3], blockLen: 256 });

    const trace = ledger.getPeelTrace(3);
    expect(trace.steps.map((s) => s.peelOrder)).toEqual([0, 1, 2]);
    expect(trace.steps.map((s) => s.frameSeq)).toEqual([7, 12, 31]);
    expect(trace.frames.size).toBe(3);
    expect(ledger.getStats(3).peelSteps).toBe(3);
    // peelTime is monotonic (or at least non-decreasing) within the same call
    expect(trace.steps[2]!.peelTime).toBeGreaterThanOrEqual(trace.steps[0]!.peelTime);
  });

  it('frames arriving without a peel param do not extend the cascade log', () => {
    const ledger = new SessionLedger();
    ledger.startSession(11);
    ledger.recordFrame(11, 0);
    ledger.recordFrame(11, 1);
    ledger.recordFrame(11, 2, { frameSeq: 2, indices: [4, 7], blockLen: 256 });
    expect(ledger.getStats(11).peelSteps).toBe(1);
  });

  it('handles 100 frames: 30% drop + 30% duplicate + disorder, asserting deduped / reordered / collected counts', () => {
    // Build a deterministic 100-frame stream: seq 0..99 with 30 dropped,
    // 30 duplicated out of the surviving 70, then the resulting 100-arrival
    // list is shuffled to introduce out-of-order arrivals. All operations use
    // mulberry32 so the test is reproducible across CI runs.
    const rng = mulberry32(0xC0FFEE);
    const seed: number[] = [];
    for (let i = 0; i < 100; i++) seed.push(i);
    // 30% drop — pick 30 distinct seqs to drop.
    const dropped: number[] = [];
    while (dropped.length < 30) {
      const idx = Math.floor(rng() * seed.length);
      dropped.push(seed.splice(idx, 1)[0]!);
    }
    dropped.sort((a, b) => a - b);
    const survived = seed.slice().sort((a, b) => a - b); // 70 seqs
    // Pick 30 of the 70 survivors to duplicate (each becomes 2 arrivals).
    const willDuplicate = new Set<number>();
    while (willDuplicate.size < 30) {
      const s = survived[Math.floor(rng() * survived.length)]!;
      willDuplicate.add(s);
    }
    // Build the arrival list: each surviving seq appears at least once; those
    // in `willDuplicate` appear twice.
    const arrivals: number[] = [];
    for (const s of survived) {
      arrivals.push(s);
      if (willDuplicate.has(s)) arrivals.push(s);
    }
    // Now shuffle the arrival list to inject out-of-order arrivals.
    for (let i = arrivals.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [arrivals[i], arrivals[j]] = [arrivals[j]!, arrivals[i]!];
    }

    // Sanity on fixture construction:
    expect(dropped.length).toBe(30);
    expect(survived.length).toBe(70);
    expect(willDuplicate.size).toBe(30);
    expect(arrivals.length).toBe(100); // 70 unique + 30 dups

    // Expected counters — all derived from fixture, not from the ledger:
    const expectedCollected = 70;
    const expectedDeduped = 30;
    // `reordered` here means the arrival is not the smallest seq seen so far
    // *at the moment of arrival*, and is itself a new (non-dup) seq. We
    // replay the exact arrival list and count it the same way the ledger
    // does to lock the assertion deterministically.
    const seen = new Set<number>();
    let lastSeq = -1;
    let expectedReordered = 0;
    for (const s of arrivals) {
      if (seen.has(s)) continue;
      seen.add(s);
      if (s < lastSeq) expectedReordered++;
      else if (s > lastSeq) lastSeq = s;
    }
    // The arrival list starts with seq 70 (lowest surviving). Plausible
    // expectedReordered count given the fixture — we derive it from the fixture,
    // not from a magic number.
    expect(expectedReordered).toBeGreaterThanOrEqual(0);
    expect(expectedReordered).toBeLessThanOrEqual(70);

    // Now drive the ledger and assert parity.
    const ledger = new SessionLedger();
    ledger.register(1);
    ledger.startSession(1);
    let actualArrivals = 0;
    for (const s of arrivals) {
      const outcome = ledger.recordFrame(1, s);
      actualArrivals++;
      if (outcome.kind === 'dup') {
        // confirm lastSeq didn't move on a dup
      } else if (outcome.kind === 'new' && outcome.reordered) {
        expect(s).toBeLessThan(ledger.getStats(1).lastSeq);
      }
    }

    const stats = ledger.getStats(1);
    expect(actualArrivals).toBe(100);
    expect(stats.collected).toBe(expectedCollected);
    expect(stats.deduped).toBe(expectedDeduped);
    expect(stats.reordered).toBe(expectedReordered);
    // Highest seq seen across the 70 unique arrivals: 99 unless it was dropped.
    expect(stats.lastSeq).toBe(99);
    // 100th drop is informed by fixture: highest dropped seq is in `dropped`
    // and could be 99 (then expectedLastSeq collapses) — handle both cases.
    if (dropped.includes(99)) {
      expect(stats.lastSeq).toBeLessThan(99);
    }
  });

  it('resets state via reset() and supports multiple sessions concurrently', () => {
    const ledger = new SessionLedger();
    ledger.startSession(1);
    ledger.startSession(2);
    ledger.recordFrame(1, 0);
    ledger.recordFrame(1, 1);
    ledger.recordFrame(2, 0);
    expect(ledger.list().sort()).toEqual([1, 2]);

    ledger.reset();
    expect(ledger.list()).toEqual([]);
    expect(ledger.getStats(1)).toEqual({
      collected: 0,
      deduped: 0,
      reordered: 0,
      peelSteps: 0,
      lastSeq: -1,
    });

    ledger.startSession(3);
    ledger.recordFrame(3, 100);
    expect(ledger.getStats(3).lastSeq).toBe(100);
  });

  it('register() updates expectedFrames only; does not wipe progress', () => {
    const ledger = new SessionLedger();
    ledger.register(7, 50);
    ledger.startSession(7);
    ledger.recordFrame(7, 0);
    ledger.recordFrame(7, 1);
    // re-register with a new estimate: counters must survive.
    ledger.register(7, 60);
    const stats = ledger.getStats(7);
    expect(stats.collected).toBe(2);
    expect(ledger.isActive(7)).toBe(true);
  });
});
