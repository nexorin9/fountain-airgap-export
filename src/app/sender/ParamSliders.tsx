// 发射端参数面板 · 4 类约束集中处。
//
// 从 SenderPage.tsx 拆出（Task 33），目的是把「参数 + 约束 + 越界错误」
// 集中到一个文件，便于单元测试 4 类越界场景，并保持 SenderPage 渲染主流程
// 的可读性。**不引入**任何 UI 框架；只保留 SenderPage 既有 testid，保证
// 既有 sender-page.dom.spec.tsx 仍可命中控件。
//
// 约束集中说明：
//   - size  → MAX_PAYLOAD_BYTES (2 MiB) + 模板 defaultBytes 上限
//   - fps   → MIN_FPS=1 .. MAX_FPS=60
//   - blockLen → MIN_BLOCK_LEN=64；超过 QR V40 上限（依 ECC）时报错
//   - ecc   → 仅允许 L/M/Q/H，其它值报「ecc 非法」
//
// 错误条组件约定：
//   1. 越界时返回 errors.length>0，调用方应据此**不**触发 sender.startStream()
//   2. 该组件自身也展示红色错误条，便于 UI 自查
//   3. 越界 vs 仅接近上限 用同一个数组返回，由 SenderPage 决定是否阻断发射

import type { CSSProperties, ReactElement } from 'react';
import { chooseQRVersion } from '../../sender/qr-loop.js';
import { HEADER_LEN } from '../../core/protocol.js';
import type { EvidenceTemplate } from '../../evidence/manifest.js';

// ────────────────────────────────────────────────────────────────────────────
// 约束常量（导出供 SenderPage 与测试复用）
// ────────────────────────────────────────────────────────────────────────────

/** FPS 下限（≤0 会让 setInterval 永远不触发） */
export const MIN_FPS = 1;

/** FPS 上限（人眼 24 已流畅；60 是显示器上限，避免越界报错） */
export const MAX_FPS = 60;

/** blockLen 下限（HEADER_LEN=20 + 44 数据才 64 字节，再小无法 peel） */
export const MIN_BLOCK_LEN = 64;

/** payload 字节数下限（与 buildPaddedPayload 的最小 header 同序） */
export const MIN_PAYLOAD_BYTES = 64 * 1024;

/** payload 字节数上限（2 MiB；超过此值即拒绝发射） */
export const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;

/** payload 滑块步长（64KB） */
export const PAYLOAD_STEP = 64 * 1024;

/** blockLen 预设（256/512/1024/1465/2048；覆盖 V40-L 2953B 内的常见密度） */
export const BLOCK_LEN_PRESETS = [256, 512, 1024, 1465, 2048];

/** ECC 选项（顺序与 chooseQRVersion 的 L_CAPACITY 一致） */
export const ECC_OPTIONS = [
  { value: 'L', label: 'L（默认，容量最大）' },
  { value: 'M', label: 'M' },
  { value: 'Q', label: 'Q' },
  { value: 'H', label: 'H' },
] as const;

export type EccValue = 'L' | 'M' | 'Q' | 'H';
export const ECC_VALUES: readonly EccValue[] = ['L', 'M', 'Q', 'H'];

/** Type guard for ECC values (used by callers receiving untrusted strings). */
export function isEccValue(s: string): s is EccValue {
  return (ECC_VALUES as readonly string[]).includes(s);
}

/** 4 类模板及其默认 payload 大小（决定 size slider 的初始值与上限参考） */
export const TEMPLATE_OPTIONS: { value: EvidenceTemplate; label: string; defaultBytes: number }[] = [
  { value: 'list', label: '评审清单', defaultBytes: 512 * 1024 },
  { value: 'rectify', label: '整改台账', defaultBytes: 1024 * 1024 },
  { value: 'selfCheck', label: '自查报告', defaultBytes: 2 * 1024 * 1024 },
  { value: 'adverseEvent', label: '不良事件台账', defaultBytes: 512 * 1024 },
];

// ────────────────────────────────────────────────────────────────────────────
// 校验函数（pure · 导出供单元测试覆盖 4 类越界）
// ────────────────────────────────────────────────────────────────────────────

export interface ParamsForValidation {
  bytes: number;
  blockLen: number;
  fps: number;
  ecc: string;
  /** Optional per-template size cap. When set, `bytes` must be ≤ this. */
  templateMaxBytes?: number;
}

export interface ParamError {
  /** Machine-readable error code (stable across runs / locales). */
  code:
    | 'SIZE_OVERFLOW'
    | 'SIZE_UNDERFLOW'
    | 'SIZE_TEMPLATE_OVERFLOW'
    | 'FPS_UNDERFLOW'
    | 'FPS_OVERFLOW'
    | 'BLOCKLEN_UNDERFLOW'
    | 'BLOCKLEN_OVERFLOW_QRV40'
    | 'ECC_INVALID';
  /** Human-readable message (Chinese; safe for UI display). */
  message: string;
}

/**
 * Validate the 4-class parameter bundle and return ALL violations. Returns an
 * empty array iff every check passes. Pure function — no DOM, no React.
 */
export function validateParams(p: ParamsForValidation): ParamError[] {
  const errs: ParamError[] = [];

  // ── payload size ──
  if (!Number.isInteger(p.bytes) || p.bytes <= 0) {
    errs.push({
      code: 'SIZE_UNDERFLOW',
      message: `payload 字节数必须为正整数（当前 ${p.bytes}）`,
    });
  } else if (p.bytes > MAX_PAYLOAD_BYTES) {
    errs.push({
      code: 'SIZE_OVERFLOW',
      message: `payload ${p.bytes} 字节超出 ${MAX_PAYLOAD_BYTES} 字节上限`,
    });
  } else if (p.templateMaxBytes != null && p.bytes > p.templateMaxBytes) {
    errs.push({
      code: 'SIZE_TEMPLATE_OVERFLOW',
      message: `payload ${p.bytes} 字节超过模板尺寸上限 ${p.templateMaxBytes} 字节`,
    });
  }

  // ── fps ──
  if (!Number.isInteger(p.fps) || p.fps < MIN_FPS) {
    errs.push({
      code: 'FPS_UNDERFLOW',
      message: `fps 必须 ≥ ${MIN_FPS}（当前 ${p.fps}）`,
    });
  } else if (p.fps > MAX_FPS) {
    errs.push({
      code: 'FPS_OVERFLOW',
      message: `fps 必须 ≤ ${MAX_FPS}（当前 ${p.fps}）`,
    });
  }

  // ── blockLen ──
  if (!Number.isInteger(p.blockLen) || p.blockLen < MIN_BLOCK_LEN) {
    errs.push({
      code: 'BLOCKLEN_UNDERFLOW',
      message: `blockLen 必须 ≥ ${MIN_BLOCK_LEN} 字节（当前 ${p.blockLen}）`,
    });
  } else if (!isEccValue(p.ecc)) {
    // ECC 非法时，QR 版本无法查表；把 blockLen 留给后面的 ecc 检查
  } else {
    const v = chooseQRVersion(p.blockLen + HEADER_LEN, p.ecc);
    if (v === null) {
      errs.push({
        code: 'BLOCKLEN_OVERFLOW_QRV40',
        message: `blockLen ${p.blockLen} 在 ECC ${p.ecc} 下超过 QR V40 上限`,
      });
    }
  }

  // ── ecc ──
  if (!isEccValue(p.ecc)) {
    errs.push({
      code: 'ECC_INVALID',
      message: `ecc 必须是 L/M/Q/H 之一（收到 "${p.ecc}"）`,
    });
  }

  return errs;
}

/** Single-line convenience: are all parameters within bounds? */
export function isParamsValid(p: ParamsForValidation): boolean {
  return validateParams(p).length === 0;
}

// ────────────────────────────────────────────────────────────────────────────
// React 组件
// ────────────────────────────────────────────────────────────────────────────

const rowStyle: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8 };
const labelStyle: CSSProperties = { minWidth: 96, fontWeight: 600 };
const errorStyle: CSSProperties = {
  padding: 8,
  background: '#fee',
  color: '#900',
  borderRadius: 4,
  border: '1px solid #fbb',
  fontFamily: 'monospace',
  fontSize: 12,
};

export interface ParamSlidersProps {
  template: EvidenceTemplate;
  bytes: number;
  blockLen: number;
  fps: number;
  ecc: EccValue;

  onTemplateChange: (next: EvidenceTemplate) => void;
  onBytesChange: (next: number) => void;
  onBlockLenChange: (next: number) => void;
  onFpsChange: (next: number) => void;
  onEccChange: (next: EccValue) => void;

  /**
   * Per-template size cap. When set, validateParams will reject bytes above it.
   * Defaults to MAX_PAYLOAD_BYTES if omitted (i.e. only the global cap is enforced).
   */
  templateMaxBytes?: number;

  /**
   * Disable all controls (e.g. while transmitting). Default false.
   */
  disabled?: boolean;
}

/**
 * ParamSliders — a stateless component that renders the four constraint-bearing
 * inputs (template, size, blockLen, fps, ecc) and a red error bar listing any
 * violations. The component is intentionally dumb: the parent owns the state
 * and decides whether to actually invoke `sender.startStream()` based on
 * `validateParams()` returning an empty list.
 *
 * testid parity with the pre-extraction inline controls — keeps
 * `sender-page.dom.spec.tsx` working without changes.
 */
export function ParamSliders(props: ParamSlidersProps): ReactElement {
  const errors = validateParams({
    bytes: props.bytes,
    blockLen: props.blockLen,
    fps: props.fps,
    ecc: props.ecc,
    templateMaxBytes: props.templateMaxBytes,
  });

  return (
    <div data-testid="param-sliders">
      <div style={rowStyle}>
        <label style={labelStyle} htmlFor="sender-template">脱敏模板</label>
        <select
          id="sender-template"
          data-testid="sender-template"
          value={props.template}
          disabled={props.disabled}
          onChange={(e) => props.onTemplateChange(e.target.value as EvidenceTemplate)}
        >
          {TEMPLATE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label} · 默认 {Math.round(opt.defaultBytes / 1024)} KB
            </option>
          ))}
        </select>
      </div>

      <div style={rowStyle}>
        <label style={labelStyle} htmlFor="sender-size">payload 字节数</label>
        <input
          id="sender-size"
          data-testid="sender-size"
          type="range"
          min={MIN_PAYLOAD_BYTES}
          max={MAX_PAYLOAD_BYTES + PAYLOAD_STEP}
          step={PAYLOAD_STEP}
          value={props.bytes}
          disabled={props.disabled}
          onChange={(e) => props.onBytesChange(parseInt(e.target.value, 10))}
        />
        <span data-testid="sender-size-value">{Math.round(props.bytes / 1024)} KB</span>
      </div>

      <div style={rowStyle}>
        <label style={labelStyle} htmlFor="sender-blocklen">blockLen</label>
        <select
          id="sender-blocklen"
          data-testid="sender-blocklen"
          value={props.blockLen}
          disabled={props.disabled}
          onChange={(e) => props.onBlockLenChange(parseInt(e.target.value, 10))}
        >
          {BLOCK_LEN_PRESETS.map((v) => (
            <option key={v} value={v}>{v}</option>
          ))}
        </select>
        <span style={{ color: '#666' }} data-testid="sender-version">
          {props.blockLen >= MIN_BLOCK_LEN && isEccValue(props.ecc)
            ? (() => {
                const v = chooseQRVersion(props.blockLen + HEADER_LEN, props.ecc);
                return v === null ? '超 V40 上限' : `V${v}`;
              })()
            : 'V?'}
        </span>
      </div>

      <div style={rowStyle}>
        <label style={labelStyle} htmlFor="sender-fps">发射帧率</label>
        <input
          id="sender-fps"
          data-testid="sender-fps"
          type="range"
          min={MIN_FPS}
          max={MAX_FPS}
          step={1}
          value={props.fps}
          disabled={props.disabled}
          onChange={(e) => props.onFpsChange(parseInt(e.target.value, 10))}
        />
        <span data-testid="sender-fps-value">{props.fps} fps</span>
      </div>

      <div style={rowStyle}>
        <label style={labelStyle} htmlFor="sender-ecc">ECC</label>
        <select
          id="sender-ecc"
          data-testid="sender-ecc"
          value={props.ecc}
          disabled={props.disabled}
          onChange={(e) => {
            const next = e.target.value;
            if (isEccValue(next)) props.onEccChange(next);
          }}
        >
          {ECC_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
      </div>

      {errors.length > 0 && (
        <div
          style={errorStyle}
          data-testid="sender-params-error"
          data-error-codes={errors.map((e) => e.code).join(',')}
        >
          {errors.map((e, i) => (
            <div key={i} data-error-code={e.code}>{e.message}</div>
          ))}
        </div>
      )}
    </div>
  );
}

export default ParamSliders;