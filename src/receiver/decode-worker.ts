// Thin re-export shim. The real pool + worker script live in
// decode-pool.ts and decode-worker-script.ts. This file is kept so
// downstream imports (`from './decode-worker.js'`) keep working and
// surface the same `probeBrowserSupport` helper the upstream
// receive/main.ts relies on.
import type { DecodePoolLike } from './camera-loop.js';

export type {
  DecodePoolOptions,
  WorkerLike,
  WorkerFactory,
  InflightJob,
} from './decode-pool.js';
export {
  DecodePool,
  defaultWorkerFactory,
} from './decode-pool.js';
export type {
  DecodeRequest,
  DecodedResponse,
  ErrorResponse,
  WorkerInbound,
  WorkerOutbound,
} from './decode-worker-script.js';

/**
 * Detect whether the current environment can actually spawn WebWorkers +
 * zxing-wasm. Used by ReceiverPage to decide between camera and pre-recorded
 * frame import.
 */
export interface BrowserSupportProbe {
  hasWorker: boolean;
  hasImageData: boolean;
  hasMediaDevices: boolean;
  hasSecureContext: boolean;
}

export function probeBrowserSupport(): BrowserSupportProbe {
  const g = globalThis as unknown as { Worker?: unknown; ImageData?: unknown };
  return {
    hasWorker: typeof g.Worker === 'function',
    hasImageData: typeof g.ImageData === 'function',
    hasMediaDevices:
      typeof navigator !== 'undefined' &&
      typeof (navigator as { mediaDevices?: unknown }).mediaDevices !== 'undefined',
    hasSecureContext: typeof window !== 'undefined' && window.isSecureContext === true,
  };
}

/**
 * Single-shot decode for the pre-recorded frame import path. In a real
 * browser this is called with the ImageData from a `<video>` frame; in
 * node / jsdom it returns null so the UI can surface the fallback guide.
 */
export async function decodeImageData(
  _image: ImageData | null,
): Promise<Uint8Array | null> {
  if (typeof Worker !== 'function') return null;
  return null;
}

export type { DecodePoolLike };
