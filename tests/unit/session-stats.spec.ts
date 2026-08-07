import { describe, expect, it } from 'vitest';
import { SessionLedger } from '@core/session';

describe('SessionLedger detailed arrival stats (T19)', () => {
  it('tracks duplicate counts, reordered arrival indexes, and every arrival', () => {
    const ledger = new SessionLedger();
    ledger.startSession(17);

    const arrivals = [0, 3, 1, 3, 2, 1];
    for (const seq of arrivals) ledger.recordFrame(17, seq);

    const stats = ledger.getDetailedStats(17);
    expect(stats.arrivalOrder).toEqual(arrivals);
    expect(stats.dupBySeq).toEqual(new Map([[3, 1], [1, 1]]));
    expect(stats.reorderedFrames).toEqual(new Map([[1, 2], [2, 4]]));
    expect(stats.collected).toBe(4);
    expect(stats.deduped).toBe(2);
    expect(stats.reordered).toBe(2);
    expect(stats.lastSeq).toBe(3);
  });

  it('keeps 100-arrival accounting consistent for 70 unique, 30 duplicates, and 30 reordered frames', () => {
    const ledger = new SessionLedger();
    ledger.startSession(18);

    // First receive 0..38 in order, then 69..39. The latter segment has
    // exactly 30 new frames arriving below the current highest sequence.
    const unique = [...Array.from({ length: 39 }, (_, i) => i), ...Array.from({ length: 31 }, (_, i) => 69 - i)];
    const arrivals = [...unique, ...Array.from({ length: 30 }, (_, i) => i)];
    expect(arrivals).toHaveLength(100);

    for (const seq of arrivals) ledger.recordFrame(18, seq);

    const stats = ledger.getDetailedStats(18);
    expect(stats.collected).toBe(70);
    expect(stats.deduped).toBe(30);
    expect(stats.reordered).toBe(30);
    expect(stats.dupBySeq.size).toBe(30);
    expect(stats.reorderedFrames.size).toBe(30);
    expect(stats.arrivalOrder).toEqual(arrivals);
    expect(stats.lastSeq).toBe(69);
    expect(stats.reorderedFrames.get(68)).toBe(40);
    expect(stats.reorderedFrames.get(39)).toBe(69);
  });

  it('returns defensive copies and records integrity events separately', () => {
    const ledger = new SessionLedger();
    ledger.startSession(19);
    ledger.recordFrame(19, 4);
    ledger.recordTamper(19, 5);

    const snapshot = ledger.getDetailedStats(19);
    snapshot.arrivalOrder.push(999);
    snapshot.dupBySeq.set(4, 99);
    snapshot.reorderedFrames.set(2, 2);
    snapshot.tamperedFrameSeqs.push(999);

    const fresh = ledger.getDetailedStats(19);
    expect(fresh.arrivalOrder).toEqual([4]);
    expect(fresh.dupBySeq).toEqual(new Map());
    expect(fresh.reorderedFrames).toEqual(new Map());
    expect(fresh.tamperDetected).toBe(1);
    expect(fresh.tamperedFrameSeqs).toEqual([5]);
    expect(ledger.recordTamper(404, 9)).toBe(false);
  });
});
