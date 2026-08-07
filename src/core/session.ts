// SessionLifecycle — owns per-session state across the receive path.
//
// Tracks every session that the receiver encounters, dedups duplicate frame
// arrivals, flags frames that arrive after a higher-seq frame has already
// landed (out-of-order), and keeps a monotonic peel cascade log so the UI and
// the audit package can show what the decoder actually did step by step.
//
// Stateless across sessions: a `SessionLedger` does not own the LTDecoder.
// The integration point is the optional `peel` argument on `recordFrame` —
// the caller passes the resolved block info when (and only when) a peel step
// fires, and the ledger assigns its own global `peelOrder` and `peelTime`.

export interface PeelStep {
  /** Frame seq whose degree-1 reduction triggered this peel. */
  frameSeq: number;
  /** Block indices that frame XORed. */
  indices: number[];
  /** Block length in bytes. */
  blockLen: number;
  /** Monotonic cascade order within this session, assigned by the ledger. */
  peelOrder: number;
  /** Epoch ms when the step was recorded. */
  peelTime: number;
}

export interface SessionStats {
  /** Distinct seq numbers seen for this session. */
  collected: number;
  /** Repeat arrivals of an already-seen seq. */
  deduped: number;
  /** New frames that arrived with seq ≤ lastSeq (out-of-order relative to a monotonic stream). */
  reordered: number;
  /** Peel cascade steps recorded. */
  peelSteps: number;
  /** Highest seq ever seen (−1 before any frame arrived). */
  lastSeq: number;
}

/**
 * Arrival-level counters used by the progress panel and audit export.
 *
 * The maps are keyed by frame sequence rather than flattened into totals so an
 * auditor can explain which frame was repeated or arrived late. `arrivalOrder`
 * includes duplicate arrivals and uses a zero-based arrival index.
 */
export interface DetailedSessionStats extends SessionStats {
  /** Number of duplicate arrivals for each sequence. */
  dupBySeq: Map<number, number>;
  /** Arrival index at which each newly seen out-of-order sequence arrived. */
  reorderedFrames: Map<number, number>;
  /** Every arrival in observed order, including duplicates. */
  arrivalOrder: number[];
  /** Frames rejected as tampered by a semantic validator. */
  tamperDetected: number;
  /** Unique rejected frame sequences, kept in first-observed order. */
  tamperedFrameSeqs: number[];
}

export interface PeelTrace {
  sessionId: number;
  /** Unique seqs seen — separate from the order they arrived. */
  frames: Set<number>;
  /** Peel steps recorded during this session, peelOrder monotonic. */
  steps: PeelStep[];
}

export type RecordOutcome =
  | { kind: 'new'; /** Did this arrival count as out-of-order? */ reordered: boolean }
  | { kind: 'dup' }
  | { kind: 'unknown-session' };

interface SessionRecord {
  sessionId: number;
  started: boolean;
  closed: boolean;
  expectedFrames?: number;
  /** Unique seqs seen — drives `deduped` detection. */
  frames: Set<number>;
  /** Highest seq ever seen — drives `reordered` detection. */
  lastSeq: number;
  collected: number;
  deduped: number;
  reordered: number;
  /** Per-sequence duplicate arrival counts. */
  dupBySeq: Map<number, number>;
  /** Sequence → zero-based arrival index for new out-of-order frames. */
  reorderedFrames: Map<number, number>;
  /** All arrivals in observation order, including duplicates. */
  arrivalOrder: number[];
  /** Number of frames rejected by an integrity/tamper validator. */
  tamperDetected: number;
  /** Unique rejected frame sequences, kept in first-observed order. */
  tamperedFrameSeqs: number[];
  /** Monotonic counter for peel cascade order. */
  peelOrderCount: number;
  steps: PeelStep[];
}

export class SessionLedger {
  private readonly sessions = new Map<number, SessionRecord>();

  /** Declare a session exists. Idempotent; if already declared and `expectedFrames` is
   *  provided, it overwrites the previous estimate without resetting counters. */
  register(sessionId: number, expectedFrames?: number): void {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      if (expectedFrames !== undefined) existing.expectedFrames = expectedFrames;
      return;
    }
    this.sessions.set(sessionId, {
      sessionId,
      started: false,
      closed: false,
      expectedFrames,
      frames: new Set<number>(),
      lastSeq: -1,
      collected: 0,
      deduped: 0,
      reordered: 0,
      dupBySeq: new Map<number, number>(),
      reorderedFrames: new Map<number, number>(),
      arrivalOrder: [],
      tamperDetected: 0,
      tamperedFrameSeqs: [],
      peelOrderCount: 0,
      steps: [],
    });
  }

  /** Mark a frame rejected by an integrity/tamper validator.
   *  Every rejected arrival increments the counter; the optional sequence list
   *  stays unique so an audit package can identify affected frames without
   *  inflating the list when the same bad frame is scanned repeatedly. */
  recordTamper(sessionId: number, frameSeq?: number): boolean {
    const r = this.sessions.get(sessionId);
    if (!r) return false;
    r.tamperDetected++;
    if (
      frameSeq !== undefined &&
      Number.isInteger(frameSeq) &&
      frameSeq >= 0 &&
      !r.tamperedFrameSeqs.includes(frameSeq)
    ) {
      r.tamperedFrameSeqs.push(frameSeq);
    }
    return true;
  }

  /** Mark a registered session as actively receiving. */
  startSession(sessionId: number): void {
    this.register(sessionId);
    this.sessions.get(sessionId)!.started = true;
  }

  /** Mark a session done. Subsequent `recordFrame` still increment stats so the
   *  late tail of a stream is observable, but the audit-side `isActive` flips off. */
  closeSession(sessionId: number): void {
    const r = this.sessions.get(sessionId);
    if (r) r.closed = true;
  }

  /** True iff the session is declared + started + not closed. */
  isActive(sessionId: number): boolean {
    const r = this.sessions.get(sessionId);
    return !!(r && r.started && !r.closed);
  }

  /** Record one arrival for `sessionId`. If `peel` is supplied, also appends a
   *  peel step with the ledger-assigned `peelOrder` / `peelTime`. */
  recordFrame(
    sessionId: number,
    seq: number,
    peel?: Omit<PeelStep, 'peelOrder' | 'peelTime'>,
  ): RecordOutcome {
    const r = this.sessions.get(sessionId);
    if (!r) return { kind: 'unknown-session' };
    const arrivalSeq = r.arrivalOrder.length;
    r.arrivalOrder.push(seq);
    if (r.frames.has(seq)) {
      r.deduped++;
      r.dupBySeq.set(seq, (r.dupBySeq.get(seq) ?? 0) + 1);
      return { kind: 'dup' };
    }
    r.frames.add(seq);
    r.collected++;
    let reordered = false;
    // A new frame whose seq ≤ lastSeq arrived after a higher-seq one.
    // We use `<` (not `<=`) so the first frame (`lastSeq === -1`) is never flagged.
    if (seq < r.lastSeq) {
      reordered = true;
      r.reordered++;
      r.reorderedFrames.set(seq, arrivalSeq);
    } else if (seq > r.lastSeq) {
      r.lastSeq = seq;
    }
    if (peel) {
      const step: PeelStep = {
        frameSeq: seq,
        indices: peel.indices,
        blockLen: peel.blockLen,
        peelOrder: r.peelOrderCount++,
        peelTime: Date.now(),
      };
      r.steps.push(step);
    }
    return { kind: 'new', reordered };
  }

  /** UI / audit snapshot. Returns a frozen object so consumers can't mutate ledger state. */
  getStats(sessionId: number): SessionStats {
    const r = this.sessions.get(sessionId);
    if (!r) return { collected: 0, deduped: 0, reordered: 0, peelSteps: 0, lastSeq: -1 };
    return {
      collected: r.collected,
      deduped: r.deduped,
      reordered: r.reordered,
      peelSteps: r.steps.length,
      lastSeq: r.lastSeq,
    };
  }

  /**
   * Detailed arrival accounting for progress UI and audit export.
   *
   * Every collection is cloned so callers cannot mutate the ledger by changing
   * a returned Map or array. `tamperDetected` is kept separate from `deduped`:
   * a repeated frame may be harmless, while a hash-rejected frame is an
   * integrity event that must remain visible to reviewers.
   */
  getDetailedStats(sessionId: number): DetailedSessionStats {
    const r = this.sessions.get(sessionId);
    if (!r) {
      return {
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
    }
    return {
      collected: r.collected,
      deduped: r.deduped,
      reordered: r.reordered,
      peelSteps: r.steps.length,
      lastSeq: r.lastSeq,
      dupBySeq: new Map(r.dupBySeq),
      reorderedFrames: new Map(r.reorderedFrames),
      arrivalOrder: [...r.arrivalOrder],
      tamperDetected: r.tamperDetected,
      tamperedFrameSeqs: [...r.tamperedFrameSeqs],
    };
  }

  /** Full peel trace for audit. Returns a copy of the step list and a clone of the frames set. */
  getPeelTrace(sessionId: number): PeelTrace {
    const r = this.sessions.get(sessionId);
    if (!r) return { sessionId, frames: new Set(), steps: [] };
    return { sessionId, frames: new Set(r.frames), steps: [...r.steps] };
  }

  /** Drop all session state (intended for test isolation and emergency resets). */
  reset(): void {
    this.sessions.clear();
  }

  /** Session IDs currently known to the ledger. */
  list(): number[] {
    return Array.from(this.sessions.keys());
  }
}
