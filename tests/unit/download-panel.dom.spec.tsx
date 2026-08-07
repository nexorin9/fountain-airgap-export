// Tests for the DownloadPanel React component (Task 38).
//
// Coverage:
//   1. download-payload 触发：URL.createObjectURL + 隐藏 <a download> click + revoke
//   2. download-audit-zip 触发：buildAuditBundleZip → ZIP Blob → 同样 anchor 流程
//   3. 边界：hashMismatch → payload 按钮 disabled；manifest=null → ZIP 按钮 disabled
//   4. onError 回调：浏览器外 document 不存在时回调
//   5. helpers：triggerBlobDownload / buildSessionStatsFromResult / defaultReceipts
//
// Runs in the jsdom project so we can mount the React tree + spy on the
// hidden <a> click + URL.createObjectURL / revokeObjectURL.

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

import {
  DownloadPanel,
  triggerBlobDownload,
  buildSessionStatsFromResult,
  defaultReceipts,
} from '../../src/app/receiver/DownloadPanel.js';
import type { TransferResult } from '../../src/receiver/camera-loop.js';
import type { EvidenceManifest } from '../../src/evidence/manifest.js';
import { fnv1a } from '../../src/core/protocol.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function fakeResult(overrides: Partial<TransferResult> = {}): TransferResult {
  const payload = new Uint8Array([0x46, 0x4e, 0x41, 0x4d, 1, 2, 3, 4, 5, 6, 7, 8]);
  return {
    payload,
    hashMatched: true,
    totalLen: payload.length,
    seconds: 0.5,
    sessionId: 0xabcd,
    framesCollected: 12,
    framesDeduped: 1,
    ...overrides,
  };
}

const STD_PAYLOAD = new Uint8Array([0x46, 0x4e, 0x41, 0x4d, 1, 2, 3, 4, 5, 6, 7, 8]);

function fakeManifest(overrides: Partial<EvidenceManifest> = {}): EvidenceManifest {
  return {
    sourceSystem: '院内脱敏样例',
    sourceVersion: '1.0',
    capturedAt: '2026-08-07T00:00:00.000Z',
    templateType: 'rectify',
    payloadLength: STD_PAYLOAD.length,
    hashAlgorithm: 'FNV-1a',
    payloadFNV: fnv1a(STD_PAYLOAD),
    ...overrides,
  };
}

beforeEach(() => {
  if (typeof HTMLCanvasElement !== 'undefined') {
    HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue(null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  }
});

describe('DownloadPanel · helpers', () => {
  it('buildSessionStatsFromResult mirrors framesCollected / deduped', () => {
    const r = fakeResult({ framesCollected: 18, framesDeduped: 3 });
    const stats = buildSessionStatsFromResult(r);
    expect(stats.collected).toBe(18);
    expect(stats.deduped).toBe(3);
    expect(stats.lastSeq).toBe(18);
    expect(stats.crossSessionMixed).toBe(false);
  });

  it('defaultReceipts carries signerName + signed state + ISO timestamp', () => {
    const list = defaultReceipts('reviewer-zhang', 'tester comment');
    expect(list).toHaveLength(1);
    expect(list[0]!.signedBy).toBe('reviewer-zhang');
    expect(list[0]!.state).toBe('signed');
    expect(list[0]!.comment).toBe('tester comment');
    expect(new Date(list[0]!.signedAt).toString()).not.toBe('Invalid Date');
  });

  it('defaultReceipts uses fallback comment when none provided', () => {
    const list = defaultReceipts('reviewer-default');
    expect(list[0]!.comment).toMatch(/默认/);
  });

  it('triggerBlobDownload returns false + invokes onError in absence of document', () => {
    const origDoc = (globalThis as { document?: Document }).document;
    delete (globalThis as { document?: Document }).document;
    const onError = vi.fn();
    const ok = triggerBlobDownload(new Uint8Array([1, 2, 3]), 'x.bin', 'application/octet-stream', onError);
    expect(ok).toBe(false);
    expect(onError).toHaveBeenCalledWith(expect.stringMatching(/浏览器/));
    (globalThis as { document?: Document }).document = origDoc;
  });

  it('triggerBlobDownload constructs Blob + anchor + revokes URL in browser', () => {
    const createObjectURL = vi.fn().mockReturnValue('blob:mock-payload');
    const revokeObjectURL = vi.fn();
    const origCreate = document.createElement.bind(document);
    const clickSpy = vi.fn();
    const createSpy = vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const el = origCreate(tag);
      if (tag === 'a') (el as HTMLAnchorElement).click = clickSpy;
      return el;
    });
    Object.defineProperty(globalThis.URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    Object.defineProperty(globalThis.URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true });
    const ok = triggerBlobDownload(new Uint8Array([1, 2, 3, 4]), 'test.bin', 'application/octet-stream');
    expect(ok).toBe(true);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-payload');
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith('a');
  });
});

describe('DownloadPanel · disable matrix', () => {
  it('all three buttons disabled when result=null', () => {
    render(<DownloadPanel result={null} manifest={fakeManifest()} signerName="r1" />);
    expect(screen.getByTestId('receiver-download-payload')).toBeDisabled();
    expect(screen.getByTestId('receiver-download-audit-zip')).toBeDisabled();
    expect(screen.getByTestId('receiver-download-audit-json')).toBeDisabled();
  });

  it('all three buttons disabled when hashMatched=false', () => {
    render(
      <DownloadPanel
        result={fakeResult({ hashMatched: false })}
        manifest={fakeManifest()}
        signerName="r1"
      />,
    );
    expect(screen.getByTestId('receiver-download-payload')).toBeDisabled();
    expect(screen.getByTestId('receiver-download-audit-zip')).toBeDisabled();
    expect(screen.getByTestId('receiver-download-audit-json')).toBeDisabled();
  });

  it('payload enabled but audit bundle buttons disabled when manifest=null', () => {
    render(
      <DownloadPanel
        result={fakeResult()}
        manifest={null}
        signerName="r1"
      />,
    );
    expect(screen.getByTestId('receiver-download-payload')).not.toBeDisabled();
    expect(screen.getByTestId('receiver-download-audit-zip')).toBeDisabled();
    expect(screen.getByTestId('receiver-download-audit-json')).toBeDisabled();
  });

  it('all three buttons enabled when result.hashMatched=true + manifest valid', () => {
    render(
      <DownloadPanel
        result={fakeResult()}
        manifest={fakeManifest()}
        signerName="r1"
      />,
    );
    expect(screen.getByTestId('receiver-download-payload')).not.toBeDisabled();
    expect(screen.getByTestId('receiver-download-audit-zip')).not.toBeDisabled();
    expect(screen.getByTestId('receiver-download-audit-json')).not.toBeDisabled();
  });

  it('forceDisabled overrides all enabled flags', () => {
    render(
      <DownloadPanel
        result={fakeResult()}
        manifest={fakeManifest()}
        signerName="r1"
        forceDisabled
      />,
    );
    expect(screen.getByTestId('receiver-download-payload')).toBeDisabled();
    expect(screen.getByTestId('receiver-download-audit-zip')).toBeDisabled();
    expect(screen.getByTestId('receiver-download-audit-json')).toBeDisabled();
  });

  it('helper text reflects state', () => {
    const { rerender } = render(<DownloadPanel result={null} manifest={fakeManifest()} signerName="r1" />);
    expect(screen.getByTestId('download-panel-helper').textContent).toMatch(/尚未 peel/);
    rerender(
      <DownloadPanel
        result={fakeResult({ hashMatched: false })}
        manifest={fakeManifest()}
        signerName="r1"
      />,
    );
    expect(screen.getByTestId('download-panel-helper').textContent).toMatch(/hash 未通过/);
    rerender(
      <DownloadPanel
        result={fakeResult()}
        manifest={null}
        signerName="r1"
      />,
    );
    expect(screen.getByTestId('download-panel-helper').textContent).toMatch(/manifest 不可用/);
    rerender(
      <DownloadPanel
        result={fakeResult()}
        manifest={fakeManifest()}
        signerName="reviewer-zhang"
      />,
    );
    expect(screen.getByTestId('download-panel-helper').textContent).toMatch(/reviewer-zhang/);
  });
});

describe('DownloadPanel · download triggers', () => {
  let createObjectURL: ReturnType<typeof vi.fn>;
  let revokeObjectURL: ReturnType<typeof vi.fn>;
  let clickSpy: ReturnType<typeof vi.fn>;
  let createSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    createObjectURL = vi.fn().mockReturnValue('blob:mock');
    revokeObjectURL = vi.fn();
    const origCreate = document.createElement.bind(document);
    clickSpy = vi.fn();
    createSpy = vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const el = origCreate(tag);
      if (tag === 'a') (el as HTMLAnchorElement).click = clickSpy;
      return el;
    });
    Object.defineProperty(globalThis.URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    Object.defineProperty(globalThis.URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true });
  });

  it('trigger type 1 · 「下载原文」 fires createObjectURL + click + revoke', () => {
    const result = fakeResult();
    render(
      <DownloadPanel
        result={result}
        manifest={fakeManifest()}
        signerName="r1"
      />,
    );
    fireEvent.click(screen.getByTestId('receiver-download-payload'));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock');
    // confirm the Blob actually contains the raw payload bytes
    const blobArg = createObjectURL.mock.calls[0]![0] as Blob;
    expect(blobArg.size).toBe(result.payload.length);
    expect(blobArg.type).toBe('application/octet-stream');
  });

  it('trigger type 2 · 「下载审计包 (ZIP)」 builds ZIP via buildAuditBundleZip then triggers anchor click', async () => {
    const result = fakeResult();
    render(
      <DownloadPanel
        result={result}
        manifest={fakeManifest()}
        signerName="r1"
      />,
    );
    fireEvent.click(screen.getByTestId('receiver-download-audit-zip'));
    // ZIP build is async (sha256), wait for both createObjectURL + click
    await waitFor(() => {
      expect(createObjectURL).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(clickSpy).toHaveBeenCalled();
    });
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock');
    // ZIP Blob has the application/zip mime
    const blobArg = createObjectURL.mock.calls[0]![0] as Blob;
    expect(blobArg.type).toBe('application/zip');
    expect(blobArg.size).toBeGreaterThan(0);
  });

  it('「下载审计 JSON」 produces a JSON Blob with audit.json contents', async () => {
    const result = fakeResult();
    render(
      <DownloadPanel
        result={result}
        manifest={fakeManifest()}
        signerName="reviewer-json"
      />,
    );
    fireEvent.click(screen.getByTestId('receiver-download-audit-json'));
    await waitFor(() => {
      expect(createObjectURL).toHaveBeenCalled();
    });
    const blobArg = createObjectURL.mock.calls[0]![0] as Blob;
    expect(blobArg.type).toBe('application/json');
    // jsdom Blob may not expose .text() / .arrayBuffer() — use FileReader
    const text = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.readAsText(blobArg);
    });
    const parsed = JSON.parse(text);
    expect(parsed.session_id).toBe('43981'); // 0xabcd = 43981
    expect(parsed.payload_fnv1a).toBeDefined();
    expect(parsed.receipts[0].signedBy).toBe('reviewer-json');
  });

  it('invalid manifest (e.g. templateType) rejects via validateManifest and surfaces onError', async () => {
    const result = fakeResult();
    const badManifest = fakeManifest({ templateType: 'bogus' as EvidenceManifest['templateType'] });
    const onError = vi.fn();
    render(
      <DownloadPanel
        result={result}
        manifest={badManifest}
        signerName="r1"
        onError={onError}
      />,
    );
    fireEvent.click(screen.getByTestId('receiver-download-audit-zip'));
    await waitFor(() => {
      expect(onError).toHaveBeenCalledWith(expect.stringMatching(/manifest 校验失败/));
    });
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('clicking the disabled buttons is a no-op (no createObjectURL)', () => {
    render(
      <DownloadPanel
        result={null}
        manifest={null}
        signerName="r1"
      />,
    );
    fireEvent.click(screen.getByTestId('receiver-download-payload'));
    fireEvent.click(screen.getByTestId('receiver-download-audit-zip'));
    fireEvent.click(screen.getByTestId('receiver-download-audit-json'));
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(clickSpy).not.toHaveBeenCalled();
  });
});
