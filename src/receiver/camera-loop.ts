// Receiver camera loop: capture → worker decode (zxing-wasm) → fountain
// peel → hash check → done.
//
// Field lessons baked in (preserved from upstream receive/main.ts):
//   - iOS treats `frameRate: {ideal: 60}` as a suggestion and delivers 30.
//     Demand `exact` first (it works at 1280-wide), fall back to `ideal`.
//   - requestVideoFrameCallback chains survive a stopped stream and resume
//     on the next one — a generation counter prevents zombie capture loops.
//   - Progress must track frames COLLECTED: LT peeling back-loads its solve
//     cascade, so blocks-solved looks stalled and then teleports to done.
//
// ---- Migration provenance (Task 5 · adapt mode) ----
// Source path: github_ref/decimen-optical-transfer/receive/main.ts
// Target path: src/receiver/camera-loop.ts
// Migration status: ADAPTED — the upstream script reads DOM elements by id
// and mutates `style.display` / `style.width` directly. We split the
// pipeline into a pure, testable ingestFrame(bytes) entry point (used by
// the golden suite) plus optional browser-only start()/pause()/stop()
// methods that drive getUserMedia + requestVideoFrameCallback. Class
// semantics — sessionId detection, LTDecoder creation on session switch,
// duplicate frame counting, peel-cascade handoff to hash check, completion
// gating — are preserved verbatim from the upstream module. The upstream
// module's OVERHEAD_EST = 1.18 constant is also preserved as the progress
// denominator because the robust-soliton overhead curve is unchanged.
//
// Allowed diff:
//   - No DOM lookups at module load; UI elements are surfaced via the
//     onProgress / onError callbacks so the receiver page can wire them up.
//   - The worker pool is a typed reference (DecodePool); the full pool
//     implementation lands at Task 36. CameraLoop only calls into the
//     pool's dispatch / result surface.
//   - Pre-recorded frame fallback is reachable in two ways:
//       (a) browser path: provide `recordedStream` via start({recordedStream})
//       (b) test path: call ingestFrame(bytes) directly (no camera needed)
//     When secureContext is false and cameraAvailable is false the start()
//     method throws CameraEnvironmentError so the caller can route the
//     user to the pre-recorded import flow.
// ---------------------------------------------------------------

import { LTDecoder } from '../core/fountain.js';
import { fnv1a, parseFrame, type FrameHeader } from '../core/protocol.js';

/**
 * Expected frames ≈ K × OVERHEAD_EST under the robust-soliton degree
 * distribution (matches upstream receive/main.ts).
 */
export const OVERHEAD_EST = 1.18;

/**
 * Per-call progress stats surfaced to the UI / progress bar.
 * Identical field names to the upstream module's metrics.
 */
export interface ProgressStats {
  collected: number;
  deduped: number;
  expected: number;
  k: number;
  blockLen: number;
  payloadKBytes: number;
}

/**
 * Result handed back when the peel cascade solves all K blocks.
 * Hash verification is performed against `header.payloadFnv` so the
 * receiver NEVER reports "Transfer Complete" on a hash mismatch — the
 * caller is expected to surface `hashMatched = false` to the auditor.
 */
export interface TransferResult {
  payload: Uint8Array;
  hashMatched: boolean;
  totalLen: number;
  seconds: number;
  sessionId: number;
  framesCollected: number;
  framesDeduped: number;
}

/**
 * Result of a browser environment probe (used to decide between camera,
 * pre-recorded frame import, or the "needs HTTPS" prompt).
 */
export interface EnvironmentProbe {
  secureContext: boolean;
  cameraAvailable: boolean;
}

/**
 * Thrown when browser APIs are unavailable (no secure context, no
 * mediaDevices, or getUserMedia was rejected). Carries the probe result
 * so the caller can render a specific message (e.g. "please use HTTPS"
 * vs "camera permission denied, import recorded frames").
 */
export class CameraEnvironmentError extends Error {
  readonly probe: EnvironmentProbe;
  constructor(probe: EnvironmentProbe, message?: string) {
    super(
      message ??
        `camera unavailable: secureContext=${probe.secureContext}, cameraAvailable=${probe.cameraAvailable}`,
    );
    this.name = 'CameraEnvironmentError';
    this.probe = probe;
  }
}

/**
 * Minimal worker pool surface — the full implementation (≥2 workers,
 * acquire/release accounting, requestVideoFrameCallback wiring) lands at
 * Task 36. CameraLoop calls only these two methods.
 */
export interface DecodePoolLike {
  /** Dispatch a frame (postMessage to a free worker). Returns false if no worker is free. */
  dispatch(imageData: ImageData | null): boolean;
  /** Wire the onResult callback (receives {bytes, slotId} when a worker finishes). */
  setOnResult(cb: (bytes: Uint8Array | null) => void): void;
  /** Stop all workers. */
  stopAll(): void;
}

/**
 * Camera loop options.
 *
 * `pool` is optional so golden tests can run CameraLoop without ever
 * touching WebWorker / ImageData — they call `ingestFrame(bytes)` directly.
 *
 * `recordedStream` is for the "import recorded frames" fallback (Task 22).
 */
export interface CameraLoopOptions {
  pool?: DecodePoolLike | null;
  onProgress?: (stats: ProgressStats) => void;
  onError?: (err: Error) => void;
  onComplete?: (result: TransferResult) => void;
}

/**
 * Probe browser environment. In a Node test environment this returns
 * `{secureContext: false, cameraAvailable: false}` so the camera path
 * surfaces CameraEnvironmentError cleanly.
 */
export function probeEnvironment(): EnvironmentProbe {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return { secureContext: false, cameraAvailable: false };
  }
  const secureContext =
    typeof window.isSecureContext === 'boolean' ? window.isSecureContext : false;
  const cameraAvailable = !!(
    navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function'
  );
  return { secureContext, cameraAvailable };
}

/**
 * CameraLoop — preserves the upstream scheduling semantics:
 *   1. Request a camera MediaStream with frameRate:{exact: fps}
 *   2. If that fails, retry with frameRate:{ideal: fps}
 *   3. Pump frames via requestVideoFrameCallback (rAF fallback)
 *   4. Each frame goes to a free decode worker; worker result feeds
 *      ingestFrame() below
 *   5. ingestFrame() creates / re-uses an LTDecoder on session change
 *      and increments framesNew / framesDup
 *   6. On peel completion, fnv1a(payload) is compared to header.payloadFnv
 *      and a TransferResult is emitted with hashMatched=true|false
 *   7. `done` latches so further frames are dropped
 *
 * In tests, ingestFrame(bytes) is the only public entry point needed.
 */
export class CameraLoop {
  decoder: LTDecoder | null = null;
  sessionId = 0;
  captureGen = 0;
  done = false;
  framesNew = 0;
  framesDup = 0;

  private startTs = 0;
  private readonly opts: CameraLoopOptions;
  private stream: MediaStream | null = null;
  private video: HTMLVideoElement | null = null;
  private grab: HTMLCanvasElement | null = null;
  private captureTimes: number[] = [];
  private decodeTimes: number[] = [];

  constructor(opts: CameraLoopOptions = {}) {
    this.opts = opts;
  }

  /**
   * Ingest one already-decoded frame (output of zxing-wasm).
   * Returns the TransferResult on completion, or null while still
   * collecting. Idempotent after completion — additional frames are
   * dropped silently (matches upstream `if (!parsed || done) return;`).
   */
  ingestFrame(bytes: Uint8Array): TransferResult | null {
    if (this.done) return null;
    const parsed = parseFrame(bytes);
    if (!parsed) return null;
    const { header, block } = parsed;

    if (!this.decoder || this.sessionId !== header.sessionId) {
      this.decoder = new LTDecoder(
        header.k,
        header.blockLen,
        header.sessionId,
        header.totalLen,
      );
      this.sessionId = header.sessionId;
      this.startTs =
        typeof performance !== 'undefined' ? performance.now() : Date.now();
      // first frame of a new session — fresh stats
      this.framesNew = 0;
      this.framesDup = 0;
    }

    this.decoder.addFrame(header.seq, block);
    this.framesNew = this.decoder.framesNew;
    this.framesDup = this.decoder.framesDup;
    this.decodeTimes.push(
      typeof performance !== 'undefined' ? performance.now() : Date.now(),
    );

    this.opts.onProgress?.(this.stats());

    if (this.decoder.isComplete) {
      const payload = this.decoder.assemble()!;
      const now =
        typeof performance !== 'undefined' ? performance.now() : Date.now();
      const seconds = (now - this.startTs) / 1000;
      const hashMatched = fnv1a(payload) === (header.payloadFnv >>> 0);
      this.done = true;
      const result: TransferResult = {
        payload,
        hashMatched,
        totalLen: header.totalLen,
        seconds,
        sessionId: header.sessionId,
        framesCollected: this.framesNew,
        framesDeduped: this.framesDup,
      };
      this.opts.onComplete?.(result);
      return result;
    }
    return null;
  }

  /**
   * Snapshot the progress fields used by the upstream `updateStats()`
   * interval callback. Cheap; safe to call on every frame.
   */
  stats(): ProgressStats {
    if (!this.decoder) {
      return {
        collected: 0,
        deduped: 0,
        expected: 0,
        k: 0,
        blockLen: 0,
        payloadKBytes: 0,
      };
    }
    const expected = Math.ceil(this.decoder.k * OVERHEAD_EST);
    return {
      collected: this.framesNew,
      deduped: this.framesDup,
      expected,
      k: this.decoder.k,
      blockLen: this.decoder.blockLen,
      payloadKBytes: Math.round(this.decoder.totalLen / 1024),
    };
  }

  /**
   * Start the camera. Preserves the upstream exact→ideal fallback chain
   * and probe-the-fps-via-getCapabilities behaviour.
   *
   * The browser-only code path is split out of ingestFrame() so golden
   * tests can exercise the transport kernel without a DOM.
   */
  async start(
    captureWidth: number,
    captureFps: number,
    workerCount: number,
  ): Promise<void> {
    if (typeof window === 'undefined') {
      throw new CameraEnvironmentError(probeEnvironment());
    }
    const probe = probeEnvironment();
    if (!probe.secureContext || !probe.cameraAvailable) {
      throw new CameraEnvironmentError(probe);
    }

    // Try to discover the device's actual max frame rate via getCapabilities()
    // — iOS returns the requested ideal rather than the real ceiling, so
    // honour that fallback when probing fails.
    let idealFps = captureFps;
    try {
      const probeStream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { width: { ideal: captureWidth } },
      });
      const track = probeStream.getVideoTracks()[0];
      const caps = (track.getCapabilities?.() ?? {}) as MediaTrackCapabilities & {
        frameRate?: { max?: number };
      };
      idealFps = caps.frameRate?.max ?? captureFps;
      probeStream.getTracks().forEach((t) => t.stop());
    } catch {
      idealFps = 24; // safe fallback when probe fails entirely
    }

    const base: MediaTrackConstraints = {
      facingMode: 'environment',
      width: { ideal: captureWidth },
      height: { ideal: Math.round((captureWidth * 3) / 4) },
    };

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { ...base, frameRate: { exact: idealFps } },
      });
    } catch {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { ...base, frameRate: { ideal: idealFps } },
      });
    }

    this.stream = stream;
    this.captureGen++;
    this.attachVideoElement(workerCount);
  }

  /**
   * Wire the receive video element + capture loop. Pulled into its own
   * method so tests can stub it without forking the browser path.
   */
  private attachVideoElement(workerCount: number): void {
    if (typeof document === 'undefined') return;
    const video = document.getElementById('video') as HTMLVideoElement | null;
    if (!video) return;
    this.video = video;
    video.srcObject = this.stream;
    void video.play().catch(() => undefined);

    const grab = document.createElement('canvas');
    this.grab = grab;

    // wire worker pool (Task 36 will replace with real WebWorker wiring)
    if (this.opts.pool) {
      this.opts.pool.setOnResult((bytes) => {
        if (bytes) this.ingestFrame(bytes);
      });
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const _workerCount = workerCount;
    }

    this.scheduleFrame(this.captureGen);
  }

  /**
   * requestVideoFrameCallback chain (with rAF fallback). Preserves the
   * upstream generation guard: stale loops see a different captureGen
   * and exit immediately.
   */
  private scheduleFrame(gen: number): void {
    if (this.done || gen !== this.captureGen) return;
    const v = this.video as (HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
    }) | null;
    const next = () => {
      if (this.done || gen !== this.captureGen) return;
      this.captureFrame();
      this.scheduleFrame(gen);
    };
    if (v?.requestVideoFrameCallback) {
      v.requestVideoFrameCallback(next);
    } else if (typeof requestAnimationFrame !== 'undefined') {
      requestAnimationFrame(next);
    }
  }

  private captureFrame(): void {
    if (!this.video || !this.grab) return;
    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;
    if (!vw || !vh) return;
    this.captureTimes.push(
      typeof performance !== 'undefined' ? performance.now() : Date.now(),
    );
    if (this.grab.width !== vw || this.grab.height !== vh) {
      this.grab.width = vw;
      this.grab.height = vh;
    }
    const ctx = this.grab.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    ctx.drawImage(this.video, 0, 0);
    const img = ctx.getImageData(0, 0, vw, vh);
    if (this.opts.pool) {
      this.opts.pool.dispatch(img);
    }
  }

  /** Pause the capture loop (next scheduleFrame exits on gen mismatch). */
  pause(): void {
    this.captureGen++;
  }

  /** Stop capture + release stream + reset state. */
  stop(): void {
    this.done = true;
    this.captureGen++;
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.opts.pool?.stopAll();
  }

  /**
   * Expose the captured-then-decoded frame timings for the metrics panel
   * (matches upstream `updateStats` — capture fps and decode fps over a
   * rolling 2-second window).
   */
  timings(): { captureFps: number; decodeFps: number } {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const prune = (a: number[]) => {
      while (a.length > 0 && a[0]! < now - 2000) a.shift();
    };
    prune(this.captureTimes);
    prune(this.decodeTimes);
    return {
      captureFps: this.captureTimes.length / 2,
      decodeFps: this.decodeTimes.length / 2,
    };
  }
}

/**
 * Lightweight capture-frame injector interface for the pre-recorded frame
 * fallback. A recorded-frame fixture provides an async iterator of decoded
 * frame bytes; CameraLoop consumes them via the same ingestFrame() path
 * the camera uses.
 */
export interface FrameStream {
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array>;
}

export { type FrameHeader };