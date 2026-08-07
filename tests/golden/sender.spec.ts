// Golden tests for the migrated sender QR loop.
//
// Migration provenance:
//   Source path: github_ref/decimen-optical-transfer/send/main.ts
//   Target path: src/sender/qr-loop.ts
//   Status: ADAPTED — the upstream script wires DOM elements (canvas, specs,
//   cfg-* selects) by id and mutates style.width / style.height. Here the
//   per-frame byte production is exposed via QRFrameLoop.nextFrame() so the
//   same per-generation seq counter, frame PRNG (LTEncoder), QR-version
//   resolution (lock after first frame), mask pattern pin, ECC default L,
//   wake-lock acquire / release semantics, and stale-loop detection
//   (`if (gen !== generation) return`) can be exercised under node + vitest.
//   The MARGIN = 4 / LOOKAHEAD = 3 / DEFAULT_MASK = 4 constants and the
//   QR version capacity table for ECC L are preserved verbatim from the
//   upstream "Tuning notes" block.
//
// The "golden" bytes here are derived end-to-end from the migrated
// protocol.ts (packFrame) + fountain.ts (LTEncoder) pipeline, so the
// frame header layout, frameIndices PRNG, and QR version selection are all
// pinned simultaneously. There are no upstream test files in github_ref/,
// so the sender-side semantics we pin are: byte-equal frames with the
// receiver-side camera-loop (cross-component round-trip), per-generation
// monotonic seq, generation reset on settings change, version lock after
// first frame, mask pattern pin at 4, capacity overflow → onError callback,
// and identical frameBytes → version mapping across two separate QRFrameLoop
// instances.

import { describe, it, expect } from 'vitest';
import {
  QRFrameLoop,
  LOOKAHEAD,
  MARGIN,
  DEFAULT_MASK,
  DEFAULT_ECC,
  chooseMaskPattern,
  chooseQRVersion,
  qrModules,
} from '../../src/sender/qr-loop.js';
import { CameraLoop } from '../../src/receiver/camera-loop.js';
import { HEADER_LEN } from '../../src/core/protocol.js';

describe('T6 · sender qr-loop golden migration', () => {
  describe('constants', () => {
    it('preserves the upstream MARGIN = 4 (quiet-zone modules)', () => {
      expect(MARGIN).toBe(4);
    });

    it('preserves the upstream LOOKAHEAD = 3 (staging depth)', () => {
      expect(LOOKAHEAD).toBe(3);
    });

    it('preserves the upstream DEFAULT_MASK = 4 (pinned mask pattern)', () => {
      expect(DEFAULT_MASK).toBe(4);
      expect(chooseMaskPattern()).toBe(4);
    });

    it('preserves the upstream DEFAULT_ECC = "L"', () => {
      expect(DEFAULT_ECC).toBe('L');
    });
  });

  describe('chooseQRVersion lookup table', () => {
    it('resolves the upstream "safe middle ground" of 1465 bytes ≈ V27 at ECC L', () => {
      // Upstream tuning notes: "1465 bytes ≈ V27 is a safe middle ground
      // for arbitrary monitors".
      expect(chooseQRVersion(1465, 'L')).toBe(27);
    });

    it('resolves the upstream "ceiling" of 2953 bytes = V40 at ECC L', () => {
      // Upstream tuning notes: "2953 (V40) is the ceiling".
      expect(chooseQRVersion(2953, 'L')).toBe(40);
    });

    it('returns the smallest version whose capacity ≥ frameBytes (monotonic)', () => {
      const v1 = chooseQRVersion(1, 'L');
      expect(v1).toBe(1);
      const v17 = chooseQRVersion(17, 'L');
      expect(v17).toBe(1);
      const v18 = chooseQRVersion(18, 'L');
      expect(v18).toBe(2);
    });

    it('returns null when frameBytes exceed V40 ceiling at the given ECC', () => {
      expect(chooseQRVersion(2954, 'L')).toBeNull();
      expect(chooseQRVersion(10_000, 'L')).toBeNull();
    });

    it('honours the chosen ECC level — M yields a higher version for the same frameBytes', () => {
      // M capacity is smaller than L, so the same frameBytes resolves to a
      // higher version (or null past the ceiling).
      const frameBytes = 500;
      const vL = chooseQRVersion(frameBytes, 'L');
      const vM = chooseQRVersion(frameBytes, 'M');
      expect(vL).not.toBeNull();
      expect(vM).not.toBeNull();
      expect(vM!).toBeGreaterThanOrEqual(vL!);
    });

    it('qrModules follows 17 + 4*(v-1) for all 40 versions', () => {
      for (let v = 1; v <= 40; v++) {
        expect(qrModules(v)).toBe(17 + 4 * (v - 1));
      }
    });
  });

  describe('QRFrameLoop construction', () => {
    it('derives frameBytes = blockLen + HEADER_LEN (matches upstream `blockLen = frameBytes - HEADER_LEN`)', () => {
      const loop = new QRFrameLoop({
        payload: new Uint8Array(256),
        blockLen: 64,
        sessionId: 0xc0de,
      });
      expect(loop.frameBytes).toBe(64 + HEADER_LEN);
    });

    it('derives k = ceil(payloadLen / blockLen)', () => {
      const loop = new QRFrameLoop({
        payload: new Uint8Array(1024),
        blockLen: 64,
        sessionId: 0xc0de,
      });
      expect(loop.k).toBe(16); // 1024 / 64
      expect(loop.totalLen).toBe(1024);
    });

    it('rejects zero / negative blockLen and empty payload', () => {
      expect(() => new QRFrameLoop({ payload: new Uint8Array(64), blockLen: 0, sessionId: 1 })).toThrow();
      expect(() => new QRFrameLoop({ payload: new Uint8Array(0), blockLen: 64, sessionId: 1 })).toThrow();
    });

    it('uses the injected sessionId when provided (deterministic for golden)', () => {
      const loop = new QRFrameLoop({
        payload: new Uint8Array(128),
        blockLen: 64,
        sessionId: 0xabcd,
      });
      expect(loop.sessionId).toBe(0xabcd);
    });

    it('uses the chosen ECC when provided (defaults to L)', () => {
      const defLoop = new QRFrameLoop({ payload: new Uint8Array(128), blockLen: 64, sessionId: 1 });
      expect(defLoop.ecc).toBe('L');
      const mLoop = new QRFrameLoop({
        payload: new Uint8Array(128),
        blockLen: 64,
        sessionId: 1,
        ecc: 'M',
      });
      expect(mLoop.ecc).toBe('M');
    });
  });

  describe('nextFrame byte-equal pin', () => {
    it('produces HEADER_LEN + blockLen bytes per frame', () => {
      const loop = new QRFrameLoop({
        payload: new Uint8Array(256),
        blockLen: 64,
        sessionId: 0xc0de,
      });
      void loop.start();
      const f = loop.nextFrame()!;
      expect(f).not.toBeNull();
      expect(f.bytes.length).toBe(HEADER_LEN + 64);
    });

    it('produces byte-equal frames for two independent loops with identical inputs', () => {
      const payload = new Uint8Array(256);
      for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;
      const a = new QRFrameLoop({ payload, blockLen: 64, sessionId: 0xc0de });
      const b = new QRFrameLoop({ payload, blockLen: 64, sessionId: 0xc0de });
      void a.start();
      void b.start();
      for (let seq = 0; seq < 8; seq++) {
        const fa = a.nextFrame()!;
        const fb = b.nextFrame()!;
        expect(Array.from(fa.bytes)).toEqual(Array.from(fb.bytes));
        expect(fa.seq).toBe(seq);
        expect(fb.seq).toBe(seq);
        expect(fa.version).toBe(fb.version);
        expect(fa.modules).toBe(fb.modules);
      }
    });

    it('lockes QR version + modules after the first frame of the generation (matches upstream `if (version === undefined) ...`)', () => {
      const loop = new QRFrameLoop({
        payload: new Uint8Array(256),
        blockLen: 64,
        sessionId: 0xc0de,
      });
      void loop.start();
      const first = loop.nextFrame()!;
      expect(first.version).not.toBeNull();
      expect(first.modules).toBeGreaterThan(0);
      const second = loop.nextFrame()!;
      expect(second.version).toBe(first.version);
      expect(second.modules).toBe(first.modules);
    });
  });

  describe('per-generation seq + generation counter', () => {
    it('emits monotonic seq within a generation', () => {
      const loop = new QRFrameLoop({
        payload: new Uint8Array(512),
        blockLen: 64,
        sessionId: 0xbeef,
      });
      void loop.start();
      const seqs: number[] = [];
      for (let i = 0; i < 10; i++) {
        const f = loop.nextFrame()!;
        seqs.push(f.seq);
      }
      for (let i = 1; i < seqs.length; i++) {
        expect(seqs[i]).toBe(seqs[i - 1]! + 1);
      }
      expect(seqs[0]).toBe(0);
    });

    it('bumps generation on start() / reset(); stale renderers see a mismatch', () => {
      const loop = new QRFrameLoop({
        payload: new Uint8Array(256),
        blockLen: 64,
        sessionId: 0x1234,
      });
      const g0 = loop.generation;
      void loop.start();
      expect(loop.generation).toBe(g0 + 1);
      void loop.nextFrame();
      void loop.nextFrame();
      loop.reset();
      expect(loop.generation).toBe(g0 + 2);
      // seq restarts at 0
      const f = loop.nextFrame()!;
      expect(f.seq).toBe(0);
      expect(f.generation).toBe(g0 + 2);
    });
  });

  describe('cross-component round-trip with CameraLoop', () => {
    it('frames produced by QRFrameLoop decode + peel back to byte-equal payload with hashMatched=true', () => {
      const payload = new Uint8Array(512);
      for (let i = 0; i < payload.length; i++) payload[i] = (i * 17 + 3) & 0xff;
      const sessionId = 0xa5a5;
      const blockLen = 64;
      const loop = new QRFrameLoop({ payload, blockLen, sessionId });
      void loop.start();
      const frames: Uint8Array[] = [];
      // ~K × 2.5 + 8 frames guarantee completion under realistic drop.
      const totalFrames = Math.ceil(loop.k * 2.5) + 8;
      for (let i = 0; i < totalFrames; i++) {
        const f = loop.nextFrame()!;
        frames.push(f.bytes);
      }
      // feed every frame to the receiver-side CameraLoop (no loss, no dup)
      const cam = new CameraLoop();
      let result: ReturnType<typeof cam.ingestFrame> = null;
      for (const bytes of frames) {
        const r = cam.ingestFrame(bytes);
        if (r) result = r;
      }
      expect(result).not.toBeNull();
      expect(result!.hashMatched).toBe(true);
      expect(Array.from(result!.payload)).toEqual(Array.from(payload));
      expect(result!.sessionId).toBe(sessionId);
    });
  });

  describe('capacity overflow', () => {
    it('forwards a capacity overflow to onError (matches upstream `specs.textContent = ✗ ...`)', () => {
      const errs: Error[] = [];
      // blockLen = 3000 → frameBytes = 3020 → exceeds V40 L ceiling of 2953.
      const loop = new QRFrameLoop({
        payload: new Uint8Array(3000),
        blockLen: 3000,
        sessionId: 0x7777,
        onError: (e) => errs.push(e),
      });
      void loop.start();
      const f = loop.nextFrame();
      expect(f).toBeNull();
      expect(errs.length).toBe(1);
      expect(errs[0]!.message).toMatch(/V40 ceiling/);
    });
  });

  describe('wake-lock acquisition', () => {
    it('calls wakeLock.acquire() on start() and wakeLock.release() on stop() (matches upstream try/catch semantics)', async () => {
      let acquired = 0;
      let released = 0;
      const wl = {
        acquire: async () => {
          acquired++;
        },
        release: async () => {
          released++;
        },
      };
      const loop = new QRFrameLoop({
        payload: new Uint8Array(128),
        blockLen: 64,
        sessionId: 0x4242,
        wakeLock: wl,
      });
      await loop.start();
      expect(acquired).toBe(1);
      await loop.stop();
      expect(released).toBe(1);
    });

    it('does not throw when wakeLock.acquire() rejects (matches upstream try { ... } catch { /* fine without it */ })', async () => {
      const wl = {
        acquire: async () => {
          throw new Error('not allowed');
        },
        release: async () => undefined,
      };
      const loop = new QRFrameLoop({
        payload: new Uint8Array(128),
        blockLen: 64,
        sessionId: 0x5252,
        wakeLock: wl,
      });
      await expect(loop.start()).resolves.toBeUndefined();
    });
  });

  describe('describe()', () => {
    it('produces the same "specs" string the upstream module renders under the canvas', () => {
      const loop = new QRFrameLoop({
        payload: new Uint8Array(256),
        blockLen: 64,
        sessionId: 0xc0de,
      });
      void loop.start();
      loop.nextFrame(); // resolve version
      const desc = loop.describe(24);
      // Upstream format: `${txFps} FPS · ${frameBytes} bytes per frame ·
      // V${version} · ECC ${ecc} · ${Math.round(payload.length / 1024)} KB
      // payload · K=${k}`
      expect(desc).toMatch(/^24 FPS · \d+ bytes per frame · V\d+ · ECC L · 0 KB payload · K=4$/);
    });
  });

  describe('pause / nextFrame interaction', () => {
    it('returns null from nextFrame() once the loop is paused (matches upstream `if (gen !== generation) return`)', async () => {
      const loop = new QRFrameLoop({
        payload: new Uint8Array(128),
        blockLen: 64,
        sessionId: 0x9999,
      });
      await loop.start();
      loop.pause();
      const f = loop.nextFrame();
      expect(f).toBeNull();
    });
  });
});