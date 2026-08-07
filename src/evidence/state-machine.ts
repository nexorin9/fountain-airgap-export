/**
 * 会话签收状态机：draft → ready → receiving → verified → signed | rejected
 *
 * 守卫规则：
 *   - draft → ready       : manifest 校验通过
 *   - ready → receiving   : payload magic 校验通过（payload 头 4 字节为已知魔数）
 *   - receiving → verified: payload hash 与 manifest.payloadFNV 一致
 *   - verified → signed   : 人工确认且 signedBy 非空
 *   - verified → rejected : hash 失败 / cross-session 混帧 / payload magic 错
 *   - 任何非法转换统一抛 RejectionError（含 reason 与 ctx 摘要）
 */

export type SessionState =
  | 'draft'
  | 'ready'
  | 'receiving'
  | 'verified'
  | 'signed'
  | 'rejected';

export interface TransitionContext {
  manifestValid: boolean;
  payloadMagicOk: boolean;
  hashMatched: boolean;
  crossSessionMixed: boolean;
  cameraFallbackUsed: boolean;
  cameraPermissionDenied: boolean;
  signedBy?: string;
}

export interface RejectionError extends Error {
  reason: string;
  from: SessionState;
  to: SessionState;
}

export class StateTransitionError extends Error implements RejectionError {
  reason: string;
  from: SessionState;
  to: SessionState;
  constructor(reason: string, from: SessionState, to: SessionState) {
    super(`state transition ${from} → ${to} rejected: ${reason}`);
    this.name = 'StateTransitionError';
    this.reason = reason;
    this.from = from;
    this.to = to;
  }
}

interface InternalHistoryEntry {
  from: SessionState;
  to: SessionState;
  reason: string;
  at: number;
}

const PAYLOAD_MAGIC_OK_DEFAULT = true; // 由调用方显式注入

export class SessionStateMachine {
  private current: SessionState = 'draft';
  private history: InternalHistoryEntry[] = [];

  get state(): SessionState {
    return this.current;
  }

  getHistory(): ReadonlyArray<InternalHistoryEntry> {
    return this.history.slice();
  }

  /** 允许的合法转换白名单。其它转换一律抛错。 */
  private isLegalTransition(from: SessionState, to: SessionState): boolean {
    if (from === 'draft' && to === 'ready') return true;
    if (from === 'ready' && to === 'receiving') return true;
    if (from === 'ready' && to === 'rejected') return true; // manifest 验证失败可直达 rejected
    if (from === 'draft' && to === 'rejected') return true; // draft 阶段任何校验失败可直达 rejected
    if (from === 'receiving' && to === 'verified') return true;
    if (from === 'receiving' && to === 'rejected') return true;
    if (from === 'verified' && to === 'signed') return true;
    if (from === 'verified' && to === 'rejected') return true;
    return false;
  }

  /** 顶层转换入口；ctx 用于守卫判断。 */
  transition(to: SessionState, ctx: TransitionContext): SessionState {
    const from = this.current;
    if (!this.isLegalTransition(from, to)) {
      throw new StateTransitionError(`illegal transition ${from} -> ${to}`, from, to);
    }
    this.assertGuard(from, to, ctx);

    this.current = to;
    this.history.push({ from, to, reason: 'ok', at: Date.now() });
    return this.current;
  }

  /** 针对每条边实现守卫；不满足则抛 StateTransitionError。 */
  private assertGuard(from: SessionState, to: SessionState, ctx: TransitionContext): void {
    // 通用前置：摄像头权限被拒且未走 fallback 的会话不得进入 ready 之后的任何「成功」路径
    const cameraBlocked = ctx.cameraPermissionDenied && !ctx.cameraFallbackUsed;

    // draft → ready
    if (from === 'draft' && to === 'ready') {
      if (!ctx.manifestValid) throw new StateTransitionError('manifest invalid', from, to);
      if (cameraBlocked) throw new StateTransitionError('camera denied and no fallback', from, to);
    }

    // ready → receiving
    if (from === 'ready' && to === 'receiving') {
      if (!ctx.payloadMagicOk) throw new StateTransitionError('payload magic mismatch', from, to);
      if (cameraBlocked) throw new StateTransitionError('camera denied and no fallback', from, to);
    }

    // ready → rejected（manifest 失败路径）
    if (from === 'ready' && to === 'rejected') {
      if (ctx.manifestValid && !cameraBlocked) {
        throw new StateTransitionError('no rejection reason in ctx', from, to);
      }
    }

    // draft → rejected
    if (from === 'draft' && to === 'rejected') {
      if (ctx.manifestValid && !cameraBlocked) {
        throw new StateTransitionError('no rejection reason in ctx', from, to);
      }
    }

    // receiving → verified
    if (from === 'receiving' && to === 'verified') {
      if (!ctx.hashMatched) throw new StateTransitionError('payload hash mismatch', from, to);
      if (ctx.crossSessionMixed) throw new StateTransitionError('cross-session frames mixed', from, to);
    }

    // receiving → rejected
    if (from === 'receiving' && to === 'rejected') {
      if (ctx.hashMatched && !ctx.crossSessionMixed && !ctx.cameraPermissionDenied) {
        throw new StateTransitionError('no rejection reason in ctx', from, to);
      }
    }

    // verified → signed：必须人工签收
    if (from === 'verified' && to === 'signed') {
      if (!ctx.signedBy || ctx.signedBy.trim() === '') {
        throw new StateTransitionError('signedBy required for sign-off', from, to);
      }
    }

    // verified → rejected（人工拒收 / 复核不通过）
    if (from === 'verified' && to === 'rejected') {
      if (ctx.hashMatched && !ctx.cameraPermissionDenied && !ctx.crossSessionMixed) {
        throw new StateTransitionError('no rejection reason in ctx', from, to);
      }
    }
  }

  /** 便捷方法：成功路径串联，失败抛出原因。 */
  runHappyPath(ctx: TransitionContext & { signedBy: string }): SessionState {
    this.transition('ready', { ...ctx });
    this.transition('receiving', { ...ctx });
    this.transition('verified', { ...ctx });
    return this.transition('signed', { ...ctx });
  }

  /** 便捷方法：失败直达 rejected。 */
  reject(ctx: TransitionContext, reason: SessionState = this.current): SessionState {
    return this.transition('rejected', { ...ctx, manifestValid: false, hashMatched: false });
  }
}

export const DEFAULT_CTX_OK: TransitionContext = {
  manifestValid: true,
  payloadMagicOk: true,
  hashMatched: true,
  crossSessionMixed: false,
  cameraFallbackUsed: false,
  cameraPermissionDenied: false,
  signedBy: 'reviewer@example.org',
};