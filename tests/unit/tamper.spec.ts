import { describe, expect, it } from 'vitest';
import { buildAuditBundleJson } from '../../src/evidence/audit-export.js';
import { buildManifest } from '../../src/evidence/manifest.js';
import { SessionLedger } from '../../src/core/session.js';
import { fnv1a, packFrame, parseFrame } from '../../src/core/protocol.js';
import { FrameValidator } from '../../src/receiver/frame-validator.js';
import { tamperFrame } from '../fixtures/injectors/tamper.mjs';

const SESSION_ID = 0x2121;
const BLOCK = new Uint8Array([0x10, 0x20, 0x30, 0x40]);

function makeFrame(seq: number): Uint8Array {
  return packFrame(
    {
      sessionId: SESSION_ID,
      seq,
      k: 4,
      blockLen: BLOCK.length,
      totalLen: BLOCK.length * 4,
      payloadFnv: fnv1a(BLOCK),
    },
    BLOCK,
  );
}

function validateWithLedger(bytes: Uint8Array): {
  ledger: SessionLedger;
  result: ReturnType<FrameValidator['validate']>;
} {
  const ledger = new SessionLedger();
  ledger.startSession(SESSION_ID);
  const validator = new FrameValidator(undefined, undefined, ledger);
  return { ledger, result: validator.validate(bytes) };
}

function makeEvidencePayload(byteLength = 64): Uint8Array {
  const bytes = new Uint8Array(byteLength);
  new DataView(bytes.buffer).setUint32(0, 0x4d414e46, true);
  for (let i = 4; i < bytes.length; i++) bytes[i] = (i * 17 + 3) & 0xff;
  return bytes;
}

describe('T21 · deterministic tamper injector', () => {
  it('covers payload-only tampering and records PAYLOAD_HASH_MISMATCH', () => {
    const frame = makeFrame(101);
    const tampered = tamperFrame(frame, {
      tamperByteOffset: 1,
      tamperPattern: 0x80,
      keepHeader: true,
    });
    const parsed = parseFrame(tampered);
    expect(parsed).not.toBeNull();
    expect(parsed!.header.payloadFnv).toBe(fnv1a(BLOCK));
    expect(fnv1a(parsed!.block)).not.toBe(parsed!.header.payloadFnv);

    const { ledger, result } = validateWithLedger(tampered);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('PAYLOAD_HASH_MISMATCH');
    expect(ledger.getDetailedStats(SESSION_ID).tamperDetected).toBe(1);
    expect(ledger.getDetailedStats(SESSION_ID).tamperedFrameSeqs).toEqual([101]);
  });

  it('covers hash-header-only tampering without changing payload bytes', () => {
    const frame = makeFrame(102);
    const tampered = tamperFrame(frame, {
      tamperByteOffset: null,
      tamperPattern: 0xa5,
      keepHeader: false,
    });
    const parsed = parseFrame(tampered);
    expect(parsed).not.toBeNull();
    expect(Array.from(parsed!.block)).toEqual(Array.from(BLOCK));
    expect(parsed!.header.payloadFnv).toBe(0xa5a5a5a5 >>> 0);
    expect(fnv1a(parsed!.block)).not.toBe(parsed!.header.payloadFnv);

    const { ledger, result } = validateWithLedger(tampered);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('PAYLOAD_HASH_MISMATCH');
    expect(ledger.getDetailedStats(SESSION_ID).tamperedFrameSeqs).toEqual([102]);
  });

  it('covers simultaneous header and payload tampering', () => {
    const frame = makeFrame(103);
    const tampered = tamperFrame(frame, {
      tamperByteOffset: 3,
      tamperPattern: 0x3c,
      keepHeader: false,
    });
    const parsed = parseFrame(tampered);
    expect(parsed).not.toBeNull();
    expect(Array.from(parsed!.block)).not.toEqual(Array.from(BLOCK));
    expect(parsed!.header.payloadFnv).toBe(0x3c3c3c3c >>> 0);

    const { ledger, result } = validateWithLedger(tampered);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('PAYLOAD_HASH_MISMATCH');
    expect(ledger.getDetailedStats(SESSION_ID)).toMatchObject({
      tamperDetected: 1,
      tamperedFrameSeqs: [103],
    });
  });

  it('does not mutate the source and rejects invalid injector options', () => {
    const frame = makeFrame(104);
    const snapshot = Uint8Array.from(frame);
    tamperFrame(frame, { tamperByteOffset: 0, tamperPattern: 1 });
    expect(Array.from(frame)).toEqual(Array.from(snapshot));
    expect(() => tamperFrame(frame, { tamperByteOffset: 99 })).toThrow(/payload range/);
    expect(() => tamperFrame(frame, { tamperPattern: 0 })).toThrow(/non-zero byte/);
  });
});

describe('T21 · tamper audit trail', () => {
  it('exports tamper count and rejected frame sequence list with a valid final payload', async () => {
    const ledger = new SessionLedger();
    ledger.startSession(SESSION_ID);
    ledger.recordTamper(SESSION_ID, 101);
    ledger.recordTamper(SESSION_ID, 103);
    ledger.recordTamper(SESSION_ID, 101); // repeated scan: count increments, seq list remains unique

    const details = ledger.getDetailedStats(SESSION_ID);
    const payload = makeEvidencePayload();
    const manifest = buildManifest(payload, {
      sourceSystem: '院内脱敏导出',
      sourceVersion: '1.0',
      capturedAt: '2026-08-07T00:00:00Z',
      templateType: 'list',
    });
    const { bundle } = await buildAuditBundleJson(
      payload,
      manifest,
      {
        collected: details.collected,
        deduped: details.deduped,
        reordered: details.reordered,
        tamperDetected: details.tamperDetected,
        tamperedFrameSeqs: details.tamperedFrameSeqs,
        lastSeq: details.lastSeq,
      },
      [],
      [],
      'tamper-audit-session',
    );

    expect(bundle.frame_stats.tamperDetected).toBe(3);
    expect(bundle.frame_stats.tamperedFrameSeqs).toEqual([101, 103]);
    details.tamperedFrameSeqs.push(999);
    expect(bundle.frame_stats.tamperedFrameSeqs).toEqual([101, 103]);
  });
});
