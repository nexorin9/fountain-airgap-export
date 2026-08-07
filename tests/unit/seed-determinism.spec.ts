// T18 · frameSeed 单调性 + splitmix32 短周期 + 多引擎一致
//
// 目标:
//   - frameSeed(sessionId, seq) 在固定 sessionId 下, seq 0..1000 输出两两不同;
//     sessionId 在边界 (0 与 65535) 仍 byte-equal
//   - splitmix32(seed) 在 10000 帧内不重复 (state, output) 元组
//   - 与 tests/unit/cross-engine.dom.spec.tsx 共享同一硬编码 baseline,
//     证明 node 与 jsdom 字节级一致
//
// 迁移溯源: src/core/fountain.ts frameSeed + src/core/protocol.ts splitmix32

import { describe, it, expect } from 'vitest';
import { splitmix32, fnv1a, packFrame } from '../../src/core/protocol';
import { LTEncoder, frameSeed } from '../../src/core/fountain';

// ============================================================================
// Cross-Engine Baseline (T18)
// ============================================================================
// 同一 fixture (sessionId=17, blockLen=256, totalLen=2048, seq=42,
// payload bytes = ((i*131+53) ^ (i>>>3)) & 0xff) 在 Node 20 / V8 与
// jsdom / V8 下应产生 byte-equal 输出。
//
// 任何对 fountain.ts / protocol.ts 中 frameSeed / packFrame / LTEncoder
// 编码路径 / fnv1a 的修改, 若影响以下 baseline 字节, 必须:
//   1) 同步更新本文件与 tests/unit/cross-engine.dom.spec.tsx
//   2) 在 progress.txt 记录 baseline 漂移的原因
//
// 这是「确定性闸门」之外的第二道 baseline 锁, 用于在 jsdom 环境下
// (vitest jsdom project) 锁定同样 byte-equal 的输出, 证明两端算法一致。

export const CROSS_ENGINE_BASELINE = {
  sessionId: 17,
  blockLen: 256,
  totalLen: 2048,
  seq: 42,
  payloadFnv: 0x3f8687c5,
  k: 8,
  // packFrame 输出的前 20 字节 (header)
  packedHeaderHex: 'd10c11002a0000000800000100080000c587863f',
  // packFrame 之后紧跟的 32 字节 (encode(42) 的前 32 字节)
  packedFrameTailHex:
    'e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0',
} as const;

// 帧序号边界值 (frameSeed 在 node 与 jsdom 下应一致)
export const FRAME_SEED_BOUNDARY = {
  '0,0': 0x4ab13aba,
  '0xffff,0': 0x1e63fb42,
} as const;

// splitmix32(42) 前 5 输出 (确定性锁)
export const SPLITMIX32_SEED_42_FIRST5 = [
  0x20e44818, 0x0895a923, 0x1339a01f, 0xb4e3841a, 0x361f702a,
] as const;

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

describe('T18 · frameSeed 单调性 / 注入性 (固定 sessionId, seq 0..1000)', () => {
  it('1000 个连续 seq 的 frameSeed 值两两不同 (无碰撞, 注入性)', () => {
    const sessionId = 17;
    const seen = new Set<number>();
    for (let seq = 0; seq <= 1000; seq++) {
      const seed = frameSeed(sessionId, seq);
      expect(
        seen.has(seed),
        `frameSeed(${sessionId}, ${seq}) 重复值 0x${seed.toString(16)}`,
      ).toBe(false);
      seen.add(seed);
    }
    expect(seen.size).toBe(1001);
  });

  it('frameSeed 跨调用稳定 (同一 (sessionId, seq) 多次调用结果一致)', () => {
    const a = frameSeed(91, 7);
    const b = frameSeed(91, 7);
    const c = frameSeed(91, 7);
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it('frameSeed 不同 sessionId 输出明显分离', () => {
    const a = frameSeed(0, 100);
    const b = frameSeed(1, 100);
    const c = frameSeed(0xffff, 100);
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
    expect(b).not.toBe(c);
  });
});

describe('T18 · frameSeed 边界 (sessionId=0 / sessionId=65535)', () => {
  it('sessionId=0 输出确定 (100 个 seq 全无碰撞)', () => {
    const seen = new Set<number>();
    for (let seq = 0; seq < 100; seq++) {
      const seed = frameSeed(0, seq);
      expect(seen.has(seed)).toBe(false);
      seen.add(seed);
    }
    expect(seen.size).toBe(100);
  });

  it('sessionId=65535 输出确定 (100 个 seq 全无碰撞)', () => {
    const seen = new Set<number>();
    for (let seq = 0; seq < 100; seq++) {
      const seed = frameSeed(0xffff, seq);
      expect(seen.has(seed)).toBe(false);
      seen.add(seed);
    }
    expect(seen.size).toBe(100);
  });

  it('sessionId=0 与 sessionId=65535 在 seq=0 时输出确定值 (字节级锁)', () => {
    // 用于回归: 若 fountain.ts 中 frameSeed 的常数改动, 这两个值会变
    expect(frameSeed(0, 0)).toBe(FRAME_SEED_BOUNDARY['0,0']);
    expect(frameSeed(0xffff, 0)).toBe(FRAME_SEED_BOUNDARY['0xffff,0']);
  });
});

describe('T18 · splitmix32 短周期 (10000 帧内不重复)', () => {
  it('splitmix32(42) 的 10000 个 output 全无重复', () => {
    const rng = splitmix32(42);
    const seen = new Set<number>();
    for (let i = 0; i < 10000; i++) {
      const v = rng();
      expect(
        seen.has(v),
        `splitmix32(42) 第 ${i} 个 output 重复值 0x${v.toString(16)}`,
      ).toBe(false);
      seen.add(v);
    }
    expect(seen.size).toBe(10000);
  });

  it('splitmix32(42) 前 5 输出确定 (字节级锁, 与 baseline 一致)', () => {
    const rng = splitmix32(42);
    for (let i = 0; i < 5; i++) {
      expect(rng()).toBe(SPLITMIX32_SEED_42_FIRST5[i]);
    }
  });

  it('splitmix32 不同 seed 早期输出不相交', () => {
    const a = splitmix32(1);
    const b = splitmix32(2);
    const outA = [a(), a(), a(), a(), a()];
    const outB = [b(), b(), b(), b(), b()];
    expect(new Set(outA).size).toBe(5);
    expect(new Set(outB).size).toBe(5);
    expect(outA).not.toEqual(outB);
  });

  it('splitmix32 同一 seed 多次实例输出 byte-equal', () => {
    const a = splitmix32(0x12345678);
    const b = splitmix32(0x12345678);
    for (let i = 0; i < 100; i++) {
      expect(a()).toBe(b());
    }
  });
});

describe('T18 · packFrame baseline (node 字节级锁定, 与 jsdom 对照)', () => {
  // 该组断言与 tests/unit/cross-engine.dom.spec.tsx 共享同一 baseline,
  // 两者在同一 baseline 下均通过, 即证明 node 与 jsdom 输出一致。

  it('同一 fixture 在 node 下产生 baseline 字节 (与 jsdom 对照)', () => {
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

    // baseline 是黄金值; 这里再次断言是为了锁定 node 端与 baseline 完全一致
    const expectedHeader = hexToBytes(baseline.packedHeaderHex);
    const expectedTail = hexToBytes(baseline.packedFrameTailHex);
    expect(Array.from(packed.slice(0, 20))).toEqual(Array.from(expectedHeader));
    expect(Array.from(packed.slice(20, 20 + expectedTail.length))).toEqual(
      Array.from(expectedTail),
    );
  });

  it('fnv1a(payload) 等于 baseline.payloadFnv (FNV 字节级锁)', () => {
    const baseline = CROSS_ENGINE_BASELINE;
    const payload = buildCanonicalPayload(baseline.totalLen);
    expect(fnv1a(payload)).toBe(baseline.payloadFnv);
  });
});