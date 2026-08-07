// Wake-lock helper for the sender page: keeps the screen on while a
// transmission is in progress. Preserved pattern from upstream
// github_ref/decimen-optical-transfer/send/main.ts (which acquired a screen
// wake-lock around startStream() and released it on pauseStream / stopStream).
//
// In a browser, this returns a sentinel that talks to navigator.wakeLock.
// In node tests, this returns a no-op handle so QRFrameLoop can be exercised
// without a navigator global.

export interface WakeLockSentinel {
  /** No-op readable marker so callers can `if (handle)` test for availability. */
  readonly type: 'screen';
  release(): Promise<void>;
}

export interface WakeLockAPI {
  request(type: 'screen'): Promise<WakeLockSentinel>;
}

export interface NavigatorWithWakeLock {
  wakeLock?: WakeLockAPI;
}

/**
 * Best-effort wake-lock acquisition. Returns null when the API is unavailable
 * (HTTP, missing permissions, node test environment, etc.). Never throws so
 * the QRFrameLoop start path stays quiet in unsupported environments.
 */
export async function acquireScreenWakeLock(): Promise<WakeLockSentinel | null> {
  const nav = (globalThis as { navigator?: NavigatorWithWakeLock }).navigator;
  if (!nav?.wakeLock) return null;
  try {
    return await nav.wakeLock.request('screen');
  } catch {
    return null;
  }
}

/**
 * No-op handle for environments without navigator.wakeLock (node tests).
 * Mirrors the public surface of a real sentinel so QRFrameLoop sees the same
 * shape regardless of runtime.
 */
export function createNoopWakeLock(): WakeLockSentinel {
  return {
    type: 'screen',
    async release() {
      /* no-op */
    },
  };
}

/**
 * Visibility-driven lifecycle helper. When the page is hidden the wake-lock
 * is dropped (the OS will not honor it anyway); on show it is re-acquired.
 * Returns a cleanup function the React sender page can attach to
 * `useEffect` (Task 34 will replace the inline useEffect hook in
 * SenderPage with the dedicated GenerationControl).
 */
export function attachWakeLockLifecycle(opts: {
  acquire: () => Promise<WakeLockSentinel | null>;
  release: (handle: WakeLockSentinel | null) => Promise<void>;
}): () => void {
  if (typeof document === 'undefined') return () => {};
  const handle = { current: null as WakeLockSentinel | null };
  const onVisibility = () => {
    if (document.visibilityState === 'visible') {
      opts.acquire().then((h) => {
        handle.current = h;
      });
    } else {
      void opts.release(handle.current);
      handle.current = null;
    }
  };
  document.addEventListener('visibilitychange', onVisibility);
  return () => {
    document.removeEventListener('visibilitychange', onVisibility);
    void opts.release(handle.current);
    handle.current = null;
  };
}

/**
 * Canonical acquire helper. Thin wrapper around `acquireScreenWakeLock()`
 * so callers can write `await acquire()` without the long name. Returns
 * `null` when `navigator.wakeLock` is unavailable (HTTP, node tests, etc.).
 */
export async function acquire(): Promise<WakeLockSentinel | null> {
  return acquireScreenWakeLock();
}

/**
 * Canonical release helper. Safe to call with `null`; catches internal
 * errors so callers can fire-and-forget during cleanup / on-page-hidden.
 */
export async function release(handle: WakeLockSentinel | null): Promise<void> {
  if (!handle) return;
  try {
    await handle.release();
  } catch {
    /* fine — sentinel may already be released */
  }
}

/**
 * Visibility-driven release helper for the sender page (Task 34).
 *
 * Behaviour:
 *   - On `visibilitychange` with `document.visibilityState === 'hidden'`,
 *     the current wake-lock sentinel is released. The OS already stops
 *     honoring a screen wake-lock while hidden; releasing explicitly lets
 *     us cleanly start fresh on the next show.
 *   - On `visible`, a fresh acquire is attempted. Useful when the user
 *     returns after switching tabs.
 *
 * Returns a cleanup function the React sender page wires into `useEffect`
 * to detach the listener. The function is also idempotent — calling it
 * twice does not double-release because the internal handle is nulled.
 *
 * If `document` is undefined (node test environment), the helper is a
 * complete no-op: it returns a no-op cleanup without registering a listener.
 */
export interface VisibilityAwareWakeLockOptions {
  /** Override the acquire function (defaults to `acquireScreenWakeLock`). */
  acquire?: () => Promise<WakeLockSentinel | null>;
  /** Override the release function (defaults to `release` in this module). */
  release?: (handle: WakeLockSentinel | null) => Promise<void>;
  /** Fires after a successful acquire with the new handle (possibly null). */
  onAcquire?: (handle: WakeLockSentinel | null) => void;
  /** Fires after a release with the released handle. */
  onRelease?: (handle: WakeLockSentinel | null) => void;
}

export function bindVisibilityRelease(
  opts: VisibilityAwareWakeLockOptions = {},
): () => void {
  if (typeof document === 'undefined') return () => {};
  const acquireFn = opts.acquire ?? acquireScreenWakeLock;
  const releaseFn = opts.release ?? release;
  const state = { current: null as WakeLockSentinel | null };

  const onVisibility = (): void => {
    if (document.visibilityState === 'visible') {
      void acquireFn()
        .then((h) => {
          state.current = h;
          opts.onAcquire?.(h);
        })
        .catch(() => {
          state.current = null;
        });
    } else {
      const current = state.current;
      state.current = null;
      void releaseFn(current).then(() => {
        opts.onRelease?.(current);
      });
    }
  };
  document.addEventListener('visibilitychange', onVisibility);

  return () => {
    document.removeEventListener('visibilitychange', onVisibility);
    const current = state.current;
    state.current = null;
    void releaseFn(current);
  };
}