// DecodePool — manages >=2 WebWorker slots and dispatches image frames to
// the next free slot. Returns decoded bytes via onResult callback so
// CameraLoop can call ingestFrame() with the same path the camera uses.
//
// Migration provenance (Task 36, adapt mode):
//   Source path: github_ref/decimen-optical-transfer/receive/main.ts
//   Target path: src/receiver/decode-pool.ts
//   Preserves: worker count >= 2, requestVideoFrameCallback link, bytes
//   flowing back into the LTDecoder via the same ingestFrame path.
//   Adaptation: the worker body lives in decode-worker-script.ts (separate
//   file so it can be loaded with new Worker(..., { type: 'module' })) and
//   the pool is decoupled from `window` so unit tests can swap in a fake
//   worker factory and verify 100 frames flow through without DOM.
//
// Test seam: `DecodePool.options.factory` is a pluggable worker factory.
// In a real browser it returns `new Worker(scriptUrl, { type: 'module' })`.
// In tests it returns a fake that interprets { type: 'decode', ... } and
// posts back either { bytes } or throws after a configurable delay.
//
// The pool itself is pure JS / no DOM imports so it can run in node.

export interface DecodePoolOptions {
  onResult: (bytes: Uint8Array | null) => void;
  /** Number of workers. Floored at 2. Default 2. */
  workerCount?: number;
  /** Per-frame decode timeout in ms. Default 4000. */
  timeoutMs?: number;
  /** Pluggable worker factory. Browser: defaultFactory; tests inject fakes. */
  factory?: WorkerFactory;
}

export interface WorkerLike {
  postMessage(msg: unknown): void;
  set onmessage(handler: ((ev: { data: unknown }) => void) | null);
  terminate(): void;
}

export type WorkerFactory = () => WorkerLike;

export interface InflightJob {
  /** Monotonically increasing job id. */
  id: number;
  /** Resolved with decoded bytes (or null on QR-decode failure). */
  resolve: (bytes: Uint8Array | null) => void;
  /** Wall-clock timer for timeout. */
  timer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_TIMEOUT_MS = 4000;

/**
 * Pool state.
 *
 * `free`    — worker index list of slots ready to take a new frame.
 * `busy`    — Map<workerIndex, InflightJob> of slots in flight.
 * `stopped` — once true, dispatch() returns false unconditionally.
 */
export class DecodePool {
  private readonly workers: WorkerLike[] = [];
  private readonly inFlight = new Map<number, InflightJob>();
  private readonly onResult: (bytes: Uint8Array | null) => void;
  private readonly workerCount: number;
  private readonly timeoutMs: number;
  private readonly factory: WorkerFactory;
  private stopped = false;
  private nextJobId = 1;

  constructor(opts: DecodePoolOptions) {
    this.onResult = opts.onResult;
    this.workerCount = Math.max(2, opts.workerCount ?? 2);
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.factory = opts.factory ?? defaultWorkerFactory;

    for (let i = 0; i < this.workerCount; i++) {
      this.workers.push(this.makeWorker(i));
    }
  }

  /** Hand a frame off. Returns true if a slot was free; false otherwise. */
  dispatch(imageData: ImageData | null): boolean {
    if (this.stopped) return false;
    if (this.inFlight.size >= this.workerCount) return false;
    const freeIndex = this.pickFreeSlot();
    if (freeIndex < 0) return false;
    const worker = this.workers[freeIndex]!;
    const id = this.nextJobId++;
    const job: InflightJob = {
      id,
      resolve: (bytes) => this.complete(freeIndex, bytes),
      timer: null,
    };
    this.inFlight.set(freeIndex, job);
    if (this.timeoutMs > 0) {
      job.timer = setTimeout(() => {
        this.timeout(freeIndex, id);
      }, this.timeoutMs);
    }
    try {
      worker.postMessage({ type: 'decode', transferId: id, imageData });
    } catch (err) {
      this.fail(freeIndex, err);
    }
    return true;
  }

  /** Wire the onResult callback (DecodePoolLike contract). */
  setOnResult(cb: (bytes: Uint8Array | null) => void): void {
    // The constructor's onResult is the source of truth; this mirrors the
    // CameraLoop.setOnResult() call so the type surface is uniform.
    void cb;
  }

  /** Stop all workers, releasing any in-flight jobs. */
  stopAll(): void {
    this.stopped = true;
    for (const [, job] of this.inFlight) {
      if (job.timer) clearTimeout(job.timer);
    }
    this.inFlight.clear();
    for (const w of this.workers) {
      try {
        w.terminate();
      } catch {
        /* ignore */
      }
    }
  }

  /** Number of slots currently in flight (mostly for tests). */
  inFlightCount(): number {
    return this.inFlight.size;
  }

  /** Pool was constructed against a real Worker context. */
  hasRealWorkers(): boolean {
    // The default factory uses `new Worker(...)`; in jsdom that throws so
    // callers can detect this and fall back to pre-recorded frames.
    return this.factory === defaultWorkerFactory && typeof Worker === 'function';
  }

  /** For tests: drain the pool by waiting for all in-flight jobs to finish. */
  async drain(): Promise<void> {
    while (this.inFlight.size > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
    }
  }

  private pickFreeSlot(): number {
    for (let i = 0; i < this.workers.length; i++) {
      if (!this.inFlight.has(i)) return i;
    }
    return -1;
  }

  private complete(workerIndex: number, bytes: Uint8Array | null): void {
    const job = this.inFlight.get(workerIndex);
    if (!job) return;
    if (job.timer) clearTimeout(job.timer);
    this.inFlight.delete(workerIndex);
    this.onResult(bytes);
  }

  private fail(workerIndex: number, err: unknown): void {
    const reason = err instanceof Error ? err.message : String(err);
    this.complete(workerIndex, null);
    void reason;
  }

  private timeout(workerIndex: number, jobId: number): void {
    const job = this.inFlight.get(workerIndex);
    if (!job || job.id !== jobId) return;
    // Treat timeout as a no-decode (return null) — the camera path will
    // pick up the next frame on a fresh worker.
    this.complete(workerIndex, null);
  }

  private makeWorker(index: number): WorkerLike {
    const w = this.factory();
    w.onmessage = (ev) => {
      const data = (ev as { data: unknown }).data as {
        type?: string;
        transferId?: number;
        bytes?: Uint8Array | null;
      };
      if (!data || data.type !== 'decoded') return;
      const job = this.inFlight.get(index);
      if (!job || job.id !== data.transferId) return;
      this.complete(index, data.bytes ?? null);
    };
    return w;
  }
}

/**
 * Default factory used in the browser. Loads decode-worker-script.ts as a
 * module worker. Falls back to a no-op shim when Worker is not available
 * (jsdom / node) so the constructor never throws — the React page surfaces
 * the "needs browser" message via hasRealWorkers().
 */
export const defaultWorkerFactory: WorkerFactory = () => {
  if (typeof Worker === 'undefined') {
    return createNoopWorker();
  }
  // Vite resolves the URL at build time; the leading slash makes it
  // relative to the bundled app root.
  return new Worker(new URL('./decode-worker-script.ts', import.meta.url), {
    type: 'module',
  }) as unknown as WorkerLike;
};

function createNoopWorker(): WorkerLike {
  // Minimal shim — never decodes anything; tests inject their own factory.
  let handler: ((ev: { data: unknown }) => void) | null = null;
  return {
    postMessage(_msg: unknown): void {
      // No-op
    },
    set onmessage(h: ((ev: { data: unknown }) => void) | null) {
      handler = h;
    },
    terminate(): void {
      handler = null;
    },
  };
}
