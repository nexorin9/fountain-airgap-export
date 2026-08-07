// 接收端进度面板 · 集中展示「实时收帧进度 + 来源标签 + 帧级计数」。
//
// 从 ReceiverPage.tsx 拆出（Task 37），目的是把 ProgressBridge /
// SessionLedger / EvidenceManifest 三个数据源折成一个 React 组件，
// 便于单元测试 collected / dup / reordered / tamper 状态切换，并
// 保持 ReceiverPage 渲染主流程的可读性。
//
// 组件定位：**纯展示组件**。所有订阅逻辑（subscribe / unsubscribe）由
// 父组件（ReceiverPage）完成；本组件只接受 `snapshot` / `manifest` /
// `state` 三个属性，渲染 4 个区域：
//
//   1. 进度条（collected / expected）
//   2. 帧级计数（collected / deduped / reordered / tamperDetected / peelSteps）
//   3. 来源标签（sourceSystem + templateType + capturedAt + payloadLength + FNV）
//   4. 状态徽章（draft / ready / receiving / verified / signed / rejected）
//
// **不引入**任何 UI 框架；只保留 ReceiverPage 既有 testid，保证既有
// receiver-page.dom.spec.tsx 仍可命中控件。

import type { CSSProperties } from 'react';
import type { EvidenceManifest } from '../../evidence/manifest.js';
import type { DetailedSessionStats } from '../../core/session.js';
import type { ProgressStats } from '../../receiver/camera-loop.js';

const panelStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  padding: 12,
  border: '1px solid #ddd',
  borderRadius: 6,
  fontFamily: 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
};

const rowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  flexWrap: 'wrap',
};

const labelStyle: CSSProperties = {
  fontSize: 12,
  color: '#555',
  minWidth: 96,
  fontWeight: 600,
};

const codeStyle: CSSProperties = {
  fontFamily: 'monospace',
  fontSize: 12,
  color: '#222',
};

const progressBarOuter: CSSProperties = {
  position: 'relative',
  height: 12,
  background: '#eee',
  borderRadius: 4,
  overflow: 'hidden',
};

const progressBarInner: CSSProperties = {
  position: 'absolute',
  top: 0,
  left: 0,
  bottom: 0,
  background: '#237804',
  borderRadius: 4,
  transition: 'width 200ms',
};

const okStyle: CSSProperties = {
  padding: 6,
  background: '#f6ffed',
  color: '#237804',
  borderRadius: 4,
  border: '1px solid #b7eb8f',
  fontSize: 12,
};

const warnStyle: CSSProperties = {
  padding: 6,
  background: '#fffbe6',
  color: '#874d00',
  borderRadius: 4,
  border: '1px solid #ffe58f',
  fontSize: 12,
};

const errorStyle: CSSProperties = {
  padding: 6,
  background: '#fee',
  color: '#900',
  borderRadius: 4,
  border: '1px solid #fbb',
  fontSize: 12,
};

const stateBadgeStyle: CSSProperties = {
  display: 'inline-block',
  padding: '2px 8px',
  borderRadius: 12,
  fontSize: 11,
  fontWeight: 700,
  background: '#e6f4ff',
  color: '#0958d9',
  border: '1px solid #91caff',
};

const stateVerifiedStyle: CSSProperties = {
  ...stateBadgeStyle,
  background: '#f6ffed',
  color: '#237804',
  border: '1px solid #b7eb8f',
};

const stateSignedStyle: CSSProperties = {
  ...stateBadgeStyle,
  background: '#f9f0ff',
  color: '#531dab',
  border: '1px solid #d3adf7',
};

const stateRejectedStyle: CSSProperties = {
  ...stateBadgeStyle,
  background: '#fee',
  color: '#900',
  border: '1px solid #fbb',
};

const stateReceivingStyle: CSSProperties = {
  ...stateBadgeStyle,
  background: '#fff7e6',
  color: '#874d00',
  border: '1px solid #ffd591',
};

export type ProgressStateBadge = 'draft' | 'ready' | 'receiving' | 'verified' | 'signed' | 'rejected';

export interface ProgressPanelProps {
  /** 实时 frame-loop 进度（collected / expected / K / blockLen）。传 null 表示尚未发射。 */
  loop: ProgressStats | null;
  /** 帧级审计摘要（collected / deduped / reordered / tamperDetected / peelSteps / lastSeq）。 */
  stats: DetailedSessionStats | null;
  /** 来源标签（manifest 摘要）；传 null 表示尚未解析。 */
  manifest: EvidenceManifest | null;
  /** peel 完成后才为 true；用于切换状态徽章颜色。 */
  verified: boolean;
  /** 状态机当前状态；用于右侧徽章。 */
  state: ProgressStateBadge;
  /** peel 完成时携带的 hashMatched 标记；用于切换 ok/error 样式。 */
  hashMatched?: boolean | null;
  /** hash 失败或跨 session 混帧时携带错误信息；用于显示错误条。 */
  error?: string | null;
  /** active sessionId（十六进制串用于显示）。 */
  sessionIdHex?: string;
}

/** 格式化百分比（0-100），避免 NaN。 */
export function formatPct(collected: number, expected: number): number {
  if (!expected || expected <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((collected / expected) * 100)));
}

/** 格式化字节数为 B / KB / MB。 */
export function formatPayloadBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

/** 状态徽章的样式与文案（reviewer 视觉一眼可辨）。 */
export function stateBadgeStyleFor(state: ProgressStateBadge): {
  style: CSSProperties;
  label: string;
} {
  switch (state) {
    case 'draft':
      return { style: stateBadgeStyle, label: 'draft · 草稿' };
    case 'ready':
      return { style: stateBadgeStyle, label: 'ready · 准备' };
    case 'receiving':
      return { style: stateReceivingStyle, label: 'receiving · 收帧中' };
    case 'verified':
      return { style: stateVerifiedStyle, label: 'verified · 校验通过' };
    case 'signed':
      return { style: stateSignedStyle, label: 'signed · 已签收' };
    case 'rejected':
      return { style: stateRejectedStyle, label: 'rejected · 已拒收' };
    default:
      return { style: stateBadgeStyle, label: String(state) };
  }
}

/**
 * ProgressPanel — collects / renders / receives 4 facet into one place:
 *
 *   1. 进度条（collected / expected）；进度条先按 loop.expected，缺回 stats.collected
 *   2. 帧级计数（collected / deduped / reordered / tamperDetected / peelSteps / lastSeq）
 *   3. 来源标签（sourceSystem + templateType + capturedAt + payloadLength + FNV）
 *   4. 状态徽章（draft / ready / receiving / verified / signed / rejected）
 *
 * The component is *pure* — it does not subscribe to anything itself.
 * The parent owns the subscription and pushes the latest snapshot.
 */
export function ProgressPanel({
  loop,
  stats,
  manifest,
  verified,
  state,
  hashMatched = null,
  error = null,
  sessionIdHex,
}: ProgressPanelProps): JSX.Element {
  const collected = loop?.collected ?? stats?.collected ?? 0;
  const deduped = stats?.deduped ?? 0;
  const reordered = stats?.reordered ?? 0;
  const tamperDetected = stats?.tamperDetected ?? 0;
  const peelSteps = stats?.peelSteps ?? 0;
  const lastSeq = stats?.lastSeq ?? -1;
  // expected 优先取 loop.expected（CameraLoop 视角的"再收 ~18% 即可 peel"），
  // 兜底为空时 pct = 0（formatPct 保护）。
  const expected = loop?.expected ?? 0;
  const pct = formatPct(collected, expected);
  const badge = stateBadgeStyleFor(state);

  // 错误条优先级：error 字段 > hashMatched 失败提示
  const errMsg = error || (hashMatched === false ? 'hash 不一致：已拒收，请检查来源或重新发射' : null);

  return (
    <div style={panelStyle} data-testid="progress-panel">
      <div style={rowStyle}>
        <span style={labelStyle}>状态</span>
        <span style={badge.style} data-testid="progress-state">
          {badge.label}
        </span>
        {sessionIdHex && (
          <span style={codeStyle} data-testid="progress-session-id">
            session=0x{sessionIdHex.padStart(4, '0')}
          </span>
        )}
        {verified && (
          <span style={okStyle} data-testid="progress-verified-flag">
            ✓ peel 完成
          </span>
        )}
      </div>

      <div style={rowStyle}>
        <span style={labelStyle}>进度</span>
        <span style={codeStyle} data-testid="progress-fraction">
          collected={collected} · expected={expected}{' '}
          {loop?.k ? `· K=${loop.k} · blockLen=${loop.blockLen} · ` : ''}
          {pct}%
        </span>
      </div>
      <div style={progressBarOuter} data-testid="progress-bar-outer">
        <div
          data-testid="progress-bar-inner"
          style={{ ...progressBarInner, width: `${pct}%` }}
        />
      </div>

      <div style={rowStyle} data-testid="progress-counters">
        <span style={labelStyle}>帧级计数</span>
        <span style={codeStyle}>
          collected={collected} · deduped={deduped} · reordered={reordered} · tamperDetected={tamperDetected} · peelSteps={peelSteps} · lastSeq={lastSeq}
        </span>
      </div>

      {manifest && (
        <div style={rowStyle} data-testid="progress-source-label">
          <span style={labelStyle}>来源</span>
          <span style={codeStyle}>
            {manifest.sourceSystem} v{manifest.sourceVersion} · templateType={manifest.templateType} · capturedAt={manifest.capturedAt} · payloadLength={manifest.payloadLength} ({formatPayloadBytes(manifest.payloadLength)}) · payloadFNV=0x{manifest.payloadFNV.toString(16).padStart(8, '0')} · hashAlgorithm={manifest.hashAlgorithm}
          </span>
        </div>
      )}

      {reordered > 0 && (
        <div style={warnStyle} data-testid="progress-reordered-warn">
          ⚠ 检测到 {reordered} 帧乱序到达；LT 解码器已自动对齐，仍请核查 receipt 是否完整。
        </div>
      )}

      {tamperDetected > 0 && (
        <div style={errorStyle} data-testid="progress-tamper-warn">
          ⛔ 检测到 {tamperDetected} 帧篡改；建议立即拒收并重新发射。
        </div>
      )}

      {errMsg && (
        <div style={errorStyle} data-testid="progress-error">
          {errMsg}
        </div>
      )}
    </div>
  );
}

export default ProgressPanel;
