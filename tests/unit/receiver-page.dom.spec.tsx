// Tests for the ReceiverPage React component + its helpers.
//
// Runs in the jsdom project (see vitest.workspace.ts). No real camera /
// zxing-wasm — we feed the receiver a deterministic stream of packed frame
// bytes via the `frameStream` prop and verify the React tree renders the
// expected controls + transitions into the "verified" + download-enabled
// states.

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

import { ReceiverPage, buildManifestForDisplay, formatBytes, pickTemplateForBytes } from '../../src/app/receiver/ReceiverPage.js';
import { injectRawFrames, sliceIntoFrames, readBlob } from '../../src/receiver/recorded-frame-import.js';
import { ProgressBridge } from '../../src/receiver/progress.js';
import { probeBrowserSupport } from '../../src/receiver/decode-worker.js';
import { LTEncoder } from '../../src/core/fountain.js';
import { fnv1a, packFrame } from '../../src/core/protocol.js';
import { CameraLoop } from '../../src/receiver/camera-loop.js';
import { SessionLedger } from '../../src/core/session.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function buildPackedFrames(payloadLen: number, blockLen: number, sessionId: number): Uint8Array[] {
  const payload = new Uint8Array(payloadLen);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 17 + 3) & 0xff;
  const encoder = new LTEncoder(payload, blockLen, sessionId);
  const totalLen = payload.length;
  const payloadFnv = fnv1a(payload);
  const maxSeq = Math.ceil(encoder.k * 2.5) + 8;
  const out: Uint8Array[] = [];
  for (let seq = 0; seq < maxSeq; seq++) {
    const block = encoder.encode(seq);
    out.push(
      packFrame({ sessionId, seq, k: encoder.k, blockLen, totalLen, payloadFnv }, block),
    );
  }
  return out;
}

describe('ReceiverPage · helpers', () => {
  it('formatBytes reports B / KB / MB', () => {
    expect(formatBytes(512)).toMatch(/B$/);
    expect(formatBytes(2048)).toMatch(/KB$/);
    expect(formatBytes(2 * 1024 * 1024)).toMatch(/MB$/);
  });

  it('pickTemplateForBytes maps size to template tag', () => {
    expect(pickTemplateForBytes(100 * 1024)).toBe('list');
    expect(pickTemplateForBytes(900 * 1024)).toBe('rectify');
    expect(pickTemplateForBytes(1500 * 1024)).toBe('selfCheck');
    expect(pickTemplateForBytes(3 * 1024 * 1024)).toBe('adverseEvent');
  });

  it('buildManifestForDisplay produces a deserializable manifest with a FNV hash', () => {
    const payload = new Uint8Array(256);
    const m = buildManifestForDisplay(payload, 'list');
    expect(m.payloadLength).toBe(256);
    expect(m.hashAlgorithm).toBe('FNV-1a');
    expect(m.payloadFNV).toBe(fnv1a(payload));
    expect(m.templateType).toBe('list');
  });
});

describe('ReceiverPage · environment probe', () => {
  beforeEach(() => {
    if (typeof HTMLCanvasElement !== 'undefined') {
      HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue(null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    }
  });

  it('renders env-detection panel with secureContext / mediaDevices / Worker labels', () => {
    render(<ReceiverPage />);
    const env = screen.getByTestId('receiver-env');
    expect(env.textContent).toMatch(/secureContext=/);
    expect(env.textContent).toMatch(/mediaDevices=/);
    expect(env.textContent).toMatch(/Worker=/);
  });

  it('disables camera button when secureContext / cameraAvailable probe is false', () => {
    // jsdom reports false for both
    const probe = probeBrowserSupport();
    expect(probe.hasSecureContext).toBe(false);
    render(<ReceiverPage />);
    const btn = screen.getByTestId('receiver-start-camera');
    expect(btn).toBeDisabled();
  });
});

describe('ReceiverPage · progress + downloads', () => {
  beforeEach(() => {
    if (typeof HTMLCanvasElement !== 'undefined') {
      HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue(null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    }
  });

  it('renders initial state with collected=0 expected=0', () => {
    render(<ReceiverPage />);
    const progress = screen.getByTestId('receiver-progress');
    expect(progress.textContent).toMatch(/collected=0/);
    expect(progress.textContent).toMatch(/expected=0/);
  });

  it('disables download buttons before peel completion', () => {
    render(<ReceiverPage />);
    expect(screen.getByTestId('receiver-download-payload')).toBeDisabled();
    expect(screen.getByTestId('receiver-download-audit-zip')).toBeDisabled();
    expect(screen.getByTestId('receiver-download-audit-json')).toBeDisabled();
  });

  it('shows hash verdict + source label + enables downloads after a stream completes', async () => {
    const frames = buildPackedFrames(384, 64, 0xabcd);
    render(<ReceiverPage frameStream={frames} />);
    const hash = await screen.findByTestId('receiver-hash', {}, { timeout: 3000 });
    await waitFor(() => {
      expect(hash.textContent).toMatch(/一致 ✓/);
    });
    // source label rendered
    const label = screen.getByTestId('receiver-source-label');
    expect(label.textContent).toMatch(/来源/);
    expect(label.textContent).toMatch(/templateType=/);
    // downloads enabled
    expect(screen.getByTestId('receiver-download-payload')).not.toBeDisabled();
    expect(screen.getByTestId('receiver-download-audit-zip')).not.toBeDisabled();
    expect(screen.getByTestId('receiver-download-audit-json')).not.toBeDisabled();
    // state machine advanced
    expect(screen.getByTestId('receiver-state').textContent).toMatch(/signed/);
  });

  it('renders import report when the page finishes a stream', async () => {
    const frames = buildPackedFrames(192, 32, 0x1234);
    render(<ReceiverPage frameStream={frames} />);
    const report = await screen.findByTestId('receiver-import-report', {}, { timeout: 3000 });
    await waitFor(() => {
      expect(report.textContent).toMatch(/framesParsed/);
    });
  });

  it('triggers a blob download for the raw payload', async () => {
    const frames = buildPackedFrames(128, 32, 0x7777);
    // Mock URL.createObjectURL + anchor click to capture the download
    const createObjectURL = vi.fn().mockReturnValue('blob:mock');
    const revokeObjectURL = vi.fn();
    const clickSpy = vi.fn();
    Object.defineProperty(globalThis.URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    Object.defineProperty(globalThis.URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true });
    const origCreate = document.createElement.bind(document);
    const createSpy = vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const el = origCreate(tag);
      if (tag === 'a') (el as HTMLAnchorElement).click = clickSpy;
      return el;
    });
    render(<ReceiverPage frameStream={frames} />);
    await screen.findByTestId('receiver-hash', {}, { timeout: 3000 });
    await waitFor(() => expect(screen.getByTestId('receiver-download-payload')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('receiver-download-payload'));
    expect(createObjectURL).toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalled();
    expect(createSpy).toHaveBeenCalledWith('a');
  });
});

describe('ReceiverPage · reset', () => {
  beforeEach(() => {
    if (typeof HTMLCanvasElement !== 'undefined') {
      HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue(null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    }
  });

  it('reset button restores draft state', async () => {
    const frames = buildPackedFrames(96, 32, 0x4242);
    render(<ReceiverPage frameStream={frames} />);
    await screen.findByTestId('receiver-hash', {}, { timeout: 3000 });
    fireEvent.click(screen.getByTestId('receiver-reset'));
    await waitFor(() => {
      expect(screen.getByTestId('receiver-state').textContent).toMatch(/draft/);
    });
    expect(screen.getByTestId('receiver-download-payload')).toBeDisabled();
  });
});

describe('recorded-frame-import helpers', () => {
  it('sliceIntoFrames splits a buffer into frame-sized chunks', () => {
    const blockLen = 32;
    const headerLen = 20;
    const frameBytes = blockLen + headerLen;
    const buf = new Uint8Array(frameBytes * 4 + 7).buffer;
    const sliced = sliceIntoFrames(buf, frameBytes);
    expect(sliced.frames.length).toBe(4);
    expect(sliced.failed).toBe(1);
    expect(sliced.frames[0]!.byteLength).toBe(frameBytes);
  });

  it('injectRawFrames returns framesParsed / failed / result counts', async () => {
    const frames = buildPackedFrames(128, 32, 0xbeef);
    const loop = new CameraLoop();
    const summary = await injectRawFrames(loop, frames);
    expect(summary.framesParsed).toBeGreaterThan(0);
    expect(summary.framesFailed).toBe(0);
    expect(summary.result).not.toBeNull();
    expect(summary.result!.hashMatched).toBe(true);
    expect(summary.status).toBe('complete');
  });

  it('readBlob returns the underlying ArrayBuffer', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const blob = new Blob([bytes]);
    const buffer = await readBlob(blob);
    expect(new Uint8Array(buffer)).toEqual(bytes);
  });
});

describe('ProgressBridge', () => {
  it('subscribe → getSnapshot delivers initial stats', async () => {
    const ledger = new SessionLedger();
    const loop = new CameraLoop();
    ledger.register(7);
    ledger.startSession(7);
    ledger.recordFrame(7, 1);
    ledger.recordFrame(7, 2);
    ledger.recordFrame(7, 1); // dup
    const bridge = new ProgressBridge({ loop, ledger });
    let snap: any = null;
    bridge.subscribe(() => { snap = bridge.getSnapshot(); });
    bridge.refresh();
    await new Promise((r) => setTimeout(r, 5));
    expect(snap).not.toBeNull();
    expect(snap.stats.collected).toBe(2);
    expect(snap.stats.deduped).toBe(1);
  });

  it('setError surfaces message in the snapshot', async () => {
    const bridge = new ProgressBridge({ loop: new CameraLoop(), ledger: new SessionLedger() });
    bridge.setError('boom');
    await new Promise((r) => setTimeout(r, 5));
    expect(bridge.getSnapshot().error).toBe('boom');
  });
});