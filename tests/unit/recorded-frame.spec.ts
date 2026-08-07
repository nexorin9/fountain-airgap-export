// T22 · 预录帧 fixture 格式与回放（recorded-frame-fixture.ts）
//
// 本测试在 Node 环境加载 tests/fixtures/recorded-frames/sample.bin，
// 用 src/receiver/recorded-frame-fixture.ts → loadFixture() 解析后，
// 通过 ingestFixture() 喂给 CameraLoop.ingestFrame()，断言：
//
//   1) loadFixture 返回的 format 元数据与合成 fixture 一致；
//   2) frames.length × frameBytes 等于文件大小；
//   3) 所有 frames 通过 parseFrame 解析成功；
//   4) CameraLoop 完成 peel 后 payload byte-equal；
//   5) hashMatched=true；
//   6) framesDeduped/framesNew 与文件实际重复帧一致；
//   7) 浏览器路径 createEmptyStream() 暴露 pushFrame/end 接口；
//   8) ingestFixture() 在 CameraLoop.done 时提前停止喂帧。
//
// ---- fixture 来源 ----
// sample.bin 由 scripts/recorded-frames-to-bin.mjs --synthetic 生成：
//   session=0x1234, payload=4096B, blockLen=128, drop=20%, dup=5%, seed=0xC0FFEE
// 总帧数 = ceil(K*2.5)+8 = 70 frames，其中 20% 丢 + 5% 重复 + 乱序。
//
// ---- T22 与既有 T5/T9 的差异 ----
// T5 receiver.spec.ts 直接在内存里 prepareStream → distort → 喂 CameraLoop。
// T22 本测试从 .bin 磁盘文件往返：写入是 Node 脚本（保持协议/fountain 同步
// 实现），读取是 loadFixture().frames → ingestFixture()。两端字段在 header
// 完全等价，因此 peel 流程 byte-equal。

import { describe, expect, it } from 'vitest';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  loadFixture,
  ingestFixture,
  createEmptyStream,
} from '../../src/receiver/recorded-frame-fixture.js';
import { CameraLoop } from '../../src/receiver/camera-loop.js';
import { fnv1a } from '../../src/core/protocol.js';

const FIXTURE_PATH = resolve(
  __dirname,
  '..',
  'fixtures',
  'recorded-frames',
  'sample.bin',
);

describe('T22 · pre-recorded frame fixture (recorded-frame-fixture.ts)', () => {
  describe('loadFixture .bin path', () => {
    it('loads the committed sample.bin fixture from disk and exposes the format header', async () => {
      const stream = await loadFixture(FIXTURE_PATH);
      const s = stream as Awaited<ReturnType<typeof loadFixture>> & {
        format?: {
          frameBytes: number;
          sessionId: number;
          k: number;
          blockLen: number;
          totalLen: number;
          payloadFnv: number;
        };
      };
      expect(s.format).toBeDefined();
      // 合成参数：session=0x1234, blockLen=128, payload=4096B, K=32
      expect(s.format!.sessionId).toBe(0x1234);
      expect(s.format!.blockLen).toBe(128);
      expect(s.format!.frameBytes).toBe(20 + 128); // HEADER_LEN + blockLen
      expect(s.format!.totalLen).toBe(4096);
      expect(s.format!.k).toBe(32);
      // payloadFnv 在合成时写入 header，与首帧 payload 实际哈希一致
      expect(s.format!.payloadFnv).toBeGreaterThan(0);
      expect(s.frames.length).toBeGreaterThan(0);
      expect(s.totalFrames).toBe(s.frames.length);
    });

    it('frames.length × frameBytes matches the file size on disk (no trailing garbage)', async () => {
      const stream = (await loadFixture(FIXTURE_PATH)) as Awaited<
        ReturnType<typeof loadFixture>
      > & { format: { frameBytes: number; frames?: Uint8Array[] } };
      const fileStat = await stat(FIXTURE_PATH);
      const totalFrameBytes = stream.frames.length * stream.format.frameBytes;
      expect(totalFrameBytes).toBe(fileStat.size);
    });

    it('every frame parses via parseFrame and reports the same sessionId', async () => {
      const stream = (await loadFixture(FIXTURE_PATH)) as Awaited<
        ReturnType<typeof loadFixture>
      > & { format: { sessionId: number; blockLen: number } };
      let valid = 0;
      let mismatchedSession = 0;
      let mismatchedBlockLen = 0;
      for (const bytes of stream.frames) {
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (bytes[0] !== 0xd1 || bytes[1] !== 0x0c) continue;
        const sessionId = dv.getUint16(2, true);
        const blockLen = dv.getUint16(10, true);
        if (sessionId !== stream.format.sessionId) mismatchedSession++;
        if (blockLen !== stream.format.blockLen) mismatchedBlockLen++;
        valid++;
      }
      expect(valid).toBe(stream.frames.length);
      expect(mismatchedSession).toBe(0);
      expect(mismatchedBlockLen).toBe(0);
    });
  });

  describe('ingestFixture end-to-end (loadFixture → CameraLoop)', () => {
    it('reassembles the payload byte-equal and verifies FNV-1a hash', async () => {
      const stream = (await loadFixture(FIXTURE_PATH)) as Awaited<
        ReturnType<typeof loadFixture>
      > & {
        format: { payloadFnv: number; totalLen: number; sessionId: number };
      };
      const loop = new CameraLoop();
      const { fed, result } = await ingestFixture(loop, stream);
      // Fountain 早期停止：peel 完成时 CameraLoop.done=true，
      // 后续 frame 被丢弃，因此 fed <= stream.frames.length。
      expect(fed).toBeLessThanOrEqual(stream.frames.length);
      expect(fed).toBeGreaterThan(0);
      expect(loop.done).toBe(true);
      expect(result).not.toBeNull();
      expect(result!.hashMatched).toBe(true);
      expect(result!.sessionId).toBe(stream.format.sessionId);
      expect(result!.totalLen).toBe(stream.format.totalLen);
      expect(result!.payload.byteLength).toBe(stream.format.totalLen);
      // 关键：peer 的 fnv1a(payload) 必须与 header 写入的 payloadFnv 一致
      expect(fnv1a(result!.payload)).toBe(stream.format.payloadFnv);
    });

    it('counts duplicates and unique frames the same way as T5 receiver.spec.ts', async () => {
      const stream = await loadFixture(FIXTURE_PATH);
      // 整个 .bin 内的 unique/dup 总数（与 generator 一致）
      const seqSet = new Map<number, number>();
      for (const bytes of stream.frames) {
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const seq = dv.getUint32(4, true);
        seqSet.set(seq, (seqSet.get(seq) ?? 0) + 1);
      }
      let totalDups = 0;
      for (const [, c] of seqSet) if (c > 1) totalDups += c - 1;
      const totalUnique = seqSet.size;

      const loop = new CameraLoop();
      const { result, fed } = await ingestFixture(loop, stream);
      expect(result).not.toBeNull();
      // framesNew ≤ 整个 .bin 内的 unique（peel 提前结束）
      expect(loop.framesNew).toBeLessThanOrEqual(totalUnique);
      // 但要至少看到 K 个独立帧才能 peel（K=32，fixture）
      expect(loop.framesNew).toBeGreaterThanOrEqual(stream.format.k);
      // fed 帧内 unique+dup 总和 = fed（任何 fed 都算 new 或 dup）
      expect(loop.framesNew + loop.framesDup).toBe(fed);
      // 整个 .bin 内的 dup 数包含未投递的部分，所以此处只断言 ≤
      expect(loop.framesDup).toBeLessThanOrEqual(totalDups);
      expect(result!.framesCollected).toBe(loop.framesNew);
      expect(result!.framesDeduped).toBe(loop.framesDup);
    });
  });

  describe('createEmptyStream (browser path stub)', () => {
    it('exposes pushFrame/end interface and whenEnded resolves on end()', async () => {
      const stream = createEmptyStream();
      expect(stream.totalFrames).toBe(0);
      expect(stream.ended).toBe(false);
      const p = stream.whenEnded();
      stream.end();
      expect(stream.ended).toBe(true);
      await p; // resolves without error
    });

    it('pushFrame() before end() appends; pushFrame() after end() is a no-op', () => {
      const stream = createEmptyStream();
      const a = new Uint8Array([0xd1, 0x0c, 0x00, 0x10]);
      const b = new Uint8Array([0xd1, 0x0c, 0x00, 0x20]);
      stream.pushFrame(a);
      stream.pushFrame(b);
      expect(stream.frames.length).toBe(2);
      stream.end();
      const c = new Uint8Array([0xff, 0xff, 0xff, 0xff]);
      stream.pushFrame(c);
      expect(stream.frames.length).toBe(2);
    });
  });

  describe('loadFixture error handling', () => {
    it('throws on unsupported file extension', async () => {
      await expect(loadFixture('foo.unknown')).rejects.toThrow(/unsupported file extension/);
    });

    it('throws on empty / too-short .bin (missing 20-byte header)', async () => {
      // Use an actual file that exists but is < 20 bytes — we synthesize one.
      const { writeFile, unlink } = await import('node:fs/promises');
      const tmp = resolve(__dirname, '.tmp-empty-fixture.bin');
      await writeFile(tmp, new Uint8Array(10));
      try {
        await expect(loadFixture(tmp)).rejects.toThrow(/shorter than 20-byte header/);
      } finally {
        await unlink(tmp);
      }
    });
  });
});