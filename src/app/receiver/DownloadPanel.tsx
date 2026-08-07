// 接收端下载面板 · 「下载原文」+「下载审计包」+「下载审计 JSON」
//
// 抽离自 ReceiverPage.tsx（Task 38），目的是把 Blob 下载、buildAuditBundleZip
// 调用、签收人 / peelSteps 装订三块关注点合并到一个组件，便于：
//   1. tests/unit/download-panel.spec.tsx 直接挂载该组件断言两种下载触发
//   2. 复用：未来「多 session 列表 / 历史 receipt」页面直接复用
//   3. 与 ProgressPanel 一致：纯展示 + 副作用（Blob 触发），由父组件持有
//      receiver-signer / 下载后回调
//
// 组件定位：
//   - **不**自己管理 result / manifest 状态（父组件注入）
//   - **不**直接修改 CameraLoop / SessionLedger
//   - **不**写 ProgressPanel 的统计区
//   - **做**：render 三个按钮（download-payload / download-audit-zip /
//     download-audit-json），disabled 状态由 hashMatched + manifest 共同决定，
//     点击触发 Blob 下载；onError 把失败原因回写父组件状态条
//
// 复用既有 testid（receiver-download-payload / receiver-download-audit-zip /
// receiver-download-audit-json）保持 receiver-page.dom.spec.tsx 既有断言
// 全部命中。

import { useCallback } from 'react';
import type { CSSProperties } from 'react';

import type { TransferResult } from '../../receiver/camera-loop.js';
import {
  buildAuditBundleJson,
  buildAuditBundleZip,
  type PeelStep,
  type Receipt,
  type SessionStats,
} from '../../evidence/audit-export.js';
import { validateManifest, type EvidenceManifest } from '../../evidence/manifest.js';

const rowStyle: CSSProperties = {
  display: 'flex',
  gap: 8,
  flexWrap: 'wrap',
  alignItems: 'center',
};

const buttonStyle: CSSProperties = {
  padding: '6px 14px',
  borderRadius: 4,
  border: '1px solid #888',
  background: '#fff',
  cursor: 'pointer',
  fontFamily: 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
};

const noteStyle: CSSProperties = {
  fontSize: 12,
  color: '#555',
};

export interface DownloadPanelProps {
  /** peel 完成后的 transfer 结果；null 表示尚未 peel，下载按钮全部 disabled。 */
  result: TransferResult | null;
  /** 来自 buildManifest 的脱敏样例 manifest；null 时审计包按钮 disabled。 */
  manifest: EvidenceManifest | null;
  /** 签收人姓名，写入 receipt.signedBy。 */
  signerName: string;
  /** peel 步骤记录（可选；默认空）。 */
  peelSteps?: PeelStep[];
  /** 自定义 receipt 注释（可选）。 */
  receiptComment?: string;
  /** 下载失败时回调，父组件写到顶部错误条。 */
  onError?: (msg: string) => void;
  /** 是否由父组件禁用全部按钮（用于 'draft' 状态时的强约束）。 */
  forceDisabled?: boolean;
}

/**
 * 浏览器路径：触发 Blob 下载。Node 路径会调 onError 提示。
 */
export function triggerBlobDownload(
  bytes: Uint8Array,
  filename: string,
  mime: string,
  onError?: (msg: string) => void,
): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    onError?.('下载按钮需在浏览器中触发');
    return false;
  }
  try {
    const blob = new Blob([bytes as unknown as BlobPart], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    return true;
  } catch (err) {
    onError?.(`下载失败: ${(err as Error).message}`);
    return false;
  }
}

/** 把 TransferResult 折成审计包所需的 SessionStats（缺省走最小可解释视图）。 */
export function buildSessionStatsFromResult(result: TransferResult): SessionStats {
  return {
    collected: result.framesCollected,
    deduped: result.framesDeduped,
    reordered: 0,
    tamperDetected: 0,
    lastSeq: result.framesCollected,
    crossSessionMixed: false,
  };
}

/** 默认 receipt 列表（reviewer-默认 / 接收端自动签收）。 */
export function defaultReceipts(signerName: string, comment?: string): Receipt[] {
  return [
    {
      signedBy: signerName,
      signedAt: new Date().toISOString(),
      state: 'signed',
      comment: comment ?? 'reviewer-默认 / 接收端自动签收',
    },
  ];
}

/**
 * DownloadPanel — 3 个下载按钮 + 解释性副标题。
 * - 「下载原文」 → 仅依赖 result.hashMatched
 * - 「下载审计包 (ZIP)」 → 依赖 result.hashMatched + manifest
 * - 「下载审计 JSON」 → 依赖 result.hashMatched + manifest（不带 payload.bin）
 */
export function DownloadPanel({
  result,
  manifest,
  signerName,
  peelSteps = [],
  receiptComment,
  onError,
  forceDisabled = false,
}: DownloadPanelProps): JSX.Element {
  const hashOk = result?.hashMatched === true;
  const canDownloadPayload = !forceDisabled && hashOk;
  const canDownloadBundle = !forceDisabled && hashOk && !!manifest;

  const handleDownloadPayload = useCallback(() => {
    if (!result) {
      onError?.('尚未 peel 完成，无原文可下载');
      return;
    }
    if (!result.hashMatched) {
      onError?.('hash 未通过，禁止下载原文（防止接收错误文件）');
      return;
    }
    triggerBlobDownload(
      result.payload,
      `payload-${result.sessionId}.bin`,
      'application/octet-stream',
      onError,
    );
  }, [result, onError]);

  const handleDownloadAuditZip = useCallback(async () => {
    if (!result) {
      onError?.('尚未 peel 完成，无审计包可下载');
      return;
    }
    if (!manifest) {
      onError?.('manifest 不可用，无法导出审计包');
      return;
    }
    let valid: EvidenceManifest;
    try {
      valid = validateManifest(manifest);
    } catch (err) {
      onError?.(`manifest 校验失败: ${(err as Error).message}`);
      return;
    }
    const stats = buildSessionStatsFromResult(result);
    const receipts = defaultReceipts(signerName, receiptComment);
    try {
      const { bytes } = await buildAuditBundleZip(
        result.payload,
        valid,
        stats,
        peelSteps,
        receipts,
        String(result.sessionId),
      );
      triggerBlobDownload(
        bytes,
        `audit-${result.sessionId}.zip`,
        'application/zip',
        onError,
      );
    } catch (err) {
      onError?.(`审计包导出失败: ${(err as Error).message}`);
    }
  }, [result, manifest, signerName, receiptComment, peelSteps, onError]);

  const handleDownloadAuditJson = useCallback(async () => {
    if (!result) {
      onError?.('尚未 peel 完成，无审计 JSON 可下载');
      return;
    }
    if (!manifest) {
      onError?.('manifest 不可用');
      return;
    }
    let valid: EvidenceManifest;
    try {
      valid = validateManifest(manifest);
    } catch (err) {
      onError?.(`manifest 校验失败: ${(err as Error).message}`);
      return;
    }
    const stats = buildSessionStatsFromResult(result);
    const receipts = defaultReceipts(signerName, receiptComment);
    try {
      const { bundle } = await buildAuditBundleJson(
        result.payload,
        valid,
        stats,
        peelSteps,
        receipts,
        String(result.sessionId),
      );
      const text = JSON.stringify(bundle, null, 2);
      triggerBlobDownload(
        new TextEncoder().encode(text),
        `audit-${result.sessionId}.json`,
        'application/json',
        onError,
      );
    } catch (err) {
      onError?.(`审计 JSON 导出失败: ${(err as Error).message}`);
    }
  }, [result, manifest, signerName, receiptComment, peelSteps, onError]);

  const helperText = !result
    ? '尚未 peel 完成，按钮禁用'
    : !hashOk
      ? 'hash 未通过：原文与审计包均不可下载，请检查来源或重新发射'
      : !manifest
        ? 'manifest 不可用：仅可下载原文，审计包按钮禁用'
        : `可下载：原文 / ZIP 审计包 / JSON 审计；签收人=${signerName || '未填写'}`;

  return (
    <div data-testid="download-panel" style={rowStyle}>
      <button
        type="button"
        data-testid="receiver-download-payload"
        style={{ ...buttonStyle, opacity: canDownloadPayload ? 1 : 0.5 }}
        disabled={!canDownloadPayload}
        title={canDownloadPayload ? '下载 peel 后的 payload 原文' : 'hash 未通过或未完成'}
        onClick={handleDownloadPayload}
      >
        下载原文
      </button>
      <button
        type="button"
        data-testid="receiver-download-audit-zip"
        style={{ ...buttonStyle, opacity: canDownloadBundle ? 1 : 0.5 }}
        disabled={!canDownloadBundle}
        title={
          canDownloadBundle
            ? '下载 ZIP 审计包（manifest.json + payload.bin + audit.json）'
            : 'manifest 不可用或 hash 未通过'
        }
        onClick={() => {
          void handleDownloadAuditZip();
        }}
      >
        下载审计包 (ZIP)
      </button>
      <button
        type="button"
        data-testid="receiver-download-audit-json"
        style={{ ...buttonStyle, opacity: canDownloadBundle ? 1 : 0.5 }}
        disabled={!canDownloadBundle}
        title={
          canDownloadBundle
            ? '下载审计 JSON（不带 payload.bin）'
            : 'manifest 不可用或 hash 未通过'
        }
        onClick={() => {
          void handleDownloadAuditJson();
        }}
      >
        下载审计 JSON
      </button>
      <span data-testid="download-panel-helper" style={noteStyle}>
        {helperText}
      </span>
    </div>
  );
}

export default DownloadPanel;
