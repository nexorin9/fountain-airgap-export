// 发射端 SPA：模板选择 + 参数约束 + 持续 QR 渲染。
//
// 章节标题顺序与模板字段对得上：模板下拉 → blockLen / fps / ecc 三个滑块 →
// 三个控制按钮（开始 / 暂停 / 重置） → 实时 QR 帧画布 + 错误条 + 描述行。
// 不充当 README 之外的「演示路径」营销段；只把可核对的状态摆给评审员。
//
// Task 33 拆分：参数滑块 / 校验 / 越界错误条迁至 ParamSliders.tsx；本页只
// 负责把状态挂到 QRFrameLoop、QRCanvas、wake-lock 三条主线上。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { QRCanvas } from '../../sender/qr-canvas.js';
import { QRFrameLoop, chooseQRVersion, type ProducedFrame } from '../../sender/qr-loop.js';
import {
  acquireScreenWakeLock,
  attachWakeLockLifecycle,
  createNoopWakeLock,
  type WakeLockSentinel,
} from '../../sender/wake-lock.js';
import { templates } from '../../evidence/templates.js';
import type { EvidenceTemplate } from '../../evidence/manifest.js';
import {
  ParamSliders,
  type EccValue,
  validateParams,
  MAX_PAYLOAD_BYTES,
  TEMPLATE_OPTIONS,
  ECC_OPTIONS,
  BLOCK_LEN_PRESETS,
} from './ParamSliders.js';

export { TEMPLATE_OPTIONS, ECC_OPTIONS, BLOCK_LEN_PRESETS, MAX_PAYLOAD_BYTES };

/**
 * Build a synthetic payload of the requested size for the chosen template.
 * Templates are deterministic and use <EXAMPLE_EVIDENCE> placeholders — no
 * real patient data is generated.
 */
export function buildPayload(template: EvidenceTemplate, targetBytes: number): Uint8Array {
  const fn = templates[template] as (bytes?: number) => Uint8Array;
  return fn(targetBytes);
}

/**
 * Compute the QR version that fits the chosen blockLen at the chosen ECC.
 * Returns null if the combination exceeds V40. The page surfaces this as a
 * blocking error — never silently truncates.
 */
export function resolveQRVersion(blockLen: number, ecc: EccValue): number | null {
  return chooseQRVersion(blockLen + 20, ecc); // 20 = HEADER_LEN
}

const panelStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
  padding: 16,
  fontFamily: 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
  maxWidth: 720,
};

const buttonStyle: CSSProperties = {
  padding: '6px 14px',
  borderRadius: 4,
  border: '1px solid #888',
  background: '#fff',
  cursor: 'pointer',
};

export interface SenderPageProps {
  /** Override the default 480px canvas size for testing. */
  canvasSize?: number;
  /** Override the default transmission fps used when not playing back tests. */
  defaultFps?: number;
  /**
   * Inject a deterministic payload source (used by tests to avoid RNG across
   * environments). When omitted, the page uses buildPayload().
   */
  payloadBuilder?: (template: EvidenceTemplate, bytes: number) => Uint8Array;
  /**
   * Override the initial `bytes` preset (default = rectify preset). Tests
   * use this to inject out-of-range values without depending on the slider.
   */
  initialBytes?: number;
}

/**
 * SenderPage — template + parameter + control panel wired to QRFrameLoop and
 * QRCanvas. The "start" button spawns a generation; "pause" stops frame
 * production (wake-lock held); "reset" bumps the generation and clears stats.
 *
 * The page deliberately avoids marketing-style "演示路径" / "30 秒 demo" copy.
 * It surfaces raw operational state: which template is selected, the QR
 * version the stream resolves to, the fps in use, and the FNV-1a of the
 * payload (so the receiver can verify byte equality).
 */
export function SenderPage({
  canvasSize = 480,
  defaultFps = 24,
  payloadBuilder,
  initialBytes,
}: SenderPageProps): JSX.Element {
  const [template, setTemplate] = useState<EvidenceTemplate>('rectify');
  const [bytes, setBytes] = useState<number>(initialBytes ?? TEMPLATE_OPTIONS[1]!.defaultBytes);
  const [blockLen, setBlockLen] = useState<number>(1024);
  const [fps, setFps] = useState<number>(defaultFps);
  const [ecc, setEcc] = useState<EccValue>('L');

  const [running, setRunning] = useState(false);
  const [frame, setFrame] = useState<ProducedFrame | null>(null);
  const [activeGeneration, setActiveGeneration] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState<{ seq: number; txFps: number }>({ seq: 0, txFps: 0 });

  const loopRef = useRef<QRFrameLoop | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);

  const payload = useMemo(() => {
    if (payloadBuilder) return payloadBuilder(template, bytes);
    return buildPayload(template, bytes);
  }, [template, bytes, payloadBuilder]);

  const qrVersion = useMemo(() => resolveQRVersion(blockLen, ecc), [blockLen, ecc]);
  const versionValid = qrVersion !== null;

  // ParamSliders-side validation; we surface a single consolidated error if any.
  const validationErrors = useMemo(
    () => validateParams({ bytes, blockLen, fps, ecc }),
    [bytes, blockLen, fps, ecc],
  );
  const hasValidationError = validationErrors.length > 0;

  /** Stop the in-flight loop (if any) without releasing the wake-lock. */
  const stopTimer = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  /** Hard-stop everything: timer, loop, wake-lock. */
  const teardown = useCallback(async () => {
    stopTimer();
    const loop = loopRef.current;
    loopRef.current = null;
    if (loop) await loop.stop();
    if (wakeLockRef.current) {
      try {
        await wakeLockRef.current.release();
      } catch {
        /* ignore */
      }
      wakeLockRef.current = null;
    }
  }, [stopTimer]);

  useEffect(() => {
    return () => {
      void teardown();
    };
  }, [teardown]);

  /**
   * Acquire a wake-lock when running and the page is visible. We use a small
   * lifecycle helper so the screen doesn't dim during long captures; the
   * full visibility-driven lifecycle with re-acquire-on-show lives in
   * src/sender/wake-lock.ts.
   */
  useEffect(() => {
    if (!running) return;
    let cancelled = false;
    void acquireScreenWakeLock().then((handle) => {
      if (cancelled) {
        void handle?.release();
        return;
      }
      wakeLockRef.current = handle ?? createNoopWakeLock();
    });
    const detach = attachWakeLockLifecycle({
      acquire: acquireScreenWakeLock,
      release: async (h) => {
        try {
          await h?.release();
        } catch {
          /* ignore */
        }
      },
    });
    return () => {
      cancelled = true;
      detach();
    };
  }, [running]);

  const handleStart = useCallback(async () => {
    setError(null);
    // Centralised guard: refuse to start when ParamSliders-side validation
    // reports any violation (blockLen V40 / fps / ecc / size).
    if (hasValidationError) {
      const first = validationErrors[0]!;
      setError(first.message);
      return;
    }
    if (!versionValid) {
      setError(`blockLen ${blockLen} 在 ECC ${ecc} 下超过 QR V40 上限`);
      return;
    }
    const loop = new QRFrameLoop({
      payload,
      blockLen,
      ecc,
      onFrame: (f) => {
        setFrame(f);
        setActiveGeneration(f.generation);
        setStats((s) => ({ seq: f.seq, txFps: fps }));
      },
      onError: (err) => {
        setError(err.message);
        void teardown();
        setRunning(false);
      },
    });
    loopRef.current = loop;
    try {
      await loop.start();
    } catch (err) {
      setError((err as Error).message);
      return;
    }
    setActiveGeneration(loop.generation);
    setRunning(true);
    const intervalMs = Math.max(1, Math.round(1000 / fps));
    timerRef.current = setInterval(() => {
      const cur = loopRef.current;
      if (!cur) return;
      cur.nextFrame();
    }, intervalMs);
  }, [hasValidationError, validationErrors, versionValid, blockLen, ecc, payload, fps, teardown]);

  const handlePause = useCallback(async () => {
    stopTimer();
    const loop = loopRef.current;
    if (loop) {
      loop.pause();
      await loop.stop();
    }
    loopRef.current = null;
    setRunning(false);
  }, [stopTimer]);

  const handleReset = useCallback(async () => {
    await teardown();
    setFrame(null);
    setStats({ seq: 0, txFps: 0 });
    setRunning(false);
  }, [teardown]);

  return (
    <div style={panelStyle} data-testid="sender-page">
      <h2 style={{ margin: 0 }}>发射端</h2>
      <p style={{ margin: 0, color: '#555' }}>
        评审员在隔离网下从一台设备看着另一台设备的屏幕，把脱敏证据原样
        peel 回去。
      </p>

      <ParamSliders
        template={template}
        bytes={bytes}
        blockLen={blockLen}
        fps={fps}
        ecc={ecc}
        disabled={running}
        onTemplateChange={(next) => {
          setTemplate(next);
          const preset = TEMPLATE_OPTIONS.find((o) => o.value === next);
          if (preset) setBytes(preset.defaultBytes);
        }}
        onBytesChange={setBytes}
        onBlockLenChange={setBlockLen}
        onFpsChange={setFps}
        onEccChange={setEcc}
      />

      <div style={{ display: 'flex', gap: 8 }}>
        <button
          type="button"
          data-testid="sender-start"
          style={{ ...buttonStyle, opacity: running ? 0.5 : 1 }}
          disabled={running}
          onClick={() => {
            void handleStart();
          }}
        >
          开始发射
        </button>
        <button
          type="button"
          data-testid="sender-pause"
          style={{ ...buttonStyle, opacity: running ? 1 : 0.5 }}
          disabled={!running}
          onClick={() => {
            void handlePause();
          }}
        >
          暂停
        </button>
        <button
          type="button"
          data-testid="sender-reset"
          style={buttonStyle}
          onClick={() => {
            void handleReset();
          }}
        >
          重置
        </button>
      </div>

      {error && <div
        style={{
          padding: 8,
          background: '#fee',
          color: '#900',
          borderRadius: 4,
          border: '1px solid #fbb',
        }}
        data-testid="sender-error"
      >
        {error}
      </div>}

      <div data-testid="sender-stats" style={{ fontFamily: 'monospace', fontSize: 13 }}>
        seq={stats.seq} · txFps={stats.txFps} · version={versionValid ? `V${qrVersion}` : '??'}
      </div>

      <QRCanvas
        frame={frame}
        activeGeneration={activeGeneration}
        size={canvasSize}
      />
    </div>
  );
}

export default SenderPage;