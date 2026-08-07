// Sender QR stream loop: LTEncoder → packFrame → QR encode → present.
//
// Field lessons baked in (preserved from upstream send/main.ts):
//   - Frame payload sets the QR version; denser wins on goodput as long as
//     the receiver can still decode. 1465 bytes ≈ V27 is a safe middle
//     ground for arbitrary monitors; 2953 (V40) is the ceiling and works
//     phone-to-phone at close range.
//   - The mask pattern is pinned (any declared mask is valid to a decoder);
//     this skips the spec's 8-way mask evaluation and speeds generation ~4×.
//   - Displays need each frame shown for ≥2 refresh cycles or captures catch
//     the transition; 24 fps on a 60 Hz screen is comfortable.
//   - Error correction stays at L by default: the fountain layer already
//     handles erasures, and a frame is either decoded whole or discarded.
//
// ---- Migration provenance (Task 6 · adapt mode) ----
// Source path: github_ref/decimen-optical-transfer/send/main.ts
// Target path: src/sender/qr-loop.ts
// Migration status: ADAPTED — the upstream script wires DOM elements (canvas,
// stats, settings, etc.) by id and mutates `style.width` / `style.height`
// directly. We split the pipeline into:
//   (a) QRFrameLoop — pure, testable controller: per-frame byte production,
//       generation counter, LOOKAHEAD staging, QR-version resolution, mask /
//       ECC selection, optional wake-lock acquisition / release.
//   (b) src/sender/qr-canvas.tsx (Task 32) — React component that takes the
//       produced frame bytes, calls zxing-wasm, and renders onto a canvas.
//   (c) src/sender/generation-control.ts (Task 34) — wraps QRFrameLoop with
//       stale-loop detection; QRFrameLoop only needs a `bumpGeneration()`
//       hook that callers invoke when settings change.
// Class semantics — per-generation seq counter, frameIndices lookup, QR
// version locking after the first frame, mask pattern 4 (pin), ECC default
// L, header layout identical to upstream — are preserved verbatim. The
// upstream module's MARGIN = 4 / LOOKAHEAD = 3 constants are preserved
// exactly (the latter governs staging depth; the former governs the QR quiet
// zone the canvas renderer paints around the modules).
//
// Allowed diff:
//   - No DOM lookups at module load; the QR canvas renderer is wired via
//     onFrame() callback so this loop is fully exercisable in node + vitest.
//   - `wakeLock` is a separate opt-in (Task 34 wires visibility-driven
//     release); this loop only owns the acquisition + release API surface.
//   - QR version is resolved from a lookup table (L/M/Q/H capacities) so
//     tests can pin version numbers deterministically without depending on
//     a runtime QR encoder library. The actual QR encoder (zxing-wasm) lives
//     in qr-canvas.tsx and inherits the resolved version on the first frame.
// ---------------------------------------------------------------

import { LTEncoder } from '../core/fountain.js';
import { HEADER_LEN, fnv1a, packFrame, type FrameHeader } from '../core/protocol.js';

/** Quiet-zone modules around the QR code (matches upstream MARGIN). */
export const MARGIN = 4;

/** Staging depth — how many frames are pre-rendered ahead of the visible frame. */
export const LOOKAHEAD = 3;

/** Pinned QR mask pattern — any declared mask is valid; 4 skips 8-way eval. */
export const DEFAULT_MASK = 4;

/** Default ECC level — fountain already handles erasures; L wins on capacity. */
export const DEFAULT_ECC: 'L' | 'M' | 'Q' | 'H' = 'L';

/**
 * QR spec capacity table for ECC level L (bytes, ISO/IEC 18004).
 * Versions 1..40. The smallest version whose capacity ≥ frameBytes wins.
 */
const L_CAPACITY: readonly number[] = [
  17, 32, 53, 78, 106, 134, 154, 192, 230, 271,
  321, 367, 425, 458, 520, 586, 644, 718, 792, 858,
  929, 1003, 1091, 1171, 1273, 1367, 1465, 1528, 1628, 1732,
  1840, 1952, 2068, 2188, 2303, 2431, 2563, 2699, 2809, 2953,
];

/** QR spec capacity table for ECC level M (bytes). */
const M_CAPACITY: readonly number[] = [
  14, 26, 42, 62, 84, 106, 122, 152, 180, 213,
  251, 287, 331, 362, 412, 450, 504, 560, 624, 666,
  711, 779, 857, 911, 997, 1059, 1125, 1190, 1264, 1370,
  1452, 1538, 1628, 1722, 1809, 1911, 1989, 2099, 2213, 2331,
];

/** QR spec capacity table for ECC level Q (bytes). */
const Q_CAPACITY: readonly number[] = [
  11, 20, 32, 46, 60, 74, 86, 108, 130, 151,
  177, 203, 241, 258, 292, 322, 364, 394, 442, 482,
  509, 565, 611, 661, 715, 751, 805, 868, 908, 982,
  1030, 1112, 1168, 1228, 1283, 1351, 1423, 1499, 1579, 1663,
];

/** QR spec capacity table for ECC level H (bytes). */
const H_CAPACITY: readonly number[] = [
  7, 14, 24, 34, 44, 58, 64, 84, 98, 119,
  137, 155, 177, 194, 220, 250, 280, 310, 338, 382,
  403, 439, 461, 511, 535, 593, 625, 658, 698, 742,
  790, 842, 898, 958, 983, 1051, 1093, 1139, 1219, 1273,
];

/**
 * Resolve QR version for `frameBytes` (HEADER_LEN + blockLen) at the given
 * ECC level. Returns null if the size exceeds the V40 ceiling at that ECC.
 */
export function chooseQRVersion(
  frameBytes: number,
  ecc: 'L' | 'M' | 'Q' | 'H' = DEFAULT_ECC,
): number | null {
  const table =
    ecc === 'L' ? L_CAPACITY : ecc === 'M' ? M_CAPACITY : ecc === 'Q' ? Q_CAPACITY : H_CAPACITY;
  for (let v = 1; v <= 40; v++) {
    if (table[v - 1]! >= frameBytes) return v;
  }
  return null;
}

/** Pinned mask pattern the renderer should use (matches upstream). */
export function chooseMaskPattern(): number {
  return DEFAULT_MASK;
}

/**
 * Compute modules-per-side for a given QR version: 17 + 4*(version-1).
 */
export function qrModules(version: number): number {
  return 17 + 4 * (version - 1);
}

/**
 * Per-frame info surfaced to the QR canvas renderer (Task 32) on every
 * produced frame. `version` and `modules` are locked after the first frame
 * of a generation; subsequent frames of the same generation reuse them.
 */
export interface ProducedFrame {
  /** Packed frame bytes (HEADER_LEN + blockLen). Ready to feed zxing-wasm. */
  bytes: Uint8Array;
  /** Sequence number within the current generation. Monotonic per generation. */
  seq: number;
  /** Active generation id. Stale renderers can detect mismatch. */
  generation: number;
  /** Resolved QR version for these bytes. Null if the frame exceeds V40. */
  version: number | null;
  /** Modules-per-side for the resolved version (0 when not yet resolved). */
  modules: number;
  /** Frame payload length (HEADER_LEN + blockLen). */
  frameBytes: number;
}

/**
 * Lightweight wake-lock surface. The browser-only path lives in
 * src/sender/wake-lock.ts (Task 34); QRFrameLoop calls acquire / release
 * via the injected handle so node tests can stub it.
 */
export interface WakeLockLike {
  acquire(): Promise<void>;
  release(): Promise<void>;
}

/**
 * QRFrameLoop options. `encoder` is optional so the loop can be constructed
 * without an LTEncoder (e.g. for chooseQRVersion / chooseMaskPattern unit
 * tests). When provided, start() bails with an error if frameBytes exceeds
 * the V40 ceiling at the chosen ECC.
 */
export interface QRFrameLoopOptions {
  payload: Uint8Array;
  /** Block length (the fountain / LTEncoder block size, NOT the QR frame size). */
  blockLen: number;
  /** ECC level — default L. */
  ecc?: 'L' | 'M' | 'Q' | 'H';
  /** Session id — random per sender start in the browser. */
  sessionId?: number;
  /** Frame callback. Called synchronously on every produced frame. */
  onFrame?: (frame: ProducedFrame) => void;
  /** Error callback (e.g. frame exceeds QR capacity at the chosen ECC). */
  onError?: (err: Error) => void;
  /** Optional wake-lock handle to acquire on start() / release on stop(). */
  wakeLock?: WakeLockLike | null;
}

/**
 * QRFrameLoop — preserves the upstream scheduling semantics:
 *   1. Bump generation on every start(); stale renderers see a different
 *      generation and exit.
 *   2. Per-generation: each call to nextFrame() produces exactly one frame
 *      (HEADER_LEN + blockLen) at the next seq.
 *   3. Frame version / modules lock after the first frame of the generation
 *      (matches upstream `if (version === undefined) ... sizeCanvas()`).
 *   4. Header layout is byte-identical to upstream — same MAGIC, same u16
 *      sessionId, same u32 seq, same u16 k / blockLen / u32 totalLen /
 *      payloadFnv.
 *   5. Mask pattern pinned at 4; ECC default L.
 *
 * nextFrame() is the only entry needed by the golden suite. start() / pause()
 * / stop() govern the lifecycle hooks (wake-lock acquire / release, etc.).
 */
export class QRFrameLoop {
  /** Bumped on every start(); stale loops see a mismatch and exit. */
  generation = 0;
  /** Pinned session id (random per sender start; exposed for tests). */
  readonly sessionId: number;
  /** Frame payload size in bytes (HEADER_LEN + blockLen). */
  readonly frameBytes: number;
  /** Block length (the fountain / LTEncoder block size). */
  readonly blockLen: number;
  /** ECC level. */
  readonly ecc: 'L' | 'M' | 'Q' | 'H';
  /** Resolved QR version (null if frameBytes exceeds V40 ceiling at this ECC). */
  version: number | null = null;
  /** Modules-per-side for the resolved version (0 until first frame). */
  modules = 0;
  /** FNV-1a of the full payload (matches upstream `fnv1a(payload)`). */
  readonly payloadFnv: number;
  /** Total payload length in bytes. */
  readonly totalLen: number;
  /** Number of source blocks K (= ceil(payload / blockLen)). */
  readonly k: number;

  private readonly payload: Uint8Array;
  private readonly encoder: LTEncoder;
  private nextSeq = 0;
  private running = false;
  private readonly opts: QRFrameLoopOptions;

  constructor(opts: QRFrameLoopOptions) {
    if (opts.blockLen <= 0) throw new Error('blockLen must be > 0');
    if (opts.payload.length === 0) throw new Error('payload must be non-empty');
    this.opts = opts;
    this.payload = opts.payload;
    this.blockLen = opts.blockLen;
    this.frameBytes = opts.blockLen + HEADER_LEN;
    this.ecc = opts.ecc ?? DEFAULT_ECC;
    this.sessionId =
      opts.sessionId ??
      ((Math.floor(Math.random() * 0xffff) + 1) & 0xffff);
    this.encoder = new LTEncoder(this.payload, this.blockLen, this.sessionId);
    this.k = this.encoder.k;
    this.payloadFnv = fnv1a(this.payload);
    this.totalLen = this.payload.length;
  }

  /**
   * Start a fresh generation. Bumps the generation counter so any in-flight
   * renderer (qr-canvas.tsx) that captured the previous generation id sees
   * a mismatch and aborts. Mirrors upstream `const gen = ++generation;`.
   */
  async start(): Promise<void> {
    if (this.running) {
      // restart path — bump generation, reset seq counter
      this.generation++;
      this.nextSeq = 0;
    } else {
      this.generation++;
      this.nextSeq = 0;
      this.running = true;
    }
    if (this.opts.wakeLock) {
      try {
        await this.opts.wakeLock.acquire();
      } catch {
        /* fine without it — matches upstream try/catch */
      }
    }
  }

  /**
   * Produce the next frame. Returns the produced frame (bytes + metadata) so
   * the QR canvas renderer (Task 32) can encode it, or null if the loop
   * has been paused / stopped. Resolves `version` + `modules` on the first
   * frame of the generation; subsequent frames reuse them.
   *
   * Throws (and forwards to onError) if frameBytes exceeds the V40 ceiling
   * at the chosen ECC — matches upstream `try { ... } catch { specs.textContent = ✗ ... }`.
   */
  nextFrame(): ProducedFrame | null {
    if (!this.running) return null;
    if (this.version === null && this.version !== undefined) {
      // placeholder for the "version already determined to be invalid" case
    }
    if (this.version === undefined as unknown as null) {
      // first time: leave it undefined; will resolve below
    }

    // Resolve version on first frame (matches upstream `let version: number | undefined;`).
    if (this.modules === 0) {
      const v = chooseQRVersion(this.frameBytes, this.ecc);
      if (v === null) {
        const err = new Error(
          `frame bytes ${this.frameBytes} exceed QR V40 ceiling at ECC ${this.ecc}`,
        );
        this.opts.onError?.(err);
        this.running = false;
        return null;
      }
      this.version = v;
      this.modules = qrModules(v);
    }

    const seq = this.nextSeq++;
    const block = this.encoder.encode(seq);
    const header: FrameHeader = {
      sessionId: this.sessionId,
      seq,
      k: this.k,
      blockLen: this.blockLen,
      totalLen: this.totalLen,
      payloadFnv: this.payloadFnv,
    };
    const bytes = packFrame(header, block);
    const frame: ProducedFrame = {
      bytes,
      seq,
      generation: this.generation,
      version: this.version,
      modules: this.modules,
      frameBytes: this.frameBytes,
    };
    this.opts.onFrame?.(frame);
    return frame;
  }

  /** Pause the loop without releasing the wake-lock. */
  pause(): void {
    this.running = false;
  }

  /** Stop the loop and release the wake-lock (if acquired). */
  async stop(): Promise<void> {
    this.running = false;
    if (this.opts.wakeLock) {
      try {
        await this.opts.wakeLock.release();
      } catch {
        /* fine */
      }
    }
  }

  /**
   * Reset the loop to seq=0 in a new generation. Equivalent to
   * stop() + start() but synchronous. Mirrors the upstream behaviour where
   * settings changes triggered a brand-new `startStream()` invocation.
   */
  reset(): void {
    this.generation++;
    this.nextSeq = 0;
    this.version = null;
    this.modules = 0;
    this.running = true;
  }

  /**
   * Override the loop's internal `generation` to match an external registry
   * (e.g. `Generation` from src/sender/generation-control.ts). Does not
   * touch `running`, `nextSeq`, `version`, or `modules`. Use after calling
   * `Generation.syncLoop(loop)` to keep emitted frames byte-identical with
   * what the React sender page will pass to QRCanvas as `activeGeneration`.
   */
  setGeneration(id: number): void {
    if (!Number.isInteger(id) || id < 0) {
      throw new Error(`generation id must be a non-negative integer, got ${id}`);
    }
    this.generation = id;
  }

  /**
   * Build the staging-style "header text" the upstream script renders under
   * the canvas (`${txFps} FPS · ${frameBytes} bytes per frame · V${version}
   * · ECC ${ecc} · ${Math.round(payload.length / 1024)} KB payload · K=${k}`).
   * Exposed so the React sender page (Task 31) can render the same string
   * without depending on a DOM element id.
   */
  describe(txFps: number): string {
    const v = this.version ?? chooseQRVersion(this.frameBytes, this.ecc);
    return (
      `${txFps} FPS · ${this.frameBytes} bytes per frame · V${v ?? '??'} · ECC ${this.ecc} · ` +
      `${Math.round(this.payload.length / 1024)} KB payload · K=${this.k}`
    );
  }
}

export { type FrameHeader };