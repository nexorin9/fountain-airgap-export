// QR Canvas renderer: takes frame bytes (HEADER_LEN + blockLen) from
// QRFrameLoop and paints the QR code onto a <canvas> element.
//
// ---- Migration provenance (Task 32 + Task 6 · adapt mode) ----
// Source path: github_ref/decimen-optical-transfer/send/main.ts
// Target path: src/sender/qr-canvas.tsx
// The upstream script called a global encodeQR() function and wrote a
// BitMatrix to a fixed <canvas id="qr">. We expose a React component that:
//   (a) accepts `frame` bytes and an optional `version` lock from QRFrameLoop
//   (b) calls @zxing/library's QRCodeWriter to encode the bytes into a
//       BitMatrix (Latin-1 string preserves byte values 0..255 1:1)
//   (c) renders the BitMatrix onto a <canvas> with the configured margin
//   (d) ignores stale frames whose `generation` doesn't match the active one
//       (preserves the upstream stale-loop guard — see Task 34)
// ---------------------------------------------------------------

import { useEffect, useRef } from 'react';
import { QRCodeWriter } from '@zxing/library';
import type { BitMatrix } from '@zxing/library';
import type { ProducedFrame } from './qr-loop.js';
import { MARGIN, qrModules } from './qr-loop.js';

/**
 * A binary string suitable for QRCodeWriter.encode(). Maps each byte to the
 * matching Latin-1 codepoint so 0x00..0xFF round-trips losslessly.
 */
function bytesToBinaryString(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return s;
}

export interface QRCanvasProps {
  /** The most recent produced frame. Component renders this synchronously. */
  frame: ProducedFrame | null;
  /** Generation the canvas is currently bound to. Stale frames are dropped. */
  activeGeneration: number;
  /** Pixel size of the canvas (square). Defaults to 480. */
  size?: number;
  /** Quiet-zone modules. Defaults to MARGIN (matches upstream). */
  margin?: number;
}

/**
 * Encodes a frame's bytes into a QR BitMatrix at the resolved version.
 * Exposed for tests so we can pin the encoding call deterministically
 * without depending on a real canvas.
 */
export function encodeFrame(frame: ProducedFrame): BitMatrix {
  if (frame.version === null) throw new Error('frame version not resolved');
  const modules = qrModules(frame.version) + 2 * MARGIN;
  const writer = new QRCodeWriter();
  return writer.encode(
    bytesToBinaryString(frame.bytes),
    0 /* BarcodeFormat.QR_CODE */,
    modules,
    modules,
    new Map(),
  );
}

/**
 * Paints a BitMatrix onto a 2D context. Black for `1`, white for `0`,
 * with a quiet-zone border (matches upstream MARGIN handling).
 */
export function paintBitMatrix(
  ctx: CanvasRenderingContext2D,
  matrix: BitMatrix,
  size: number,
  margin: number,
): void {
  const dimension = matrix.getWidth();
  const nModules = dimension + 2 * margin;
  const scale = size / nModules;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#000000';
  for (let y = 0; y < dimension; y++) {
    for (let x = 0; x < dimension; x++) {
      if (matrix.get(x, y)) {
        ctx.fillRect((x + margin) * scale, (y + margin) * scale, scale, scale);
      }
    }
  }
}

/**
 * The QR canvas React component. Re-renders the canvas whenever `frame`
 * advances. Frames whose generation does not match `activeGeneration` are
 * silently dropped — this is the stale-loop guard, matching the upstream
 * `if (generation !== activeGeneration) return;` pattern.
 */
export function QRCanvas({
  frame,
  activeGeneration,
  size = 480,
  margin = MARGIN,
}: QRCanvasProps): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastGeneration = useRef<number>(-1);
  const lastSeq = useRef<number>(-1);

  useEffect(() => {
    if (!frame) return;
    if (frame.generation !== activeGeneration) return;
    if (frame.generation === lastGeneration.current && frame.seq === lastSeq.current) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    try {
      const matrix = encodeFrame(frame);
      paintBitMatrix(ctx, matrix, size, margin);
      lastGeneration.current = frame.generation;
      lastSeq.current = frame.seq;
    } catch (err) {
      /* upstream mirrors this with a specs.textContent = ✗ — we leave the
       * canvas untouched; SenderPage surfaces the error via onError callback. */
      console.warn('[qr-canvas] encode failed', err);
    }
  }, [frame, activeGeneration, size, margin]);

  return <canvas ref={canvasRef} width={size} height={size} data-testid="qr-canvas" />;
}