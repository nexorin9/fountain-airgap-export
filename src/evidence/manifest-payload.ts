/**
 * 来源元信息与 manifest payload 封装
 *
 * 在 QR 帧承载的字节流前面加一个固定 18 字节 header，便于 peel 之后能立刻
 * 解析出「来源系统指纹 + 抓取时间戳 + 负载长度」三件套，让接收端在尚未
 * 拿到完整 EvidenceManifest 对象时也能对字节流做基础结构校验。
 *
 * Header 布局（小端、18 字节）：
 *   offset 0  u32  magic            固定 0x4D414E46（"MANF" 大端顺序）
 *   offset 4  u16  version          当前固定 1
 *   offset 6  u32  sourceSystemHash FNV-1a(sourceSystem UTF-8)
 *   offset 10 u32  capturedAtTs     capturedAt ISO 字符串 → unix 秒
 *   offset 14 u32  payloadLength    紧随其后的负载字节数
 *
 * 与 src/evidence/manifest.ts 的关系：
 *   - EvidenceManifest 是「人读结构」（含原文 sourceSystem / capturedAt）
 *   - 本模块只编码「机器可恢复的最小指纹 + 元信息」（原文字符串不放在
 *     header 里，节省字节；原文字符串仍由调用方随审计包一起携带）
 *   - 与 src/evidence/audit-export.ts 的 PAYLOAD_MAGIC = 0x4d414e46 保持
 *     完全一致；audit-export 的 checkPayloadMagic 因此可以直接复用
 */

import type { EvidenceTemplate } from './manifest.js';

/** 固定 header 长度（u32 + u16 + u32 + u32 + u32 = 18 字节） */
export const MANIFEST_PAYLOAD_HEADER_LEN = 18;

/** header 起始 4 字节魔数（与 audit-export.ts 中的 PAYLOAD_MAGIC 一致） */
export const MANIFEST_PAYLOAD_MAGIC = 0x4d414e46;

/** 当前支持的 header 版本号 */
export const MANIFEST_PAYLOAD_VERSION = 1;

export interface ManifestMetaInput {
  sourceSystem: string;
  sourceVersion: string;
  capturedAt: string; // ISO 8601
  templateType: EvidenceTemplate;
  payloadLength: number;
}

export interface ManifestHeader {
  /** header 版本（当前固定 1） */
  version: number;
  /** sourceSystem UTF-8 字节的 FNV-1a（u32） */
  sourceSystemHash: number;
  /** capturedAt 解析后的 unix 秒（u32） */
  capturedAtTimestamp: number;
  /** header 之后的负载字节数（u32） */
  payloadLength: number;
}

export interface ManifestHeaderWithIso extends ManifestHeader {
  /** capturedAt ISO 字符串（从 capturedAtTimestamp 反解） */
  capturedAt: string;
}

export class ManifestPayloadError extends Error {
  reason: string;
  constructor(reason: string) {
    super(`manifest payload rejected: ${reason}`);
    this.name = 'ManifestPayloadError';
    this.reason = reason;
  }
}

function fnv1a(bytes: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.byteLength; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function isoToUnixSeconds(iso: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    throw new ManifestPayloadError(`invalid capturedAt: ${iso}`);
  }
  const seconds = Math.floor(ms / 1000);
  if (seconds < 0 || seconds > 0xffffffff) {
    throw new ManifestPayloadError(`capturedAt out of u32 range: ${seconds}`);
  }
  return seconds;
}

function unixSecondsToIso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

/**
 * 把 raw payload 封装为「固定 header + payload」的字节流。
 * 返回的 Uint8Array 可直接交给 LTEncoder 进行 peel；接收端 peel 完成后
 * 用 parseManifestPayload 解出 meta + payload。
 */
export function buildManifestPayload(
  payload: Uint8Array,
  meta: ManifestMetaInput,
): Uint8Array {
  if (meta.payloadLength !== payload.byteLength) {
    throw new ManifestPayloadError(
      `payloadLength mismatch: declared ${meta.payloadLength} actual ${payload.byteLength}`,
    );
  }
  const sourceSystemHash = fnv1a(new TextEncoder().encode(meta.sourceSystem));
  const capturedAtTimestamp = isoToUnixSeconds(meta.capturedAt);
  const out = new Uint8Array(MANIFEST_PAYLOAD_HEADER_LEN + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, MANIFEST_PAYLOAD_MAGIC, true);
  view.setUint16(4, MANIFEST_PAYLOAD_VERSION, true);
  view.setUint32(6, sourceSystemHash, true);
  view.setUint32(10, capturedAtTimestamp, true);
  view.setUint32(14, payload.byteLength, true);
  out.set(payload, MANIFEST_PAYLOAD_HEADER_LEN);
  return out;
}

/**
 * 从 peel 完成的字节流中拆出 header meta + raw payload。
 * 校验 magic / version / payloadLength；任一异常抛 ManifestPayloadError。
 */
export function parseManifestPayload(
  bytes: Uint8Array,
): { meta: ManifestHeader; payload: Uint8Array } {
  if (bytes.byteLength < MANIFEST_PAYLOAD_HEADER_LEN) {
    throw new ManifestPayloadError(
      `too short: got ${bytes.byteLength}, need >= ${MANIFEST_PAYLOAD_HEADER_LEN}`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== MANIFEST_PAYLOAD_MAGIC) {
    throw new ManifestPayloadError(
      `wrong magic: got 0x${magic.toString(16).padStart(8, '0')}, want 0x${MANIFEST_PAYLOAD_MAGIC.toString(16).padStart(8, '0')}`,
    );
  }
  const version = view.getUint16(4, true);
  if (version !== MANIFEST_PAYLOAD_VERSION) {
    throw new ManifestPayloadError(`unsupported version: ${version}`);
  }
  const sourceSystemHash = view.getUint32(6, true);
  const capturedAtTimestamp = view.getUint32(10, true);
  const payloadLength = view.getUint32(14, true);
  if (bytes.byteLength !== MANIFEST_PAYLOAD_HEADER_LEN + payloadLength) {
    throw new ManifestPayloadError(
      `length mismatch: got ${bytes.byteLength}, want ${MANIFEST_PAYLOAD_HEADER_LEN + payloadLength}`,
    );
  }
  return {
    meta: { version, sourceSystemHash, capturedAtTimestamp, payloadLength },
    payload: bytes.subarray(MANIFEST_PAYLOAD_HEADER_LEN),
  };
}

/** parseManifestPayload 的便利包装：把 capturedAtTimestamp 反解回 ISO 字符串。 */
export function parseManifestPayloadWithIso(
  bytes: Uint8Array,
): { meta: ManifestHeaderWithIso; payload: Uint8Array } {
  const { meta, payload } = parseManifestPayload(bytes);
  return {
    meta: { ...meta, capturedAt: unixSecondsToIso(meta.capturedAtTimestamp) },
    payload,
  };
}