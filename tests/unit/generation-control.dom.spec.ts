// jsdom-only tests for the visibility-driven wake-lock release helper
// (Task 34 · src/sender/wake-lock.ts → bindVisibilityRelease). Routed to
// the jsdom project so the `document.visibilitychange` listener path can
// be exercised end-to-end.
//
// Pure tests for Generation / bumpGenerationForLoop / QRFrameLoop.setGeneration
// live in tests/unit/generation-control.spec.ts (unit / node project).
//
// Coverage matrix (jsdom):
//   - listener attached on construction
//   - listener detached on cleanup
//   - on visible → re-acquire and store handle, fire onAcquire
//   - on hidden  → release current handle, fire onRelease
//   - cleanup releases an active handle without requiring a hidden transition
//   - cleanup is idempotent (safe to call twice)

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  bindVisibilityRelease,
  createNoopWakeLock,
  type WakeLockSentinel,
} from '../../src/sender/wake-lock.js';

describe('bindVisibilityRelease (jsdom)', () => {
  let originalDescriptor: PropertyDescriptor | undefined;
  let originalAddEventListener: typeof document.addEventListener | undefined;
  let originalRemoveEventListener: typeof document.removeEventListener | undefined;
  let addCalls: Array<{ type: string; listener: EventListener }>;
  let removeCalls: Array<{ type: string; listener: EventListener }>;

  beforeEach(() => {
    addCalls = [];
    removeCalls = [];
    originalDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    originalAddEventListener = document.addEventListener;
    originalRemoveEventListener = document.removeEventListener;

    // Spy on addEventListener / removeEventListener so we can prove the
    // listener is attached on construction and detached on cleanup. We do
    // not replace the underlying implementation (jsdom's other listeners
    // still need to function in concurrent suites).
    document.addEventListener = vi.fn(
      ((type: string, listener: EventListener) => {
        addCalls.push({ type, listener });
        originalAddEventListener!.call(document, type, listener);
      }) as typeof document.addEventListener,
    );
    document.removeEventListener = vi.fn(
      ((type: string, listener: EventListener) => {
        removeCalls.push({ type, listener });
        originalRemoveEventListener!.call(document, type, listener);
      }) as typeof document.removeEventListener,
    );
  });

  afterEach(() => {
    if (originalAddEventListener) {
      document.addEventListener = originalAddEventListener;
    }
    if (originalRemoveEventListener) {
      document.removeEventListener = originalRemoveEventListener;
    }
    if (originalDescriptor) {
      Object.defineProperty(document, 'visibilityState', originalDescriptor);
    }
    vi.restoreAllMocks();
  });

  function setVisibilityState(value: 'visible' | 'hidden'): void {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => value,
    });
  }

  function fireVisibilityChange(): void {
    document.dispatchEvent(new Event('visibilitychange'));
  }

  it('attaches a visibilitychange listener on construction', () => {
    const release = vi.fn(async () => undefined);
    const acquire = vi.fn(async () => createNoopWakeLock());
    const cleanup = bindVisibilityRelease({ acquire, release });
    try {
      const calls = addCalls.filter((c) => c.type === 'visibilitychange');
      expect(calls.length).toBe(1);
    } finally {
      cleanup();
    }
  });

  it('detaches the listener on cleanup', () => {
    const acquire = vi.fn(async () => createNoopWakeLock());
    const release = vi.fn(async (_h: WakeLockSentinel | null) => undefined);
    const cleanup = bindVisibilityRelease({ acquire, release });

    const addCallsBefore = addCalls.filter((c) => c.type === 'visibilitychange').length;
    expect(addCallsBefore).toBe(1);

    cleanup();
    const removeCallsForType = removeCalls.filter((c) => c.type === 'visibilitychange');
    expect(removeCallsForType.length).toBeGreaterThanOrEqual(1);
  });

  it('cleanup releases an active handle and invokes release with the sentinel', async () => {
    const sentinel = createNoopWakeLock();
    const acquire = vi.fn(async () => sentinel);
    const release = vi.fn(async (_h: WakeLockSentinel | null) => undefined);
    const cleanup = bindVisibilityRelease({ acquire, release });

    // Become visible — acquire fills the state slot.
    setVisibilityState('visible');
    fireVisibilityChange();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(acquire).toHaveBeenCalledTimes(1);

    // Cleanup while the sentinel is still active (no hidden transition in between).
    cleanup();
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(sentinel);
  });

  it('on hidden, releases current handle via releaseFn', async () => {
    const sentinel = createNoopWakeLock();
    const acquire = vi.fn(async () => sentinel);
    const release = vi.fn(async (_h: WakeLockSentinel | null) => undefined);
    const onRelease = vi.fn();
    const onAcquire = vi.fn();
    const cleanup = bindVisibilityRelease({ acquire, release, onAcquire, onRelease });

    // First become visible (acquire handle), then hidden (release).
    setVisibilityState('visible');
    fireVisibilityChange();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(onAcquire).toHaveBeenCalledWith(sentinel);
    expect(acquire).toHaveBeenCalledTimes(1);

    const releaseCallsBefore = release.mock.calls.length;
    setVisibilityState('hidden');
    fireVisibilityChange();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(release.mock.calls.length).toBe(releaseCallsBefore + 1);
    expect(release).toHaveBeenLastCalledWith(sentinel);
    expect(onRelease).toHaveBeenCalledWith(sentinel);

    cleanup();
  });

  it('on visible, re-acquires and stores new handle', async () => {
    const firstSentinel = createNoopWakeLock();
    const secondSentinel = createNoopWakeLock();
    // Independent counter so the rotation is stable regardless of how vitest
    // updates mock.calls mid-spy-execution.
    let acquireIdx = 0;
    const acquire = vi.fn(async () => {
      const idx = acquireIdx++;
      return idx === 0 ? firstSentinel : secondSentinel;
    });
    const release = vi.fn(async (_h: WakeLockSentinel | null) => undefined);
    const onAcquire = vi.fn();
    const cleanup = bindVisibilityRelease({ acquire, release, onAcquire });

    setVisibilityState('visible');
    fireVisibilityChange();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(onAcquire).toHaveBeenLastCalledWith(firstSentinel);

    setVisibilityState('hidden');
    fireVisibilityChange();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    setVisibilityState('visible');
    fireVisibilityChange();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(onAcquire).toHaveBeenLastCalledWith(secondSentinel);

    cleanup();
  });

  it('cleanup returns a callable that does not throw when invoked twice', () => {
    const acquire = vi.fn(async () => null);
    const release = vi.fn(async () => undefined);
    const cleanup = bindVisibilityRelease({ acquire, release });
    expect(typeof cleanup).toBe('function');
    // Idempotent cleanup.
    cleanup();
    cleanup();
  });
});
