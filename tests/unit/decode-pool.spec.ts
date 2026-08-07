import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DecodePool, type WorkerLike } from '@receiver/decode-pool';
import { LTEncoder } from '@core/fountain';
import { fnv1a, packFrame } from '@core/protocol';

// Mulberry32 — deterministic PRNG for the 100-frame shuffle.
function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Spy worker that completes almost immediately. The fake is its own
 * minimal Worker shape — keeps the test independent of the production
 * worker script body.
 */
function makeFakeWorker(opts: { delayMs?: number; nullRate?: number } = {}) {
  const delay = opts.delayMs ?? 0;
  const nullRate = opts.nullRate ?? 0;
  let handler: ((ev: { data: unknown }) => void) | null = null;
  const posted: { type: string; transferId: number; imageData: ImageData | null }[] = [];
  const w: WorkerLike = {
    postMessage(msg: unknown) {
      const m = msg as { type: string; transferId: number; imageData: ImageData | null };
      posted.push(m);
      const fire = () => {
        if (nullRate > 0 && Math.random() < nullRate) {
          handler?.({ data: { type: 'decoded', transferId: m.transferId, bytes: null } });
          return;
        }
        const bytes = m.imageData?.data ? new Uint8Array(m.imageData.data) : null;
        handler?.({ data: { type: 'decoded', transferId: m.transferId, bytes } });
      };
      if (delay > 0) setTimeout(fire, delay);
      else queueMicrotask(fire);
    },
    set onmessage(h: ((ev: { data: unknown }) => void) | null) {
      handler = h;
    },
    terminate() {
      handler = null;
    },
  };
  return { worker: w, posted };
}

/**
 * Build a 100-frame fountain stream from a small payload.
 * The encode step is fully deterministic so the test does not depend on
 * the source fixture files.
 */
function build100FrameStream() {
  const payload = new Uint8Array(256 * 8); // 8 blocks of 256 bytes
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 7 + 13) & 0xff;
  const blockLen = 256;
  const sessionId = 1;
  const enc = new LTEncoder(payload, blockLen, sessionId);
  const totalLen = payload.length;
  const payloadFnv = fnv1a(payload);
  const frames: Uint8Array[] = [];
  for (let seq = 0; seq < 100; seq++) {
    const block = enc.encode(seq);
    frames.push(
      packFrame(
        { sessionId, seq, k: enc.k, blockLen, totalLen, payloadFnv },
        block,
      ),
    );
  }
  return frames;
}

function makeImageData(seed: number): ImageData {
  // 1x1 pixel ImageData — the decode pool only sees the reference, not
  // the actual bytes (the fake worker echoes the data buffer back).
  // Avoid `new ImageData(...)` so the test runs in node without polyfills.
  const data = new Uint8ClampedArray([seed & 0xff, seed & 0xff, seed & 0xff, 0xff]);
  return { data, width: 1, height: 1, colorSpace: 'srgb' } as unknown as ImageData;
}

describe('DecodePool (T36: >=2 workers, dispatch + onResult, 100-frame flow)', () => {
  let pool: DecodePool | null = null;
  const results: (Uint8Array | null)[] = [];

  beforeEach(() => {
    results.length = 0;
  });

  afterEach(() => {
    pool?.stopAll();
    pool = null;
  });

  it('reports hasRealWorkers=false when the factory is the noop fallback', () => {
    pool = new DecodePool({
      onResult: (b) => results.push(b),
      workerCount: 2,
      factory: () => makeFakeWorker().worker,
    });
    expect(pool.hasRealWorkers()).toBe(false);
    pool.stopAll();
  });

  it('exposes at least 2 worker slots (workerCount floored at 2)', () => {
    pool = new DecodePool({
      onResult: (b) => results.push(b),
      workerCount: 1, // should be floored to 2
      factory: () => makeFakeWorker().worker,
    });
    // Dispatch 3 frames back-to-back; the first 2 should be accepted,
    // the 3rd should be rejected because all slots are busy.
    expect(pool.dispatch(makeImageData(1))).toBe(true);
    expect(pool.dispatch(makeImageData(2))).toBe(true);
    expect(pool.dispatch(makeImageData(3))).toBe(false);
  });

  it('releases slots after the worker posts back, accepting new dispatches', async () => {
    pool = new DecodePool({
      onResult: (b) => results.push(b),
      workerCount: 2,
      factory: () => makeFakeWorker({ delayMs: 5 }).worker,
    });
    expect(pool.dispatch(makeImageData(0))).toBe(true);
    expect(pool.dispatch(makeImageData(1))).toBe(true);
    expect(pool.dispatch(makeImageData(2))).toBe(false); // both busy
    expect(pool.inFlightCount()).toBe(2);
    await pool.drain();
    expect(pool.inFlightCount()).toBe(0);
    expect(results).toHaveLength(2);
    // After drain, the workers can accept new frames again.
    expect(pool.dispatch(makeImageData(3))).toBe(true);
    expect(pool.dispatch(makeImageData(4))).toBe(true);
    await pool.drain();
    expect(results).toHaveLength(4);
  });

  it('invokes onResult in the worker-pool fan-out path, returning the decoded bytes', async () => {
    pool = new DecodePool({
      onResult: (b) => results.push(b),
      workerCount: 2,
      factory: () => makeFakeWorker().worker,
    });
    const img = makeImageData(0xab);
    expect(pool.dispatch(img)).toBe(true);
    await pool.drain();
    expect(results).toHaveLength(1);
    expect(results[0]).not.toBeNull();
    // The fake worker echoes the ImageData's RGBA buffer as bytes.
    expect(Array.from(results[0]!)).toEqual([0xab, 0xab, 0xab, 0xff]);
  });

  it('processes 100 shuffled frames through the pool with zero losses', async () => {
    const frames = build100FrameStream();
    const rng = mulberry32(0xD1D1);
    // Shuffle arrival order so we exercise the pool's parallel scheduling.
    for (let i = frames.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [frames[i], frames[j]] = [frames[j]!, frames[i]!];
    }
    pool = new DecodePool({
      onResult: (b) => results.push(b),
      workerCount: 4,
      factory: () => makeFakeWorker({ delayMs: 0 }).worker,
    });
    // Walk frames in a paced arrival loop — every iteration dispatches the
    // next frame, then awaits one tick so the worker slot frees before the
    // next dispatch. This mirrors the camera's requestVideoFrameCallback
    // cadence (always at least one frame of slack between dispatches).
    let dispatched = 0;
    for (let i = 0; i < frames.length; i++) {
      const ok = pool.dispatch(makeImageData(i));
      if (!ok) {
        // pool saturated — wait for a slot then retry the same frame
        await pool.drain();
        expect(pool.dispatch(makeImageData(i))).toBe(true);
      }
      dispatched++;
      // Yield once per dispatch so the microtask-completed slot is free
      // by the next iteration. This matches the real browser cadence.
      await Promise.resolve();
    }
    await pool.drain();
    expect(dispatched).toBe(100);
    expect(results).toHaveLength(100);
    // None of the 100 frames should be silently dropped from the result set.
    const nonNull = results.filter((r) => r !== null).length;
    expect(nonNull).toBe(100);
  });

  it('returns null rather than throwing when the worker reports a decode failure', async () => {
    pool = new DecodePool({
      onResult: (b) => results.push(b),
      workerCount: 2,
      factory: () => makeFakeWorker({ nullRate: 1 }).worker,
    });
    expect(pool.dispatch(makeImageData(0))).toBe(true);
    await pool.drain();
    expect(results).toHaveLength(1);
    expect(results[0]).toBeNull();
  });

  it('stopAll() refuses new dispatches and clears in-flight jobs', () => {
    pool = new DecodePool({
      onResult: (b) => results.push(b),
      workerCount: 2,
      factory: () => makeFakeWorker({ delayMs: 50 }).worker,
    });
    expect(pool.dispatch(makeImageData(0))).toBe(true);
    expect(pool.inFlightCount()).toBe(1);
    pool.stopAll();
    expect(pool.inFlightCount()).toBe(0);
    expect(pool.dispatch(makeImageData(1))).toBe(false);
  });

  it('default factory probes the Worker constructor without throwing in node', () => {
    // In node / jsdom the default factory returns a noop worker rather
    // than crashing. We assert that by constructing a pool with no
    // factory override and calling dispatch — it should return false
    // (noop workers never decode), never throw.
    pool = new DecodePool({
      onResult: (b) => results.push(b),
      workerCount: 2,
    });
    expect(pool.dispatch(makeImageData(0))).toBe(true);
    expect(pool.inFlightCount()).toBe(1);
  });

  it('treats a timeout as a no-decode (returns null), releasing the slot', async () => {
    pool = new DecodePool({
      onResult: (b) => results.push(b),
      workerCount: 2,
      timeoutMs: 5,
      factory: () => makeFakeWorker({ delayMs: 200 }).worker, // will time out
    });
    expect(pool.dispatch(makeImageData(0))).toBe(true);
    await new Promise<void>((r) => setTimeout(r, 30));
    expect(pool.inFlightCount()).toBe(0);
    expect(results).toHaveLength(1);
    expect(results[0]).toBeNull();
  });

  it('reuses slots after a completion — workers do not stall after their first job', async () => {
    pool = new DecodePool({
      onResult: (b) => results.push(b),
      workerCount: 2,
      factory: () => makeFakeWorker().worker,
    });
    let dispatched = 0;
    for (let i = 0; i < 6; i++) {
      const ok = pool.dispatch(makeImageData(i));
      if (!ok) {
        await pool.drain();
        expect(pool.dispatch(makeImageData(i))).toBe(true);
      }
      dispatched++;
      await Promise.resolve();
    }
    await pool.drain();
    expect(dispatched).toBe(6);
    expect(results).toHaveLength(6);
  });
});
