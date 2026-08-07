// QR-decoder WebWorker script body.
//
// Spawned by DecodePool (>=2 workers per task spec). Loads zxing-wasm /
// @zxing/browser on demand, listens for { transferId, imageData } messages,
// and posts back { transferId, bytes } — the frame bytes recovered from the
// QR image (after parseFrame they're the HEADER_LEN + blockLen payload).
//
// Migration provenance (Task 36, adapt mode):
//   Source path: github_ref/decimen-optical-transfer/receive/main.ts
//   Target path: src/receiver/decode-worker-script.ts
//   Mirrors the upstream `worker.onmessage` shape (single async decode per
//   message, post result back). All DOM access lives in the host page; the
//   worker only sees the transferable ImageData.
//
// Protocol with the host pool:
//   in  -> { type: 'decode', transferId: number, imageData: ImageData }
//   out -> { type: 'decoded', transferId: number, bytes: Uint8Array | null }
//   out -> { type: 'error', transferId: number, reason: string }
//
// The decoder is loaded lazily (zxing-wasm init is not free). The pool
// stays usable while `init()` is in flight — dispatch() still returns true
// and the worker will queue messages until ready.

/// <reference lib="webworker" />

export interface DecodeRequest {
  type: 'decode';
  transferId: number;
  /** ImageData is transferred (zero-copy) across the worker boundary. */
  imageData: ImageData;
}

export interface DecodedResponse {
  type: 'decoded';
  transferId: number;
  bytes: Uint8Array | null;
}

export interface ErrorResponse {
  type: 'error';
  transferId: number;
  reason: string;
}

export type WorkerInbound = DecodeRequest;
export type WorkerOutbound = DecodedResponse | ErrorResponse;

/**
 * Lazy `@zxing/browser` decoder holder. The module is only imported
 * inside this function so workers that never receive a message do not pay
 * the WASM init cost.
 */
let decoderPromise: Promise<unknown> | null = null;

async function getDecoder(): Promise<unknown> {
  if (!decoderPromise) {
    decoderPromise = (async () => {
      // Use dynamic import so jsdom / node test runs do not break.
      // The pool guards browser-only dispatch() with a typeof Worker check,
      // so this branch is only ever reached in a real browser worker.
      const mod = (await import('@zxing/browser')) as unknown as {
        BrowserQRCodeReader: new () => {
          decodeFromImageData(img: ImageData): Promise<{ getText(): string } | null>;
        };
      };
      return new mod.BrowserQRCodeReader();
    })();
  }
  return decoderPromise;
}

/**
 * QR → frame bytes. The QR encodes the raw frame bytes in a fixed-width
 * hex string (sender writes toLowerCase () hex with even length). Returns
 * null when the QR image didn't decode (tolerated — camera path will hand
 * the next frame to a different worker).
 */
async function decodeQr(img: ImageData): Promise<Uint8Array | null> {
  try {
    const reader = (await getDecoder()) as {
      decodeFromImageData(img: ImageData): Promise<{ getText(): string } | null>;
    };
    const result = await reader.decodeFromImageData(img);
    if (!result) return null;
    const hex = result.getText();
    if (hex.length % 2 !== 0) return null;
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = parseInt(hex.substring(i * 2, i * 2 + 2), 16);
    }
    return out;
  } catch {
    return null;
  }
}

// Worker entry point. `self` is the dedicated worker global.
const workerScope = self as unknown as {
  onmessage: (ev: MessageEvent<WorkerInbound>) => void;
  postMessage(msg: WorkerOutbound): void;
};

workerScope.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg || msg.type !== 'decode') return;
  decodeQr(msg.imageData)
    .then((bytes) => {
      workerScope.postMessage({ type: 'decoded', transferId: msg.transferId, bytes });
    })
    .catch((err: unknown) => {
      workerScope.postMessage({
        type: 'error',
        transferId: msg.transferId,
        reason: err instanceof Error ? err.message : String(err),
      });
    });
};
