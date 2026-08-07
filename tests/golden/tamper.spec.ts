import { describe, expect, it } from 'vitest';
import { fnv1a, packFrame, parseFrame } from '../../src/core/protocol.js';
import { tamperFrame } from '../fixtures/injectors/tamper.mjs';

describe('T21 · tampered payload golden gate', () => {
  it('keeps the frame parseable while the payload hash diverges from its header', () => {
    const block = new Uint8Array([0x10, 0x20, 0x30, 0x40, 0x50]);
    const declaredFnv = fnv1a(block);
    const original = packFrame(
      {
        sessionId: 0x4100,
        seq: 21,
        k: 8,
        blockLen: block.length,
        totalLen: block.length * 8,
        payloadFnv: declaredFnv,
      },
      block,
    );

    const tampered = tamperFrame(original, {
      tamperByteOffset: 2,
      tamperPattern: 0x5a,
      keepHeader: true,
    });
    const parsed = parseFrame(tampered);

    expect(parsed).not.toBeNull();
    expect(parsed!.header.seq).toBe(21);
    expect(parsed!.header.payloadFnv).toBe(declaredFnv);
    expect(fnv1a(parsed!.block)).not.toBe(parsed!.header.payloadFnv);
    expect(Array.from(original.subarray(20))).toEqual(Array.from(block));
    expect(Array.from(tampered)).not.toEqual(Array.from(original));
  });
});
