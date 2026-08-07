/**
 * 状态机转换守卫（pure-function 模块）
 *
 * 与 state-machine.ts 的 SessionStateMachine 保持等价语义，但以纯函数
 * transition(from, to, ctx) 形式提供，便于：
 *   - 在 UI reducer / 单步审计 / 历史回放场景直接调用
 *   - 在 audit-export 与 spec.md 的「拒绝条件」表格中作为权威转换表
 *   - 与现有 class 互不耦合，可单独单测
 *
 * 守卫规则：
 *   draft      --[manifestValid]-->                ready
 *   draft      --[!manifestValid|cameraBlocked]--> rejected
 *   ready      --[payloadMagicOk]-->              receiving
 *   ready      --[!manifestValid|cameraBlocked]--> rejected
 *   receiving  --[hashMatched & !crossSession]--> verified
 *   receiving  --[hash失败|crossSession|无权限]-->  rejected
 *   verified   --[signedBy非空 + 人工确认]-->      signed
 *   verified   --[人工复核不通过|补录问题]-->      rejected
 *
 * 任何其它 (from, to) 对均为「非法转换」，统一抛 StateTransitionError。
 */

import type { SessionState, TransitionContext } from '../state-machine.js';
import { StateTransitionError } from '../state-machine.js';

export interface TransitionResult {
  /** 转换后状态（恒等于 to） */
  state: SessionState;
  /** 转换原因（"ok" 或 rejection 的 reason） */
  reason: string;
  /** 该转换是否成功；false 表示应当路由到 rejected 而非 to */
  ok: boolean;
}

/**
 * 合法转换白名单 + 守卫矩阵（pure data）。
 * 表中每条边附带 guard name，guard name 与 assertGuardFor() 中的实现一一对应。
 */
interface EdgeRule {
  from: SessionState;
  to: SessionState;
  guard: GuardName;
}

type GuardName =
  | 'manifestForReady'
  | 'payloadMagicForReceiving'
  | 'hashForVerified'
  | 'signedByForSigned'
  | 'rejectionReasonFromDraft'
  | 'rejectionReasonFromReady'
  | 'rejectionReasonFromReceiving'
  | 'rejectionReasonFromVerified';

const LEGAL_EDGES: ReadonlyArray<EdgeRule> = [
  { from: 'draft', to: 'ready', guard: 'manifestForReady' },
  { from: 'draft', to: 'rejected', guard: 'rejectionReasonFromDraft' },
  { from: 'ready', to: 'receiving', guard: 'payloadMagicForReceiving' },
  { from: 'ready', to: 'rejected', guard: 'rejectionReasonFromReady' },
  { from: 'receiving', to: 'verified', guard: 'hashForVerified' },
  { from: 'receiving', to: 'rejected', guard: 'rejectionReasonFromReceiving' },
  { from: 'verified', to: 'signed', guard: 'signedByForSigned' },
  { from: 'verified', to: 'rejected', guard: 'rejectionReasonFromVerified' },
];

function cameraBlocked(ctx: TransitionContext): boolean {
  return ctx.cameraPermissionDenied === true && ctx.cameraFallbackUsed !== true;
}

/**
 * 单边守卫判断；返回 { ok, reason }。失败时不抛错，由调用方决定
 * 是抛 StateTransitionError 还是路由到 rejected。
 */
function assertGuardFor(
  guard: GuardName,
  from: SessionState,
  to: SessionState,
  ctx: TransitionContext,
): { ok: boolean; reason: string } {
  switch (guard) {
    case 'manifestForReady': {
      if (!ctx.manifestValid) return { ok: false, reason: 'manifest invalid' };
      if (cameraBlocked(ctx)) return { ok: false, reason: 'camera denied and no fallback' };
      return { ok: true, reason: 'manifest valid' };
    }
    case 'payloadMagicForReceiving': {
      if (!ctx.payloadMagicOk) return { ok: false, reason: 'payload magic mismatch' };
      if (cameraBlocked(ctx)) return { ok: false, reason: 'camera denied and no fallback' };
      return { ok: true, reason: 'payload magic ok' };
    }
    case 'hashForVerified': {
      if (!ctx.hashMatched) return { ok: false, reason: 'payload hash mismatch' };
      if (ctx.crossSessionMixed) return { ok: false, reason: 'cross-session frames mixed' };
      return { ok: true, reason: 'hash matched' };
    }
    case 'signedByForSigned': {
      if (!ctx.signedBy || ctx.signedBy.trim() === '') {
        return { ok: false, reason: 'signedBy required for sign-off' };
      }
      return { ok: true, reason: 'signed by reviewer' };
    }
    case 'rejectionReasonFromDraft': {
      // 必须有拒绝原因：manifest 失败或摄像头被禁且无 fallback
      const hasReason = !ctx.manifestValid || cameraBlocked(ctx);
      return hasReason ? { ok: true, reason: ctx.manifestValid ? 'camera blocked' : 'manifest invalid' } : { ok: false, reason: 'no rejection reason in ctx' };
    }
    case 'rejectionReasonFromReady': {
      // ready 阶段只可能因为 manifest 后续发现失败或摄像头被禁
      const hasReason = !ctx.manifestValid || cameraBlocked(ctx);
      return hasReason ? { ok: true, reason: ctx.manifestValid ? 'camera blocked' : 'manifest invalid' } : { ok: false, reason: 'no rejection reason in ctx' };
    }
    case 'rejectionReasonFromReceiving': {
      // 接收途中失败：hash 不一致、跨 session 混帧、摄像头被禁
      const hasReason = !ctx.hashMatched || ctx.crossSessionMixed || ctx.cameraPermissionDenied;
      return hasReason ? { ok: true, reason: 'receiving failure' } : { ok: false, reason: 'no rejection reason in ctx' };
    }
    case 'rejectionReasonFromVerified': {
      // 验证后人工复核不通过：可由摄像头权限或跨 session 触发
      const hasReason = ctx.cameraPermissionDenied || ctx.crossSessionMixed;
      return hasReason ? { ok: true, reason: 'human review rejected' } : { ok: false, reason: 'no rejection reason in ctx' };
    }
    default: {
      // 防御性：未识别的 guard 不应发生
      throw new StateTransitionError(`unknown guard ${String(guard)}`, from, to);
    }
  }
}

/**
 * 单步转换入口。
 *
 * @returns 成功时返回 { state: to, reason: 'ok', ok: true }
 *          失败时**抛** StateTransitionError（reason / from / to 可读）
 *
 * 调用方若需要「失败时静默路由到 rejected」，请使用 tryTransition()。
 */
export function transition(from: SessionState, to: SessionState, ctx: TransitionContext): TransitionResult {
  if (from === to) {
    throw new StateTransitionError(`illegal transition ${from} -> ${to} (self-loop)`, from, to);
  }
  const edge = LEGAL_EDGES.find((e) => e.from === from && e.to === to);
  if (!edge) {
    throw new StateTransitionError(`illegal transition ${from} -> ${to}`, from, to);
  }
  const verdict = assertGuardFor(edge.guard, from, to, ctx);
  if (!verdict.ok) {
    throw new StateTransitionError(verdict.reason, from, to);
  }
  return { state: to, reason: verdict.reason, ok: true };
}

/**
 * 「软」转换：失败时不抛错，而是返回 { ok: false, reason } 供调用方决定。
 *
 * 用于 UI 上显示「hash 失败，是否走 rejected？」之类需要先判断再路由的场景。
 */
export function tryTransition(from: SessionState, to: SessionState, ctx: TransitionContext): TransitionResult {
  if (from === to) {
    return { state: from, reason: `illegal transition ${from} -> ${to} (self-loop)`, ok: false };
  }
  const edge = LEGAL_EDGES.find((e) => e.from === from && e.to === to);
  if (!edge) {
    return { state: from, reason: `illegal transition ${from} -> ${to}`, ok: false };
  }
  const verdict = assertGuardFor(edge.guard, from, to, ctx);
  return { state: to, reason: verdict.reason, ok: verdict.ok };
}

/**
 * 暴露合法边表（只读），供 spec.md / 文档 / 测试统一引用。
 */
export function listLegalEdges(): ReadonlyArray<EdgeRule> {
  return LEGAL_EDGES;
}

/**
 * 显式补出非法转换示例（仅用于文档与 audit-export 的拒绝条件表）。
 */
export const ILLEGAL_TRANSITION_EXAMPLES: ReadonlyArray<{ from: SessionState; to: SessionState; reason: string }> = [
  { from: 'draft', to: 'signed', reason: 'must go through verified first' },
  { from: 'draft', to: 'verified', reason: 'must enter receiving then verified' },
  { from: 'ready', to: 'signed', reason: 'must enter receiving then verified first' },
  { from: 'ready', to: 'verified', reason: 'must enter receiving first' },
  { from: 'receiving', to: 'signed', reason: 'must verify hash first' },
  { from: 'signed', to: 'rejected', reason: 'signed is terminal' },
  { from: 'rejected', to: 'signed', reason: 'rejected is terminal' },
  { from: 'rejected', to: 'verified', reason: 'rejected is terminal' },
];
