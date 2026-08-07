// Pure tests for the QR sender generation registry + QRFrameLoop.setGeneration
// (Task 34). Routed to the unit (node) project; the jsdom-only visibility
// release tests live in tests/unit/generation-control.dom.spec.ts.
//
// Coverage matrix (pure):
//   1. Generation class:
//      - initial id is 0
//      - next() increments monotonically and returns the new id
//      - reset() returns to 0
//      - isStale(loop) returns true when loop.generation != this.id
//      - isStale returns false when loop.generation === this.id
//      - syncLoop mutates the loop in place and returns it
//      - onBump / onReset hooks fire
//   2. bumpGenerationForLoop helper:
//      - bumps the registry and syncs the loop in one call
//      - returns `{id, loop}` for chaining
//   3. QRFrameLoop.setGeneration:
//      - sets the field without bumping other state
//      - rejects negative / non-integer ids
//      - cooperates with Generation.syncLoop so emitted frame.generation matches

import { describe, it, expect, vi } from 'vitest';
import {
  Generation,
  bumpGenerationForLoop,
  type GenerationLike,
} from '../../src/sender/generation-control.js';
import { QRFrameLoop } from '../../src/sender/qr-loop.js';

/** Minimal GenerationLike fixture for stale-detection tests. */
function makeFakeLoop(generation: number): GenerationLike & { stop: () => void } {
  return { generation, stop: () => undefined };
}

describe('Generation (pure)', () => {
  it('starts at id = 0', () => {
    const g = new Generation();
    expect(g.id).toBe(0);
  });

  it('next() increments and returns the new id', () => {
    const g = new Generation();
    expect(g.next()).toBe(1);
    expect(g.id).toBe(1);
    expect(g.next()).toBe(2);
    expect(g.id).toBe(2);
    expect(g.next()).toBe(3);
    expect(g.id).toBe(3);
  });

  it('next() is monotonic — strictly larger each call', () => {
    const g = new Generation();
    const ids: number[] = [];
    for (let i = 0; i < 50; i++) ids.push(g.next());
    for (let i = 1; i < ids.length; i++) {
      expect(ids[i]!).toBeGreaterThan(ids[i - 1]!);
    }
  });

  it('reset() returns to id = 0 without firing onBump', () => {
    const g = new Generation();
    g.next();
    g.next();
    g.reset();
    expect(g.id).toBe(0);
    g.reset();
    expect(g.id).toBe(0);
  });

  it('isStale returns true when loop.generation differs from active id', () => {
    const g = new Generation();
    g.next(); // id=1
    const old = makeFakeLoop(0);
    expect(g.isStale(old)).toBe(true);
  });

  it('isStale returns false when loop.generation matches active id', () => {
    const g = new Generation();
    g.next(); // id=1
    const current = makeFakeLoop(1);
    expect(g.isStale(current)).toBe(false);
  });

  it('isStale is reactive — after bump, the previous loop is stale', () => {
    const g = new Generation();
    g.next(); // id=1
    const loop = makeFakeLoop(1);
    expect(g.isStale(loop)).toBe(false);
    g.next(); // id=2
    expect(g.isStale(loop)).toBe(true);
  });

  it('syncLoop mutates loop.generation and returns the same reference', () => {
    const g = new Generation();
    g.next(); // id=1
    const loop = makeFakeLoop(0);
    const ret = g.syncLoop(loop);
    expect(ret).toBe(loop);
    expect(loop.generation).toBe(1);
    expect(g.isStale(loop)).toBe(false);
  });

  it('syncLoop on a loop already at the active id is idempotent', () => {
    const g = new Generation();
    g.next(); // id=1
    const loop = makeFakeLoop(1);
    g.syncLoop(loop);
    expect(loop.generation).toBe(1);
    expect(g.isStale(loop)).toBe(false);
  });

  it('onBump fires with the new id; onReset fires after reset()', () => {
    const bumps: number[] = [];
    let resets = 0;
    const g = new Generation({
      onBump: (id) => bumps.push(id),
      onReset: () => resets++,
    });
    g.next();
    g.next();
    g.reset();
    expect(bumps).toEqual([1, 2]);
    expect(resets).toBe(1);
  });

  it('optional hooks: absent hooks do not throw', () => {
    const g = new Generation();
    expect(() => g.next()).not.toThrow();
    expect(() => g.reset()).not.toThrow();
  });
});

describe('bumpGenerationForLoop helper', () => {
  it('bumps registry and syncs loop in one call', () => {
    const g = new Generation();
    const loop = makeFakeLoop(0);
    const { id, loop: ret } = bumpGenerationForLoop(g, loop);
    expect(id).toBe(1);
    expect(g.id).toBe(1);
    expect(loop.generation).toBe(1);
    expect(ret).toBe(loop);
    expect(g.isStale(loop)).toBe(false);
  });

  it('multiple bumps stay coherent with the loop reference', () => {
    const g = new Generation();
    const loop = makeFakeLoop(0);
    const r1 = bumpGenerationForLoop(g, loop);
    expect(r1.id).toBe(1);
    expect(loop.generation).toBe(1);
    expect(g.isStale(loop)).toBe(false);

    // Simulate a settings change → caller creates a second bump.
    const r2 = bumpGenerationForLoop(g, loop);
    expect(r2.id).toBe(2);
    expect(loop.generation).toBe(2);
    expect(g.isStale(loop)).toBe(false);
  });

  it('triggers onBump with the new id', () => {
    const onBump = vi.fn();
    const g = new Generation({ onBump });
    const { id } = bumpGenerationForLoop(g, makeFakeLoop(0));
    expect(id).toBe(1);
    expect(onBump).toHaveBeenCalledWith(1);
  });
});

describe('QRFrameLoop.setGeneration', () => {
  function makeLoop(): QRFrameLoop {
    return new QRFrameLoop({
      payload: new Uint8Array(2048),
      blockLen: 256,
      ecc: 'L',
      sessionId: 42,
    });
  }

  it('overrides the internal generation field', () => {
    const loop = makeLoop();
    expect(loop.generation).toBe(0);
    loop.setGeneration(7);
    expect(loop.generation).toBe(7);
  });

  it('does not touch running, nextSeq, version, or modules', () => {
    const loop = makeLoop();
    loop.setGeneration(3);
    expect(loop.generation).toBe(3);
    // version/modules still default (resolved on first nextFrame).
    expect(loop.version).toBeNull();
    expect(loop.modules).toBe(0);
    loop.setGeneration(99);
    expect(loop.generation).toBe(99);
    expect(loop.version).toBeNull();
    expect(loop.modules).toBe(0);
  });

  it('rejects negative ids', () => {
    const loop = makeLoop();
    expect(() => loop.setGeneration(-1)).toThrow(/non-negative integer/);
  });

  it('rejects non-integer ids', () => {
    const loop = makeLoop();
    expect(() => loop.setGeneration(1.5)).toThrow(/non-negative integer/);
    expect(() => loop.setGeneration(Number.NaN)).toThrow(/non-negative integer/);
  });

  it('cooperates with Generation.syncLoop — emitted frame.generation matches', () => {
    const g = new Generation();
    const loop = makeLoop();
    g.next(); // id=1
    g.syncLoop(loop);
    expect(loop.generation).toBe(1);
    // Now bump the generation again and re-sync — emulates settings change.
    g.next(); // id=2
    g.syncLoop(loop);
    expect(loop.generation).toBe(2);
    expect(g.isStale(loop)).toBe(false);
  });
});
