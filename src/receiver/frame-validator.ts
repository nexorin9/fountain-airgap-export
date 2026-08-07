// Frame-level semantic guard — sits between parseFrame (byte parsing) and
// the LT decoder (peel cascade). parseFrame does the structural job
// (header layout, length match, non-zero fields). FrameValidator does
// the SEMANTIC job:
//
//   - WRONG_MAGIC              magic bytes don't match the protocol
//   - TOO_SHORT                frame is not even HEADER_LEN long
//   - ZERO_HEADER              k / blockLen / totalLen all collapse to zero
//   - CROSS_SESSION            incoming frame belongs to a different
//                              session than the one the receiver is
//                              currently collecting
//   - PAYLOAD_LENGTH_MISMATCH  blockLen header disagrees with the actual
//                              payload bytes after the header
//   - PAYLOAD_HASH_MISMATCH    the FNV-1a hash carried in the header
//                              disagrees with the hash of the payload
//                              the receiver actually decoded
//
// Together with parseFrame this forms the deterministic gateway the
// upstream receive/main.ts expects: only frames that pass both gates
// reach the LTDecoder. Any other frame is dropped silently with a
// structured rejection reason for the audit pipeline.

import {
  HEADER_LEN,
  fnv1a,
  parseFrame,
  type FrameHeader,
} from '../core/protocol.js';

/**
 * Reason a frame was rejected. Stable strings — they are persisted in the
 * audit bundle (audit.json frame_stats.rejections[reason]++).
 */
export type FrameRejectionReason =
  | 'WRONG_MAGIC'
  | 'TOO_SHORT'
  | 'ZERO_HEADER'
  | 'CROSS_SESSION'
  | 'PAYLOAD_LENGTH_MISMATCH'
  | 'PAYLOAD_HASH_MISMATCH';

/**
 * Successful validation result.
 */
export interface FrameValidationOk {
  ok: true;
  payload: Uint8Array;
  header: FrameHeader;
}

/**
 * Rejected validation result. `payload` is included for the case where
 * we were able to parse the header but the body failed — useful for
 * downstream instrumentation (e.g. logging blockLen vs actual len).
 */
export interface FrameValidationReject {
  ok: false;
  reason: FrameRejectionReason;
  message: string;
  /** Header fields we managed to recover; null if the bytes are not even structurally parseable. */
  header: FrameHeader | null;
  /** Bytes that were the would-be payload — null if we never got past the header. */
  payload: Uint8Array | null;
}

/**
 * What the receiver currently believes about the ongoing session.
 * This is the "guard context" — FrameValidator.crossSession is decided
 * by comparing the incoming header.sessionId against this state.
 */
export interface FrameValidatorSessionState {
  /**
   * The session the receiver is currently accepting frames for.
   * `null` means "no session is active yet" — in that case the FIRST
   * arriving frame is treated as a session anchor and accepted as long
   * as it passes the other gates.
   */
  activeSessionId: number | null;
  /**
   * Number of blocks the receiver is expecting for this session, as
   * derived from the first frame's header.k. `null` until the first
   * frame lands.
   */
  expectedBlocks: number | null;
  /**
   * blockLen pinned from the first frame's header. If a subsequent frame
   * disagrees with this value, the receiver's state machine will treat it
   * as a different transmission — the validator rejects on this too, to
   * keep the peel cascade safe against mid-stream parameter drift.
   */
  expectedBlockLen: number | null;
  /**
   * totalLen pinned from the first frame's header. Same reasoning.
   */
  expectedTotalLen: number | null;
  /**
   * FNV-1a hash pinned from the first frame's header. This is the
   * "registered" payload hash — every subsequent frame must carry the
   * SAME hash (we do NOT verify against the as-yet-incomplete payload
   * because that would never pass until peel completion; the contract
   * is the invariant: all frames in the same session must agree).
   */
  registeredPayloadFnv: number | null;
}

/**
 * Mutable validation result the validator writes into. We provide a
 * mutable counter so the caller doesn't have to thread a fresh object
 * through every call — but the caller MAY also discard writes and treat
 * the return value as immutable.
 */
export interface FrameValidatorCounters {
  rejectedByReason: Record<FrameRejectionReason, number>;
  acceptedCount: number;
}

export interface FrameTamperSink {
  /** Record one semantically rejected frame for the audit/session ledger. */
  recordTamper(sessionId: number, frameSeq: number): boolean | void;
}

export function emptyCounters(): FrameValidatorCounters {
  return {
    rejectedByReason: {
      WRONG_MAGIC: 0,
      TOO_SHORT: 0,
      ZERO_HEADER: 0,
      CROSS_SESSION: 0,
      PAYLOAD_LENGTH_MISMATCH: 0,
      PAYLOAD_HASH_MISMATCH: 0,
    },
    acceptedCount: 0,
  };
}

export const FRAME_REJECTION_REASONS: readonly FrameRejectionReason[] = [
  'WRONG_MAGIC',
  'TOO_SHORT',
  'ZERO_HEADER',
  'CROSS_SESSION',
  'PAYLOAD_LENGTH_MISMATCH',
  'PAYLOAD_HASH_MISMATCH',
] as const;

export class FrameValidator {
  private readonly state: FrameValidatorSessionState;
  private readonly tamperSink: FrameTamperSink | undefined;
  readonly counters: FrameValidatorCounters;

  constructor(
    state: FrameValidatorSessionState = {
      activeSessionId: null,
      expectedBlocks: null,
      expectedBlockLen: null,
      expectedTotalLen: null,
      registeredPayloadFnv: null,
    },
    counters: FrameValidatorCounters = emptyCounters(),
    tamperSink?: FrameTamperSink,
  ) {
    this.state = state;
    this.counters = counters;
    this.tamperSink = tamperSink;
  }

  /** Read-only snapshot of the current session state. */
  getState(): FrameValidatorSessionState {
    return { ...this.state };
  }

  /**
   * Reset the validator back to "no session" — used when the receiver
   * page deliberately restarts (`Reset` button on /receive).
   */
  reset(): void {
    this.state.activeSessionId = null;
    this.state.expectedBlocks = null;
    this.state.expectedBlockLen = null;
    this.state.expectedTotalLen = null;
    this.state.registeredPayloadFnv = null;
    for (const reason of FRAME_REJECTION_REASONS) {
      this.counters.rejectedByReason[reason] = 0;
    }
    this.counters.acceptedCount = 0;
  }

  /**
   * Validate one decoded frame. Mutates `this.state` (anchors the first
   * frame's session id, k, blockLen, totalLen, payloadFnv) and updates
   * `this.counters`. Returns the structured result.
   *
   * The semantics are:
   *   1. Bytes shorter than HEADER_LEN → TOO_SHORT (no header parse possible)
   *   2. parseFrame returns null AND bytes[0:2] != magic → WRONG_MAGIC
   *   3. parseFrame returns null for zero fields → ZERO_HEADER
   *   4. header.sessionId mismatches the anchored session → CROSS_SESSION
   *   5. bytes.length != HEADER_LEN + blockLen is impossible after parseFrame
   *      succeeded, but we re-check explicitly to give a precise reason
   *      when an external caller constructed a header by hand → PAYLOAD_LENGTH_MISMATCH
   *   6. fnv1a(payload) !== header.payloadFnv (when payload is non-empty) →
   *      PAYLOAD_HASH_MISMATCH — note that we check this against the FRAME'S
   *      payload bytes, not the in-progress assembled payload: any incoming
   *      frame must self-contain a payload whose hash matches the header.
   *
   * We intentionally check the frame's OWN payload hash, not the yet-to-be-
   * peeled-assembled hash. The reasoning: each frame is independently
   * encoded by the sender; if any single frame's payload claims one hash
   * in its header and another in its body, it must have been tampered
   * with OR the sender is corrupt — either way it must NOT be allowed to
   * feed the LTDecoder cascade.
   */
  validate(bytes: Uint8Array): FrameValidationOk | FrameValidationReject {
    // Step 1: too short for any meaningful header.
    if (bytes.length <= HEADER_LEN) {
      this.counters.rejectedByReason.TOO_SHORT++;
      return {
        ok: false,
        reason: 'TOO_SHORT',
        message: `frame length ${bytes.length} <= HEADER_LEN ${HEADER_LEN}`,
        header: null,
        payload: null,
      };
    }

    // Step 2: magic byte probe — cheaper than a full parseFrame call and
    // gives a more precise reason than the parseFrame-null path.
    if (bytes[0] !== 0xd1 || bytes[1] !== 0x0c) {
      this.counters.rejectedByReason.WRONG_MAGIC++;
      return {
        ok: false,
        reason: 'WRONG_MAGIC',
        message: `frame magic 0x${bytes[0]!.toString(16).padStart(2, '0')} 0x${bytes[1]!.toString(16).padStart(2, '0')} != 0xd1 0x0c`,
        header: null,
        payload: null,
      };
    }

    // Step 3: structural parse — the rest of the contract is enforced here.
    const parsed = parseFrame(bytes);
    if (!parsed) {
      // parseFrame rejects on either length mismatch OR a zero field. Try
      // to disambiguate by reading the header fields directly so we can
      // give the auditor a useful reason. (parseFrame is exhaustive so
      // any null-return on a magic-passing, >HEADER_LEN frame is a
      // structured defect.)
      const headerProbe = readHeaderEvenIfRejected(bytes);
      if (headerProbe && anyHeaderFieldZero(headerProbe)) {
        this.counters.rejectedByReason.ZERO_HEADER++;
        return {
          ok: false,
          reason: 'ZERO_HEADER',
          message: `one of k/blockLen/totalLen is zero (k=${headerProbe.k}, blockLen=${headerProbe.blockLen}, totalLen=${headerProbe.totalLen})`,
          header: headerProbe,
          payload: null,
        };
      }
      // Length mismatch with structural zeros excluded → PAYLOAD_LENGTH_MISMATCH.
      this.counters.rejectedByReason.PAYLOAD_LENGTH_MISMATCH++;
      return {
        ok: false,
        reason: 'PAYLOAD_LENGTH_MISMATCH',
        message: headerProbe
          ? `header.blockLen=${headerProbe.blockLen} but payload length=${bytes.length - HEADER_LEN}`
          : `bytes.length ${bytes.length} does not match HEADER_LEN + blockLen`,
        header: headerProbe,
        payload: null,
      };
    }

    const { header, block } = parsed;

    // Step 4: session cross-check.
    if (
      this.state.activeSessionId !== null &&
      header.sessionId !== this.state.activeSessionId
    ) {
      this.counters.rejectedByReason.CROSS_SESSION++;
      return {
        ok: false,
        reason: 'CROSS_SESSION',
        message: `frame sessionId ${header.sessionId} does not match active session ${this.state.activeSessionId}`,
        header,
        payload: null,
      };
    }

    // Step 4b: when the first frame anchors the session, fold in the
    // invariants for subsequent frames. We don't reject the first frame
    // even if its k/blockLen/totalLen disagree with the (null) previous
    // ones — there is nothing to disagree with yet.
    const isFirstFrame = this.state.activeSessionId === null;
    if (isFirstFrame) {
      this.state.activeSessionId = header.sessionId;
      this.state.expectedBlocks = header.k;
      this.state.expectedBlockLen = header.blockLen;
      this.state.expectedTotalLen = header.totalLen;
      this.state.registeredPayloadFnv = header.payloadFnv >>> 0;
    } else {
      // Mid-stream parameter drift — blockLen / totalLen / payloadFnv
      // must remain constant across all frames in the same session.
      const drift = midStreamParameterDrift(this.state, header);
      if (drift) {
        this.counters.rejectedByReason.PAYLOAD_LENGTH_MISMATCH++;
        return {
          ok: false,
          reason: 'PAYLOAD_LENGTH_MISMATCH',
          message: `mid-stream parameter drift: ${drift}`,
          header,
          payload: null,
        };
      }
    }

    // Step 5: PAYLOAD_HASH_MISMATCH — fnv1a on this frame's payload must
    // match header.payloadFnv. (block.length === header.blockLen is
    // already guaranteed by parseFrame above, so the bytes ARE the
    // declared payload here.)
    const computed = fnv1a(block);
    if (computed !== (header.payloadFnv >>> 0)) {
      this.counters.rejectedByReason.PAYLOAD_HASH_MISMATCH++;
      this.tamperSink?.recordTamper(header.sessionId, header.seq);
      return {
        ok: false,
        reason: 'PAYLOAD_HASH_MISMATCH',
        message: `fnv1a(payload)=0x${computed.toString(16).padStart(8, '0')} != header.payloadFnv=0x${(header.payloadFnv >>> 0).toString(16).padStart(8, '0')}`,
        header,
        payload: null,
      };
    }

    this.counters.acceptedCount++;
    return {
      ok: true,
      payload: block,
      header,
    };
  }
}

function anyHeaderFieldZero(h: FrameHeader): boolean {
  return h.k === 0 || h.blockLen === 0 || h.totalLen === 0;
}

function readHeaderEvenIfRejected(
  bytes: Uint8Array,
): FrameHeader | null {
  if (bytes.length < HEADER_LEN) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    sessionId: view.getUint16(2, true),
    seq: view.getUint32(4, true),
    k: view.getUint16(8, true),
    blockLen: view.getUint16(10, true),
    totalLen: view.getUint32(12, true),
    payloadFnv: view.getUint32(16, true),
  };
}

function midStreamParameterDrift(
  state: FrameValidatorSessionState,
  header: FrameHeader,
): string | null {
  if (state.expectedBlocks !== null && header.k !== state.expectedBlocks) {
    return `k ${header.k} != pinned ${state.expectedBlocks}`;
  }
  if (state.expectedBlockLen !== null && header.blockLen !== state.expectedBlockLen) {
    return `blockLen ${header.blockLen} != pinned ${state.expectedBlockLen}`;
  }
  if (state.expectedTotalLen !== null && header.totalLen !== state.expectedTotalLen) {
    return `totalLen ${header.totalLen} != pinned ${state.expectedTotalLen}`;
  }
  if (
    state.registeredPayloadFnv !== null &&
    (header.payloadFnv >>> 0) !== state.registeredPayloadFnv
  ) {
    return `payloadFnv 0x${(header.payloadFnv >>> 0).toString(16)} != pinned 0x${state.registeredPayloadFnv.toString(16)}`;
  }
  return null;
}
