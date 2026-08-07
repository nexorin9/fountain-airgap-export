// T18 · 多引擎一致 (jsdom 端)
//
// 与 tests/unit/seed-determinism.spec.ts (node 端) 共享同一 baseline:
//   - src/core/protocol.ts {packFrame, fnv1a, splitmix32}
//   - src/core/fountain.ts {LTEncoder, frameSeed}
//
// 证明: 同一 fixture 在 node 与 jsdom 下产出的字节完全一致。
// 该文件由 vitest jsdom project 自动拣出 (tests/unit/**/*.dom.spec.{ts,tsx})。

// @vitest-environment jsdom

import { describe, it, expect } from 'vitest';
import { splitmix32, fnv1a, packFrame } from '../../src/core/protocol';
import { LTEncoder, frameSeed } from '../../src/core/fountain';
import {
  CROSS_ENGINE_BASELINE,
  FRAME_SEED_BOUNDARY,
  SPLITMIX32_SEED_42_FIRST5,
} from './seed-determinism.spec';

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function buildCanonicalPayload(totalLen: number): Uint8Array {
  const out = new Uint8Array(totalLen);
  for (let i = 0; i < totalLen; i++) {
    out[i] = ((i * 131 + 53) ^ (i >>> 3)) & 0xff;
  }
  return out;
}

describe('T18 · cross-engine consistency (jsdom 端)', () => {
  it('packFrame + LTEncoder 在 jsdom 下与 node baseline byte-equal', () => {
    const baseline = CROSS_ENGINE_BASELINE;
    const payload = buildCanonicalPayload(baseline.totalLen);

    const enc = new LTEncoder(payload, baseline.blockLen, baseline.sessionId);
    const header = {
      sessionId: baseline.sessionId,
      seq: baseline.seq,
      k: enc.k,
      blockLen: baseline.blockLen,
      totalLen: baseline.totalLen,
      payloadFnv: fnv1a(payload),
    };
    const frame = enc.encode(baseline.seq);
    const packed = packFrame(header, frame);

    const expectedHeader = hexToBytes(baseline.packedHeaderHex);
    const expectedTail = hexToBytes(baseline.packedFrameTailHex);
    expect(Array.from(packed.slice(0, 20))).toEqual(Array.from(expectedHeader));
    expect(Array.from(packed.slice(20, 20 + expectedTail.length))).toEqual(
      Array.from(expectedTail),
    );
  });

  it('fnv1a(payload) 在 jsdom 下等于 baseline.payloadFnv', () => {
    const payload = buildCanonicalPayload(CROSS_ENGINE_BASELINE.totalLen);
    expect(fnv1a(payload)).toBe(CROSS_ENGINE_BASELINE.payloadFnv);
  });

  it('frameSeed 边界值在 jsdom 下与 node 一致', () => {
    expect(frameSeed(0, 0)).toBe(FRAME_SEED_BOUNDARY['0,0']);
    expect(frameSeed(0xffff, 0)).toBe(FRAME_SEED_BOUNDARY['0xffff,0']);
  });

  it('splitmix32(42) 前 5 输出在 jsdom 下与 node 一致', () => {
    const rng = splitmix32(42);
    for (let i = 0; i < 5; i++) {
      expect(rng()).toBe(SPLITMIX32_SEED_42_FIRST5[i]);
    }
  });

  it('10000 个 splitmix32 output 在 jsdom 下无重复 (短周期)', () => {
    const rng = splitmix32(0x9e3779b9);
    const seen = new Set<number>();
    for (let i = 0; i < 10000; i++) {
      const v = rng();
      expect(seen.has(v)).toBe(false);
      seen.add(v);
    }
    expect(seen.size).toBe(10000);
  });

  it('frameSeed(sid=17, seq=0..1000) 在 jsdom 下无碰撞', () => {
    const sessionId = 17;
    const seen = new Set<number>();
    for (let seq = 0; seq <= 1000; seq++) {
      const seed = frameSeed(sessionId, seq);
      expect(seen.has(seed)).toBe(false);
      seen.add(seed);
    }
    expect(seen.size).toBe(1001);
  });
});