/**
 * 脱敏样例模板 · 共享工具
 *
 * 4 类模板（评审清单 / 整改台账 / 自查报告 / 不良事件台账）的公共逻辑：
 *   - 共享敏感词正则（住院号 / 处方号 / 患者姓名 / 身份证号）
 *   - 共享精确字节填充器（header + rows + tail padding）
 *   - 共享 splitmix32 种子生成器（确定性，便于 golden）
 *
 * **安全边界**：所有生成器对任何字段都禁止包含真实标识；只允许
 *   - `<EXAMPLE_EVIDENCE>` 类目占位
 *   - 类目名（如"评审清单-制度类-医疗核心制度"）
 *   - 行序号 / 时间戳（ISO 字符串）
 *   - 状态词（待人工复核 / 已整改 / 待复核）
 */

export const SENSITIVE_PATTERN =
  /(住院号|处方号|患者姓名|身份证号|patient\s*name|patientId|patient_id)/i;

/** 默认最小字节数（header 必须放得下，否则生成失败） */
export const MIN_TARGET_BYTES = 64;

/** 默认最大字节数（受 QR v40 上限约 2953 B/帧 + 帧数 = 2 MiB 限制；本生成器按需自洽，不强加硬上限） */
export const MAX_TARGET_BYTES = 8 * 1024 * 1024;

/** splitmix32 状态推进（与 src/core/protocol.ts 同步；保证 deterministic） */
export function splitmix32(state: number): { value: number; next: number } {
  let z = (state + 0x9e3779b9) >>> 0;
  z = Math.imul(z ^ (z >>> 16), 0x21f0aaad) >>> 0;
  z = Math.imul(z ^ (z >>> 15), 0x735a2d97) >>> 0;
  z = (z ^ (z >>> 15)) >>> 0;
  return { value: z >>> 0, next: state + 1 };
}

/** 校验字符串字段无敏感词；通过则原样返回，失败则抛错 */
export function assertDesensitized(fieldName: string, value: string): string {
  if (typeof value !== 'string') throw new Error(`field ${fieldName} must be a string`);
  if (SENSITIVE_PATTERN.test(value)) {
    throw new Error(`field ${fieldName} contains sensitive data: ${value}`);
  }
  return value;
}

/** 通用生成选项 */
export interface TemplateGenerateOptions {
  /** 目标字节数（必须为正整数，且 >= MIN_TARGET_BYTES） */
  targetBytes: number;
  /** 模板标识（用于 header 标注） */
  templateType: 'list' | 'rectify' | 'selfCheck' | 'adverseEvent';
  /** 脱敏来源系统名（仅允许类目占位） */
  sourceSystem?: string;
  /** 可选种子；不传则使用固定 0xc0ffee 保证 deterministic */
  seed?: number;
  /** ISO 字符串时间戳（用于 header） */
  capturedAt?: string;
}

export interface TemplatePadding {
  /** 头部（含模板标识、尺寸、来源、时间戳、note） */
  header: string;
  /** 单条 JSON 行的字节长度 */
  rowBytes: number;
  /** 用 pad 行精确填到 targetBytes */
  padRow: (seq: number) => string;
}

/**
 * 通用精确字节填充器：返回恰好 targetBytes 的 Uint8Array。
 *
 * 组成：
 *   1. header（模板标识 + size + source + timestamp + note）
 *   2. 全量 row 行（重复 sampleRow 直到接近 targetBytes）
 *   3. 末尾用 pad 行精确补齐到 targetBytes
 */
export function buildPaddedPayload(
  targetBytes: number,
  header: string,
  sampleRow: string,
  padRowTemplate: (seq: number) => string,
): Uint8Array {
  if (!Number.isInteger(targetBytes) || targetBytes < MIN_TARGET_BYTES) {
    throw new Error(`targetBytes must be an integer >= ${MIN_TARGET_BYTES}`);
  }
  if (targetBytes > MAX_TARGET_BYTES) {
    throw new Error(`targetBytes must be <= ${MAX_TARGET_BYTES}`);
  }
  const encoder = new TextEncoder();
  const headerBytes = encoder.encode(header);
  if (headerBytes.byteLength >= targetBytes) {
    // header 自身已超过 targetBytes：截断
    return headerBytes.slice(0, targetBytes);
  }
  const rowBytes = encoder.encode(sampleRow);
  const remaining = targetBytes - headerBytes.byteLength;
  if (remaining < rowBytes.byteLength) {
    // 没空间放任何 row：仅截断 header
    return headerBytes.slice(0, targetBytes);
  }
  const fullRows = Math.floor(remaining / rowBytes.byteLength);
  const tailBytes = remaining - fullRows * rowBytes.byteLength;

  // 拼装 header + full rows
  const parts: string[] = [header];
  for (let i = 0; i < fullRows; i++) parts.push(sampleRow);

  if (tailBytes > 0) {
    // 二分定位 pad 行的字符长度，精确补齐到 targetBytes
    let padSeq = 0;
    let lastTrial = '';
    let lo = 0;
    let hi = padRowTemplate(padSeq).length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      const trial = parts.join('') + padRowTemplate(padSeq).slice(0, mid);
      if (encoder.encode(trial).byteLength <= targetBytes) {
        lo = mid;
        lastTrial = trial;
      } else {
        hi = mid - 1;
      }
    }
    if (lo > 0) parts.push(padRowTemplate(padSeq).slice(0, lo));
  }

  const out = encoder.encode(parts.join(''));
  if (out.byteLength === targetBytes) return out;
  if (out.byteLength > targetBytes) return out.slice(0, targetBytes);

  // 兜底：零填充到 targetBytes
  const padded = new Uint8Array(targetBytes);
  padded.set(out);
  return padded;
}

/** 标准 JSON 时间戳占位（确定性：永远 2026-08-07T00:00:00Z） */
export const DEFAULT_CAPTURED_AT = '2026-08-07T00:00:00Z';

/** 标准来源系统占位（确定性：避免运行时漂移） */
export const DEFAULT_SOURCE_SYSTEM = '院内脱敏样例';