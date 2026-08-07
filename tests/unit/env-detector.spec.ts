// Tests for EnvDetector (Task 35):
//   - 3 environment states (HTTPS+granted / no-HTTPS / permission-denied)
//   - Plus all corner states we can hit via dependency injection:
//       * camera unavailable + secure  → recorded-frames
//       * camera unavailable + insecure → unsupported
//       * prompt permission → camera still recommended
//       * unknown permission (query times out / fails) → camera recommended, banner explains
//       * unsupported (no navigator.permissions at all) → recorded-frames once camera was the
//         recommendation pre-query; this matters for Safari 16-.
//   - All entry points are pure (no DOM / network); the receiver page wires
//     them through useMemo + useEffect.
//
// We run under the **unit** project (node environment), but we still mount
// jsdom-style Window/Navigator via `EnvProbeInput` so we don't need a real
// DOM.

import { describe, it, expect, vi, afterEach } from 'vitest';

import {
  buildInitialProbe,
  recommendFromBase,
  queryCameraPermission,
  checkEnvironment,
  checkEnvironmentSync,
  type EnvProbeInput,
} from '../../src/app/receiver/EnvDetector.js';

afterEach(() => {
  vi.restoreAllMocks();
  // Reset any global stubs we may have set in a prior test.
  delete (globalThis as { window?: unknown }).window;
  delete (globalThis as { navigator?: unknown }).navigator;
});

function mkInput(opts: {
  secure?: boolean;
  hasMediaDevices?: boolean;
  permissionState?: 'granted' | 'denied' | 'prompt' | string;
  permissionsThrows?: boolean;
  permissionsQueryDelayMs?: number;
  hasPermissionsQuery?: boolean;
}): EnvProbeInput {
  const win =
    opts.secure === undefined
      ? null
      : ({ isSecureContext: opts.secure } as Pick<Window, 'isSecureContext'>);
  const permissions = (() => {
    if (opts.hasPermissionsQuery === false) return null;
    return {
      query: (_desc: { name: string }) =>
        new Promise<{ state: string }>((resolve, reject) => {
          if (opts.permissionsThrows) {
            queueMicrotask(() => reject(new Error('permissions denied')));
            return;
          }
          const delay = opts.permissionsQueryDelayMs ?? 0;
          setTimeout(() => resolve({ state: opts.permissionState ?? 'prompt' }), delay);
        }),
    };
  })();
  const navigatorLike: NonNullable<EnvProbeInput['navigatorLike']> = {
    mediaDevices: opts.hasMediaDevices
      ? { getUserMedia: () => new MediaStream() }
      : null,
    permissions,
  };
  return { windowLike: win, navigatorLike };
}

describe('EnvDetector · buildInitialProbe', () => {
  it('reports secureContext=true when window.isSecureContext=true', () => {
    const out = buildInitialProbe(mkInput({ secure: true, hasMediaDevices: true }));
    expect(out).toEqual({ secureContext: true, cameraAvailable: true });
  });

  it('reports secureContext=false when window.isSecureContext=false', () => {
    const out = buildInitialProbe(mkInput({ secure: false, hasMediaDevices: true }));
    expect(out).toEqual({ secureContext: false, cameraAvailable: true });
  });

  it('reports cameraAvailable=false when mediaDevices missing', () => {
    const out = buildInitialProbe(mkInput({ secure: true, hasMediaDevices: false }));
    expect(out).toEqual({ secureContext: true, cameraAvailable: false });
  });

  it('returns both false when no window / navigator injected and node has none', () => {
    // globalThis.window / navigator are deleted in afterEach, so this is the "pure node" branch.
    const out = buildInitialProbe({ windowLike: null, navigatorLike: null });
    expect(out).toEqual({ secureContext: false, cameraAvailable: false });
  });
});

describe('EnvDetector · recommendFromBase', () => {
  it('secure + camera → camera', () => {
    const r = recommendFromBase({ secureContext: true, cameraAvailable: true });
    expect(r.recommendedAction).toBe('camera');
    expect(r.cameraButtonDisabled).toBe(false);
    expect(r.preferRecordedFrames).toBe(false);
  });

  it('insecure → needs-https, prefer recorded frames', () => {
    const r = recommendFromBase({ secureContext: false, cameraAvailable: true });
    expect(r.recommendedAction).toBe('needs-https');
    expect(r.cameraButtonDisabled).toBe(true);
    expect(r.preferRecordedFrames).toBe(true);
    expect(r.promptMessage).toMatch(/HTTPS/);
    expect(r.cameraButtonDisabledReason).toMatch(/HTTPS|安全上下文/);
  });

  it('secure + no camera → recorded-frames', () => {
    const r = recommendFromBase({ secureContext: true, cameraAvailable: false });
    expect(r.recommendedAction).toBe('recorded-frames');
    expect(r.cameraButtonDisabled).toBe(true);
    expect(r.preferRecordedFrames).toBe(true);
    expect(r.promptMessage).toMatch(/摄像头|预录帧/);
  });

  it('insecure + no camera → unsupported', () => {
    const r = recommendFromBase({ secureContext: false, cameraAvailable: false });
    expect(r.recommendedAction).toBe('unsupported');
    expect(r.cameraButtonDisabled).toBe(true);
    expect(r.preferRecordedFrames).toBe(false);
    expect(r.promptMessage).toMatch(/Chrome|HTTPS|预录帧/);
  });
});

describe('EnvDetector · queryCameraPermission', () => {
  it('returns the state when permissions.query resolves to granted', async () => {
    const out = await queryCameraPermission(mkInput({ permissionState: 'granted' }));
    expect(out).toBe('granted');
  });

  it('returns denied when permissions.query resolves to denied', async () => {
    const out = await queryCameraPermission(mkInput({ permissionState: 'denied' }));
    expect(out).toBe('denied');
  });

  it('returns prompt when permissions.query resolves to prompt', async () => {
    const out = await queryCameraPermission(mkInput({ permissionState: 'prompt' }));
    expect(out).toBe('prompt');
  });

  it('returns unsupported when navigator.permissions is missing', async () => {
    const out = await queryCameraPermission(mkInput({ hasPermissionsQuery: false }));
    expect(out).toBe('unsupported');
  });

  it('returns unsupported when permissions.query throws', async () => {
    const out = await queryCameraPermission(mkInput({ permissionsThrows: true }));
    expect(out).toBe('unsupported');
  });

  it('returns unknown when permissions.query takes longer than timeoutMs', async () => {
    const out = await queryCameraPermission(
      mkInput({ permissionState: 'granted', permissionsQueryDelayMs: 200 }),
      { timeoutMs: 30 },
    );
    expect(out).toBe('unknown');
  });

  it('returns unknown when permissions.query resolves to an unrecognized string', async () => {
    const out = await queryCameraPermission(mkInput({ permissionState: 'whatever' }));
    expect(out).toBe('unknown');
  });
});

describe('EnvDetector · checkEnvironment · 3 documented states', () => {
  it('State A: HTTPS + camera + granted → camera path, button enabled', async () => {
    const out = await checkEnvironment(mkInput({ secure: true, hasMediaDevices: true, permissionState: 'granted' }));
    expect(out.secureContext).toBe(true);
    expect(out.cameraAvailable).toBe(true);
    expect(out.permissionState).toBe('granted');
    expect(out.recommendedAction).toBe('camera');
    expect(out.cameraButtonDisabled).toBe(false);
    expect(out.cameraButtonDisabledReason).toBe('');
    expect(out.preferRecordedFrames).toBe(false);
    expect(out.preRecordedFramesAccept).toMatch(/\.webm|\.mp4|\.bin/);
    // Even when granted, preRecordedFramesAccept must include .webm / .mp4 for fallback.
    expect(out.preRecordedFramesAccept).toMatch(/\.webm/);
    expect(out.preRecordedFramesAccept).toMatch(/\.mp4/);
  });

  it('State B: no HTTPS (secureContext=false) → needs-https, button disabled, recorded-frames preferred', async () => {
    const out = await checkEnvironment(mkInput({ secure: false, hasMediaDevices: true, permissionState: 'granted' }));
    expect(out.secureContext).toBe(false);
    expect(out.cameraAvailable).toBe(true);
    expect(out.recommendedAction).toBe('needs-https');
    expect(out.cameraButtonDisabled).toBe(true);
    expect(out.cameraButtonDisabledReason).toMatch(/HTTPS|安全上下文/);
    expect(out.preferRecordedFrames).toBe(true);
    expect(out.promptMessage).toMatch(/HTTPS/);
    expect(out.permissionState).toBe('unsupported');
  });

  it('State C: HTTPS + camera + permission denied → recorded-frames, button disabled', async () => {
    const out = await checkEnvironment(mkInput({ secure: true, hasMediaDevices: true, permissionState: 'denied' }));
    expect(out.secureContext).toBe(true);
    expect(out.cameraAvailable).toBe(true);
    expect(out.permissionState).toBe('denied');
    expect(out.recommendedAction).toBe('recorded-frames');
    expect(out.cameraButtonDisabled).toBe(true);
    expect(out.cameraButtonDisabledReason).toMatch(/权限|拒绝/);
    expect(out.preferRecordedFrames).toBe(true);
    expect(out.promptMessage).toMatch(/拒绝|预录帧/);
  });
});

describe('EnvDetector · checkEnvironment · corner states', () => {
  it('secure + no mediaDevices → recorded-frames, banner mentions fallback', async () => {
    const out = await checkEnvironment(mkInput({ secure: true, hasMediaDevices: false }));
    expect(out.recommendedAction).toBe('recorded-frames');
    expect(out.cameraButtonDisabled).toBe(true);
    expect(out.preferRecordedFrames).toBe(true);
    expect(out.permissionState).toBe('unsupported');
  });

  it('insecure + no mediaDevices → unsupported, no fallback path', async () => {
    const out = await checkEnvironment(mkInput({ secure: false, hasMediaDevices: false }));
    expect(out.recommendedAction).toBe('unsupported');
    expect(out.cameraButtonDisabled).toBe(true);
    expect(out.preferRecordedFrames).toBe(false);
    expect(out.permissionState).toBe('unsupported');
  });

  it('prompt permission → camera recommended, banner explains the prompt', async () => {
    const out = await checkEnvironment(mkInput({ secure: true, hasMediaDevices: true, permissionState: 'prompt' }));
    expect(out.recommendedAction).toBe('camera');
    expect(out.permissionState).toBe('prompt');
    expect(out.cameraButtonDisabled).toBe(false);
    expect(out.promptMessage).toMatch(/权限|请求|预录帧/);
  });

  it('unknown permission (query timeout) → camera recommended, banner mentions fallback', async () => {
    const out = await checkEnvironment(
      mkInput({
        secure: true,
        hasMediaDevices: true,
        permissionState: 'granted',
        permissionsQueryDelayMs: 200,
      }),
      { timeoutMs: 30 },
    );
    expect(out.recommendedAction).toBe('camera');
    expect(out.permissionState).toBe('unknown');
    expect(out.cameraButtonDisabled).toBe(false);
    expect(out.promptMessage).toMatch(/权限|预录帧/);
  });

  it('no navigator.permissions at all (Safari 16-) → recorded-frames', async () => {
    const out = await checkEnvironment(
      mkInput({ secure: true, hasMediaDevices: true, hasPermissionsQuery: false }),
    );
    // No way to confirm the user even CAN grant permission → fall back to recorded-frames.
    expect(out.recommendedAction).toBe('recorded-frames');
    expect(out.permissionState).toBe('unsupported');
    expect(out.cameraButtonDisabled).toBe(true);
    expect(out.cameraButtonDisabledReason).toMatch(/不支持|预录帧/);
    expect(out.preferRecordedFrames).toBe(true);
  });

  it('permissions.query throws → unsupported → recorded-frames fallback', async () => {
    const out = await checkEnvironment(
      mkInput({
        secure: true,
        hasMediaDevices: true,
        permissionsThrows: true,
      }),
    );
    expect(out.recommendedAction).toBe('recorded-frames');
    expect(out.permissionState).toBe('unsupported');
    expect(out.cameraButtonDisabled).toBe(true);
    expect(out.preferRecordedFrames).toBe(true);
  });
});

describe('EnvDetector · checkEnvironmentSync', () => {
  it('returns camera path synchronously for HTTPS + camera (permissionState=unknown)', () => {
    const out = checkEnvironmentSync(mkInput({ secure: true, hasMediaDevices: true }));
    expect(out.recommendedAction).toBe('camera');
    expect(out.cameraButtonDisabled).toBe(false);
    expect(out.permissionState).toBe('unknown');
  });

  it('returns needs-https synchronously when secureContext=false', () => {
    const out = checkEnvironmentSync(mkInput({ secure: false, hasMediaDevices: true }));
    expect(out.recommendedAction).toBe('needs-https');
    expect(out.cameraButtonDisabled).toBe(true);
    expect(out.permissionState).toBe('unsupported');
  });

  it('returns recorded-frames synchronously when camera is missing', () => {
    const out = checkEnvironmentSync(mkInput({ secure: true, hasMediaDevices: false }));
    expect(out.recommendedAction).toBe('recorded-frames');
    expect(out.permissionState).toBe('unsupported');
  });

  it('returns unsupported synchronously when both secureContext and camera are missing', () => {
    const out = checkEnvironmentSync(mkInput({ secure: false, hasMediaDevices: false }));
    expect(out.recommendedAction).toBe('unsupported');
    expect(out.preferRecordedFrames).toBe(false);
  });

  it('always sets preRecordedFramesAccept to include .webm + .mp4', () => {
    const inputs = [
      mkInput({ secure: true, hasMediaDevices: true }),
      mkInput({ secure: true, hasMediaDevices: false }),
      mkInput({ secure: false, hasMediaDevices: true }),
      mkInput({ secure: false, hasMediaDevices: false }),
    ];
    for (const i of inputs) {
      const out = checkEnvironmentSync(i);
      expect(out.preRecordedFramesAccept).toContain('.webm');
      expect(out.preRecordedFramesAccept).toContain('.mp4');
      expect(out.preRecordedFramesAccept).toContain('.bin');
    }
  });
});

describe('EnvDetector · robustness', () => {
  it('checkEnvironment never throws on weird inputs (null permissions, missing mediaDevices)', async () => {
    const out = await checkEnvironment({
      windowLike: { isSecureContext: true },
      navigatorLike: {
        mediaDevices: null,
        permissions: null,
      },
    });
    expect(out.recommendedAction).toBe('recorded-frames');
    expect(out.permissionState).toBe('unsupported');
  });

  it('checkEnvironment never throws when window/navigator are both null', async () => {
    const out = await checkEnvironment({ windowLike: null, navigatorLike: null });
    expect(out.recommendedAction).toBe('unsupported');
    expect(out.permissionState).toBe('unsupported');
  });

  it('checkEnvironmentSync returns a value even when window/navigator are both null', () => {
    const out = checkEnvironmentSync({ windowLike: null, navigatorLike: null });
    expect(out.recommendedAction).toBe('unsupported');
    expect(out.preRecordedFramesAccept).toBeTruthy();
  });
});