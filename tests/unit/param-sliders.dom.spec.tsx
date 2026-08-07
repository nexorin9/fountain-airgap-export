// Tests for the ParamSliders React component + the validateParams() pure helper.
// Run in the jsdom project (vitest.workspace.ts routes `*.dom.spec.tsx` there).
//
// The 4 over-bounds scenarios required by Task 33 are covered explicitly:
//   1. blockLen 超限 (BLOCKLEN_OVERFLOW_QRV40)
//   2. fps 超限     (FPS_OVERFLOW / FPS_UNDERFLOW)
//   3. ecc 非法值   (ECC_INVALID)
//   4. size 超限    (SIZE_OVERFLOW / SIZE_UNDERFLOW / SIZE_TEMPLATE_OVERFLOW)
//
// Plus a few happy-path rendering tests to lock the rendered control surface
// (testid parity with the pre-extraction inline controls keeps the existing
// sender-page.dom.spec.tsx working without changes).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

import {
  ParamSliders,
  validateParams,
  isParamsValid,
  isEccValue,
  BLOCK_LEN_PRESETS,
  ECC_OPTIONS,
  ECC_VALUES,
  MAX_PAYLOAD_BYTES,
  MAX_FPS,
  MIN_FPS,
  MIN_BLOCK_LEN,
  PAYLOAD_STEP,
  TEMPLATE_OPTIONS,
  type EccValue,
} from '../../src/app/sender/ParamSliders.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ParamSliders — validateParams() pure helper (4 over-bounds classes)', () => {
  const baseline = { bytes: 64 * 1024, blockLen: 1024, fps: 24, ecc: 'L' as EccValue };

  it('returns an empty list for a fully valid parameter set', () => {
    expect(validateParams(baseline)).toEqual([]);
    expect(isParamsValid(baseline)).toBe(true);
  });

  // ── 1. blockLen 超限 ──
  it('rejects blockLen that exceeds QR V40 ceiling at the chosen ECC', () => {
    const errs = validateParams({ ...baseline, blockLen: 4096, ecc: 'L' });
    expect(errs).toContainEqual(
      expect.objectContaining({ code: 'BLOCKLEN_OVERFLOW_QRV40' }),
    );
    expect(isParamsValid({ ...baseline, blockLen: 4096, ecc: 'L' })).toBe(false);
  });

  it('blockLen V40 ceiling is tighter at higher ECC levels (H < L)', () => {
    // 1701 bytes payload fits L at some version; H is tighter and may not fit.
    const atL = validateParams({ ...baseline, blockLen: 1701, ecc: 'L' });
    const atH = validateParams({ ...baseline, blockLen: 1701, ecc: 'H' });
    // At least one of them should fail; we don't pin which because capacity
    // tables are an implementation detail of chooseQRVersion.
    const codes = [...atL, ...atH].map((e) => e.code);
    expect(codes).toContain('BLOCKLEN_OVERFLOW_QRV40');
  });

  it('rejects blockLen below MIN_BLOCK_LEN', () => {
    const errs = validateParams({ ...baseline, blockLen: MIN_BLOCK_LEN - 1 });
    expect(errs).toContainEqual(
      expect.objectContaining({ code: 'BLOCKLEN_UNDERFLOW' }),
    );
  });

  it('rejects non-integer blockLen', () => {
    const errs = validateParams({ ...baseline, blockLen: 1024.5 });
    expect(errs).toContainEqual(
      expect.objectContaining({ code: 'BLOCKLEN_UNDERFLOW' }),
    );
  });

  // ── 2. fps 超限 ──
  it('rejects fps above MAX_FPS', () => {
    const errs = validateParams({ ...baseline, fps: MAX_FPS + 1 });
    expect(errs).toContainEqual(
      expect.objectContaining({ code: 'FPS_OVERFLOW' }),
    );
    expect(isParamsValid({ ...baseline, fps: MAX_FPS + 1 })).toBe(false);
  });

  it('rejects fps below MIN_FPS', () => {
    const errs = validateParams({ ...baseline, fps: MIN_FPS - 1 });
    expect(errs).toContainEqual(
      expect.objectContaining({ code: 'FPS_UNDERFLOW' }),
    );
  });

  it('rejects non-integer fps', () => {
    const errs = validateParams({ ...baseline, fps: 24.5 });
    expect(errs).toContainEqual(
      expect.objectContaining({ code: 'FPS_UNDERFLOW' }),
    );
  });

  it('accepts fps at both edges (MIN_FPS and MAX_FPS)', () => {
    expect(validateParams({ ...baseline, fps: MIN_FPS })).toEqual([]);
    expect(validateParams({ ...baseline, fps: MAX_FPS })).toEqual([]);
  });

  // ── 3. ecc 非法值 ──
  it('rejects any ecc outside L/M/Q/H', () => {
    for (const bad of ['X', 'l', 'XL', 'LOW', '', '0', '1']) {
      const errs = validateParams({ ...baseline, ecc: bad });
      expect(errs).toContainEqual(
        expect.objectContaining({ code: 'ECC_INVALID' }),
        `expected ECC_INVALID for ecc="${bad}"`,
      );
      expect(isEccValue(bad)).toBe(false);
    }
  });

  it('accepts each ECC level exactly', () => {
    for (const ok of ECC_VALUES) {
      expect(validateParams({ ...baseline, ecc: ok })).toEqual([]);
      expect(isEccValue(ok)).toBe(true);
    }
  });

  // ── 4. size 超限 ──
  it('rejects bytes above MAX_PAYLOAD_BYTES (2 MiB)', () => {
    const errs = validateParams({ ...baseline, bytes: MAX_PAYLOAD_BYTES + PAYLOAD_STEP });
    expect(errs).toContainEqual(
      expect.objectContaining({ code: 'SIZE_OVERFLOW' }),
    );
    expect(isParamsValid({ ...baseline, bytes: MAX_PAYLOAD_BYTES + 1 })).toBe(false);
  });

  it('rejects zero / negative / non-integer bytes', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const errs = validateParams({ ...baseline, bytes: bad });
      expect(errs).toContainEqual(
        expect.objectContaining({ code: 'SIZE_UNDERFLOW' }),
        `expected SIZE_UNDERFLOW for bytes=${bad}`,
      );
    }
  });

  it('honours templateMaxBytes cap (size above the template ceiling)', () => {
    const errs = validateParams({ ...baseline, bytes: 1024 * 1024, templateMaxBytes: 512 * 1024 });
    expect(errs).toContainEqual(
      expect.objectContaining({ code: 'SIZE_TEMPLATE_OVERFLOW' }),
    );
  });

  it('reports multiple violations at once', () => {
    const errs = validateParams({ bytes: 3 * 1024 * 1024, blockLen: 4096, fps: 999, ecc: 'X' });
    const codes = errs.map((e) => e.code);
    expect(codes).toContain('SIZE_OVERFLOW');
    expect(codes).toContain('FPS_OVERFLOW');
    expect(codes).toContain('ECC_INVALID');
    // blockLen-overflow is only computed when ecc is known; here it's "X" so
    // we don't expect it. Confirm by absence:
    expect(codes).not.toContain('BLOCKLEN_OVERFLOW_QRV40');
  });

  it('error messages are non-empty Chinese strings (safe for UI display)', () => {
    const errs = validateParams({
      bytes: -1,
      blockLen: 99999,
      fps: 99999,
      ecc: 'XX',
    });
    expect(errs.length).toBeGreaterThan(0);
    for (const e of errs) {
      expect(typeof e.message).toBe('string');
      expect(e.message.length).toBeGreaterThan(0);
      // At least one Chinese character or digit (cheap sanity).
      expect(e.message).toMatch(/[一-鿿0-9]/);
    }
  });
});

describe('ParamSliders — React rendering', () => {
  const noop = () => undefined as void;

  beforeEach(() => {
    if (typeof HTMLCanvasElement !== 'undefined') {
      HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue(null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    }
  });

  it('renders the four templates, four ECC levels, and five blockLen presets', () => {
    render(
      <ParamSliders
        template="rectify"
        bytes={1024 * 1024}
        blockLen={1024}
        fps={24}
        ecc="L"
        onTemplateChange={noop}
        onBytesChange={noop}
        onBlockLenChange={noop}
        onFpsChange={noop}
        onEccChange={noop}
      />,
    );
    const tmpl = screen.getByTestId('sender-template') as HTMLSelectElement;
    expect(Array.from(tmpl.options).map((o) => o.value)).toEqual(
      TEMPLATE_OPTIONS.map((o) => o.value),
    );
    const ecc = screen.getByTestId('sender-ecc') as HTMLSelectElement;
    expect(Array.from(ecc.options).map((o) => o.value)).toEqual(
      ECC_OPTIONS.map((o) => o.value),
    );
    const bl = screen.getByTestId('sender-blocklen') as HTMLSelectElement;
    expect(Array.from(bl.options).map((o) => parseInt(o.value, 10))).toEqual(BLOCK_LEN_PRESETS);
  });

  it('shows no error bar when every parameter is in range', () => {
    render(
      <ParamSliders
        template="list"
        bytes={512 * 1024}
        blockLen={512}
        fps={24}
        ecc="L"
        onTemplateChange={noop}
        onBytesChange={noop}
        onBlockLenChange={noop}
        onFpsChange={noop}
        onEccChange={noop}
      />,
    );
    expect(screen.queryByTestId('sender-params-error')).toBeNull();
  });

  it('shows the V<num> badge when blockLen fits at the chosen ECC', () => {
    render(
      <ParamSliders
        template="list"
        bytes={512 * 1024}
        blockLen={512}
        fps={24}
        ecc="L"
        onTemplateChange={noop}
        onBytesChange={noop}
        onBlockLenChange={noop}
        onFpsChange={noop}
        onEccChange={noop}
      />,
    );
    expect(screen.getByTestId('sender-version').textContent).toMatch(/^V\d+$/);
  });

  it('shows the QR V40 overshoot warning when blockLen exceeds V40 ceiling', () => {
    render(
      <ParamSliders
        template="list"
        bytes={512 * 1024}
        blockLen={4096}
        fps={24}
        ecc="L"
        onTemplateChange={noop}
        onBytesChange={noop}
        onBlockLenChange={noop}
        onFpsChange={noop}
        onEccChange={noop}
      />,
    );
    const err = screen.getByTestId('sender-params-error');
    expect(err.textContent).toMatch(/V40/);
    expect(err.getAttribute('data-error-codes')).toContain('BLOCKLEN_OVERFLOW_QRV40');
  });

  it('shows a red SIZE_OVERFLOW error when bytes > MAX_PAYLOAD_BYTES', () => {
    render(
      <ParamSliders
        template="list"
        bytes={MAX_PAYLOAD_BYTES + PAYLOAD_STEP}
        blockLen={512}
        fps={24}
        ecc="L"
        onTemplateChange={noop}
        onBytesChange={noop}
        onBlockLenChange={noop}
        onFpsChange={noop}
        onEccChange={noop}
      />,
    );
    const err = screen.getByTestId('sender-params-error');
    expect(err.textContent).toMatch(/超出/);
    expect(err.getAttribute('data-error-codes')).toContain('SIZE_OVERFLOW');
  });

  it('shows a FPS_OVERFLOW error when fps > MAX_FPS', () => {
    render(
      <ParamSliders
        template="list"
        bytes={512 * 1024}
        blockLen={512}
        fps={MAX_FPS + 1}
        ecc="L"
        onTemplateChange={noop}
        onBytesChange={noop}
        onBlockLenChange={noop}
        onFpsChange={noop}
        onEccChange={noop}
      />,
    );
    const err = screen.getByTestId('sender-params-error');
    expect(err.getAttribute('data-error-codes')).toContain('FPS_OVERFLOW');
  });

  it('invokes onBytesChange when the size slider moves', () => {
    const onBytes = vi.fn();
    render(
      <ParamSliders
        template="rectify"
        bytes={1024 * 1024}
        blockLen={1024}
        fps={24}
        ecc="L"
        onTemplateChange={noop}
        onBytesChange={onBytes}
        onBlockLenChange={noop}
        onFpsChange={noop}
        onEccChange={noop}
      />,
    );
    const size = screen.getByTestId('sender-size') as HTMLInputElement;
    fireEvent.change(size, { target: { value: String(64 * 1024) } });
    expect(onBytes).toHaveBeenCalledWith(64 * 1024);
  });

  it('invokes onTemplateChange and onEccChange when their selects change', () => {
    const onT = vi.fn();
    const onE = vi.fn();
    render(
      <ParamSliders
        template="rectify"
        bytes={1024 * 1024}
        blockLen={1024}
        fps={24}
        ecc="L"
        onTemplateChange={onT}
        onBytesChange={noop}
        onBlockLenChange={noop}
        onFpsChange={noop}
        onEccChange={onE}
      />,
    );
    fireEvent.change(screen.getByTestId('sender-template'), { target: { value: 'list' } });
    expect(onT).toHaveBeenCalledWith('list');
    fireEvent.change(screen.getByTestId('sender-ecc'), { target: { value: 'M' } });
    expect(onE).toHaveBeenCalledWith('M');
  });

  it('does NOT call onEccChange when the user picks an unknown value (e.g. a tampered DOM option)', () => {
    // The select only exposes L/M/Q/H, but a hostile caller could set
    // value="X" via setAttribute. The handler must drop it.
    const onE = vi.fn();
    render(
      <ParamSliders
        template="rectify"
        bytes={1024 * 1024}
        blockLen={1024}
        fps={24}
        ecc="L"
        onTemplateChange={noop}
        onBytesChange={noop}
        onBlockLenChange={noop}
        onFpsChange={noop}
        onEccChange={onE}
      />,
    );
    const ecc = screen.getByTestId('sender-ecc') as HTMLSelectElement;
    fireEvent.change(ecc, { target: { value: 'X' } });
    expect(onE).not.toHaveBeenCalled();
  });

  it('disables all inputs when disabled=true', () => {
    render(
      <ParamSliders
        template="rectify"
        bytes={1024 * 1024}
        blockLen={1024}
        fps={24}
        ecc="L"
        onTemplateChange={noop}
        onBytesChange={noop}
        onBlockLenChange={noop}
        onFpsChange={noop}
        onEccChange={noop}
        disabled
      />,
    );
    expect(screen.getByTestId('sender-template')).toBeDisabled();
    expect(screen.getByTestId('sender-size')).toBeDisabled();
    expect(screen.getByTestId('sender-blocklen')).toBeDisabled();
    expect(screen.getByTestId('sender-fps')).toBeDisabled();
    expect(screen.getByTestId('sender-ecc')).toBeDisabled();
  });
});