import { describe, expect, it } from 'vitest';
import {
  MANIFEST_PAYLOAD_HEADER_LEN,
  MANIFEST_PAYLOAD_MAGIC,
  MANIFEST_PAYLOAD_VERSION,
  ManifestPayloadError,
  buildManifestPayload,
  parseManifestPayload,
  parseManifestPayloadWithIso,
  type ManifestMetaInput,
} from '../../src/evidence/manifest-payload.js';

const META_BASE: ManifestMetaInput = {
  sourceSystem: '院内脱敏样例',
  sourceVersion: '1.0',
  capturedAt: '2026-08-07T00:00:00Z',
  templateType: 'list',
  payloadLength: 0, // buildManifestPayload 会用 payload.byteLength 校验
};

function makePayload(byteLength: number, seed = 0): Uint8Array {
  const buf = new Uint8Array(byteLength);
  let s = seed | 0;
  for (let i = 0; i < byteLength; i++) {
    s = (s + 0x9e3779b9) | 0;
    let v = s ^ (s >>> 16);
    v = Math.imul(v, 0x21f0aaad);
    v ^= v >>> 15;
    v = Math.imul(v, 0x735a2d97);
    v ^= v >>> 15;
    buf[i] = v >>> 0;
  }
  return buf;
}

describe('manifest-payload: build + parse round-trip', () => {
  it('preserves payload bytes verbatim and round-trips header meta', () => {
    const payload = makePayload(512);
    const meta: ManifestMetaInput = { ...META_BASE, payloadLength: 512 };
    const wrapped = buildManifestPayload(payload, meta);
    expect(wrapped.byteLength).toBe(MANIFEST_PAYLOAD_HEADER_LEN + 512);

    const { meta: parsed, payload: parsedPayload } = parseManifestPayload(wrapped);
    expect(parsed.version).toBe(MANIFEST_PAYLOAD_VERSION);
    expect(parsed.payloadLength).toBe(512);
    // capturedAt 是 u32 unix 秒，会丢掉亚秒精度
    expect(parsed.capturedAtTimestamp).toBe(Math.floor(Date.parse(meta.capturedAt) / 1000));
    expect(parsedPayload).toEqual(payload);
  });

  it('produces deterministic sourceSystemHash for the same string', () => {
    const payload = makePayload(64);
    const meta: ManifestMetaInput = { ...META_BASE, payloadLength: 64 };
    const a = parseManifestPayload(buildManifestPayload(payload, meta)).meta.sourceSystemHash;
    const b = parseManifestPayload(buildManifestPayload(payload, meta)).meta.sourceSystemHash;
    expect(a).toBe(b);
  });

  it('sourceSystemHash changes when sourceSystem changes', () => {
    const payload = makePayload(64);
    const a = parseManifestPayload(
      buildManifestPayload(payload, { ...META_BASE, payloadLength: 64 }),
    ).meta.sourceSystemHash;
    const b = parseManifestPayload(
      buildManifestPayload(payload, { ...META_BASE, sourceSystem: '评审终端', payloadLength: 64 }),
    ).meta.sourceSystemHash;
    expect(a).not.toBe(b);
  });

  it('parseManifestPayloadWithIso returns capturedAt ISO string', () => {
    const payload = makePayload(64);
    const wrapped = buildManifestPayload(payload, { ...META_BASE, payloadLength: 64 });
    const { meta, payload: p2 } = parseManifestPayloadWithIso(wrapped);
    expect(meta.capturedAt).toBe('2026-08-07T00:00:00.000Z');
    expect(p2).toEqual(payload);
  });
});

describe('manifest-payload: header byte layout (little-endian)', () => {
  it('writes magic + version + hashes as little-endian u32/u16', () => {
    const payload = makePayload(8);
    const wrapped = buildManifestPayload(payload, { ...META_BASE, payloadLength: 8 });
    const view = new DataView(wrapped.buffer);
    expect(view.getUint32(0, true)).toBe(MANIFEST_PAYLOAD_MAGIC);
    expect(view.getUint16(4, true)).toBe(MANIFEST_PAYLOAD_VERSION);
    // sourceSystemHash / capturedAtTimestamp / payloadLength 各自落到正确的 offset
    const sourceSystemHash = view.getUint32(6, true);
    const capturedAtTimestamp = view.getUint32(10, true);
    const payloadLength = view.getUint32(14, true);
    expect(sourceSystemHash).toBeGreaterThan(0);
    expect(capturedAtTimestamp).toBe(Math.floor(Date.parse(META_BASE.capturedAt) / 1000));
    expect(payloadLength).toBe(8);
  });

  it('keeps total byte length = header + payloadLength', () => {
    for (const n of [0, 1, 64, 1024, 4096]) {
      const wrapped = buildManifestPayload(makePayload(n), { ...META_BASE, payloadLength: n });
      expect(wrapped.byteLength).toBe(MANIFEST_PAYLOAD_HEADER_LEN + n);
    }
  });
});

describe('manifest-payload: rejection paths', () => {
  it('rejects when meta.payloadLength disagrees with payload.byteLength', () => {
    const payload = makePayload(64);
    expect(() => buildManifestPayload(payload, { ...META_BASE, payloadLength: 32 }))
      .toThrow(ManifestPayloadError);
  });

  it('rejects invalid capturedAt', () => {
    const payload = makePayload(8);
    expect(() => buildManifestPayload(payload, { ...META_BASE, capturedAt: 'not-a-date', payloadLength: 8 }))
      .toThrow(ManifestPayloadError);
  });

  it('parseManifestPayload throws on empty bytes', () => {
    expect(() => parseManifestPayload(new Uint8Array(0))).toThrow(/too short/);
  });

  it('parseManifestPayload throws on too-short bytes (< HEADER_LEN)', () => {
    const bytes = new Uint8Array(MANIFEST_PAYLOAD_HEADER_LEN - 1);
    expect(() => parseManifestPayload(bytes)).toThrow(/too short/);
  });

  it('parseManifestPayload throws on wrong magic', () => {
    const payload = makePayload(8);
    const wrapped = buildManifestPayload(payload, { ...META_BASE, payloadLength: 8 });
    wrapped[0] = 0xde; wrapped[1] = 0xad; wrapped[2] = 0xbe; wrapped[3] = 0xef;
    expect(() => parseManifestPayload(wrapped)).toThrow(/wrong magic/);
  });

  it('parseManifestPayload throws on unsupported version', () => {
    const payload = makePayload(8);
    const wrapped = buildManifestPayload(payload, { ...META_BASE, payloadLength: 8 });
    // version 是 u16 小端，覆盖偏移 4..5
    wrapped[4] = 0xff; wrapped[5] = 0xff;
    expect(() => parseManifestPayload(wrapped)).toThrow(/unsupported version/);
  });

  it('parseManifestPayload throws when declared payloadLength is shorter than actual bytes', () => {
    const payload = makePayload(64);
    const wrapped = buildManifestPayload(payload, { ...META_BASE, payloadLength: 64 });
    // payloadLength u32 在 offset 14..17；改为 16（远小于实际 64）
    wrapped[14] = 16; wrapped[15] = 0; wrapped[16] = 0; wrapped[17] = 0;
    expect(() => parseManifestPayload(wrapped)).toThrow(/length mismatch/);
  });

  it('parseManifestPayload throws when declared payloadLength is longer than actual bytes', () => {
    const payload = makePayload(64);
    const wrapped = buildManifestPayload(payload, { ...META_BASE, payloadLength: 64 });
    // 截断最后 8 字节，让实际负载变 56
    const truncated = wrapped.subarray(0, MANIFEST_PAYLOAD_HEADER_LEN + 56);
    expect(() => parseManifestPayload(truncated)).toThrow(/length mismatch/);
  });

  it('ManifestPayloadError exposes reason + name + composed message', () => {
    try {
      parseManifestPayload(new Uint8Array(0));
    } catch (err) {
      expect(err).toBeInstanceOf(ManifestPayloadError);
      const mpErr = err as ManifestPayloadError;
      expect(mpErr.name).toBe('ManifestPayloadError');
      expect(mpErr.reason).toMatch(/^too short/);
      expect(mpErr.message).toBe(`manifest payload rejected: ${mpErr.reason}`);
      return;
    }
    throw new Error('expected throw');
  });
});