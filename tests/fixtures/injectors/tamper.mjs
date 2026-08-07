// Deterministic frame tamper injector used by unit and golden tests.
//
// `tamperByteOffset` is relative to the payload that starts after the fixed
// 20-byte frame header. Set it to `null` to leave the payload untouched.
// `tamperPattern` is XORed into that byte. With `keepHeader: false`, the
// payload-FNV field at header bytes 16..19 is also overwritten with the same
// repeated byte pattern. The input frame is never mutated.

export const FRAME_HEADER_LENGTH = 20;
export const PAYLOAD_FNV_OFFSET = 16;

/**
 * @typedef {Object} TamperOptions
 * @property {number | null} [tamperByteOffset=0] Payload-relative byte offset.
 * @property {number} [tamperPattern=0xff] Non-zero byte XOR/overwrite pattern.
 * @property {boolean} [keepHeader=true] Preserve the payload-FNV header field.
 */

/**
 * Flip one payload byte and, optionally, overwrite the declared payload hash.
 *
 * @param {Uint8Array} frame
 * @param {TamperOptions} [options]
 * @returns {Uint8Array}
 */
export function tamperFrame(
  frame,
  {
    tamperByteOffset = 0,
    tamperPattern = 0xff,
    keepHeader = true,
  } = {},
) {
  if (!(frame instanceof Uint8Array)) {
    throw new TypeError('frame must be a Uint8Array');
  }
  if (frame.length <= FRAME_HEADER_LENGTH) {
    throw new RangeError(`frame must contain a ${FRAME_HEADER_LENGTH}-byte header and payload`);
  }
  if (!Number.isInteger(tamperPattern) || tamperPattern < 1 || tamperPattern > 0xff) {
    throw new RangeError('tamperPattern must be a non-zero byte (1..255)');
  }
  if (
    tamperByteOffset !== null &&
    (!Number.isInteger(tamperByteOffset) ||
      tamperByteOffset < 0 ||
      tamperByteOffset >= frame.length - FRAME_HEADER_LENGTH)
  ) {
    throw new RangeError(
      `tamperByteOffset must be null or within payload range 0..${frame.length - FRAME_HEADER_LENGTH - 1}`,
    );
  }

  const tampered = Uint8Array.from(frame);
  if (tamperByteOffset !== null) {
    tampered[FRAME_HEADER_LENGTH + tamperByteOffset] ^= tamperPattern;
  }
  if (!keepHeader) {
    const repeated =
      (tamperPattern |
        (tamperPattern << 8) |
        (tamperPattern << 16) |
        (tamperPattern << 24)) >>>
      0;
    new DataView(tampered.buffer, tampered.byteOffset, tampered.byteLength).setUint32(
      PAYLOAD_FNV_OFFSET,
      repeated,
      true,
    );
  }
  return tampered;
}
