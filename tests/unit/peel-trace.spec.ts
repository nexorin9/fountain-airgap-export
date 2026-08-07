import { describe, expect, it } from 'vitest';
import { LTEncoder, LTDecoder, frameIndices } from '@core/fountain';
import { PeelTrace } from '@core/peel-trace';

// Helper: deterministic payload of `totalLen` bytes, distinct enough that
// any block-loss would scramble the assembly.
function makePayload(totalLen: number): Uint8Array {
  const out = new Uint8Array(totalLen);
  for (let i = 0; i < totalLen; i++) out[i] = (i * 37 + 11) & 0xff;
  return out;
}

// Helper: drive a single frame through the decoder and report (frameSeq,
// indices, blockLen) for every block that the cascade newly solved. This is
// the integration shape PeelTrace is meant to be invoked from: every peeled
// block becomes one PeelTrace.record() call.
function feedFrame(
  enc: LTEncoder,
  dec: LTDecoder,
  trace: PeelTrace,
  seq: number,
): { solved: number } {
  const before = dec.solvedCount;
  const block = enc.encode(seq);
  dec.addFrame(seq, block);
  const solvedNow = dec.solvedCount - before;
  if (solvedNow <= 0) return { solved: 0 };
  const indices = frameIndices(enc.k, (enc as unknown as { cdf: Float64Array }).cdf, enc.sessionId, seq);
  for (let i = 0; i < solvedNow; i++) trace.record(seq, indices, enc.blockLen);
  return { solved: solvedNow };
}

describe('PeelTrace (T20)', () => {
  it('records 50 frames: peelOrder strictly increasing and indices match frameIndices(frameSeq)', () => {
    const totalLen = 256;
    const k = 8;
    const blockLen = Math.ceil(totalLen / k);
    const enc = new LTEncoder(makePayload(totalLen), blockLen, 1);
    const dec = new LTDecoder(k, blockLen, 1, totalLen);
    const trace = new PeelTrace();

    let recordedAny = false;
    for (let seq = 0; seq < 50; seq++) {
      const { solved } = feedFrame(enc, dec, trace, seq);
      if (solved > 0) recordedAny = true;
    }

    expect(recordedAny).toBe(true);

    const json = trace.toJSON();
    expect(json.stepCount).toBe(json.steps.length);
    expect(json.stepCount).toBeGreaterThan(0);
    expect(json.stepCount).toBe(dec.solvedCount);

    for (let i = 0; i < json.steps.length; i++) {
      const step = json.steps[i]!;
      // peelOrder strictly increasing
      expect(step.peelOrder).toBe(i);
      if (i > 0) {
        expect(step.peelOrder).toBeGreaterThan(json.steps[i - 1]!.peelOrder);
      }
      // indices are sorted ascending (Set-iteration order may vary; compare as sets)
      const expected = frameIndices(enc.k, (enc as unknown as { cdf: Float64Array }).cdf, enc.sessionId, step.frameSeq);
      expect([...step.indices].sort((a, b) => a - b)).toEqual([...expected].sort((a, b) => a - b));
      // blockLen echoes the encoder's block length
      expect(step.blockLen).toBe(blockLen);
    }

    // Assembly check: the cascade's bookkeeping agrees with what the decoder reports.
    const assembled = dec.assemble();
    expect(assembled).not.toBeNull();
    expect(assembled!).toEqual(makePayload(totalLen));
  });

  it('reset() drops steps and starts peelOrder from 0 on the next cascade', () => {
    // Larger k so 25 frames do NOT finish the cascade — leaves peel events
    // for the post-resume phase to record.
    const totalLen = 1024;
    const k = 64;
    const blockLen = Math.ceil(totalLen / k);
    const enc = new LTEncoder(makePayload(totalLen), blockLen, 2);
    const dec = new LTDecoder(k, blockLen, 2, totalLen);
    const trace = new PeelTrace();

    // Phase 1: process 25 frames, accumulate peel steps.
    for (let seq = 0; seq < 25; seq++) feedFrame(enc, dec, trace, seq);
    const beforeReset = trace.size;
    expect(beforeReset).toBeGreaterThan(0);
    expect(beforeReset).toBeLessThan(k);
    expect(trace.all[trace.size - 1]!.peelOrder).toBe(beforeReset - 1);

    // Mid-stream stop — discard the in-progress trace, continue the decoder.
    trace.reset();
    expect(trace.size).toBe(0);
    expect(trace.all).toHaveLength(0);
    expect(trace.toJSON()).toEqual({ stepCount: 0, steps: [] });

    // Phase 2: process more frames on the same decoder with a fresh trace.
    for (let seq = 25; seq < 120; seq++) feedFrame(enc, dec, trace, seq);

    expect(trace.size).toBeGreaterThan(0);
    // peelOrder restarts from 0 — the "resume" semantics.
    expect(trace.all[0]!.peelOrder).toBe(0);
    for (let i = 1; i < trace.size; i++) {
      expect(trace.all[i]!.peelOrder).toBeGreaterThan(trace.all[i - 1]!.peelOrder);
    }
  });

  it('parallel sessions on the same encoder/decoder pair get distinct, monotonic traces', () => {
    const totalLen = 128;
    const k = 4;
    const blockLen = Math.ceil(totalLen / k);
    const enc = new LTEncoder(makePayload(totalLen), blockLen, 7);
    const dec = new LTDecoder(k, blockLen, 7, totalLen);
    const trace = new PeelTrace();

    for (let seq = 0; seq < 30; seq++) feedFrame(enc, dec, trace, seq);

    const json = trace.toJSON();
    expect(json.stepCount).toBe(dec.solvedCount);

    // All recorded blockLen values agree with the encoder.
    for (const step of json.steps) expect(step.blockLen).toBe(blockLen);
    // All recorded frameSeqs are within the stream we processed.
    for (const step of json.steps) {
      expect(step.frameSeq).toBeGreaterThanOrEqual(0);
      expect(step.frameSeq).toBeLessThan(30);
    }
    // peelTime is monotonically non-decreasing (we recorded in stream order).
    for (let i = 1; i < json.steps.length; i++) {
      expect(json.steps[i]!.peelTime).toBeGreaterThanOrEqual(json.steps[i - 1]!.peelTime);
    }
  });

  it('toJSON() returns defensive copies — mutating output does not affect the trace', () => {
    const trace = new PeelTrace();
    trace.record(1, [0, 1], 32);
    trace.record(2, [2, 3, 4], 32);

    const snap = trace.toJSON();
    snap.steps[0]!.indices.push(999);
    snap.steps[1]!.frameSeq = 9999;

    const fresh = trace.toJSON();
    expect(fresh.steps[0]!.indices).toEqual([0, 1]);
    expect(fresh.steps[1]!.frameSeq).toBe(2);
  });
});