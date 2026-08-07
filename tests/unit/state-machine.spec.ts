import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CTX_OK,
  SessionStateMachine,
  StateTransitionError,
  type TransitionContext,
} from '../../src/evidence/state-machine.js';

const okCtx = (over: Partial<TransitionContext> = {}): TransitionContext => ({ ...DEFAULT_CTX_OK, ...over });

describe('evidence state machine', () => {
  it('runs the happy path: draft → ready → receiving → verified → signed', () => {
    const sm = new SessionStateMachine();
    expect(sm.state).toBe('draft');
    sm.transition('ready', okCtx());
    sm.transition('receiving', okCtx());
    sm.transition('verified', okCtx());
    sm.transition('signed', okCtx({ signedBy: 'inspector-张三' }));
    expect(sm.state).toBe('signed');
    expect(sm.getHistory()).toHaveLength(4);
  });

  it('rejects draft → signed (must go through verified first)', () => {
    const sm = new SessionStateMachine();
    expect(() => sm.transition('signed', okCtx())).toThrow(/illegal transition/);
  });

  it('rejects ready → signed', () => {
    const sm = new SessionStateMachine();
    sm.transition('ready', okCtx());
    expect(() => sm.transition('signed', okCtx())).toThrow(/illegal transition/);
  });

  it('rejects receiving → signed (must be verified first)', () => {
    const sm = new SessionStateMachine();
    sm.transition('ready', okCtx());
    sm.transition('receiving', okCtx());
    expect(() => sm.transition('signed', okCtx())).toThrow(/illegal transition/);
  });

  it('rejects verified → signed without signedBy', () => {
    const sm = new SessionStateMachine();
    sm.transition('ready', okCtx());
    sm.transition('receiving', okCtx());
    sm.transition('verified', okCtx());
    expect(() => sm.transition('signed', okCtx({ signedBy: '  ' }))).toThrow(StateTransitionError);
    expect(() => sm.transition('signed', okCtx({ signedBy: '' }))).toThrow(/signedBy/);
  });

  it('rejects draft → ready when manifest is invalid', () => {
    const sm = new SessionStateMachine();
    expect(() => sm.transition('ready', okCtx({ manifestValid: false }))).toThrow(/manifest/);
  });

  it('rejects ready → receiving when payload magic is wrong', () => {
    const sm = new SessionStateMachine();
    sm.transition('ready', okCtx());
    expect(() => sm.transition('receiving', okCtx({ payloadMagicOk: false }))).toThrow(/magic/);
  });

  it('rejects receiving → verified when hash fails (forces rejected)', () => {
    const sm = new SessionStateMachine();
    sm.transition('ready', okCtx());
    sm.transition('receiving', okCtx());
    expect(() => sm.transition('verified', okCtx({ hashMatched: false }))).toThrow(/hash/);
    sm.transition('rejected', okCtx({ hashMatched: false }));
    expect(sm.state).toBe('rejected');
  });

  it('rejects receiving → verified when cross-session frames mixed', () => {
    const sm = new SessionStateMachine();
    sm.transition('ready', okCtx());
    sm.transition('receiving', okCtx());
    expect(() => sm.transition('verified', okCtx({ crossSessionMixed: true }))).toThrow(/cross-session/);
  });

  it('rejects draft → ready when camera denied and no fallback', () => {
    const sm = new SessionStateMachine();
    expect(() => sm.transition('ready', okCtx({ cameraPermissionDenied: true }))).toThrow(/camera denied/);
  });

  it('rejects ready → receiving when camera denied and no fallback', () => {
    const sm = new SessionStateMachine();
    sm.transition('ready', okCtx());
    expect(() => sm.transition('receiving', okCtx({ cameraPermissionDenied: true }))).toThrow(/camera denied/);
  });

  it('allows camera-denied path when fallback is used', () => {
    const sm = new SessionStateMachine();
    sm.transition('ready', okCtx({ cameraPermissionDenied: true, cameraFallbackUsed: true }));
    sm.transition('receiving', okCtx({ cameraPermissionDenied: true, cameraFallbackUsed: true }));
    sm.transition('verified', okCtx({ cameraPermissionDenied: true, cameraFallbackUsed: true }));
    sm.transition('signed', okCtx({ cameraPermissionDenied: true, cameraFallbackUsed: true, signedBy: 'inspector' }));
    expect(sm.state).toBe('signed');
  });

  it('rejects verified → rejected when there is no rejection reason', () => {
    const sm = new SessionStateMachine();
    sm.transition('ready', okCtx());
    sm.transition('receiving', okCtx());
    sm.transition('verified', okCtx());
    expect(() => sm.transition('rejected', okCtx())).toThrow(/no rejection reason/);
  });

  it('allows verified → rejected when human reviewer rejects', () => {
    const sm = new SessionStateMachine();
    sm.transition('ready', okCtx());
    sm.transition('receiving', okCtx());
    sm.transition('verified', okCtx());
    sm.transition('rejected', okCtx({ crossSessionMixed: true }));
    expect(sm.state).toBe('rejected');
  });

  it('rejects draft → rejected without rejection reason', () => {
    const sm = new SessionStateMachine();
    expect(() => sm.transition('rejected', okCtx({ manifestValid: true }))).toThrow(/no rejection reason/);
  });

  it('rejects same-state transitions', () => {
    const sm = new SessionStateMachine();
    expect(() => sm.transition('draft', okCtx())).toThrow(/illegal/);
  });
});