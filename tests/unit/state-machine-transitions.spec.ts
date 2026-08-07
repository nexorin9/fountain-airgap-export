import { describe, expect, it } from 'vitest';
import {
  ILLEGAL_TRANSITION_EXAMPLES,
  listLegalEdges,
  transition,
  tryTransition,
} from '../../src/evidence/state-machine/transitions.js';
import {
  DEFAULT_CTX_OK,
  StateTransitionError,
  type SessionState,
  type TransitionContext,
} from '../../src/evidence/state-machine.js';

const okCtx = (over: Partial<TransitionContext> = {}): TransitionContext => ({ ...DEFAULT_CTX_OK, ...over });

describe('state-machine/transitions — legal transitions', () => {
  it('runs the happy path: draft → ready → receiving → verified → signed', () => {
    let state: SessionState = 'draft';
    state = transition(state, 'ready', okCtx()).state;
    expect(state).toBe('ready');
    state = transition(state, 'receiving', okCtx()).state;
    expect(state).toBe('receiving');
    state = transition(state, 'verified', okCtx()).state;
    expect(state).toBe('verified');
    state = transition(state, 'signed', okCtx({ signedBy: 'inspector-张三' })).state;
    expect(state).toBe('signed');
  });

  it('draft → ready reason is "manifest valid"', () => {
    const r = transition('draft', 'ready', okCtx());
    expect(r.ok).toBe(true);
    expect(r.reason).toBe('manifest valid');
  });

  it('ready → receiving reason is "payload magic ok"', () => {
    const r = transition('ready', 'receiving', okCtx());
    expect(r.ok).toBe(true);
    expect(r.reason).toBe('payload magic ok');
  });

  it('receiving → verified reason is "hash matched"', () => {
    const r = transition('receiving', 'verified', okCtx());
    expect(r.ok).toBe(true);
    expect(r.reason).toBe('hash matched');
  });

  it('verified → signed reason is "signed by reviewer"', () => {
    const r = transition('verified', 'signed', okCtx({ signedBy: 'inspector-李四' }));
    expect(r.ok).toBe(true);
    expect(r.reason).toBe('signed by reviewer');
  });

  it('lists 8 legal edges', () => {
    expect(listLegalEdges()).toHaveLength(8);
  });
});

describe('state-machine/transitions — guard failures', () => {
  it('rejects draft → ready when manifest is invalid', () => {
    expect(() => transition('draft', 'ready', okCtx({ manifestValid: false }))).toThrow(/manifest/);
    expect(() => transition('draft', 'ready', okCtx({ manifestValid: false }))).toThrow(StateTransitionError);
  });

  it('rejects draft → ready when camera denied without fallback', () => {
    expect(() => transition('draft', 'ready', okCtx({ cameraPermissionDenied: true }))).toThrow(/camera denied/);
  });

  it('allows draft → ready when camera denied but fallback used', () => {
    const r = transition('draft', 'ready', okCtx({ cameraPermissionDenied: true, cameraFallbackUsed: true }));
    expect(r.ok).toBe(true);
  });

  it('rejects ready → receiving when payload magic is wrong', () => {
    expect(() => transition('ready', 'receiving', okCtx({ payloadMagicOk: false }))).toThrow(/magic/);
  });

  it('rejects ready → receiving when camera denied without fallback', () => {
    expect(() => transition('ready', 'receiving', okCtx({ cameraPermissionDenied: true }))).toThrow(/camera denied/);
  });

  it('rejects receiving → verified when hash fails', () => {
    expect(() => transition('receiving', 'verified', okCtx({ hashMatched: false }))).toThrow(/hash/);
  });

  it('rejects receiving → verified when cross-session frames mixed', () => {
    expect(() => transition('receiving', 'verified', okCtx({ crossSessionMixed: true }))).toThrow(/cross-session/);
  });

  it('rejects verified → signed when signedBy is empty', () => {
    expect(() => transition('verified', 'signed', okCtx({ signedBy: '' }))).toThrow(/signedBy/);
  });

  it('rejects verified → signed when signedBy is whitespace', () => {
    expect(() => transition('verified', 'signed', okCtx({ signedBy: '   ' }))).toThrow(/signedBy/);
  });

  it('allows verified → signed when signedBy is meaningful', () => {
    const r = transition('verified', 'signed', okCtx({ signedBy: 'auditor-王五' }));
    expect(r.ok).toBe(true);
    expect(r.reason).toBe('signed by reviewer');
  });
});

describe('state-machine/transitions — illegal transitions', () => {
  it('rejects draft → signed (must go through verified first)', () => {
    expect(() => transition('draft', 'signed', okCtx())).toThrow(/illegal transition/);
  });

  it('rejects draft → verified', () => {
    expect(() => transition('draft', 'verified', okCtx())).toThrow(/illegal transition/);
  });

  it('rejects ready → signed', () => {
    expect(() => transition('ready', 'signed', okCtx())).toThrow(/illegal transition/);
  });

  it('rejects ready → verified', () => {
    expect(() => transition('ready', 'verified', okCtx())).toThrow(/illegal transition/);
  });

  it('rejects receiving → signed', () => {
    expect(() => transition('receiving', 'signed', okCtx())).toThrow(/illegal transition/);
  });

  it('rejects signed → rejected (terminal)', () => {
    expect(() => transition('signed', 'rejected', okCtx())).toThrow(/illegal transition/);
  });

  it('rejects rejected → signed (terminal)', () => {
    expect(() => transition('rejected', 'signed', okCtx())).toThrow(/illegal transition/);
  });

  it('rejects rejected → verified (terminal)', () => {
    expect(() => transition('rejected', 'verified', okCtx())).toThrow(/illegal transition/);
  });

  it('rejects self-loop transitions (e.g. ready → ready)', () => {
    expect(() => transition('ready', 'ready', okCtx())).toThrow(/self-loop/);
  });

  it('exposes the documented illegal transition examples', () => {
    for (const example of ILLEGAL_TRANSITION_EXAMPLES) {
      expect(() => transition(example.from, example.to, okCtx())).toThrow(/illegal transition/);
    }
  });
});

describe('state-machine/transitions — rejected paths', () => {
  it('allows draft → rejected when manifest is invalid', () => {
    const r = transition('draft', 'rejected', okCtx({ manifestValid: false }));
    expect(r.ok).toBe(true);
    expect(r.state).toBe('rejected');
  });

  it('rejects draft → rejected when no rejection reason is provided', () => {
    expect(() => transition('draft', 'rejected', okCtx())).toThrow(/no rejection reason/);
  });

  it('allows ready → rejected when camera blocked', () => {
    const r = transition('ready', 'rejected', okCtx({ cameraPermissionDenied: true }));
    expect(r.ok).toBe(true);
    expect(r.state).toBe('rejected');
  });

  it('rejects ready → rejected when everything is OK', () => {
    expect(() => transition('ready', 'rejected', okCtx())).toThrow(/no rejection reason/);
  });

  it('allows receiving → rejected when hash fails', () => {
    const r = transition('receiving', 'rejected', okCtx({ hashMatched: false }));
    expect(r.ok).toBe(true);
    expect(r.state).toBe('rejected');
  });

  it('allows receiving → rejected when cross-session frames mixed', () => {
    const r = transition('receiving', 'rejected', okCtx({ crossSessionMixed: true }));
    expect(r.ok).toBe(true);
    expect(r.state).toBe('rejected');
  });

  it('rejects receiving → rejected when everything is OK', () => {
    expect(() => transition('receiving', 'rejected', okCtx())).toThrow(/no rejection reason/);
  });

  it('allows verified → rejected when human review flags cross-session', () => {
    const r = transition('verified', 'rejected', okCtx({ crossSessionMixed: true }));
    expect(r.ok).toBe(true);
    expect(r.state).toBe('rejected');
  });

  it('allows verified → rejected when camera blocked', () => {
    const r = transition('verified', 'rejected', okCtx({ cameraPermissionDenied: true }));
    expect(r.ok).toBe(true);
    expect(r.state).toBe('rejected');
  });

  it('rejects verified → rejected when there is no rejection reason', () => {
    expect(() => transition('verified', 'rejected', okCtx())).toThrow(/no rejection reason/);
  });
});

describe('state-machine/transitions — tryTransition soft API', () => {
  it('returns ok=false for illegal transitions without throwing', () => {
    const r = tryTransition('draft', 'signed', okCtx());
    expect(r.ok).toBe(false);
    expect(r.state).toBe('draft');
    expect(r.reason).toMatch(/illegal/);
  });

  it('returns ok=false for guard failures without throwing', () => {
    const r = tryTransition('draft', 'ready', okCtx({ manifestValid: false }));
    expect(r.ok).toBe(false);
    expect(r.state).toBe('ready'); // 目标被记住，但 ok=false 表示应路由到 rejected
    expect(r.reason).toMatch(/manifest/);
  });

  it('returns ok=true for legal transitions', () => {
    const r = tryTransition('draft', 'ready', okCtx());
    expect(r.ok).toBe(true);
    expect(r.state).toBe('ready');
  });

  it('detects self-loop as illegal without throwing', () => {
    const r = tryTransition('verified', 'verified', okCtx());
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/self-loop/);
  });
});

describe('state-machine/transitions — error metadata', () => {
  it('StateTransitionError carries from/to/reason', () => {
    try {
      transition('draft', 'signed', okCtx());
      expect.fail('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(StateTransitionError);
      const err = e as StateTransitionError;
      expect(err.from).toBe('draft');
      expect(err.to).toBe('signed');
      expect(err.reason).toMatch(/illegal transition/);
    }
  });
});
