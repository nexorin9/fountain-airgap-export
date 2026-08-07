// Tests for the SenderPage React component. Run in the jsdom project so the
// DOM-dependent paths (canvas ref, document.addEventListener) work without
// a real browser. The vitest workspace already routes `*.dom.spec.tsx` to
// the jsdom environment (see vitest.workspace.ts).

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

import {
  SenderPage,
  buildPayload,
  resolveQRVersion,
  BLOCK_LEN_PRESETS,
  MAX_PAYLOAD_BYTES,
  TEMPLATE_OPTIONS,
  ECC_OPTIONS,
} from '../../src/app/sender/SenderPage.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('SenderPage wiring', () => {
  beforeEach(() => {
    // jsdom does not implement canvas; stub getContext so QRCanvas useEffect
    // does not throw during the first paint.
    if (typeof HTMLCanvasElement !== 'undefined') {
      HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue(null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    }
  });

  it('renders the four template options, ecc options and blockLen presets', () => {
    render(<SenderPage payloadBuilder={() => new Uint8Array(64)} />);
    const template = screen.getByTestId('sender-template') as HTMLSelectElement;
    expect(Array.from(template.options).map((o) => o.value)).toEqual(
      TEMPLATE_OPTIONS.map((o) => o.value),
    );
    const ecc = screen.getByTestId('sender-ecc') as HTMLSelectElement;
    expect(Array.from(ecc.options).map((o) => o.value)).toEqual(
      ECC_OPTIONS.map((o) => o.value),
    );
    const blockLen = screen.getByTestId('sender-blocklen') as HTMLSelectElement;
    expect(Array.from(blockLen.options).map((o) => parseInt(o.value, 10))).toEqual(
      BLOCK_LEN_PRESETS,
    );
  });

  it('shows a version badge in the form V<num> for the default blockLen', () => {
    render(<SenderPage payloadBuilder={() => new Uint8Array(1024)} />);
    const versionBadge = screen.getByTestId('sender-version');
    expect(versionBadge.textContent).toMatch(/^V\d+$/);
  });

  it('refuses to start when payload exceeds the 2 MB cap', async () => {
    // Bypass the slider (jsdom silently snaps range values to step-aligned
    // values within max) by setting initialBytes directly.
    const oversized = MAX_PAYLOAD_BYTES + 64 * 1024;
    render(
      <SenderPage
        payloadBuilder={() => new Uint8Array(64)}
        initialBytes={oversized}
      />,
    );
    const start = screen.getByTestId('sender-start');
    await act(async () => {
      fireEvent.click(start);
    });
    const err = await screen.findByTestId('sender-error', {}, { timeout: 1500 });
    expect(err.textContent).toMatch(/超出/);
  });

  it('reports V40 overshoot when blockLen is too large for the chosen ECC', async () => {
    render(<SenderPage payloadBuilder={() => new Uint8Array(2048)} />);
    const blockLen = screen.getByTestId('sender-blocklen') as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(blockLen, { target: { value: '2048' } });
    });
    const ecc = screen.getByTestId('sender-ecc') as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(ecc, { target: { value: 'H' } });
    });
    const start = screen.getByTestId('sender-start');
    await act(async () => {
      fireEvent.click(start);
    });
    const err = screen.queryByTestId('sender-error');
    expect(err).not.toBeNull();
    expect(err!.textContent).toMatch(/超过 QR V40 上限/);
  });

  it('toggles pause/reset buttons around the start action', async () => {
    render(<SenderPage payloadBuilder={() => new Uint8Array(1024)} />);
    const start = screen.getByTestId('sender-start');
    const pause = screen.getByTestId('sender-pause');
    const reset = screen.getByTestId('sender-reset');

    // Initially: start enabled, pause disabled
    expect(start).not.toBeDisabled();
    expect(pause).toBeDisabled();

    await act(async () => {
      fireEvent.click(start);
    });
    // After start: pause enabled, start disabled
    expect(pause).not.toBeDisabled();
    expect(start).toBeDisabled();

    await act(async () => {
      fireEvent.click(pause);
    });
    // After pause: start re-enabled
    expect(start).not.toBeDisabled();
    expect(pause).toBeDisabled();

    await act(async () => {
      fireEvent.click(reset);
    });
    // After reset: stats are zeroed
    const stats = screen.getByTestId('sender-stats');
    expect(stats.textContent).toMatch(/seq=0/);
  });

  it('renders a QR canvas element', () => {
    render(<SenderPage payloadBuilder={() => new Uint8Array(64)} />);
    const canvas = screen.getByTestId('qr-canvas');
    expect(canvas).toBeInTheDocument();
    expect(canvas.tagName).toBe('CANVAS');
  });
});

describe('SenderPage helpers', () => {
  it('buildPayload produces deterministic bytes for a template', () => {
    const a = buildPayload('list', 1024);
    const b = buildPayload('list', 1024);
    expect(a.byteLength).toBe(1024);
    expect(a).toEqual(b);
  });

  it('buildPayload pads/clamps to requested size for any template', () => {
    for (const t of TEMPLATE_OPTIONS) {
      const bytes = buildPayload(t.value, t.defaultBytes);
      expect(bytes.byteLength).toBe(t.defaultBytes);
      const text = new TextDecoder().decode(bytes);
      expect(text).toMatch(/<EXAMPLE_EVIDENCE>/);
      // Sensitive keyword guard
      expect(text).not.toMatch(/住院号|处方号|患者姓名|身份证号/);
    }
  });

  it('resolveQRVersion returns a V number when within V40 ceiling', () => {
    expect(resolveQRVersion(256, 'L')).toBeGreaterThanOrEqual(1);
    expect(resolveQRVersion(1024, 'L')).toBeGreaterThanOrEqual(1);
  });

  it('resolveQRVersion returns null when the frame exceeds V40 ceiling', () => {
    // HEADER_LEN(20) + 4096 > 2953 (V40 L ceiling)
    expect(resolveQRVersion(4000, 'L')).toBeNull();
  });

  it('changing the template selection updates the size preset', () => {
    render(<SenderPage payloadBuilder={() => new Uint8Array(64)} />);
    const template = screen.getByTestId('sender-template') as HTMLSelectElement;
    fireEvent.change(template, { target: { value: 'selfCheck' } });
    const sizeValue = screen.getByTestId('sender-size-value');
    expect(sizeValue.textContent).toMatch(/KB$/);
  });
});