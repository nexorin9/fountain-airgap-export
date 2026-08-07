// PeelTrace — append-only log of every block solved by the LTDecoder cascade.
//
// Each step captures (frameSeq, indices, blockLen, peelOrder, peelTime).
// `frameSeq` is the frame whose arrival triggered the peel — even when the
// cascade then chains into secondary blocks, every step in that cascade is
// attributed to the originating frameSeq so the audit log can answer
// "which arrival solved which block". `peelOrder` is the ledger-assigned
// monotonic index within this trace; `peelTime` is recorded at the call
// site so multiple cascades landing in the same tick still serialize.
//
// Standalone — does not own any decoder state. The caller invokes `record`
// whenever the decoder peels a block. Use `toJSON()` to ship the trace to
// the UI / audit package; use `reset()` between sessions.

export interface PeelStep {
  /** Frame seq whose arrival started the peel cascade for this block. */
  frameSeq: number;
  /** Block indices that the originating frame XORed. */
  indices: number[];
  /** Block length in bytes — every block in the file is `blockLen` bytes. */
  blockLen: number;
  /** Monotonic cascade order within this trace. */
  peelOrder: number;
  /** Epoch ms when recorded (Date.now() at the call site). */
  peelTime: number;
}

export interface PeelTraceJSON {
  stepCount: number;
  steps: PeelStep[];
}

export class PeelTrace {
  private steps: PeelStep[] = [];
  private orderCount = 0;

  /** Append a peel step. Returns the freshly recorded step so callers can
   *  log extra metadata without re-finding the entry. */
  record(frameSeq: number, indices: readonly number[], blockLen: number): PeelStep {
    const step: PeelStep = {
      frameSeq,
      indices: [...indices],
      blockLen,
      peelOrder: this.orderCount++,
      peelTime: Date.now(),
    };
    this.steps.push(step);
    return step;
  }

  /** Drop every step and reset the monotonic counter. Used between sessions
   *  or to discard a half-finished stream. */
  reset(): void {
    this.steps.length = 0;
    this.orderCount = 0;
  }

  /** Read-only view of the recorded steps. */
  get all(): readonly PeelStep[] {
    return this.steps;
  }

  /** Number of recorded peel steps. */
  get size(): number {
    return this.steps.length;
  }

  /** Snapshot for UI / audit package. Each step is cloned so consumers can't
   *  mutate the trace by mutating the returned objects. */
  toJSON(): PeelTraceJSON {
    return {
      stepCount: this.steps.length,
      steps: this.steps.map((s) => ({ ...s, indices: [...s.indices] })),
    };
  }
}