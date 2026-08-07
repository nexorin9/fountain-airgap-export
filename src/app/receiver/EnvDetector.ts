// 接收端环境检测（Task 35）。
//
// 目的：在用户打开 /receive 页面时，先一次扫描浏览器能力，再决定
//   - 「开始摄像头」按钮是否启用
//   - 「请用 HTTPS 访问」是否展示
//   - 「预录帧 fallback」按钮是否默认主推
//   - 顶部 banner 文案
//
// 与 camera-loop.ts 的 probeEnvironment() 是有意分层：
//   - probeEnvironment() 只回答「secureContext + cameraAvailable」，足够
//     决定 CameraLoop.start() 能不能调 getUserMedia。
//   - checkEnvironment() 还要回答「permissions.query('camera') 当前是什么
//     状态」，并把它翻译成中文友好的 UI 提示。
//
// 保留源仓库 receive/main.ts 的安全上下文检测语义：
//   - secureContext 缺失 → 拒绝摄像头，提示「请用 HTTPS 访问」；
//     预录帧 fallback 仍可走（依赖用户主动 .webm/.mp4）。
//   - secureContext 在但 camera 不可用 / 权限被拒 → 强制走预录帧 fallback。
//   - secureContext 在、camera 在、permissions 不可用 → permissionState
//     标记为 'unknown'，不强制走 fallback，让用户试一次再回退。

export type CameraPermissionState =
  | 'granted'
  | 'denied'
  | 'prompt'
  | 'unsupported'
  | 'unknown';

export type RecommendedAction =
  | 'camera' // 摄像头路径可用
  | 'recorded-frames' // 摄像头不可用或权限被拒，引导预录帧
  | 'needs-https' // 缺安全上下文，必须先切 HTTPS
  | 'unsupported'; // 浏览器连预录帧解码都没法跑（node / jsdom / 老浏览器）

export interface EnvCheckResult {
  /** 浏览器 isSecureContext（true iff HTTPS / localhost / file://-with-flags）。 */
  secureContext: boolean;
  /** navigator.mediaDevices.getUserMedia 是否可用。 */
  cameraAvailable: boolean;
  /** 摄像头权限状态。'unsupported' 表示浏览器无 permissions.query；'unknown' 表示查询失败。 */
  permissionState: CameraPermissionState;
  /** 综合判断后的 UI 推荐动作。 */
  recommendedAction: RecommendedAction;
  /** 中文友好提示（评审员/信息科可直接念出来的句子）。 */
  promptMessage: string;
  /** 「开始摄像头」按钮是否禁用。 */
  cameraButtonDisabled: boolean;
  /** 「开始摄像头」按钮禁用原因（中文简短）；为空表示按钮可用。 */
  cameraButtonDisabledReason: string;
  /** 预录帧选择器 accept 值（含 .webm/.mp4）。 */
  preRecordedFramesAccept: string;
  /** 是否建议默认高亮预录帧按钮（缺 HTTPS / 摄像头被拒 / 老浏览器）。 */
  preferRecordedFrames: boolean;
}

/** 全局可注入的 navigator/window 探测钩子（用于测试 / jsdom）。 */
export interface EnvProbeMediaDevices {
  getUserMedia?: (...args: unknown[]) => unknown;
}

export interface EnvProbePermissions {
  query?: (desc: { name: string }) => Promise<{ state: CameraPermissionState } | { state: string }>;
}

export interface EnvProbeNavigator {
  mediaDevices?: EnvProbeMediaDevices | null;
  permissions?: EnvProbePermissions | null;
}

export interface EnvProbeInput {
  windowLike?: Pick<Window, 'isSecureContext'> | null;
  navigatorLike?: EnvProbeNavigator | null;
}

/**
 * 同步基础探测：仅看 isSecureContext + navigator.mediaDevices，
 * 不发起任何异步调用。供 ReceiverPage 首次渲染时立即画出 banner 用。
 */
export function buildInitialProbe(input: EnvProbeInput = {}): Pick<
  EnvCheckResult,
  'secureContext' | 'cameraAvailable'
> {
  const win = input.windowLike ?? (typeof window !== 'undefined' ? window : null);
  const nav =
    input.navigatorLike ?? (typeof navigator !== 'undefined' ? (navigator as unknown as EnvProbeNavigator) : null);

  const secureContext =
    !!win && typeof win.isSecureContext === 'boolean' ? win.isSecureContext : false;

  const cameraAvailable =
    !!nav &&
    !!nav.mediaDevices &&
    typeof nav.mediaDevices.getUserMedia === 'function';

  return { secureContext, cameraAvailable };
}

/**
 * 默认推荐动作（同步，仅看 secureContext + cameraAvailable）。
 * 不读 permissions.query —— 异步版本才会更新 permissionState。
 */
export function recommendFromBase(
  base: Pick<EnvCheckResult, 'secureContext' | 'cameraAvailable'>,
): Pick<
  EnvCheckResult,
  'recommendedAction' | 'cameraButtonDisabled' | 'cameraButtonDisabledReason' | 'promptMessage' | 'preferRecordedFrames'
> {
  if (!base.secureContext && !base.cameraAvailable) {
    return {
      recommendedAction: 'unsupported',
      cameraButtonDisabled: true,
      cameraButtonDisabledReason: '当前环境无安全上下文且无摄像头 API',
      promptMessage:
        '当前为非浏览器或非 HTTPS 环境，无法使用摄像头与预录帧解码。请在 Chrome HTTPS 下打开 /receive。',
      preferRecordedFrames: false,
    };
  }
  if (!base.secureContext) {
    return {
      recommendedAction: 'needs-https',
      cameraButtonDisabled: true,
      cameraButtonDisabledReason: '缺少安全上下文（HTTPS / localhost）',
      promptMessage:
        '请用 HTTPS 访问本页面后再使用摄像头；当前可先「导入预录帧」做脱敏演练。',
      preferRecordedFrames: true,
    };
  }
  if (!base.cameraAvailable) {
    return {
      recommendedAction: 'recorded-frames',
      cameraButtonDisabled: true,
      cameraButtonDisabledReason: '浏览器未提供 mediaDevices.getUserMedia',
      promptMessage:
        '当前浏览器未提供摄像头 API，请改用「导入预录帧」(.webm / .mp4 / .bin) 完成 peel。',
      preferRecordedFrames: true,
    };
  }
  return {
    recommendedAction: 'camera',
    cameraButtonDisabled: false,
    cameraButtonDisabledReason: '',
    promptMessage:
      '环境检测通过，可启动摄像头实时采集；如需改走预录帧，请直接选 .webm / .mp4 / .bin。',
    preferRecordedFrames: false,
  };
}

/**
 * 异步查询摄像头权限状态。permissions.query 在某些浏览器（Firefox）不支持 'camera'
 * 这种敏感权限，会抛 TypeError；此时退化为 'unsupported'，不让 UI 报红。
 *
 * 接受 AbortSignal / timeoutMs 来兜底：Permissions.query 在某些环境下会挂着不返回。
 */
export async function queryCameraPermission(
  input: EnvProbeInput = {},
  opts: { timeoutMs?: number } = {},
): Promise<CameraPermissionState> {
  const nav =
    input.navigatorLike ?? (typeof navigator !== 'undefined' ? (navigator as unknown as EnvProbeNavigator) : null);

  if (!nav || !nav.permissions || typeof nav.permissions.query !== 'function') {
    return 'unsupported';
  }

  const timeoutMs = opts.timeoutMs ?? 1500;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<CameraPermissionState>((resolve) => {
    timer = setTimeout(() => resolve('unknown'), timeoutMs);
  });

  try {
    const result = await Promise.race([
      nav.permissions.query({ name: 'camera' }).then((r) => r.state),
      timeoutPromise,
    ]);
    return normalizePermissionState(result);
  } catch {
    return 'unsupported';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function normalizePermissionState(s: unknown): CameraPermissionState {
  if (s === 'granted' || s === 'denied' || s === 'prompt') return s;
  return 'unknown';
}

/**
 * 完整异步环境检测：同步拿 secureContext + cameraAvailable → 异步拿 permissionState
 * → 综合出 recommendedAction / promptMessage / button 状态。
 *
 * 这是 ReceiverPage 默认调用的入口。函数本身永远不会抛；任何一步失败都会降级为
 * 'unknown' / 'recorded-frames' / 'unsupported' 等安全状态。
 */
export async function checkEnvironment(
  input: EnvProbeInput = {},
  opts: { timeoutMs?: number } = {},
): Promise<EnvCheckResult> {
  const base = buildInitialProbe(input);
  const rec = recommendFromBase(base);

  // permission 查询只在 secureContext + cameraAvailable 都成立时才有意义。
  let permissionState: CameraPermissionState = 'unknown';
  if (rec.recommendedAction === 'camera') {
    permissionState = await queryCameraPermission(input, opts);
  } else if (rec.recommendedAction === 'recorded-frames') {
    // 权限状态无意义，但显式置为 unsupported 让 UI 不要亮「摄像头就绪」徽章。
    permissionState = 'unsupported';
  } else if (rec.recommendedAction === 'needs-https') {
    permissionState = 'unsupported';
  } else {
    permissionState = 'unsupported';
  }

  // 权限被拒时，把 recommendedAction 从 camera 调整为 recorded-frames，并禁用按钮。
  if (
    rec.recommendedAction === 'camera' &&
    (permissionState === 'denied' || permissionState === 'unsupported')
  ) {
    return finalize({
      ...base,
      ...rec,
      permissionState,
      recommendedAction: 'recorded-frames',
      cameraButtonDisabled: true,
      cameraButtonDisabledReason:
        permissionState === 'denied'
          ? '摄像头权限已被浏览器拒绝'
          : '浏览器不支持摄像头权限查询，请改用预录帧',
      promptMessage:
        permissionState === 'denied'
          ? '摄像头权限已被拒绝。请点击地址栏摄像头图标重新授权，或改用「导入预录帧」。'
          : '无法确认摄像头权限状态，请改用「导入预录帧」(.webm / .mp4 / .bin)。',
      preferRecordedFrames: true,
    });
  }

  // 权限是 prompt（用户还没决定）：保持 camera 推荐，但 banner 提示「浏览器会请求权限」。
  if (rec.recommendedAction === 'camera' && permissionState === 'prompt') {
    return finalize({
      ...base,
      ...rec,
      permissionState,
      promptMessage:
        '环境检测通过；点击「开始摄像头」后浏览器会弹权限请求，未授权时可改用「导入预录帧」。',
      preferRecordedFrames: false,
    });
  }

  // prompt 但浏览器是 unknown（query 不支持）：保持 camera 推荐。
  if (rec.recommendedAction === 'camera' && permissionState === 'unknown') {
    return finalize({
      ...base,
      ...rec,
      permissionState,
      promptMessage:
        '环境检测通过；点击「开始摄像头」会触发权限请求；若被拒请改用「导入预录帧」。',
      preferRecordedFrames: false,
    });
  }

  return finalize({ ...base, ...rec, permissionState });
}

function finalize(partial: Omit<EnvCheckResult, 'preRecordedFramesAccept'>): EnvCheckResult {
  return {
    ...partial,
    preRecordedFramesAccept: '.webm,.mp4,.bin,video/webm,video/mp4,application/octet-stream',
  };
}

/**
 * 同步便捷版本：跳过权限查询，直接返回「只看 secureContext + cameraAvailable」
 * 的 EnvCheckResult。供 ReceiverPage 在 useState/useMemo 的初始同步路径里用，
 * 然后再异步发出 checkEnvironment() 升级到含 permissionState 的版本。
 */
export function checkEnvironmentSync(input: EnvProbeInput = {}): EnvCheckResult {
  const base = buildInitialProbe(input);
  const rec = recommendFromBase(base);
  return finalize({
    ...base,
    ...rec,
    permissionState: rec.recommendedAction === 'camera' ? 'unknown' : 'unsupported',
  });
}