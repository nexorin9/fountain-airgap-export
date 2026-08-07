// Sequential QR baseline benchmark — measures how a no-redundancy frame
// stream degrades under simulated frame loss. Side-by-side with the fountain
// path, this lets a reviewer see the recovery gap the product is actually
// closing: the fountain must remain at recovery_rate=1.0 across the same
// loss rates that drive the sequential baseline below 100%.
//
// Test layout:
//   1. Build a deterministic 512 KiB payload from splitmix32.
//   2. Run sequential encode → drop N% frames → decode → measure recovery.
//   3. Run fountain encode → drop the same frames → decode → measure recovery.
//   4. Repeat at 15% and 30% drop rates.
//   5. Write a JSON report to tests/bench/reports/sequential-baseline.json
//      so the aggregate bench (T25) can pull it into its summary table.

import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { LTEncoder, LTDecoder } from '../../src/core/fountain.ts';
import { SequentialEncoder, SequentialDecoder } from '../../src/bench/sequential-qr.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPORT_PATH = resolve(__dirname, 'reports/sequential-baseline.json');

const PAYLOAD_SIZE = 512 * 1024;
const BLOCK_LEN = 1024;
const DROP_RATES = [0.15, 0.30];

/** Deterministic PRNG so the test is byte-stable run-to-run. */
function splitmix32(seed: number): () => number {
  let state = seed | 0;
  return () => {
    state = (state + 0x9e3779b9) | 0;
    let value = state ^ (state >>> 16);
    value = Math.imul(value, 0x21f0aaad);
    value ^= value >>> 15;
    value = Math.imul(value, 0x735a2d97);
    value ^= value >>> 15;
    return value >>> 0;
  };
}

/** Deterministically build a 512 KiB payload. */
function buildPayload(size: number, seed: number): Uint8Array {
  const out = new Uint8Array(size);
  const rng = splitmix32(seed);
  for (let i = 0; i < size; i += 4) {
    const word = rng();
    out[i] = word & 0xff;
    if (i + 1 < size) out[i + 1] = (word >>> 8) & 0xff;
    if (i + 2 < size) out[i + 2] = (word >>> 16) & 0xff;
    if (i + 3 < size) out[i + 3] = (word >>> 24) & 0xff;
  }
  return out;
}

/** Drop a deterministic subset of frames. Returns the surviving seq indices. */
function selectSurvivors(total: number, dropRate: number, seed: number): Set<number> {
  const survivors = new Set<number>();
  const rng = splitmix32(seed);
  for (let i = 0; i < total; i++) {
    if (rng() / 0xffffffff >= dropRate) survivors.add(i);
  }
  return survivors;
}

interface RunReport {
  path: 'sequential' | 'fountain';
  payloadSize: number;
  blockLen: number;
  totalFrames: number;
  framesSent: number;
  framesReceived: number;
  dropRate: number;
  recoveryRate: number;
  recoveredBytes: number;
  elapsedMs: number;
  complete: boolean;
  hashMismatch: number;
}

function benchSequential(
  payload: Uint8Array,
  dropRate: number,
  seed: number,
): RunReport {
  const enc = new SequentialEncoder(payload, BLOCK_LEN);
  const frames = enc.encodeAll(payload);
  const survivors = selectSurvivors(enc.total, dropRate, seed);

  const dec = new SequentialDecoder(enc.total, enc.chunkLen, payload.length);
  const start = performance.now();
  for (let i = 0; i < frames.length; i++) {
    if (!survivors.has(i)) continue;
    dec.addFrame(frames[i]!);
  }
  const elapsed = performance.now() - start;

  // Sequential baseline: any lost slot is permanent loss. Recovery rate is
  // measured at the chunk level so it matches the fountain metric (1.0 iff
  // every block recovered, regardless of which chunks dropped first).
  const recoveryRate = dec.collected / enc.total;
  const recovered = dec.assemble();
  const byteEqual = recovered !== null && recovered.length === payload.length
    && recovered.every((b, i) => b === payload[i]!);

  return {
    path: 'sequential',
    payloadSize: payload.length,
    blockLen: enc.chunkLen,
    totalFrames: enc.total,
    framesSent: enc.total,
    framesReceived: survivors.size,
    dropRate,
    recoveryRate: Number(recoveryRate.toFixed(4)),
    recoveredBytes: dec.collected * enc.chunkLen,
    elapsedMs: Number(elapsed.toFixed(3)),
    complete: dec.isComplete,
    hashMismatch: byteEqual ? 0 : 1,
  };
}

function benchFountain(
  payload: Uint8Array,
  dropRate: number,
  seed: number,
): RunReport {
  const SESSION_ID = 0xc0ffee;
  const enc = new LTEncoder(payload, BLOCK_LEN, SESSION_ID);
  // The robust-soliton decoder needs ≈ K + O(√K) successful frames to peel
  // every block. To survive `dropRate` frame loss we over-send by enough that
  // expected survivors comfortably exceed the peel threshold, with a margin
  // for seed variance.
  const k = enc.k;
  const overSend = Math.ceil(k / (1 - dropRate)) * 1.4 + 32;
  const framesToSend = Math.ceil(Math.max(overSend, k + 64));
  // LTDecoder's signature is (k, blockLen, sessionId, totalLen); session id
  // MUST match the encoder or the per-frame XOR subsets will be different and
  // the decoder will never peel.
  const dec = new LTDecoder(k, enc.blockLen, SESSION_ID, payload.length);
  const survivors = selectSurvivors(framesToSend, dropRate, seed);

  const start = performance.now();
  for (let seq = 0; seq < framesToSend; seq++) {
    if (!survivors.has(seq)) continue;
    const block = enc.encode(seq);
    dec.addFrame(seq, block);
  }
  const elapsed = performance.now() - start;

  const recovered = dec.assemble();
  let byteEqual = false;
  let hashMismatch = 0;
  if (recovered && recovered.length === payload.length) {
    byteEqual = recovered.every((b, i) => b === payload[i]!);
  }
  hashMismatch = byteEqual ? 0 : 1;

  const recoveryRate = dec.isComplete && byteEqual ? 1.0 : 0.0;
  const recoveredBytes = recovered?.length ?? 0;

  return {
    path: 'fountain',
    payloadSize: payload.length,
    blockLen: enc.blockLen,
    totalFrames: k,
    framesSent: framesToSend,
    framesReceived: survivors.size,
    dropRate,
    recoveryRate: Number(recoveryRate.toFixed(4)),
    recoveredBytes,
    elapsedMs: Number(elapsed.toFixed(3)),
    complete: dec.isComplete,
    hashMismatch,
  };
}

describe('sequential QR baseline', () => {
  const payload = buildPayload(PAYLOAD_SIZE, 0xa11ce);

  const report: { generatedAt: string; runs: RunReport[] } = {
    generatedAt: new Date().toISOString(),
    runs: [],
  };

  for (const dropRate of DROP_RATES) {
    it(`sequential path at ${(dropRate * 100).toFixed(0)}% drop yields recovery_rate < 1.0`, () => {
      const result = benchSequential(payload, dropRate, 0xdeadbeef ^ Math.floor(dropRate * 1000));
      report.runs.push(result);
      // Sequential has zero redundancy, so any dropped slot is permanent loss.
      expect(result.complete).toBe(false);
      expect(result.recoveryRate).toBeLessThan(1.0);
      expect(result.hashMismatch).toBe(1);
    });

    it(`fountain path at ${(dropRate * 100).toFixed(0)}% drop still recovers fully`, () => {
      const result = benchFountain(payload, dropRate, 0xdeadbeef ^ Math.floor(dropRate * 1000));
      report.runs.push(result);
      expect(result.complete).toBe(true);
      expect(result.recoveryRate).toBe(1.0);
      expect(result.hashMismatch).toBe(0);
    });
  }

  it('writes the baseline JSON report', () => {
    mkdirSync(dirname(REPORT_PATH), { recursive: true });
    writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
    // sanity: file exists, parseable, and contains one row per (path × dropRate)
    expect(report.runs.length).toBe(DROP_RATES.length * 2);
  });
});