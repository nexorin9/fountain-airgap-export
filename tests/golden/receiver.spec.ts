// Golden tests for the migrated receiver camera loop.
//
// Migration provenance:
//   Source path: github_ref/decimen-optical-transfer/receive/main.ts
//   Target path: src/receiver/camera-loop.ts
//   Status: ADAPTED — the upstream script wires DOM elements directly.
//   Here the ingest pipeline is exposed via CameraLoop.ingestFrame(bytes)
//   so the same LTDecoder creation-on-session-change, framesNew / framesDup
//   counting, peel-cascade handoff to hash check, and completion gating
//   semantics can be exercised under node + vitest. The 1.18 overhead
//   estimate is preserved verbatim, and hashMatched is never coerced to
//   true on a mismatch — the upstream module's "verified ✓ / MISMATCH ✗"
//   branch is mirrored in the TransferResult.hashMatched field.
//
// The "golden" bytes here are derived end-to-end from the migrated
// protocol.ts (packFrame) + fountain.ts (LTEncoder) pipeline, so the
// transport kernel byte-layout, frame-PRNG, and peel cascade are all
// pinned simultaneously. There are no upstream test files in github_ref/,
// so the receiver-side semantics we pin are: byte-equal payload, matched
// FNV-1a, and correct duplicate-frame counting under a realistic 25%
// drop + 25% disorder + 10% duplicate mix.

import { describe, it, expect } from 'vitest';
import {
  CameraLoop,
  CameraEnvironmentError,
  OVERHEAD_EST,
  probeEnvironment,
} from '../../src/receiver/camera-loop.js';
import { LTEncoder } from '../../src/core/fountain.js';
import { fnv1a, packFrame, splitmix32 } from '../../src/core/protocol.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

interface PreparedStream {
  payload: Uint8Array;
  sessionId: number;
  blockLen: number;
  encoded: { seq: number; bytes: Uint8Array }[];
  payloadFnv: number;
}

/**
 * Build an end-to-end fixture: payload → LTEncoder → packFrame for each
 * seq. The receiver-side CameraLoop will re-derive frameIndices from
 * (sessionId, seq) and assemble the same payload byte-for-byte.
 */
function prepareStream(payloadLen: number, blockLen: number, sessionId: number): PreparedStream {
  const payload = new Uint8Array(payloadLen);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;
  const encoder = new LTEncoder(payload, blockLen, sessionId);
  const totalLen = payload.length;
  const payloadFnv = fnv1a(payload);
  const encoded: { seq: number; bytes: Uint8Array }[] = [];
  // robust-soliton needs ~ K × 1.18 frames; with up to 30% drop and 10%
  // duplicate we pad to K × 2.5 to guarantee recovery for the upper end of
  // the documented MVP drop window (15%–30%).
  const maxSeq = Math.ceil(encoder.k * 2.5) + 8;
  for (let seq = 0; seq < maxSeq; seq++) {
    const block = encoder.encode(seq);
    const bytes = packFrame(
      { sessionId, seq, k: encoder.k, blockLen, totalLen, payloadFnv },
      block,
    );
    encoded.push({ seq, bytes });
  }
  return { payload, sessionId, blockLen, encoded, payloadFnv };
}

/**
 * Induce a realistic lossy channel: deterministic drop + dup + disorder.
 * Uses splitmix32(seed) so the channel shape is reproducible across runs
 * and engines.
 */
function distort(
  stream: PreparedStream,
  dropRate: number,
  dupRate: number,
  seed: number,
): Uint8Array[] {
  const rnd = splitmix32(seed);
  const out: Uint8Array[] = [];
  for (const f of stream.encoded) {
    const r = rnd() * 2 ** -32;
    if (r < dropRate) continue; // dropped frame
    out.push(f.bytes);
    if (rnd() * 2 ** -32 < dupRate) out.push(f.bytes); // duplicate frame
  }
  // induce disorder — deterministic reverse by chunk
  const chunkSize = 4;
  const chunks: Uint8Array[][] = [];
  for (let i = 0; i < out.length; i += chunkSize) chunks.push(out.slice(i, i + chunkSize));
  chunks.reverse();
  return chunks.flat();
}

/**
 * Read the frame seq (u32 little-endian at offset 4) from a packed frame.
 */
function seqOf(frameBytes: Uint8Array): number {
  const dv = new DataView(frameBytes.buffer, frameBytes.byteOffset, frameBytes.byteLength);
  return dv.getUint32(4, true);
}

describe('T5 · receiver camera-loop golden migration', () => {
  describe('environment probe', () => {
    it('returns secureContext=false / cameraAvailable=false under node', () => {
      // node has no window / navigator / mediaDevices
      const probe = probeEnvironment();
      expect(probe.secureContext).toBe(false);
      expect(probe.cameraAvailable).toBe(false);
    });

    it('CameraEnvironmentError carries the probe payload for caller-side rendering', () => {
      const probe = { secureContext: false, cameraAvailable: false };
      const err = new CameraEnvironmentError(probe);
      expect(err.name).toBe('CameraEnvironmentError');
      expect(err.probe).toEqual(probe);
      expect(err.message).toMatch(/secureContext/);
    });
  });

  describe('OVERHEAD_EST', () => {
    it('preserves the upstream 1.18 robust-soliton overhead factor', () => {
      // Upstream receive/main.ts const OVERHEAD_EST = 1.18;
      expect(OVERHEAD_EST).toBe(1.18);
    });
  });

  describe('ingestFrame end-to-end with drop + disorder + dup', () => {
    it('reconstructs a 1 KB payload byte-equal with hashMatched=true', () => {
      const stream = prepareStream(1024, 64, 0xc0de);
      const lossy = distort(stream, 0.25, 0.10, 0xa11ce);
      expect(lossy.length).toBeGreaterThan(stream.encoded.length * 0.7);

      const loop = new CameraLoop();
      let result: ReturnType<typeof loop.ingestFrame> = null;
      for (const bytes of lossy) {
        const r = loop.ingestFrame(bytes);
        if (r) {
          result = r;
          break;
        }
      }
      expect(result).not.toBeNull();
      expect(result!.hashMatched).toBe(true);
      expect(Array.from(result!.payload)).toEqual(Array.from(stream.payload));
      expect(result!.totalLen).toBe(stream.payload.length);
      expect(result!.sessionId).toBe(stream.sessionId);
    });

    it('counts duplicate frames exactly (framesDup / framesCollected match upstream semantics)', () => {
      const stream = prepareStream(256, 32, 0x9999);
      const lossy = distort(stream, 0.25, 0.10, 0x5eed);

      const loop = new CameraLoop();
      let result: ReturnType<typeof loop.ingestFrame> = null;
      // Track frames actually fed to the decoder before completion — once
      // done=true, CameraLoop drops additional frames (matching the
      // upstream `if (!parsed || done) return;` early-out).
      const processed: Uint8Array[] = [];
      for (const bytes of lossy) {
        processed.push(bytes);
        const r = loop.ingestFrame(bytes);
        if (r) {
          result = r;
          break;
        }
      }
      expect(result).not.toBeNull();

      // Compute expected unique + dup counts over the frames the decoder
      // actually saw (i.e. up to and including the completing frame).
      const seqSet = new Map<number, number>();
      for (const frameBytes of processed) {
        seqSet.set(seqOf(frameBytes), (seqSet.get(seqOf(frameBytes)) ?? 0) + 1);
      }
      let expectedDups = 0;
      for (const [, count] of seqSet) {
        if (count > 1) expectedDups += count - 1;
      }
      const expectedUnique = seqSet.size;

      expect(loop.framesNew).toBe(expectedUnique);
      expect(loop.framesDup).toBe(expectedDups);
      expect(result!.framesCollected).toBe(loop.framesNew);
      expect(result!.framesDeduped).toBe(loop.framesDup);
    });

    it('survives 30% drop (the upper end of the documented MVP drop window)', () => {
      const stream = prepareStream(512, 64, 0xbeef);
      const lossy = distort(stream, 0.30, 0.05, 0xc0ffee);
      const loop = new CameraLoop();
      let result: ReturnType<typeof loop.ingestFrame> = null;
      for (const bytes of lossy) {
        const r = loop.ingestFrame(bytes);
        if (r) {
          result = r;
          break;
        }
      }
      expect(result).not.toBeNull();
      expect(result!.hashMatched).toBe(true);
      expect(Array.from(result!.payload)).toEqual(Array.from(stream.payload));
    });

    it('survives 15% drop (the lower end of the documented MVP drop window)', () => {
      const stream = prepareStream(512, 64, 0xdead);
      const lossy = distort(stream, 0.15, 0.05, 0xfeed);
      const loop = new CameraLoop();
      let result: ReturnType<typeof loop.ingestFrame> = null;
      for (const bytes of lossy) {
        const r = loop.ingestFrame(bytes);
        if (r) {
          result = r;
          break;
        }
      }
      expect(result).not.toBeNull();
      expect(result!.hashMatched).toBe(true);
      expect(Array.from(result!.payload)).toEqual(Array.from(stream.payload));
    });
  });

  describe('session switch mid-stream', () => {
    it('resets the LTDecoder when a new sessionId arrives — payload byte-equal to the new session', () => {
      const s1 = prepareStream(256, 64, 0x0102);
      const s2 = prepareStream(256, 64, 0x0304);
      // s1 with high drop so it does NOT complete before s2's frames arrive.
      // K=4 → need ~5 frames; trim s1 to ~3 frames by taking only the first
      // 3 distorted frames, then stream s2 normally.
      const s1Lossy = distort(s1, 0.20, 0.0, 0x1111).slice(0, 3);
      const s2Lossy = distort(s2, 0.20, 0.05, 0x2222);
      const lossy = s1Lossy.concat(s2Lossy);

      const loop = new CameraLoop();
      let result: ReturnType<typeof loop.ingestFrame> = null;
      for (const bytes of lossy) {
        const r = loop.ingestFrame(bytes);
        if (r) result = r;
      }
      // s2's frames should drive completion since s1 didn't finish first
      expect(result).not.toBeNull();
      expect(result!.sessionId).toBe(s2.sessionId);
      expect(result!.hashMatched).toBe(true);
      expect(Array.from(result!.payload)).toEqual(Array.from(s2.payload));
    });
  });

  describe('progress stats', () => {
    it('stats().expected ≈ K × OVERHEAD_EST while frames arrive', () => {
      const stream = prepareStream(512, 32, 0xabcd);
      const lossy = distort(stream, 0.20, 0.05, 0x4242);

      const seen: number[] = [];
      const loop = new CameraLoop({
        onProgress: (s) => seen.push(s.expected),
      });

      for (const bytes of lossy) loop.ingestFrame(bytes);

      expect(seen.length).toBeGreaterThan(0);
      // Every lossy frame carries a valid header, so the decoder is
      // established on the first call — every seen[i] equals K × 1.18.
      const k = 512 / 32;
      const expectedPostSession = Math.ceil(k * OVERHEAD_EST);
      for (let i = 0; i < seen.length; i++) {
        expect(seen[i]).toBe(expectedPostSession);
      }
      // final stats mirror the same expected value
      expect(loop.stats().expected).toBe(expectedPostSession);
      expect(loop.stats().k).toBe(k);
      expect(loop.stats().blockLen).toBe(32);
      expect(loop.stats().payloadKBytes).toBe(1); // Math.round(512 / 1024) = 1 (upstream behaviour)
    });

    it('reports payloadKBytes = 1 for a 1 KB payload', () => {
      const stream = prepareStream(1024, 64, 0x5151);
      const lossy = distort(stream, 0.20, 0.05, 0x6060);
      const loop = new CameraLoop();
      for (const bytes of lossy) loop.ingestFrame(bytes);
      expect(loop.stats().payloadKBytes).toBe(1);
    });

    it('invokes onProgress with monotonically increasing collected (or stable after completion)', () => {
      const stream = prepareStream(256, 64, 0x7171);
      const lossy = distort(stream, 0.20, 0.05, 0x8181);
      const collectedSeries: number[] = [];
      const loop = new CameraLoop({
        onProgress: (s) => collectedSeries.push(s.collected),
      });
      for (const bytes of lossy) loop.ingestFrame(bytes);
      // collected counts framesNew of the underlying decoder, which is
      // monotonically non-decreasing (duplicates don't add new frames).
      for (let i = 1; i < collectedSeries.length; i++) {
        expect(collectedSeries[i]).toBeGreaterThanOrEqual(collectedSeries[i - 1]!);
      }
    });
  });

  describe('completion latches', () => {
    it('drops frames after completion (done = true) — no further TransferResult emitted', () => {
      const stream = prepareStream(256, 64, 0x7171);
      const lossy = distort(stream, 0.20, 0.10, 0x8181);

      let completeCount = 0;
      const loop = new CameraLoop({
        onComplete: () => completeCount++,
      });

      let result: ReturnType<typeof loop.ingestFrame> = null;
      for (const bytes of lossy) {
        const r = loop.ingestFrame(bytes);
        if (r) result = r;
      }
      expect(result).not.toBeNull();
      expect(completeCount).toBe(1);
      expect(loop.done).toBe(true);

      // feeding more frames after done should be a no-op
      const tailResult = loop.ingestFrame(lossy[0]!);
      expect(tailResult).toBeNull();
      expect(completeCount).toBe(1);
    });
  });

  describe('parseFrame failure isolation', () => {
    it('returns null without crashing when ingestFrame receives a malformed frame', () => {
      const stream = prepareStream(256, 64, 0x9191);
      const garbage = new Uint8Array(20); // too short + bad magic
      garbage[0] = 0xff;
      garbage[1] = 0xff;
      const loop = new CameraLoop();
      expect(loop.ingestFrame(garbage)).toBeNull();

      // and a valid frame after garbage still works
      const lossy = distort(stream, 0.20, 0.05, 0x1212);
      let result: ReturnType<typeof loop.ingestFrame> = null;
      for (const bytes of lossy) {
        const r = loop.ingestFrame(bytes);
        if (r) result = r;
      }
      expect(result).not.toBeNull();
      expect(result!.hashMatched).toBe(true);
    });
  });

  describe('typed payload (text) round-trip', () => {
    it('reassembles a UTF-8 text payload byte-equal (the audit-template text use case)', () => {
      // Build a small templated audit text spanning multiple blocks
      const text =
        '<EXAMPLE_EVIDENCE>\n' +
        'rectify-ledger: 4 items pending\n' +
        'capturedAt: <EXAMPLE_TIMESTAMP>\n' +
        'sourceSystem: HIS-DEMO\n';
      // pad to a known length so blockLen divides evenly
      const padded = text.padEnd(192, ' ');
      const payload = enc.encode(padded);
      const blockLen = 48;
      const sessionId = 0xa1b2;
      const encoder = new LTEncoder(payload, blockLen, sessionId);
      const totalLen = payload.length;
      const payloadFnv = fnv1a(payload);
      const encoded: Uint8Array[] = [];
      const maxSeq = Math.ceil(encoder.k * 2.5) + 8;
      for (let seq = 0; seq < maxSeq; seq++) {
        const block = encoder.encode(seq);
        encoded.push(
          packFrame(
            { sessionId, seq, k: encoder.k, blockLen, totalLen, payloadFnv },
            block,
          ),
        );
      }
      // apply 25% drop + 10% dup + disorder
      const lossy = distort(
        {
          payload,
          sessionId,
          blockLen,
          encoded: encoded.map((b, i) => ({ seq: i, bytes: b })),
          payloadFnv,
        },
        0.25,
        0.10,
        0xb0b,
      );

      const loop = new CameraLoop();
      let result: ReturnType<typeof loop.ingestFrame> = null;
      for (const bytes of lossy) {
        const r = loop.ingestFrame(bytes);
        if (r) result = r;
      }
      expect(result).not.toBeNull();
      expect(result!.hashMatched).toBe(true);
      expect(dec.decode(result!.payload)).toBe(padded);
    });
  });
});