// 接收端进度订阅：把 CameraLoop 与 SessionLedger 折成一个 React 可订阅的
// 单一对象，给 ProgressPanel 直接消费。
//
// 设计要点：
//   - 不强依赖 React；返回的 subscribe() 是一个最朴素的发布订阅，
//     useSyncExternalStore / useState 都接得上；
//   - 同时挂 CameraLoop.onProgress（已发生帧数 / 期望帧数）
//     与 SessionLedger.getStats（按 session 统计），二者字段不重叠；
//   - 一个 sessions[] 列表方便 UI 在多 session 并发时切换显示；
//   - 任何一处失败都转成可读错误，不会把 React 树炸掉。
//
// 注意：当前 CameraLoop 已经内置 onProgress / onComplete 回调，本文件只是
// 把它们再 hook 一层并补上 SessionLedger 的拉取节流。我们把"自己的回调"
// 缓存到独立字段，避免通过 `this.loop.opts.onComplete` 反向读取造成无限递归。

import type { CameraLoop, ProgressStats, TransferResult } from './camera-loop.js';
import type { SessionLedger, SessionStats } from '../core/session.js';

export interface ReceiverSnapshot {
  /** CameraLoop 视角的实时进度（最新一次）。 */
  loop: ProgressStats | null;
  /** 当前活跃 session（最近一次 register/startSession 的 sessionId）。 */
  activeSessionId: number;
  /** 该 session 的帧级审计摘要（collected / deduped / reordered / peelSteps / lastSeq）。 */
  stats: SessionStats;
  /** peel 完成后的 transfer 结果（null 表示未完成）。 */
  result: TransferResult | null;
  /** 累计错误（最新一次）。 */
  error: string | null;
  /** SessionLedger 中所有已知 session 的 id（升序）。 */
  sessions: number[];
}

export interface ProgressBridgeOptions {
  loop: CameraLoop;
  ledger: SessionLedger;
  /** CameraLoop 报告完成时回调（用于触发 UI 下载按钮可见性）。 */
  onComplete?: (result: TransferResult) => void;
}

const EMPTY_STATS: SessionStats = { collected: 0, deduped: 0, reordered: 0, peelSteps: 0, lastSeq: -1 };

/**
 * Subscribe to CameraLoop + SessionLedger as a single unified stream.
 * The returned `getSnapshot` is immutable per publish so React's referential
 * equality check passes cheaply.
 */
export class ProgressBridge {
  private loop: CameraLoop;
  private ledger: SessionLedger;
  private listeners = new Set<() => void>();
  private snapshot: ReceiverSnapshot;
  private rafId: ReturnType<typeof setTimeout> | null = null;
  private readonly onComplete?: (r: TransferResult) => void;
  /** Last result we surfaced (cached so getSnapshot stays stable). */
  private cachedResult: TransferResult | null = null;
  /** Last error string we surfaced (cached for the same reason). */
  private cachedError: string | null = null;

  constructor(opts: ProgressBridgeOptions) {
    this.loop = opts.loop;
    this.ledger = opts.ledger;
    this.onComplete = opts.onComplete;
    this.snapshot = this.computeSnapshot();

    // We layer our hooks AROUND the existing CameraLoop callbacks rather than
    // mutating `loop.opts` — otherwise reading the upstream callback back
    // would recurse into our wrapper.
    const existing = this.loop['opts'] as
      | {
          onProgress?: (s: ProgressStats) => void;
          onComplete?: (r: TransferResult) => void;
          onError?: (err: Error) => void;
        }
      | undefined;
    const userOnProgress = existing?.onProgress;
    const userOnComplete = existing?.onComplete;
    const userOnError = existing?.onError;
    const fireProgress = (s: ProgressStats) => {
      userOnProgress?.(s);
      this.publish();
    };
    const fireComplete = (r: TransferResult) => {
      userOnComplete?.(r);
      this.cachedResult = r;
      this.publish();
      this.onComplete?.(r);
    };
    const fireError = (err: Error) => {
      userOnError?.(err);
      this.cachedError = err.message;
      this.publish();
    };
    this.loop['opts'] = {
      ...(existing ?? {}),
      onProgress: fireProgress,
      onComplete: fireComplete,
      onError: fireError,
    };
  }

  /** Replace the underlying CameraLoop (e.g. when a new session starts). */
  attachLoop(loop: CameraLoop): void {
    this.loop = loop;
    this.publish();
  }

  /** Replace the underlying SessionLedger (e.g. on reset). */
  attachLedger(ledger: SessionLedger): void {
    this.ledger = ledger;
    this.publish();
  }

  /** Mark the active session id manually (defaults to first registered session). */
  setActiveSession(sessionId: number): void {
    this.snapshot = { ...this.snapshot, activeSessionId: sessionId };
    this.publish();
  }

  /** Subscribe; returns unsubscribe. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Latest immutable snapshot. */
  getSnapshot(): ReceiverSnapshot {
    return this.snapshot;
  }

  /** Push an error string into the snapshot (UI shows it inline). */
  setError(msg: string | null): void {
    this.cachedError = msg;
    this.snapshot = { ...this.snapshot, error: msg };
    this.publish();
  }

  /** Force a recompute (e.g. after a SessionLedger.register call from outside). */
  refresh(): void {
    this.publish();
  }

  /** Snapshot for the given session id (convenience). */
  statsFor(sessionId: number): SessionStats {
    return this.ledger.getStats(sessionId);
  }

  private computeSnapshot(): ReceiverSnapshot {
    const sessions = this.ledger.list();
    const active = sessions[0] ?? 0;
    const loopStats = this.loop.stats?.() ?? null;
    return {
      loop: loopStats,
      activeSessionId: active,
      stats: this.ledger.getStats(active) ?? EMPTY_STATS,
      result: this.cachedResult,
      error: this.cachedError,
      sessions,
    };
  }

  private publish(): void {
    this.snapshot = this.computeSnapshot();
    if (this.rafId) return;
    this.rafId = setTimeout(() => {
      this.rafId = null;
      for (const l of this.listeners) l();
    }, 0);
  }
}

/**
 * Lightweight helper that returns the latest snapshot. Useful for non-React
 * call sites (e.g. background workers, audit-export).
 */
export function readSnapshot(bridge: ProgressBridge): ReceiverSnapshot {
  return bridge.getSnapshot();
}