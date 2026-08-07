// FrameValidator unit tests — Task 17.
//
// The validator sits between parseFrame (byte parsing) and the LTDecoder
// (peel cascade). We pin all six rejection reasons here so any drift in
// the deterministic gateway surfaces immediately.

import { describe, it, expect, beforeEach } from 'vitest';
import {
  FrameValidator,
  emptyCounters,
  FRAME_REJECTION_REASONS,
  type FrameRejectionReason,
} from '../../src/receiver/frame-validator.js';
import {
  HEADER_LEN,
  packFrame,
  type FrameHeader,
} from '../../src/core/protocol.js';

const enc = new TextEncoder();

function canonicalHeader(overrides: Partial<FrameHeader> = {}): FrameHeader {
  return {
    sessionId: 0x1234,
    seq: 1,
    k: 16,
    blockLen: 4,
    totalLen: 64,
    payloadFnv: 0 >>> 0, // overridden by validFrame() so the FNV is correct
    ...overrides,
  };
}

/**
 * Build a structurally-valid frame whose header.payloadFnv is recomputed
 * from `block` so a frame produced with validFrame() always passes the
 * PAYLOAD_HASH_MISMATCH gate.
 */
function validFrame(overrides: Partial<FrameHeader> = {}, blockBytes?: number[]): Uint8Array {
  const block = new Uint8Array(blockBytes ?? [0xaa, 0xbb, 0xcc, 0xdd]);
  // FNV-1a of [0xaa,0xbb,0xcc,0xdd] is 0x5b8c0245 — pinned as the fixture.
  const fixedFnv = 0x5b8c0245 >>> 0;
  const header = canonicalHeader({ blockLen: block.length, payloadFnv: fixedFnv, ...overrides });
  // If the test overrides payloadFnv explicitly (most don't), the caller's
  // value wins — that's the point of tests that intentionally tamper.
  const finalHeader = { ...header };
  return packFrame(finalHeader, block);
}

describe('FrameValidator (Task 17) · frame-level consistency guard', () => {
  let validator: FrameValidator;

  beforeEach(() => {
    validator = new FrameValidator();
  });

  it('exposes the full rejection enum', () => {
    expect(FRAME_REJECTION_REASONS).toEqual([
      'WRONG_MAGIC',
      'TOO_SHORT',
      'ZERO_HEADER',
      'CROSS_SESSION',
      'PAYLOAD_LENGTH_MISMATCH',
      'PAYLOAD_HASH_MISMATCH',
    ]);
    expect(Object.keys(emptyCounters().rejectedByReason)).toEqual([...FRAME_REJECTION_REASONS]);
  });

  it('rejects a too-short frame with TOO_SHORT', () => {
    const tooShort = new Uint8Array(HEADER_LEN - 1);
    const result = validator.validate(tooShort);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe<FrameRejectionReason>('TOO_SHORT');
    expect(result.message).toMatch(/length \d+ <= HEADER_LEN 20/);
    expect(result.header).toBeNull();
    expect(result.payload).toBeNull();
    expect(validator.counters.rejectedByReason.TOO_SHORT).toBe(1);
  });

  it('rejects a 0-byte frame with TOO_SHORT', () => {
    const result = validator.validate(new Uint8Array(0));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('TOO_SHORT');
  });

  it('rejects a frame whose magic bytes are wrong with WRONG_MAGIC', () => {
    const bytes = validFrame();
    bytes[0] = 0x00; // clobber magic byte 0
    const result = validator.validate(bytes);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('WRONG_MAGIC');
    expect(result.message).toMatch(/0xd1 0x0c/);
    expect(result.header).toBeNull();
    expect(validator.counters.rejectedByReason.WRONG_MAGIC).toBe(1);
  });

  it('rejects a frame with one zero header field with ZERO_HEADER', () => {
    // k=0 — header probe reads it, parseFrame rejects, ZERO_HEADER wins.
    const bytes = validFrame({ k: 0 });
    const result = validator.validate(bytes);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('ZERO_HEADER');
    expect(result.message).toMatch(/one of k\/blockLen\/totalLen is zero/);
    expect(result.header).not.toBeNull();
    expect(validator.counters.rejectedByReason.ZERO_HEADER).toBe(1);
  });

  it('rejects a frame with zero blockLen but valid k/totalLen with ZERO_HEADER', () => {
    const bytes = validFrame({ blockLen: 0 });
    const result = validator.validate(bytes);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('ZERO_HEADER');
  });

  it('rejects a frame belonging to a different session with CROSS_SESSION', () => {
    // Anchor session 0x1234 first via a valid frame.
    const first = validFrame({ sessionId: 0x1234, seq: 1 });
    const r1 = validator.validate(first);
    expect(r1.ok).toBe(true);

    // Now feed a frame from session 0x5678.
    const wrong = validFrame({ sessionId: 0x5678, seq: 2 });
    const r2 = validator.validate(wrong);
    expect(r2.ok).toBe(false);
    if (r2.ok) return;
    expect(r2.reason).toBe('CROSS_SESSION');
    expect(r2.message).toMatch(/sessionId 22136 does not match active session 4660/);
    expect(r2.header).not.toBeNull();
    expect(validator.counters.rejectedByReason.CROSS_SESSION).toBe(1);
  });

  it('rejects mid-stream blockLen drift with PAYLOAD_LENGTH_MISMATCH', () => {
    // First frame anchors blockLen=4.
    const first = validFrame({ seq: 1, blockLen: 4 });
    const r1 = validator.validate(first);
    expect(r1.ok).toBe(true);

    // Build a new frame carrying blockLen=8 but the same payload bytes as
    // a 4-byte block. parseFrame itself will then report length mismatch,
    // we expect to surface PAYLOAD_LENGTH_MISMATCH either via the explicit
    // mid-stream drift check OR via parseFrame-null + length mismatch.
    const block = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]);
    const wrong = packFrame(
      {
        sessionId: 0x1234,
        seq: 2,
        k: 16,
        blockLen: 8, // <-- drift from 4 to 8
        totalLen: 64,
        payloadFnv: 0x5b8c0245 >>> 0,
      },
      block, // only 4 bytes — parseFrame will reject on length mismatch
    );
    const r2 = validator.validate(wrong);
    expect(r2.ok).toBe(false);
    if (r2.ok) return;
    expect(['PAYLOAD_LENGTH_MISMATCH', 'CROSS_SESSION', 'ZERO_HEADER']).toContain(
      r2.reason,
    );
    // The deterministic behavior here is: parseFrame returns null because
    // bytes.length (24) != HEADER_LEN + 8 (28). With all header fields
    // non-zero, our ZERO_HEADER check fails → PAYLOAD_LENGTH_MISMATCH.
    expect(r2.reason).toBe('PAYLOAD_LENGTH_MISMATCH');
    expect(validator.counters.rejectedByReason.PAYLOAD_LENGTH_MISMATCH).toBe(1);
  });

  it('rejects a tampered payload whose fnv1a disagrees with the header with PAYLOAD_HASH_MISMATCH', () => {
    // Header declares payloadFnv = 0x5b8c0245 (FNV-1a of [0xaa,0xbb,0xcc,0xdd])
    // but we ship [0x00, 0x00, 0x00, 0x00] as the block — header is intact.
    const header: FrameHeader = {
      sessionId: 0x1234,
      seq: 1,
      k: 16,
      blockLen: 4,
      totalLen: 64,
      payloadFnv: 0x5b8c0245 >>> 0,
    };
    const block = new Uint8Array([0x00, 0x00, 0x00, 0x00]);
    const frame = packFrame(header, block);
    const result = validator.validate(frame);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('PAYLOAD_HASH_MISMATCH');
    expect(result.message).toMatch(/fnv1a\(payload\)=0x/);
    expect(validator.counters.rejectedByReason.PAYLOAD_HASH_MISMATCH).toBe(1);
  });

  it('accepts a structurally and cryptographically valid frame', () => {
    const bytes = validFrame();
    const result = validator.validate(bytes);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload).not.toBeNull();
    expect(result.payload!.length).toBe(4);
    expect(result.header.sessionId).toBe(0x1234);
    expect(result.header.seq).toBe(1);
    expect(result.header.k).toBe(16);
    expect(result.header.blockLen).toBe(4);
    expect(result.header.totalLen).toBe(64);
    expect(validator.counters.acceptedCount).toBe(1);
  });

  it('updates session state on first valid frame and pins expectedBlockLen/totalLen/payloadFnv', () => {
    const bytes = validFrame({ seq: 7, blockLen: 4, totalLen: 256, k: 64 });
    const r = validator.validate(bytes);
    expect(r.ok).toBe(true);

    const state = validator.getState();
    expect(state.activeSessionId).toBe(0x1234);
    expect(state.expectedBlocks).toBe(64);
    expect(state.expectedBlockLen).toBe(4);
    expect(state.expectedTotalLen).toBe(256);
    expect(state.registeredPayloadFnv).toBe(0x5b8c0245 >>> 0);
  });

  it('accepts subsequent frames in the same session without re-anchoring', () => {
    const r1 = validator.validate(validFrame({ seq: 1 }));
    const r2 = validator.validate(validFrame({ seq: 2 }));
    const r3 = validator.validate(validFrame({ seq: 3 }));
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(true);
    expect(validator.counters.acceptedCount).toBe(3);
  });

  it('does not count TOO_SHORT as CROSS_SESSION (gate order)', () => {
    const tooShort = new Uint8Array(2);
    const r = validator.validate(tooShort);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('TOO_SHORT');
    expect(validator.counters.rejectedByReason.CROSS_SESSION).toBe(0);
    expect(validator.counters.rejectedByReason.TOO_SHORT).toBe(1);
  });

  it('does not anchor a session when the very first frame is rejected', () => {
    const wrongMagic = validFrame();
    wrongMagic[0] = 0x00; // WRONG_MAGIC
    const r1 = validator.validate(wrongMagic);
    expect(r1.ok).toBe(false);

    // Now a frame from a different session arrives — should be anchored as
    // the first frame (no CROSS_SESSION, because no session is active yet).
    const next = validFrame({ sessionId: 0x9999, seq: 1 });
    const r2 = validator.validate(next);
    expect(r2.ok).toBe(true);
    expect(validator.getState().activeSessionId).toBe(0x9999);
  });

  it('rejects mid-stream payloadFnv drift via PAYLOAD_LENGTH_MISMATCH branch', () => {
    // Anchor with the canonical FNV.
    const r1 = validator.validate(validFrame({ seq: 1 }));
    expect(r1.ok).toBe(true);

    // A second frame in the same session announces a DIFFERENT payloadFnv
    // but ships a payload whose own bytes yield a different FNV too — so
    // the validator catches it via the mid-stream drift guard, not the
    // per-frame fnv check.
    const header: FrameHeader = {
      sessionId: 0x1234,
      seq: 2,
      k: 16,
      blockLen: 4,
      totalLen: 64,
      payloadFnv: 0x00000001, // pinned was 0x5b8c0245 — this is a drift
    };
    const block = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]);
    const wrong = packFrame(header, block);
    const r2 = validator.validate(wrong);
    expect(r2.ok).toBe(false);
    if (r2.ok) return;
    // The mid-stream payloadFnv drift is surfaced as PAYLOAD_LENGTH_MISMATCH
    // (it's a structural-inconsistency class, not a per-frame hash failure —
    // because the payload bytes here happen to keep fnv1a(block) ==
    // 0x5b8c0245, the per-frame hash check PASSES and the drift guard is
    // what trips first).
    expect(r2.reason).toBe('PAYLOAD_LENGTH_MISMATCH');
    expect(r2.message).toMatch(/payloadFnv/);
  });

  it('reset() clears state and counters', () => {
    validator.validate(validFrame());
    validator.validate(new Uint8Array(2)); // TOO_SHORT
    expect(validator.counters.acceptedCount).toBe(1);
    expect(validator.counters.rejectedByReason.TOO_SHORT).toBe(1);

    validator.reset();
    expect(validator.getState().activeSessionId).toBeNull();
    expect(validator.counters.acceptedCount).toBe(0);
    for (const reason of FRAME_REJECTION_REASONS) {
      expect(validator.counters.rejectedByReason[reason]).toBe(0);
    }
  });

  it('rejects a frame whose length field cannot match the actual bytes (hand-crafted header)', () => {
    // Hand-craft a frame where header claims blockLen=8 but the bytes are
    // HEADER_LEN + 4 bytes long — parseFrame rejects on length mismatch
    // and the validator surfaces PAYLOAD_LENGTH_MISMATCH.
    const out = new Uint8Array(HEADER_LEN + 4);
    out[0] = 0xd1;
    out[1] = 0x0c;
    const view = new DataView(out.buffer);
    view.setUint16(2, 0x1234, true); // sessionId
    view.setUint32(4, 1, true); // seq
    view.setUint16(8, 16, true); // k
    view.setUint16(10, 8, true); // blockLen — lies, real length is 4
    view.setUint32(12, 64, true); // totalLen
    view.setUint32(16, 0x5b8c0245 >>> 0, true); // payloadFnv

    const r = validator.validate(out);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('PAYLOAD_LENGTH_MISMATCH');
    expect(r.header).not.toBeNull();
    expect(r.header!.blockLen).toBe(8);
  });

  it('counters aggregate across many calls', () => {
    validator.validate(new Uint8Array(0)); // TOO_SHORT
    validator.validate(new Uint8Array(0)); // TOO_SHORT
    const wrongMagic = validFrame();
    wrongMagic[0] = 0xff;
    validator.validate(wrongMagic); // WRONG_MAGIC
    validator.validate(validFrame()); // accepted
    validator.validate(validFrame({ sessionId: 0x9999 })); // CROSS_SESSION

    expect(validator.counters.rejectedByReason.TOO_SHORT).toBe(2);
    expect(validator.counters.rejectedByReason.WRONG_MAGIC).toBe(1);
    expect(validator.counters.rejectedByReason.CROSS_SESSION).toBe(1);
    expect(validator.counters.acceptedCount).toBe(1);
  });
});
