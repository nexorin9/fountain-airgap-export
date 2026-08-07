import { describe, expect, it } from "vitest";
import { LTDecoder, LTEncoder } from "../../src/core/fountain";

const payload = Uint8Array.from({ length: 37 }, (_, i) => (i * 17 + 3) & 255);

describe("fountain golden behavior", () => {
  it("keeps deterministic encoded bytes", () => {
    const encoder = new LTEncoder(payload, 10, 91);
    expect([...encoder.encode(7)]).toEqual([173, 190, 207, 224, 241, 2, 19, 36, 53, 70]);
  });
  it("peels frames back to the original payload", () => {
    const encoder = new LTEncoder(payload, 10, 91);
    const decoder = new LTDecoder(encoder.k, 10, 91, payload.length);
    for (let seq = 0; seq < 80 && !decoder.isComplete; seq++) decoder.addFrame(seq, encoder.encode(seq));
    expect(decoder.isComplete).toBe(true);
    expect(decoder.assemble()).toEqual(payload);
  });
  it("counts duplicate frames", () => {
    const encoder = new LTEncoder(payload, 10, 91);
    const decoder = new LTDecoder(encoder.k, 10, 91, payload.length);
    const frame = encoder.encode(0);
    decoder.addFrame(0, frame); decoder.addFrame(0, frame);
    expect(decoder.framesDup).toBe(1);
  });
});
