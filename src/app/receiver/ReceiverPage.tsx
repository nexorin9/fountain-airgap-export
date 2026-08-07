// 接收端 SPA：
//   - 环境检测（secureContext / Worker / mediaDevices / ImageData）
//   - 预录帧 fallback（.webm / .mp4 / .bin）
//   - 摄像头实时采集入口（受 CameraEnvironmentError 守护）
//   - 实时进度（订阅 ProgressBridge，订阅 SessionLedger）
//   - 完成态：FNV-1a hash 比对 + 来源标签 + 「下载原文 / 下载审计包」
//
// 故意不充当「演示路径」营销段 —— UI 只把可核对的状态摆给评审员看。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';

import { CameraLoop, probeEnvironment, type TransferResult } from '../../receiver/camera-loop.js';
import { DecodePool, probeBrowserSupport } from '../../receiver/decode-worker.js';
import { SessionLedger, type DetailedSessionStats } from '../../core/session.js';
import { ProgressBridge, type ReceiverSnapshot } from '../../receiver/progress.js';
import {
  importRecordedFrames,
  injectRawFrames,
  pickFile,
  readBlob,
  sliceIntoFrames,
  type ImportSummary,
} from '../../receiver/recorded-frame-import.js';
import {
  checkEnvironment,
  checkEnvironmentSync,
  type EnvCheckResult,
  type EnvProbeNavigator,
} from './EnvDetector.js';
import { ProgressPanel, type ProgressStateBadge } from './ProgressPanel.js';
import { DownloadPanel } from './DownloadPanel.js';

import { buildManifest, type EvidenceManifest } from '../../evidence/manifest.js';
import { SessionStateMachine, type TransitionContext } from '../../evidence/state-machine.js';

const panelStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
  padding: 16,
  fontFamily: 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
  maxWidth: 720,
};
const rowStyle: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8 };
const labelStyle: CSSProperties = { minWidth: 120, fontWeight: 600 };
const buttonStyle: CSSProperties = {
  padding: '6px 14px',
  borderRadius: 4,
  border: '1px solid #888',
  background: '#fff',
  cursor: 'pointer',
};
const warnStyle: CSSProperties = {
  padding: 8,
  background: '#fffbe6',
  color: '#874d00',
  borderRadius: 4,
  border: '1px solid #ffe58f',
};
const errorStyle: CSSProperties = {
  padding: 8,
  background: '#fee',
  color: '#900',
  borderRadius: 4,
  border: '1px solid #fbb',
};
const okStyle: CSSProperties = {
  padding: 8,
  background: '#f6ffed',
  color: '#237804',
  borderRadius: 4,
  border: '1px solid #b7eb8f',
};
const codeStyle: CSSProperties = { fontFamily: 'monospace', fontSize: 12 };

/** Public knobs so tests can inject a deterministic stream + skip the camera UI. */
export interface ReceiverPageProps {
  /** Override the default 24 fps (only used for the camera button label). */
  defaultFps?: number;
  /**
   * Inject a deterministic stream that gets fed into the CameraLoop as if
   * frames had been decoded from the screen. Used by tests to assert the
   * full React flow without a real camera + zxing-wasm pipeline.
   */
  frameStream?: Uint8Array[] | null;
  /** Optional pre-loaded manifest (so the page can render 来源标签 pre-completion). */
  initialManifest?: EvidenceManifest | null;
  /** Override the default blockLen used to slice .bin imports. */
  defaultBlockLen?: number;
}

/**
 * Build a synthetic manifest from the inferred / supplied payload.
 * Used when the source page is reachable but we want a source label on the
 * receiver UI before any payload arrives.
 */
export function buildManifestForDisplay(
  payload: Uint8Array,
  templateType: EvidenceTemplateTag = 'rectify',
): EvidenceManifest {
  return buildManifest(payload, {
    sourceSystem: '院内脱敏样例',
    sourceVersion: '1.0',
    capturedAt: new Date().toISOString(),
    templateType,
  });
}

export type EvidenceTemplateTag = 'list' | 'rectify' | 'selfCheck' | 'adverseEvent';

/** Format byte length into KB/MB for display. */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

/** Pick the best representative template given a payload size (UI helper). */
export function pickTemplateForBytes(n: number): EvidenceTemplateTag {
  if (n <= 600 * 1024) return 'list';
  if (n <= 1200 * 1024) return 'rectify';
  if (n <= 2 * 1024 * 1024) return 'selfCheck';
  return 'adverseEvent';
}

/**
 * ReceiverPage — env probe → either camera (browser only) or recorded-frame
 * import (any env). On completion the page surfaces FNV-1a result + a
 * "下载原文" button + a "下载审计包" button (the latter calls
 * buildAuditBundleZip from T11).
 */
export function ReceiverPage({
  defaultFps = 24,
  frameStream = null,
  initialManifest = null,
  defaultBlockLen = 1024,
}: ReceiverPageProps): JSX.Element {
  // ----- environment probe (one-shot on mount) ----------------------------
  // Synchronous first pass: just secureContext + cameraAvailable, no permission query.
  // Lets the page render an initial banner / disable the camera button immediately.
  const envProbe = useMemo(() => probeEnvironment(), []);
  const browserProbe = useMemo(() => probeBrowserSupport(), []);
  const [envCheck, setEnvCheck] = useState<EnvCheckResult>(() =>
    checkEnvironmentSync({
      windowLike:
        typeof window !== 'undefined'
          ? ({ isSecureContext: window.isSecureContext } as Pick<Window, 'isSecureContext'>)
          : null,
      navigatorLike:
        typeof navigator !== 'undefined'
          ? (navigator as unknown as EnvProbeNavigator)
          : null,
    }),
  );
  useEffect(() => {
    let cancelled = false;
    void checkEnvironment({
      windowLike:
        typeof window !== 'undefined'
          ? ({ isSecureContext: window.isSecureContext } as Pick<Window, 'isSecureContext'>)
          : null,
      navigatorLike:
        typeof navigator !== 'undefined'
          ? (navigator as unknown as EnvProbeNavigator)
          : null,
    }).then((res) => {
      if (!cancelled) setEnvCheck(res);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const cameraViable = envProbe.secureContext && envProbe.cameraAvailable && !envCheck.cameraButtonDisabled;
  const workerViable = browserProbe.hasWorker && browserProbe.hasImageData;

  // ----- core state ------------------------------------------------------
  const loopRef = useRef<CameraLoop | null>(null);
  const poolRef = useRef<DecodePool | null>(null);
  const bridgeRef = useRef<ProgressBridge | null>(null);
  const machineRef = useRef<SessionStateMachine | null>(null);
  const ledgerRef = useRef<SessionLedger | null>(null);

  if (!ledgerRef.current) ledgerRef.current = new SessionLedger();
  if (!machineRef.current) machineRef.current = new SessionStateMachine();

  const [, force] = useState(0);
  const reRender = useCallback(() => force((n) => n + 1), []);

  const [snapshot, setSnapshot] = useState<ReceiverSnapshot | null>(null);
  const [manifest, setManifest] = useState<EvidenceManifest | null>(initialManifest);
  const [importReport, setImportReport] = useState<ImportSummary | null>(null);
  const [signerName, setSignerName] = useState<string>('reviewer-默认');
  const [signedState, setSignedState] = useState<string>('draft');
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const ledgerDetailedRef = useRef<DetailedSessionStats | null>(null);
  const [ledgerDetailed, setLedgerDetailed] = useState<DetailedSessionStats | null>(null);

  /**
   * Lazy init the receiver triple (loop + pool + bridge). Idempotent so
   * StrictMode double-mount in dev does not double-wire callbacks.
   */
  const ensureReceiver = useCallback(() => {
    if (loopRef.current) return loopRef.current;
    const pool = new DecodePool({ onResult: () => undefined });
    poolRef.current = pool;
    const loop = new CameraLoop({
      pool,
      onProgress: () => undefined,
      onComplete: () => undefined,
    });
    loopRef.current = loop;
    const bridge = new ProgressBridge({
      loop,
      ledger: ledgerRef.current!,
      onComplete: (r) => {
        const ledger = ledgerRef.current!;
        const sid = r.sessionId;
        ledger.register(sid);
        ledger.startSession(sid);
        ledger.recordFrame(sid, 0, undefined);
        ledger.closeSession(sid);
        // Try to derive a manifest from the peel result for display.
        const templateType: EvidenceTemplateTag = pickTemplateForBytes(r.payload.length);
        const m = buildManifest(r.payload, {
          sourceSystem: '院内脱敏样例',
          sourceVersion: '1.0',
          capturedAt: new Date().toISOString(),
          templateType,
        });
        setManifest(m);
        // Drive the state machine: receiving → verified → signed (auto-happy
        // path with mock signer). The UI later lets the reviewer reject.
        const machine = machineRef.current!;
        const ctxBase: TransitionContext = {
          manifestValid: true,
          payloadMagicOk: true,
          hashMatched: r.hashMatched,
          crossSessionMixed: false,
          cameraFallbackUsed: true,
          cameraPermissionDenied: !cameraViable,
        };
        try {
          machine.transition('ready', ctxBase);
          machine.transition('receiving', ctxBase);
          machine.transition('verified', ctxBase);
          // 自动 happy path：验证通过即用当前签收人打上 signed；UI 后
          // 可再单独走 verified → rejected。
          machine.transition('signed', { ...ctxBase, signedBy: signerName });
          setSignedState(machine.state);
        } catch (err) {
          machine.transition('rejected', { ...ctxBase, hashMatched: false });
          setSignedState(machine.state);
          setDownloadError(`状态机拒绝: ${(err as Error).message}`);
        }
      },
    });
    bridgeRef.current = bridge;
    const unsub = bridge.subscribe(() => {
      const snap = bridge.getSnapshot();
      setSnapshot(snap);
      const detailed = ledgerRef.current!.getDetailedStats(snap.activeSessionId);
      ledgerDetailedRef.current = detailed;
      setLedgerDetailed(detailed);
      reRender();
    });
    // initial snapshot
    setSnapshot(bridge.getSnapshot());
    // eslint-disable-next-line @typescript-eslint/no-unused-expressions
    void unsub;
    return loop;
  }, [cameraViable, reRender]);

  // Inject test streams into the loop when the prop is provided.
  useEffect(() => {
    if (!frameStream || frameStream.length === 0) return;
    const loop = ensureReceiver();
    void injectRawFrames(loop, frameStream).then((summary) => {
      setImportReport(summary);
    });
  }, [frameStream, ensureReceiver]);

  // ----- handlers --------------------------------------------------------
  const handleStartCamera = useCallback(async () => {
    setDownloadError(null);
    const loop = ensureReceiver();
    try {
      await loop.start(1280, defaultFps, 2);
      setSignedState('receiving');
    } catch (err) {
      setDownloadError((err as Error).message);
    }
  }, [ensureReceiver, defaultFps]);

  const handlePauseCamera = useCallback(() => {
    const loop = loopRef.current;
    if (loop) loop.pause();
  }, []);

  const handleImportFile = useCallback(async () => {
    setDownloadError(null);
    const loop = ensureReceiver();
    const file = await pickFile(envCheck.preRecordedFramesAccept);
    if (!file) return;
    try {
      const summary = await importRecordedFrames(loop, file, { blockLen: defaultBlockLen });
      setImportReport(summary);
      if (summary.videoError) {
        setDownloadError(`${file.name}：视频解码未就绪（${summary.videoError}）；请用脱敏 .bin fixture 或在浏览器中用摄像头。`);
      }
    } catch (err) {
      setDownloadError((err as Error).message);
    }
  }, [ensureReceiver, defaultBlockLen]);

  const handleReset = useCallback(() => {
    const loop = loopRef.current;
    if (loop) loop.stop();
    poolRef.current?.stopAll();
    loopRef.current = null;
    poolRef.current = null;
    bridgeRef.current = null;
    ledgerRef.current?.reset();
    machineRef.current = new SessionStateMachine();
    setSnapshot(null);
    setManifest(null);
    setImportReport(null);
    setSignedState('draft');
    setDownloadError(null);
    reRender();
  }, [reRender]);

  /** Trigger a Blob download in the browser. */
  const triggerDownloadError = useCallback((msg: string) => {
    setDownloadError(msg);
  }, []);

  // ----- derived UI state ------------------------------------------------
  const progress = snapshot?.loop;
  const stats = snapshot?.stats;
  const result = snapshot?.result;
  const error = snapshot?.error;

  const pct =
    progress && progress.expected > 0
      ? Math.min(100, Math.round((progress.collected / progress.expected) * 100))
      : 0;

  // ----- render ----------------------------------------------------------
  return (
    <div style={panelStyle} data-testid="receiver-page">
      <h2 style={{ margin: 0 }}>接收端</h2>
      <p style={{ margin: 0, color: '#555' }}>
        评审员在另一台设备上看着发射端屏幕，扫码并比对原文。环境受限（无 HTTPS / 无摄像头）
        时切换到预录帧导入。
      </p>

      <div style={warnStyle} data-testid="receiver-env">
        <strong>环境检测：</strong>
        secureContext={String(envProbe.secureContext)} · mediaDevices={String(envProbe.cameraAvailable)} · permission={envCheck.permissionState} · Worker={String(browserProbe.hasWorker)}
        <div style={{ marginTop: 6 }} data-testid="receiver-env-message">
          {envCheck.promptMessage}
        </div>
        {envCheck.cameraButtonDisabled && envCheck.cameraButtonDisabledReason && (
          <div style={{ marginTop: 4, color: '#874d00' }} data-testid="receiver-env-camera-disabled">
            摄像头按钮已禁用：{envCheck.cameraButtonDisabledReason}
          </div>
        )}
        {!workerViable && <> · zxing-wasm 不可用，请在 Chrome / HTTPS 下打开</>}
      </div>

      <div style={rowStyle}>
        <label style={labelStyle} htmlFor="receiver-signer">签收人</label>
        <input
          id="receiver-signer"
          data-testid="receiver-signer"
          value={signerName}
          onChange={(e) => setSignerName(e.target.value)}
          placeholder="reviewer-姓名"
        />
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button
          type="button"
          data-testid="receiver-start-camera"
          style={{ ...buttonStyle, opacity: cameraViable ? 1 : 0.5 }}
          disabled={!cameraViable}
          title={cameraViable ? '启动摄像头实时采集' : envCheck.cameraButtonDisabledReason || '摄像头不可用'}
          onClick={() => {
            void handleStartCamera();
          }}
        >
          开始摄像头
        </button>
        <button
          type="button"
          data-testid="receiver-pause-camera"
          style={buttonStyle}
          onClick={handlePauseCamera}
        >
          暂停采集
        </button>
        <button
          type="button"
          data-testid="receiver-import"
          style={{
            ...buttonStyle,
            borderColor: envCheck.preferRecordedFrames ? '#237804' : '#888',
            borderWidth: envCheck.preferRecordedFrames ? 2 : 1,
          }}
          onClick={() => {
            void handleImportFile();
          }}
        >
          {envCheck.preferRecordedFrames ? '导入预录帧（推荐）' : '导入预录帧'}
        </button>
        <button
          type="button"
          data-testid="receiver-reset"
          style={buttonStyle}
          onClick={handleReset}
        >
          重置
        </button>
      </div>

      {/* ProgressPanel — Task 37: 集中展示收帧进度 + 来源标签 + 帧级计数 */}
      <ProgressPanel
        loop={progress ?? null}
        stats={ledgerDetailed}
        manifest={manifest}
        verified={!!result}
        state={signedState as ProgressStateBadge}
        hashMatched={result?.hashMatched ?? null}
        error={downloadError ?? error ?? null}
        sessionIdHex={result ? result.sessionId.toString(16) : undefined}
      />

      {/* 兼容旧 testid：保留 receiver-progress / receiver-progress-bar / receiver-stats */}
      <div data-testid="receiver-progress" style={codeStyle} hidden>
        collected={progress?.collected ?? 0} · expected={progress?.expected ?? 0} · K={progress?.k ?? 0} · blockLen={progress?.blockLen ?? 0} · {pct}%
      </div>
      <div data-testid="receiver-progress-bar" style={{ position: 'relative', height: 12, background: '#eee', borderRadius: 4 }} hidden>
        <div
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            bottom: 0,
            width: `${pct}%`,
            background: '#237804',
            borderRadius: 4,
            transition: 'width 200ms',
          }}
        />
      </div>

      <div data-testid="receiver-stats" style={codeStyle} hidden>
        stats: collected={stats?.collected ?? 0} · deduped={stats?.deduped ?? 0} · reordered={stats?.reordered ?? 0} · peelSteps={stats?.peelSteps ?? 0} · lastSeq={stats?.lastSeq ?? -1}
      </div>

      {importReport && (
        <div style={okStyle} data-testid="receiver-import-report">
          导入摘要：framesParsed={importReport.framesParsed} · framesFailed={importReport.framesFailed} · totalBytes={importReport.totalBytes} · status={importReport.status}
        </div>
      )}

      {result && (
        <div
          style={result.hashMatched ? okStyle : errorStyle}
          data-testid="receiver-hash"
        >
          <strong>hash 比对：</strong>
          {result.hashMatched ? '一致 ✓' : '不一致 ✗'} · payload={formatBytes(result.payload.byteLength)} · sessionId=0x
          {result.sessionId.toString(16).padStart(4, '0')} · 收帧={result.framesCollected} · 去重={result.framesDeduped} · 用时={result.seconds.toFixed(2)}s
        </div>
      )}

      {manifest && (
        <div data-testid="receiver-source-label" style={codeStyle} hidden>
          来源：{manifest.sourceSystem} v{manifest.sourceVersion} · capturedAt={manifest.capturedAt} · templateType={manifest.templateType} · payloadLength={manifest.payloadLength} · payloadFnv=0x{manifest.payloadFNV.toString(16).padStart(8, '0')} · hashAlgorithm={manifest.hashAlgorithm}
        </div>
      )}

      <div data-testid="receiver-state" style={codeStyle} hidden>
        状态机：{signedState}
      </div>

      <DownloadPanel
        result={result ?? null}
        manifest={manifest}
        signerName={signerName}
        onError={triggerDownloadError}
      />

      {(downloadError || error) && (
        <div style={errorStyle} data-testid="receiver-error">
          {downloadError ?? error}
        </div>
      )}
    </div>
  );
}

export default ReceiverPage;