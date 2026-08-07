// Generation registry for the QR sender page.
//
// Each time sender settings change (template / blockLen / fps / ecc / size /
// restart), the stream's generation id is bumped. Any in-flight loop whose
// internal `generation` field no longer matches `Generation.id` is stale; the
// QR canvas renderer (src/sender/qr-canvas.tsx) drops frames whose
// `frame.generation !== activeGeneration`, so old loops exit quietly when
// settings change.
//
// ---- Migration provenance (Task 34 · adapt mode) ----
// Source: github_ref/decimen-optical-transfer/send/main.ts
//   - The upstream script wraps `startStream()` and increments a module-level
//     `generation` counter on every call. The renderer reads it via a
//     `requestAnimationFrame` callback and bails when stale.
//   - Same pattern is preserved here as an explicit `Generation` class so the
//     React sender page can hand `Generation.id` to QRCanvas as
//     `activeGeneration` and unit tests can pin the id without depending on
//     side-effecting start()/reset() ordering.
// Target: src/sender/generation-control.ts
// Migration status: ADAPTED — class wraps the counter + exposes hooks for
// the React layer; no DOM lookups at construction; safe to use in node.
// ---------------------------------------------------------------

import type { QRFrameLoop } from './qr-loop.js';

/**
 * Structural shape for any object exposing a mutable `generation` integer.
 * Used so `Generation.isStale()` / `syncLoop()` work for QRFrameLoop without
 * circular imports at type-level.
 */
export interface GenerationLike {
  generation: number;
}

/**
 * Side-effect hooks invoked by the registry at observable transitions. None
 * are required; pure callers can omit them entirely.
 */
export interface GenerationHooks {
  /** Fires after every successful `next()` with the new id (>= 1). */
  onBump?: (id: number) => void;
  /** Fires after `reset()` — id becomes 0. */
  onReset?: () => void;
}

/**
 * Lightweight generation registry. Tracks the "active generation id" for
 * the sender page in a way the React layer, the QR canvas renderer, and
 * unit tests can all consume uniformly.
 *
 * Pure by default: no DOM, no wake-lock, no scheduling. The React sender
 * page wires it together with `bumpGenerationForLoop()` on every settings
 * change so QRCanvas can drop mismatched frames.
 *
 * The class is single-instance by convention (the sender page owns one);
 * multiple instances are well-defined but the codebase uses one.
 */
export class Generation {
  private _id = 0;
  private readonly hooks: GenerationHooks;

  constructor(hooks: GenerationHooks = {}) {
    this.hooks = hooks;
  }

  /** Current active generation id. Starts at 0; first `next()` → 1. */
  get id(): number {
    return this._id;
  }

  /**
   * Advance to the next generation. Returns the new id (>= 1). Pure: the
   * only side effect is the optional `onBump` hook. The caller is
   * responsible for invoking the QRFrameLoop's `start()` either before or
   * after — both orders keep the QRFrameLoop's internal generation in
   * lockstep with `Generation.id` because both counters are monotonic per
   * sender event.
   */
  next(): number {
    this._id++;
    this.hooks.onBump?.(this._id);
    return this._id;
  }

  /**
   * True iff `loop.generation !== this.id`. Used by cleanup helpers and the
   * React sender page to decide whether a stale loop is still emitting
   * frames after a settings change.
   */
  isStale(loop: GenerationLike): boolean {
    return loop.generation !== this._id;
  }

  /**
   * Force a loop's `generation` field to the active id. Use when the caller
   * needs pinned ids outside the standard start() flow (tests, recovery
   * paths). Mutates the loop in place and returns it for chaining.
   */
  syncLoop<T extends GenerationLike>(loop: T): T {
    loop.generation = this._id;
    return loop;
  }

  /**
   * Reset to generation 0. Fires `onReset`. Does NOT touch any wake-lock —
   * the React layer coordinates wake-lock release with `bindVisibilityRelease`
   * (in wake-lock.ts) at page-hidden time.
   */
  reset(): void {
    this._id = 0;
    this.hooks.onReset?.();
  }
}

/**
 * Convenience: bump the registry and sync a freshly-built loop in one call.
 * Mirrors the upstream `startStream()` pattern (settings change → bump → new
 * encoder). Returns the new id and the same loop reference for chaining.
 */
export function bumpGenerationForLoop<T extends GenerationLike>(
  gen: Generation,
  loop: T,
): { id: number; loop: T } {
  const id = gen.next();
  gen.syncLoop(loop);
  return { id, loop };
}
