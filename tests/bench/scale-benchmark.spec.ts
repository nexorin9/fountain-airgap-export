// Scale benchmark — exercises the fountain + sequential QR paths at the three
// real payload sizes the product ships in public/samples/: 512 KiB, 1 MiB,
// 2 MiB. Each (size × path) cell is repeated 5 times with different seeds so
// the table the aggregate bench (T25) reads isn't an artifact of a single
// RNG draw.
//
// Why 25% drop: the product's intended deployment is a phone camera reading
// a screen across a room under fluorescent flicker, where the realistic loss
// rate is 15–30%. 25% sits in the middle of that band — high enough to
// expose the sequential baseline's permanent loss, low enough that the
// fountain path still peels within a reasonable number of frames.
//
// Output: tests/bench/reports/scale-YYYY-MM-DD.json (one row per cell).
// The aggregate bench (T25) consumes this file and produces the index.md
// table for the README.
//
// Assertions:
//   - fountain: recovery_rate = 1.0 AND hash_mismatch = 0 for every cell.
//   - sequential: recovery_rate < 1.0 for every cell (any dropped slot is
//     permanent loss).

import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { LTEncoder, LTDecoder } from '../../src/core/fountain.ts';
import { SequentialEncoder, SequentialDecoder } from '../../src/bench/sequential-qr.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));

const REPEAT_COUNT = 5;
const DROP_RATE = 0.25;
const SIZES: Array<{ bytes: number; label: string }> = [
  { bytes: 512 * 1024, label: '512KiB' },
  { bytes: 1 * 1024 * 1024, label: '1MiB' },
  { bytes: 2 * 1024 * 1024, label: '2MiB' },
];
const BLOCK_LEN = 1024;
const SESSION_ID = 0xc0ffee;
const SEED_BASE = 0xa11ce;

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

/** Deterministically build a payload of the given size. */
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
  sizeLabel: string;
  payloadSize: number;
  blockLen: number;
  totalFrames: number;
  framesSent: number;
  framesReceived: number;
  dropRate: number;
  seed: number;
  recoveryRate: number;
  recoveredBytes: number;
  elapsedMs: number;
  throughputKbps: number;
  complete: boolean;
  hashMismatch: number;
}

function benchSequential(
  payload: Uint8Array,
  dropRate: number,
  seed: number,
  sizeLabel: string,
  payloadSeed: number,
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

  const recoveryRate = dec.collected / enc.total;
  const recovered = dec.assemble();
  const byteEqual = recovered !== null && recovered.length === payload.length
    && recovered.every((b, i) => b === payload[i]!);

  const elapsedMs = Number(elapsed.toFixed(3));
  const throughputKbps = elapsedMs > 0
    ? Number(((payload.length * 8) / (elapsedMs / 1000) / 1000).toFixed(3))
    : 0;

  return {
    path: 'sequential',
    sizeLabel,
    payloadSize: payload.length,
    blockLen: enc.chunkLen,
    totalFrames: enc.total,
    framesSent: enc.total,
    framesReceived: survivors.size,
    dropRate,
    seed: payloadSeed,
    recoveryRate: Number(recoveryRate.toFixed(4)),
    recoveredBytes: dec.collected * enc.chunkLen,
    elapsedMs,
    throughputKbps,
    complete: dec.isComplete,
    hashMismatch: byteEqual ? 0 : 1,
  };
}

function benchFountain(
  payload: Uint8Array,
  dropRate: number,
  seed: number,
  sizeLabel: string,
  payloadSeed: number,
): RunReport {
  const enc = new LTEncoder(payload, BLOCK_LEN, SESSION_ID);
  // The robust-soliton decoder needs ≈ K + O(√K) successful frames to peel
  // every block. To survive `dropRate` frame loss we over-send by enough that
  // expected survivors comfortably exceed the peel threshold, with a margin
  // for seed variance.
  const k = enc.k;
  const overSend = Math.ceil(k / (1 - dropRate)) * 1.4 + 32;
  const framesToSend = Math.ceil(Math.max(overSend, k + 64));
  const dec = new LTDecoder(k, enc.blockLen, SESSION_ID, payload.length);
  const survivors = selectSurvivors(framesToSend, dropRate, seed);

  const start = performance.now();
  for (let seq = 0; seq < framesToSend; seq++) {
    if (!survivors.has(seq)) continue;
    const block = enc.encode(seq);
    dec.addFrame(seq, block);
  }
  // Drain pending degree-1 frames so the decoder peeks fully before we measure.
  // (addFrame is already synchronous; the cascade resolves inside it.)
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
  const elapsedMs = Number(elapsed.toFixed(3));
  const throughputKbps = elapsedMs > 0
    ? Number(((payload.length * 8) / (elapsedMs / 1000) / 1000).toFixed(3))
    : 0;

  return {
    path: 'fountain',
    sizeLabel,
    payloadSize: payload.length,
    blockLen: enc.blockLen,
    totalFrames: k,
    framesSent: framesToSend,
    framesReceived: survivors.size,
    dropRate,
    seed: payloadSeed,
    recoveryRate: Number(recoveryRate.toFixed(4)),
    recoveredBytes,
    elapsedMs,
    throughputKbps,
    complete: dec.isComplete,
    hashMismatch,
  };
}

function isoDate(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

describe('scale benchmark (512KiB / 1MiB / 2MiB)', () => {
  const generatedAt = new Date().toISOString();
  const report: { generatedAt: string; config: object; runs: RunReport[] } = {
    generatedAt,
    config: {
      sizes: SIZES.map((s) => s.label),
      repeatCount: REPEAT_COUNT,
      dropRate: DROP_RATE,
      blockLen: BLOCK_LEN,
      sessionId: SESSION_ID,
    },
    runs: [],
  };

  for (const size of SIZES) {
    // One payload per size (deterministic) — 5 repeats vary the drop RNG only.
    const payloadSeed = SEED_BASE + size.bytes;
    const payload = buildPayload(size.bytes, payloadSeed);
    const label = size.label;

    for (let seedIdx = 0; seedIdx < REPEAT_COUNT; seedIdx++) {
      const dropSeed = (SEED_BASE ^ 0xdeadbeef) + size.bytes + seedIdx * 11;

      it(`sequential ${label} seed=${seedIdx} at ${(DROP_RATE * 100).toFixed(0)}% drop leaves recovery_rate < 1.0`, () => {
        const result = benchSequential(payload, DROP_RATE, dropSeed, label, payloadSeed);
        report.runs.push(result);
        expect(result.complete).toBe(false);
        expect(result.recoveryRate).toBeLessThan(1.0);
        expect(result.hashMismatch).toBe(1);
      });

      it(`fountain ${label} seed=${seedIdx} at ${(DROP_RATE * 100).toFixed(0)}% drop recovers fully`, () => {
        const result = benchFountain(payload, DROP_RATE, dropSeed, label, payloadSeed);
        report.runs.push(result);
        expect(result.complete).toBe(true);
        expect(result.recoveryRate).toBe(1.0);
        expect(result.hashMismatch).toBe(0);
      });
    }
  }

  it('writes the scale benchmark JSON report', () => {
    const reportPath = resolve(__dirname, `reports/scale-${isoDate(new Date())}.json`);
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    // Sanity: 3 sizes × 2 paths × 5 repeats = 30 rows.
    expect(report.runs.length).toBe(SIZES.length * 2 * REPEAT_COUNT);
    // Every fountain row is complete; every sequential row is incomplete.
    const fountainRows = report.runs.filter((r) => r.path === 'fountain');
    const sequentialRows = report.runs.filter((r) => r.path === 'sequential');
    expect(fountainRows.length).toBe(SIZES.length * REPEAT_COUNT);
    expect(sequentialRows.length).toBe(SIZES.length * REPEAT_COUNT);
    for (const row of fountainRows) {
      expect(row.recoveryRate).toBe(1.0);
      expect(row.hashMismatch).toBe(0);
    }
    for (const row of sequentialRows) {
      expect(row.recoveryRate).toBeLessThan(1.0);
    }
  });
});
