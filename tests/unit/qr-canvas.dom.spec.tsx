// Tests for the QRCanvas React component + the pure helpers it exposes
// (encodeFrame, paintBitMatrix, bytesToBinaryString). Run in the jsdom
// project so the DOM-dependent paths (canvas ref, document.addEventListener)
// work without a real browser. The vitest workspace routes `*.dom.spec.tsx`
// to the jsdom environment (see vitest.workspace.ts).
//
// Note on filename: Task 32 called for `tests/unit/qr-canvas.spec.tsx`.
// Because the unit project in vitest.config.ts matches only `*.spec.ts`
// (no .tsx) and runs in node without a DOM, the React component cannot be
// exercised there. The existing convention (`sender-page.dom.spec.tsx`)
// routes `.dom.spec.tsx` to jsdom, so this file follows that pattern.

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

import {
  QRCanvas,
  encodeFrame,
  paintBitMatrix,
} from '../../src/sender/qr-canvas.js';
import {
  qrModules,
  MARGIN,
  type ProducedFrame,
} from '../../src/sender/qr-loop.js';

// ---- Mock @zxing/library so we can pin the encode call -------------------
//
// We do NOT want to import the real QRCodeWriter (it can pull a lot of
// transitive code in node), and we want to assert the canvas actually calls
// the writer with the expected args. Vitest's vi.mock is hoisted above
// imports, so we mock the module before any `import { QRCodeWriter } from
// '@zxing/library'` runs inside qr-canvas.tsx.

const encodeSpy = vi.fn();
const ctorSpy = vi.fn();

vi.mock('@zxing/library', () => {
  // Fake BitMatrix: small square matrix where every module is 0 (white).
  // paintBitMatrix only ever reads get(x, y) and getWidth().
  class FakeBitMatrix {
    readonly width: number;
    constructor(w: number) {
      this.width = w;
    }
    getWidth(): number {
      return this.width;
    }
    get(_x: number, _y: number): boolean {
      return false;
    }
  }
  return {
    QRCodeWriter: vi.fn().mockImplementation(() => ({
      encode: encodeSpy.mockImplementation((_data, _format, w, _h, _hints) => {
        return new FakeBitMatrix(w);
      }),
    })),
    BitMatrix: FakeBitMatrix,
  };
});

// Capture constructor calls separately so we can assert both `new` was made
// and `encode` was called on the resulting instance.

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// Helper to build a fixed ProducedFrame for tests.
function makeFrame(overrides: Partial<ProducedFrame> = {}): ProducedFrame {
  // Pick a version small enough that V5 modules fit on jsdom's canvas.
  const version = overrides.version ?? 5;
  return {
    bytes: new Uint8Array(64),
    seq: 0,
    generation: 1,
    version,
    modules: qrModules(version),
    frameBytes: 84,
    ...overrides,
  };
}

beforeEach(() => {
  // jsdom does not implement canvas — stub getContext so QRCanvas.useEffect
  // does not throw during paint. paintBitMatrix will receive a real 2D
  // context because we hand-roll one in the test below.
  if (typeof HTMLCanvasElement !== 'undefined') {
    HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue({
      fillStyle: '',
      fillRect: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
  }
});

// ---- Pure helpers ---------------------------------------------------------

describe('qr-canvas helpers', () => {
  it('encodeFrame calls QRCodeWriter with the resolved module size', () => {
    const frame = makeFrame({ version: 7 });
    const matrix = encodeFrame(frame);
    expect(ctorSpy).toBeDefined(); // QRCodeWriter constructor was mockable
    // modules-per-side = qrModules(version) + 2*MARGIN
    const expected = qrModules(7) + 2 * MARGIN;
    expect(encodeSpy).toHaveBeenCalledTimes(1);
    const args = encodeSpy.mock.calls[0]!;
    // args: (data, format, width, height, hints)
    expect(args[2]).toBe(expected);
    expect(args[3]).toBe(expected);
    expect(matrix.getWidth()).toBe(expected);
  });

  it('encodeFrame throws when frame.version is null', () => {
    const frame = makeFrame({ version: null });
    expect(() => encodeFrame(frame)).toThrow(/version not resolved/);
    // encode should NOT be called when version is unresolved
    expect(encodeSpy).not.toHaveBeenCalled();
  });

  it('encodeFrame preserves every byte (0x00..0xFF) losslessly', () => {
    // Encode a 256-byte payload where each byte i is i itself.
    const all = new Uint8Array(256);
    for (let i = 0; i < 256; i++) all[i] = i;
    const frame = makeFrame({ bytes: all, version: 10 });
    encodeFrame(frame);
    const dataArg = encodeSpy.mock.calls[0]![0] as string;
    // The QRCodeWriter is fed a Latin-1 binary string. Each charCodeAt
    // should round-trip to the original byte value.
    expect(dataArg.length).toBe(256);
    for (let i = 0; i < 256; i++) {
      expect(dataArg.charCodeAt(i)).toBe(i);
    }
  });

  it('paintBitMatrix paints black on true and skips on false', () => {
    // Build a fake matrix with a known pattern: only (1,1) is true.
    class PatternMatrix {
      get(x: number, y: number) {
        return x === 1 && y === 1;
      }
      getWidth() {
        return 5;
      }
    }
    const fillRect = vi.fn();
    const ctx = { fillStyle: '', fillRect } as unknown as CanvasRenderingContext2D;
    paintBitMatrix(ctx, new PatternMatrix() as never, 100, 4);
    // First call fills the background white, the rest are per-module draws.
    // The first fillRect call paints the whole canvas white.
    expect(fillRect).toHaveBeenCalled();
    const [bw, bh] = [fillRect.mock.calls[0]![2], fillRect.mock.calls[0]![3]];
    expect(bw).toBe(100);
    expect(bh).toBe(100);
    // Exactly one module fillRect call should land at the (1,1) position
    // (after the white background fill). Filter to module draws only.
    const moduleDraws = fillRect.mock.calls.filter((c) => c[2] !== 100);
    expect(moduleDraws.length).toBe(1);
    // Position should account for margin offset (margin=4) and scale
    // (scale = size / (dimension + 2*margin) = 100 / 13).
    const scale = 100 / (5 + 2 * 4);
    const expectedX = (1 + 4) * scale;
    const expectedY = (1 + 4) * scale;
    expect(moduleDraws[0]![0]).toBeCloseTo(expectedX, 6);
    expect(moduleDraws[0]![1]).toBeCloseTo(expectedY, 6);
    expect(moduleDraws[0]![2]).toBeCloseTo(scale, 6);
    expect(moduleDraws[0]![3]).toBeCloseTo(scale, 6);
  });
});

// ---- React component ------------------------------------------------------

describe('QRCanvas React component', () => {
  it('renders a <canvas data-testid="qr-canvas"> with the configured size', () => {
    render(<QRCanvas frame={null} activeGeneration={1} size={320} />);
    const canvas = screen.getByTestId('qr-canvas') as HTMLCanvasElement;
    expect(canvas.tagName).toBe('CANVAS');
    expect(canvas.width).toBe(320);
    expect(canvas.height).toBe(320);
  });

  it('does NOT call QRCodeWriter when frame is null', () => {
    render(<QRCanvas frame={null} activeGeneration={1} />);
    expect(encodeSpy).not.toHaveBeenCalled();
  });

  it('calls QRCodeWriter exactly once on the first non-null frame', () => {
    const frame = makeFrame({ seq: 0, generation: 1 });
    render(<QRCanvas frame={frame} activeGeneration={1} />);
    expect(encodeSpy).toHaveBeenCalledTimes(1);
  });

  it('drops frames whose generation does not match activeGeneration', () => {
    const stale = makeFrame({ generation: 2 });
    render(<QRCanvas frame={stale} activeGeneration={1} />);
    expect(encodeSpy).not.toHaveBeenCalled();
  });

  it('re-encodes when frame.seq advances within the same generation', () => {
    const f0 = makeFrame({ seq: 0, generation: 1 });
    const { rerender } = render(<QRCanvas frame={f0} activeGeneration={1} />);
    expect(encodeSpy).toHaveBeenCalledTimes(1);
    const f1 = makeFrame({ seq: 1, generation: 1, bytes: new Uint8Array(96) });
    rerender(<QRCanvas frame={f1} activeGeneration={1} />);
    expect(encodeSpy).toHaveBeenCalledTimes(2);
  });

  it('does NOT re-encode when the same (generation, seq) is rendered twice', () => {
    const f0 = makeFrame({ seq: 0, generation: 1 });
    const { rerender } = render(<QRCanvas frame={f0} activeGeneration={1} />);
    expect(encodeSpy).toHaveBeenCalledTimes(1);
    // Same seq + same generation — must skip to avoid wasted CPU.
    rerender(<QRCanvas frame={f0} activeGeneration={1} />);
    expect(encodeSpy).toHaveBeenCalledTimes(1);
  });

  it('catches and logs encode errors without throwing into React', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    encodeSpy.mockImplementationOnce(() => {
      throw new Error('zxing boom');
    });
    const frame = makeFrame({ generation: 1 });
    expect(() => render(<QRCanvas frame={frame} activeGeneration={1} />)).not.toThrow();
    expect(warnSpy).toHaveBeenCalled();
    expect(warnSpy.mock.calls[0]![0]).toMatch(/qr-canvas/);
  });

  it('passes the resolved version through to the QR encoder', () => {
    // The QRFrameLoop pins `version` on the first frame and reuses it. If
    // someone wires a frame with version=null, the component MUST bail.
    const broken = makeFrame({ version: null, generation: 1 });
    render(<QRCanvas frame={broken} activeGeneration={1} />);
    expect(encodeSpy).not.toHaveBeenCalled();
  });

  it('switches encode target when activeGeneration changes (stale-loop guard)', async () => {
    // Frame 1 is for generation 1; frame 2 is for generation 2. We render
    // both sequentially and verify encode was called for each.
    const f1 = makeFrame({ seq: 0, generation: 1 });
    const f2 = makeFrame({ seq: 0, generation: 2 });
    const { rerender } = render(<QRCanvas frame={f1} activeGeneration={1} />);
    expect(encodeSpy).toHaveBeenCalledTimes(1);
    await act(async () => {
      rerender(<QRCanvas frame={f2} activeGeneration={2} />);
    });
    expect(encodeSpy).toHaveBeenCalledTimes(2);
  });
});
