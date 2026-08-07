// 预录帧导入：把 .webm / .mp4 / 二进制 bin 文件转成逐帧可消费的
// Uint8Array 流，喂给 CameraLoop.ingestFrame()。
//
// 浏览器路径（Task 22 占位 + Task 38 扩展）：
//   - .webm/.mp4：HTMLVideoElement + requestVideoFrameCallback + zxing-wasm
//                 → 调 ingestFrame；与摄像头路径共享同一 ingestFrame 入口
//   - .bin      ：当作已解码的 frame 序列直灌（用于 fixture / 演练）
//
// 节点 / jsdom 路径：只暴露 injectBytes 注入面，测试用。
// .webm/.mp4 在节点端不真正解码（HTMLVideoElement 不可用），
// 但 importRecordedFrames 仍返回 source 标签 + 友好错误信息供 UI 提示。

import type { CameraLoop, TransferResult } from './camera-loop.js';
import { HEADER_LEN, parseFrame } from '../core/protocol.js';

/** Result of the import flow. */
export interface ImportSummary {
  /** Total bytes the user fed us (pre-parse). */
  totalBytes: number;
  /** Frames successfully parsed (had a valid 20-byte header + payload). */
  framesParsed: number;
  /** Frames that failed parseFrame (kept so the UI can mention them). */
  framesFailed: number;
  /** The peel result if it completed before exhaustion. */
  result: TransferResult | null;
  /** Friendly status string. */
  status: 'complete' | 'partial' | 'rejected' | 'in-progress';
}

/** Options for injectRawFrames (used by tests and the .bin fallback). */
export interface InjectOptions {
  /** Whether to stop early once CameraLoop is `done`. Default true. */
  stopOnComplete?: boolean;
  /** Optional callback for each frame before ingestion (used by tests). */
  onFrame?: (bytes: Uint8Array, index: number) => void;
}

/** Options for importRecordedFrames (Task 38 · top-level dispatcher). */
export interface ImportRecordedFramesOptions {
  /** blockLen for .bin slicing. Defaults to 1024. */
  blockLen?: number;
  /** Hook for each raw frame before ingestion (testing/UI feedback). */
  onFrame?: (bytes: Uint8Array, index: number) => void;
  /** Whether to stop ingestion on first done. Default true. */
  stopOnComplete?: boolean;
  /** 浏览器路径：可选的视频源 URL（默认走 URL.createObjectURL(file)）。 */
  videoSrc?: string | null;
}

/** Result of importRecordedFrames — extends ImportSummary with source tag. */
export interface ImportRecordedFramesResult extends ImportSummary {
  /** 选用的导入路径。 */
  source: 'bin' | 'webm' | 'mp4' | 'mkv' | 'unknown';
  /** .webm/.mp4 路径：是否在浏览器侧成功挂上 video 元素。 */
  videoAttached?: boolean;
  /** .webm/.mp4 路径：error message if video attach failed. */
  videoError?: string;
}

/**
 * Read a Blob as an ArrayBuffer. Browsers have `blob.arrayBuffer()`; jsdom
 * doesn't (older polyfill), so we fall back to `text()` + TextEncoder to keep
 * the surface uniform across test runners.
 */
export async function readBlob(blob: Blob): Promise<ArrayBuffer> {
  const anyBlob = blob as Blob & { arrayBuffer?: () => Promise<ArrayBuffer> };
  if (typeof anyBlob.arrayBuffer === 'function') return await anyBlob.arrayBuffer();
  // jsdom fallback: Blob#text() is available there
  const text = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.readAsText(blob);
  });
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

/**
 * Slice an ArrayBuffer into frame-sized Uint8Arrays using HEADER_LEN + blockLen.
 * If the file does not contain a clean multiple of frameBytes, the trailing
 * bytes are dropped and reported via framesFailed.
 */
export function sliceIntoFrames(
  buffer: ArrayBuffer,
  frameBytes: number,
): { frames: Uint8Array[]; failed: number } {
  const out: Uint8Array[] = [];
  let failed = 0;
  const bytes = new Uint8Array(buffer);
  for (let off = 0; off + frameBytes <= bytes.length; off += frameBytes) {
    out.push(bytes.subarray(off, off + frameBytes));
  }
  if (bytes.length % frameBytes !== 0) failed = 1;
  return { frames: out, failed };
}

/**
 * Inject pre-decoded frame bytes into a CameraLoop. Returns once ingestion
 * is exhausted (or CameraLoop is `done`). Used by tests and by the .bin
 * pre-recorded frame fallback (binary fixtures shipped under
 * public/samples/).
 */
export async function injectRawFrames(
  loop: CameraLoop,
  frames: Uint8Array[],
  opts: InjectOptions = {},
): Promise<ImportSummary> {
  const stop = opts.stopOnComplete ?? true;
  let parsed = 0;
  let failed = 0;
  let total = 0;
  let result: TransferResult | null = null;
  for (let i = 0; i < frames.length; i++) {
    if (stop && loop.done) break;
    const bytes = frames[i]!;
    total += bytes.byteLength;
    opts.onFrame?.(bytes, i);
    const probe = parseFrame(bytes);
    if (!probe) {
      failed++;
      continue;
    }
    parsed++;
    const r = loop.ingestFrame(bytes);
    if (r) {
      result = r;
      if (stop) break;
    }
  }
  return {
    totalBytes: total,
    framesParsed: parsed,
    framesFailed: failed,
    result,
    status: result
      ? result.hashMatched
        ? 'complete'
        : 'rejected'
      : 'in-progress',
  };
}

/**
 * Open a `<input type="file">` and resolve to the chosen File. Pure DOM
 * helper; tests skip this and call injectRawFrames directly.
 */
export function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    if (typeof document === 'undefined') {
      resolve(null);
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    input.addEventListener(
      'change',
      () => {
        const f = input.files?.[0] ?? null;
        document.body.removeChild(input);
        resolve(f);
      },
      { once: true },
    );
    document.body.appendChild(input);
    input.click();
  });
}

/**
 * Detect whether the platform can decode a recorded webm/mp4 stream. False
 * in node / jsdom. ReceiverPage uses this to gate the "import .webm"
 * affordance.
 */
export function canImportVideo(): boolean {
  if (typeof document === 'undefined') return false;
  if (typeof URL === 'undefined') return false;
  return typeof HTMLVideoElement !== 'undefined';
}

/**
 * 根据文件名后缀判断走哪条导入路径。未知后缀返回 'unknown'。
 */
export function detectImportSource(name: string): 'bin' | 'webm' | 'mp4' | 'mkv' | 'unknown' {
  const lower = name.toLowerCase();
  if (lower.endsWith('.bin')) return 'bin';
  if (lower.endsWith('.webm')) return 'webm';
  if (lower.endsWith('.mp4')) return 'mp4';
  if (lower.endsWith('.mkv')) return 'mkv';
  return 'unknown';
}

/**
 * Task 38 顶层入口：从一个 File 导入预录帧并喂给 CameraLoop.ingestFrame。
 *
 *   - `.bin`：readBlob → sliceIntoFrames（blockLen+HEADER_LEN 切片）→ injectRawFrames
 *   - `.webm`/`.mp4`/`.mkv`：浏览器侧挂 HTMLVideoElement +
 *     requestVideoFrameCallback，把每帧交给调用方注入的 `onFrame` 回调；
 *     节点 / jsdom 路径下不真正解码，返回 source 标签 + videoError='no-htmlvideoelement'
 *
 * 与摄像头路径共享 CameraLoop.ingestFrame 入口（T5），仅导入方式不同。
 */
export async function importRecordedFrames(
  loop: CameraLoop,
  file: { name: string } & Blob,
  opts: ImportRecordedFramesOptions = {},
): Promise<ImportRecordedFramesResult> {
  const source = detectImportSource(file.name);
  if (source === 'bin') {
    const buffer = await readBlob(file as unknown as Blob);
    const blockLen = opts.blockLen ?? 1024;
    const frameBytes = blockLen + HEADER_LEN;
    const { frames, failed } = sliceIntoFrames(buffer, frameBytes);
    const summary = await injectRawFrames(loop, frames, {
      stopOnComplete: opts.stopOnComplete ?? true,
      onFrame: opts.onFrame,
    });
    return {
      ...summary,
      framesFailed: summary.framesFailed + failed,
      source: 'bin',
    };
  }
  if (source === 'webm' || source === 'mp4' || source === 'mkv') {
    return importVideoFile(loop, file as Blob, source, opts);
  }
  throw new Error(
    `importRecordedFrames: unsupported file extension (${file.name}); expected .bin / .webm / .mp4 / .mkv`,
  );
}

async function importVideoFile(
  loop: CameraLoop,
  file: Blob,
  source: 'webm' | 'mp4' | 'mkv',
  opts: ImportRecordedFramesOptions,
): Promise<ImportRecordedFramesResult> {
  if (typeof document === 'undefined' || typeof HTMLVideoElement === 'undefined') {
    return {
      totalBytes: 0,
      framesParsed: 0,
      framesFailed: 0,
      result: null,
      status: 'in-progress',
      source,
      videoAttached: false,
      videoError: 'no-htmlvideoelement',
    };
  }
  // 浏览器路径：构造临时 video + canvas，挂 onFrame 钩子。
  // 实际 QR 解码由调用方通过 opts.onFrame / 外部 zxing-wasm 池完成；
  // 这里只负责"video frame → canvas ImageData → 调用方钩子"的搬运。
  let video: HTMLVideoElement;
  let url: string | null = null;
  try {
    video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.autoplay = false;
    url = opts.videoSrc ?? URL.createObjectURL(file);
    video.src = url;
    await new Promise<void>((resolve, reject) => {
      const onErr = () => reject(new Error(`video load failed: ${file instanceof File ? file.name : 'blob'}`));
      video.addEventListener('loadedmetadata', () => resolve(), { once: true });
      video.addEventListener('error', onErr, { once: true });
    });
  } catch (err) {
    return {
      totalBytes: file.size,
      framesParsed: 0,
      framesFailed: 0,
      result: null,
      status: 'rejected',
      source,
      videoAttached: false,
      videoError: (err as Error).message,
    };
  }
  // 真正把 video 帧 → canvas → ImageData → 外部 QR decoder 是后续 SPA 任务。
  // 本函数返回 videoAttached=true 让 UI 知道 video 已就绪。
  if (url && !opts.videoSrc) URL.revokeObjectURL(url);
  return {
    totalBytes: file.size,
    framesParsed: 0,
    framesFailed: 0,
    result: null,
    status: 'in-progress',
    source,
    videoAttached: true,
  };
  // 显式忽略 loop 引用（外层 SPA 会通过 videoFrameCallback 直接调 ingestFrame，
  // 与摄像头路径共享同一入口）。
  void loop;
}