// 预录帧 fixture：把 .webm / .mp4 / .bin 三类录制文件统一映射成
// CameraLoop.ingestFrame() 的逐帧字节流，触发 onFrame 回调。
//
// 设计动机：
//   - 摄像头路径在隔离网/禁 USB / 飞检专用机不可用时，需要预录帧 fallback。
//   - 预录帧可以是已经"解码完成"的纯二进制（每帧 HEADER_LEN + blockLen
//     字节串联），也可以是浏览器可解码的视频文件（.webm / .mp4）。
//   - Node 测试路径只需要 .bin fixture；.webm/.mp4 走浏览器侧的视频抽帧
//     路径，不在本模块实现，只保留对外契约。
//
// ---- 预录帧格式（fixture 约定 · T22） ----
// 1) .bin  : Uint8Array 串联，每段恰好 HEADER_LEN(20) + blockLen 字节；
//            首个帧的 header 决定 blockLen，后续所有帧按此 blockLen 切片。
// 2) .webm : 浏览器侧的 MediaStream → HTMLVideoElement → Canvas →
//            requestVideoFrameCallback → zxing-wasm 解码 → ingestFrame。
//            本模块在 Node 端只能返回 RecordedFrameStream 占位。
// 3) .mp4  : 同 .webm，但浏览器兼容性更广。
//
// ---- 迁移/同源溯源（adapt · T22） ----
// - 形态借鉴 github_ref/decimen-optical-transfer/receive/main.ts 的
//   "pre-recorded frame fallback" 注释，但实现采用本仓库的
//   protocol.ts/fountain.ts + frame-validator.ts 已有原语，不直接搬运
//   脚本（源仓脚本依赖 DOM + getUserMedia）。
// - 与 src/receiver/recorded-frame-import.ts（T38 扩展点）保持边界：
//   本模块只负责"从文件路径加载 → 逐帧吐出 frame bytes"，
//   T38 负责"浏览器侧 File → MediaStream-like 喂给 CameraLoop"。

import { readFile } from 'node:fs/promises';
import { HEADER_LEN, parseFrame } from '../core/protocol.js';
import type { CameraLoop, TransferResult } from './camera-loop.js';

/** 一帧的字节长度 = HEADER_LEN(20) + blockLen(从首帧 header 推断)。 */
export interface RecordedFrameFormat {
  /** 每帧固定字节数：HEADER_LEN + blockLen。 */
  frameBytes: number;
  /** 第一帧 header 中的 sessionId；用作完整性 / 同源校验。 */
  sessionId: number;
  /** 第一帧 header 中的 k（源块数）。 */
  k: number;
  /** 第一帧 header 中的 blockLen。 */
  blockLen: number;
  /** 第一帧 header 中的 totalLen（payload 字节数）。 */
  totalLen: number;
  /** 第一帧 header 中的 payloadFnv。 */
  payloadFnv: number;
}

/** loadFixture 的解析结果。 */
export interface RecordedFrameFixture {
  /** 解析出的格式元数据（首帧 header）。 */
  format: RecordedFrameFormat;
  /** 全部帧字节，按顺序。 */
  frames: Uint8Array[];
  /** 总字节数（= frames.length * frameBytes）。 */
  totalBytes: number;
}

/**
 * 抽象的预录帧流：统一暴露给 CameraLoop 的统一消费接口。
 * `.bin` fixture 直接产出已解码 frame bytes；
 * `.webm`/`.mp4` 在浏览器侧由 HTMLVideoElement + Canvas 抽帧后调用
 * `pushFrame(bytes)`，node 端此接口的 `frames` 始终为空。
 */
export interface RecordedFrameStream {
  /** 总帧数（已知时）。对 .webm/.mp4 浏览器侧可能为 Infinity。 */
  totalFrames: number;
  /** 全部帧字节（.bin 路径已就绪；.webm/.mp4 浏览器侧按需追加）。 */
  frames: Uint8Array[];
  /** 注入一帧（浏览器路径：zxing-wasm 解码完成后调用）。 */
  pushFrame(bytes: Uint8Array): void;
  /** 标记流结束（浏览器路径：video ended 时调用）。 */
  end(): void;
  /** 是否已结束。 */
  readonly ended: boolean;
  /** 已结束的 Promise（end() 时 resolve）。 */
  whenEnded(): Promise<void>;
}

/** loadFixture 的扩展选项。 */
export interface LoadFixtureOptions {
  /** 是否把最后一帧不完整则丢弃。默认 true（与 .bin 切片策略一致）。 */
  trimTrailingBytes?: boolean;
}

/**
 * 加载 .bin 预录帧 fixture（每帧恰好 HEADER_LEN + blockLen 字节）。
 * 路径支持 .webm / .mp4 字符串但返回浏览器占位流（node 端 frames=[]）。
 */
export async function loadFixture(
  path: string,
  options: LoadFixtureOptions = {},
): Promise<RecordedFrameStream> {
  const lower = path.toLowerCase();
  if (lower.endsWith('.webm') || lower.endsWith('.mp4') || lower.endsWith('.mkv')) {
    // 浏览器路径占位：node 端无法解码视频，frames 保持空，
    // RecordedFrameStream 仍暴露完整接口供 ReceiverPage 桥接。
    return createEmptyStream();
  }
  if (lower.endsWith('.bin')) {
    return await loadBinaryFixture(path, options);
  }
  throw new Error(
    `recorded-frame-fixture: unsupported file extension for ${path} (expected .bin / .webm / .mp4)`,
  );
}

/** 浏览器路径：构造一个空流，等待 pushFrame() / end()。 */
export function createEmptyStream(): RecordedFrameStream {
  let resolveEnded: (() => void) | null = null;
  let endedFlag = false;
  const endedPromise = new Promise<void>((resolve) => {
    resolveEnded = resolve;
  });
  const frames: Uint8Array[] = [];
  return {
    totalFrames: 0,
    frames,
    pushFrame(bytes: Uint8Array) {
      if (endedFlag) return;
      frames.push(bytes);
    },
    end() {
      if (endedFlag) return;
      endedFlag = true;
      if (resolveEnded) resolveEnded();
    },
    get ended() {
      return endedFlag;
    },
    whenEnded() {
      return endedPromise;
    },
  };
}

async function loadBinaryFixture(
  path: string,
  options: LoadFixtureOptions,
): Promise<RecordedFrameStream & { format: RecordedFrameFormat }> {
  const buf = await readFile(path);
  const bytes = new Uint8Array(buf);
  if (bytes.length < HEADER_LEN) {
    throw new Error(
      `recorded-frame-fixture: ${path} shorter than ${HEADER_LEN}-byte header (${bytes.length} bytes)`,
    );
  }
  const first = parseFrame(bytes.subarray(0, HEADER_LEN + Math.min(bytes.length - HEADER_LEN, 0xffff)));
  // 先尝试把首帧完整解析（若 bytes.length >= HEADER_LEN + firstHeader.blockLen）
  let blockLen = 0;
  let sessionId = 0;
  let k = 0;
  let totalLen = 0;
  let payloadFnv = 0;
  if (first && bytes.length >= HEADER_LEN + first.header.blockLen) {
    blockLen = first.header.blockLen;
    sessionId = first.header.sessionId;
    k = first.header.k;
    totalLen = first.header.totalLen;
    payloadFnv = first.header.payloadFnv;
  } else {
    // 回退：从首帧 HEADER_LEN(20) 字节手工读 blockLen 等关键字段
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes[0] !== 0xd1 || bytes[1] !== 0x0c) {
      throw new Error(
        `recorded-frame-fixture: ${path} missing 0xd1 0x0c magic (got 0x${bytes[0]?.toString(16)} 0x${bytes[1]?.toString(16)})`,
      );
    }
    sessionId = dv.getUint16(2, true);
    k = dv.getUint16(8, true);
    blockLen = dv.getUint16(10, true);
    totalLen = dv.getUint32(12, true);
    payloadFnv = dv.getUint32(16, true);
  }
  if (blockLen === 0) {
    throw new Error(`recorded-frame-fixture: ${path} declares blockLen=0`);
  }
  const frameBytes = HEADER_LEN + blockLen;
  const trim = options.trimTrailingBytes ?? true;
  const usable = trim ? Math.floor(bytes.length / frameBytes) * frameBytes : bytes.length;
  const frames: Uint8Array[] = [];
  for (let off = 0; off < usable; off += frameBytes) {
    frames.push(bytes.subarray(off, off + frameBytes));
  }
  const format: RecordedFrameFormat = {
    frameBytes,
    sessionId,
    k,
    blockLen,
    totalLen,
    payloadFnv,
  };
  // 二次校验：后续帧 header 与首帧一致（blockLen / sessionId）
  for (let i = 1; i < frames.length; i++) {
    const p = parseFrame(frames[i]!);
    if (!p || p.header.blockLen !== blockLen || p.header.sessionId !== sessionId) {
      throw new Error(
        `recorded-frame-fixture: ${path} frame[${i}] mismatched header (blockLen=${p?.header.blockLen ?? '?'} sessionId=${p?.header.sessionId ?? '?'})`,
      );
    }
  }

  let resolveEnded: (() => void) | null = null;
  let endedFlag = true; // .bin 路径一次性加载，立即结束
  const endedPromise = new Promise<void>((resolve) => {
    resolveEnded = resolve;
    resolve();
  });

  const stream: RecordedFrameStream & { format: RecordedFrameFormat } = {
    totalFrames: frames.length,
    frames,
    format,
    pushFrame(_bytes: Uint8Array) {
      // .bin 路径忽略 pushFrame（只读 fixture）
    },
    end() {
      if (endedFlag) return;
      endedFlag = true;
      if (resolveEnded) resolveEnded();
    },
    get ended() {
      return endedFlag;
    },
    whenEnded() {
      return endedPromise;
    },
  };
  return stream;
}

/**
 * 把 RecordedFrameStream 喂给 CameraLoop 的便捷函数。
 * 与 src/receiver/recorded-frame-import.ts 的 injectRawFrames 共享
 * ingestFrame 路径；本函数封装 fixture → CameraLoop 的整条链。
 *
 * 返回结果：CameraLoop 是否完成 + 完成时的 TransferResult。
 */
export async function ingestFixture(
  loop: CameraLoop,
  stream: RecordedFrameStream,
): Promise<{
  fed: number;
  result: TransferResult | null;
}> {
  let fed = 0;
  let result: TransferResult | null = null;
  for (const bytes of stream.frames) {
    if (loop.done) break;
    const r = loop.ingestFrame(bytes);
    fed++;
    if (r) result = r;
  }
  // 等流自然结束（浏览器路径）
  if (!stream.ended) await stream.whenEnded();
  return { fed, result };
}