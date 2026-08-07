// Tests for the ProgressPanel React component (Task 37).
//
// Runs in the jsdom project (see vitest.workspace.ts). The panel is a pure
// presentation component — it does not subscribe to anything itself. Each
// test pushes a snapshot built directly from SessionLedger.getDetailedStats
// + CameraLoop.stats + buildManifest and asserts the rendered text and
// badge state.

import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

import {
  ProgressPanel,
  formatPct,
  formatPayloadBytes,
  stateBadgeStyleFor,
} from '../../src/app/receiver/ProgressPanel.js';
import { SessionLedger, type DetailedSessionStats } from '../../src/core/session.js';
import { buildManifest, type EvidenceManifest } from '../../src/evidence/manifest.js';
import { fnv1a } from '../../src/core/protocol.js';
import type { ProgressStats } from '../../src/receiver/camera-loop.js';

afterEach(() => cleanup());

const EMPTY_DETAILED: DetailedSessionStats = {
  collected: 0,
  deduped: 0,
  reordered: 0,
  peelSteps: 0,
  lastSeq: -1,
  dupBySeq: new Map(),
  reorderedFrames: new Map(),
  arrivalOrder: [],
  tamperDetected: 0,
  tamperedFrameSeqs: [],
};

function makeManifest(): EvidenceManifest {
  const payload = new Uint8Array(2048);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 7 + 11) & 0xff;
  return buildManifest(payload, {
    sourceSystem: '院内脱敏样例 v1.0',
    sourceVersion: '1.0',
    capturedAt: '2026-08-07T08:00:00.000Z',
    templateType: 'selfCheck',
  });
}

function makeLoopStats(collected: number, expected: number): ProgressStats {
  return {
    collected,
    deduped: 0,
    expected,
    k: 4,
    blockLen: 512,
    payloadKBytes: 2,
  };
}

describe('ProgressPanel · helpers', () => {
  it('formatPct 0..100 with NaN protection', () => {
    expect(formatPct(0, 0)).toBe(0);
    expect(formatPct(0, 100)).toBe(0);
    expect(formatPct(50, 100)).toBe(50);
    expect(formatPct(100, 100)).toBe(100);
    expect(formatPct(150, 100)).toBe(100); // clamps
    expect(formatPct(-10, 100)).toBe(0); // clamps
  });

  it('formatPayloadBytes renders B / KB / MB', () => {
    expect(formatPayloadBytes(512)).toMatch(/B$/);
    expect(formatPayloadBytes(2048)).toMatch(/KB$/);
    expect(formatPayloadBytes(2 * 1024 * 1024)).toMatch(/MB$/);
  });

  it('stateBadgeStyleFor maps each state to a label', () => {
    expect(stateBadgeStyleFor('draft').label).toMatch(/draft/);
    expect(stateBadgeStyleFor('ready').label).toMatch(/ready/);
    expect(stateBadgeStyleFor('receiving').label).toMatch(/receiving/);
    expect(stateBadgeStyleFor('verified').label).toMatch(/verified/);
    expect(stateBadgeStyleFor('signed').label).toMatch(/signed/);
    expect(stateBadgeStyleFor('rejected').label).toMatch(/rejected/);
  });
});

describe('ProgressPanel · initial empty state', () => {
  it('renders 0/0 progress when no loop / stats / manifest supplied', () => {
    render(<ProgressPanel loop={null} stats={null} manifest={null} verified={false} state="draft" />);
    expect(screen.getByTestId('progress-panel')).toBeInTheDocument();
    const fraction = screen.getByTestId('progress-fraction');
    expect(fraction.textContent).toMatch(/collected=0/);
    expect(fraction.textContent).toMatch(/expected=0/);
    expect(fraction.textContent).toMatch(/0%/);
    // 徽章默认 draft
    expect(screen.getByTestId('progress-state').textContent).toMatch(/draft/);
    // 没有 verified 标记
    expect(screen.queryByTestId('progress-verified-flag')).toBeNull();
    // 没有错误条
    expect(screen.queryByTestId('progress-error')).toBeNull();
  });

  it('bar width is 0% when expected=0', () => {
    render(<ProgressPanel loop={null} stats={null} manifest={null} verified={false} state="draft" />);
    const inner = screen.getByTestId('progress-bar-inner') as HTMLElement;
    expect(inner.style.width).toBe('0%');
  });
});

describe('ProgressPanel · collected / expected bar', () => {
  it('renders collected=12 expected=24 with bar=50%', () => {
    const loop = makeLoopStats(12, 24);
    render(<ProgressPanel loop={loop} stats={null} manifest={null} verified={false} state="receiving" />);
    const fraction = screen.getByTestId('progress-fraction');
    expect(fraction.textContent).toMatch(/collected=12/);
    expect(fraction.textContent).toMatch(/expected=24/);
    expect(fraction.textContent).toMatch(/K=4/);
    expect(fraction.textContent).toMatch(/blockLen=512/);
    expect(fraction.textContent).toMatch(/50%/);
    const inner = screen.getByTestId('progress-bar-inner') as HTMLElement;
    expect(inner.style.width).toBe('50%');
  });

  it('renders collected=200 expected=200 with bar=100%', () => {
    const loop = makeLoopStats(200, 200);
    render(<ProgressPanel loop={loop} stats={null} manifest={null} verified={false} state="receiving" />);
    const inner = screen.getByTestId('progress-bar-inner') as HTMLElement;
    expect(inner.style.width).toBe('100%');
  });
});

describe('ProgressPanel · frame-level counters', () => {
  it('shows collected / deduped / reordered / tamperDetected / peelSteps / lastSeq', () => {
    const detailed: DetailedSessionStats = {
      collected: 42,
      deduped: 5,
      reordered: 3,
      peelSteps: 12,
      lastSeq: 99,
      dupBySeq: new Map([[3, 2], [7, 3]]),
      reorderedFrames: new Map([[2, 4]]),
      arrivalOrder: [],
      tamperDetected: 1,
      tamperedFrameSeqs: [13],
    };
    render(<ProgressPanel loop={null} stats={detailed} manifest={null} verified={false} state="receiving" />);
    const text = screen.getByTestId('progress-counters').textContent;
    expect(text).toMatch(/collected=42/);
    expect(text).toMatch(/deduped=5/);
    expect(text).toMatch(/reordered=3/);
    expect(text).toMatch(/tamperDetected=1/);
    expect(text).toMatch(/peelSteps=12/);
    expect(text).toMatch(/lastSeq=99/);
  });

  it('switches to verified state when verified=true (post-peel)', () => {
    const detailed: DetailedSessionStats = { ...EMPTY_DETAILED, collected: 16, peelSteps: 4, lastSeq: 15 };
    const m = makeManifest();
    render(
      <ProgressPanel
        loop={makeLoopStats(16, 16)}
        stats={detailed}
        manifest={m}
        verified={true}
        state="verified"
        hashMatched={true}
      />,
    );
    const badge = screen.getByTestId('progress-state');
    expect(badge.textContent).toMatch(/verified/);
    expect(screen.getByTestId('progress-verified-flag')).toBeInTheDocument();
  });
});

describe('ProgressPanel · source label', () => {
  it('renders manifest fields sourceSystem / templateType / capturedAt / payloadLength / payloadFNV', () => {
    const m = makeManifest();
    render(<ProgressPanel loop={null} stats={null} manifest={m} verified={false} state="ready" />);
    const label = screen.getByTestId('progress-source-label');
    expect(label.textContent).toMatch(/院内脱敏样例 v1\.0/);
    expect(label.textContent).toMatch(/templateType=selfCheck/);
    expect(label.textContent).toMatch(/capturedAt=2026-08-07T08:00:00/);
    expect(label.textContent).toMatch(/payloadLength=2048/);
    expect(label.textContent).toMatch(/payloadFNV=0x/);
    expect(label.textContent).toMatch(/hashAlgorithm=FNV-1a/);
  });

  it('does not render source label when manifest is null', () => {
    render(<ProgressPanel loop={null} stats={null} manifest={null} verified={false} state="draft" />);
    expect(screen.queryByTestId('progress-source-label')).toBeNull();
  });

  it('renders payloadLength in human-readable bytes (KB)', () => {
    const m = makeManifest(); // 2048 bytes
    render(<ProgressPanel loop={null} stats={null} manifest={m} verified={false} state="ready" />);
    const label = screen.getByTestId('progress-source-label');
    expect(label.textContent).toMatch(/2048\s*\(2\.0 KB\)/);
  });
});

describe('ProgressPanel · state transitions', () => {
  it('reordered > 0 surfaces a warning', () => {
    const detailed: DetailedSessionStats = {
      ...EMPTY_DETAILED,
      collected: 10,
      reordered: 2,
    };
    render(<ProgressPanel loop={null} stats={detailed} manifest={null} verified={false} state="receiving" />);
    const warn = screen.getByTestId('progress-reordered-warn');
    expect(warn.textContent).toMatch(/检测到 2 帧乱序到达/);
  });

  it('tamperDetected > 0 surfaces an error', () => {
    const detailed: DetailedSessionStats = {
      ...EMPTY_DETAILED,
      collected: 10,
      tamperDetected: 3,
      tamperedFrameSeqs: [7, 8, 9],
    };
    render(<ProgressPanel loop={null} stats={detailed} manifest={null} verified={false} state="receiving" />);
    const err = screen.getByTestId('progress-tamper-warn');
    expect(err.textContent).toMatch(/检测到 3 帧篡改/);
  });

  it('hashMatched=false shows the hash-mismatch error', () => {
    render(
      <ProgressPanel
        loop={null}
        stats={null}
        manifest={null}
        verified={false}
        state="rejected"
        hashMatched={false}
      />,
    );
    const err = screen.getByTestId('progress-error');
    expect(err.textContent).toMatch(/hash 不一致/);
  });

  it('explicit error message overrides the hash-mismatch default', () => {
    render(
      <ProgressPanel
        loop={null}
        stats={null}
        manifest={null}
        verified={false}
        state="rejected"
        hashMatched={false}
        error="payload magic 校验失败"
      />,
    );
    const err = screen.getByTestId('progress-error');
    expect(err.textContent).toMatch(/payload magic 校验失败/);
  });

  it('shows sessionId hex when supplied', () => {
    render(
      <ProgressPanel
        loop={null}
        stats={null}
        manifest={null}
        verified={true}
        state="verified"
        sessionIdHex="abcd"
      />,
    );
    const sid = screen.getByTestId('progress-session-id');
    expect(sid.textContent).toMatch(/session=0xabcd/);
  });

  it('zero-pads short session hex to 4 characters', () => {
    render(
      <ProgressPanel
        loop={null}
        stats={null}
        manifest={null}
        verified={true}
        state="verified"
        sessionIdHex="7"
      />,
    );
    const sid = screen.getByTestId('progress-session-id');
    expect(sid.textContent).toMatch(/session=0x0007/);
  });
});

describe('ProgressPanel · stacked state badge color (read-only)', () => {
  it('verified badge uses the green verified style', () => {
    render(<ProgressPanel loop={null} stats={null} manifest={null} verified={true} state="verified" />);
    const badge = screen.getByTestId('progress-state');
    // Green color #237804 (per stateVerifiedStyle). jsdom serializes as rgb(35, 120, 4).
    expect(badge.style.color).toMatch(/#237804|rgb\(35,\s*120,\s*4\)/);
  });

  it('rejected badge uses the red rejected style', () => {
    render(<ProgressPanel loop={null} stats={null} manifest={null} verified={false} state="rejected" />);
    const badge = screen.getByTestId('progress-state');
    // Red color #900 → rgb(153, 0, 0)
    expect(badge.style.color).toMatch(/#900|rgb\(153,\s*0,\s*0\)/);
  });

  it('signed badge uses the purple signed style', () => {
    render(<ProgressPanel loop={null} stats={null} manifest={null} verified={true} state="signed" />);
    const badge = screen.getByTestId('progress-state');
    // Purple color #531dab → rgb(83, 29, 171)
    expect(badge.style.color).toMatch(/#531dab|rgb\(83,\s*29,\s*171\)/);
  });
});

describe('ProgressPanel · end-to-end snapshot via SessionLedger', () => {
  it('subscribes via SessionLedger.getDetailedStats and reflects collected/dup/reordered', () => {
    const ledger = new SessionLedger();
    ledger.startSession(0x4242);
    const arrivals = [0, 3, 1, 3, 2, 1]; // 4 unique, 2 dup, 2 reordered
    for (const seq of arrivals) ledger.recordFrame(0x4242, seq);
    const detailed = ledger.getDetailedStats(0x4242);
    const loop = makeLoopStats(detailed.collected, 16);
    render(
      <ProgressPanel
        loop={loop}
        stats={detailed}
        manifest={null}
        verified={false}
        state="receiving"
      />,
    );
    const c = screen.getByTestId('progress-counters').textContent;
    expect(c).toMatch(/collected=4/);
    expect(c).toMatch(/deduped=2/);
    expect(c).toMatch(/reordered=2/);
    expect(c).toMatch(/lastSeq=3/);
    // 整 16 收完才 100%；这里 collected=4 expected=16 → 25%
    const inner = screen.getByTestId('progress-bar-inner') as HTMLElement;
    expect(inner.style.width).toBe('25%');
    // 出现乱序警告
    expect(screen.getByTestId('progress-reordered-warn').textContent).toMatch(/2 帧乱序/);
  });

  it('tamper records are reflected when manifest meta is available', () => {
    const ledger = new SessionLedger();
    ledger.startSession(0x9999);
    ledger.recordFrame(0x9999, 0);
    ledger.recordFrame(0x9999, 1);
    ledger.recordTamper(0x9999, 5);
    ledger.recordTamper(0x9999, 5);
    const detailed = ledger.getDetailedStats(0x9999);
    const m = makeManifest();
    render(
      <ProgressPanel
        loop={makeLoopStats(2, 16)}
        stats={detailed}
        manifest={m}
        verified={false}
        state="receiving"
      />,
    );
    const c = screen.getByTestId('progress-counters').textContent;
    expect(c).toMatch(/tamperDetected=2/);
    // 篡改警告条出现
    expect(screen.getByTestId('progress-tamper-warn').textContent).toMatch(/2 帧篡改/);
    // 来源标签照常出现
    expect(screen.getByTestId('progress-source-label').textContent).toMatch(/templateType=selfCheck/);
    // 由于 verified=false 而 loop.expected=16 collected=2，pct=13%
    // 验证 m 由真实 fnv1a 也对齐
    const payload = new Uint8Array(2048);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 7 + 11) & 0xff;
    expect(m.payloadFNV).toBe(fnv1a(payload));
  });
});
