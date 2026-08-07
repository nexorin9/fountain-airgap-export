import { describe, expect, it } from 'vitest';
import { unzlibSync } from 'fflate';
import {
  AuditExportError,
  buildAuditBundleJson,
  buildAuditBundleZip,
  serializeAuditBundleJson,
  type PeelStep,
  type Receipt,
  type SessionStats,
} from '../../src/evidence/audit-export.js';
import { buildManifest, type EvidenceManifest } from '../../src/evidence/manifest.js';

const MANIFEST_OPTS = {
  sourceSystem: '院内脱敏导出',
  sourceVersion: '1.0',
  capturedAt: '2026-08-07T00:00:00Z',
  templateType: 'list' as const,
};

// 生成合法 payload：4 字节 magic 'MANF' + 4 字节填充
function makePayload(byteLength = 64): Uint8Array {
  const buf = new Uint8Array(byteLength);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 0x4d414e46, true); // 'MANF' little-endian
  for (let i = 4; i < byteLength; i++) buf[i] = (i * 31) & 0xff;
  return buf;
}

const STATS_OK: SessionStats = {
  collected: 1024,
  deduped: 7,
  reordered: 3,
  tamperDetected: 0,
  tamperedFrameSeqs: [],
  lastSeq: 1024,
};

const STEPS: PeelStep[] = [
  { frameSeq: 1, indices: [0, 4], blockLen: 32, peelOrder: 1, peelTime: 12 },
  { frameSeq: 2, indices: [1, 3], blockLen: 32, peelOrder: 2, peelTime: 19 },
];

const RECEIPTS: Receipt[] = [
  { signedBy: 'inspector-张三', signedAt: '2026-08-07T01:00:00Z', state: 'signed', comment: '脱敏样例 OK' },
];

describe('evidence audit-export (JSON)', () => {
  it('builds a JSON bundle with required fields', async () => {
    const payload = makePayload(128);
    const manifest: EvidenceManifest = buildManifest(payload, MANIFEST_OPTS);
    const { bundle } = await buildAuditBundleJson(payload, manifest, STATS_OK, STEPS, RECEIPTS, 'session-001');
    expect(bundle.payload_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(bundle.payload_fnv1a).toBe(manifest.payloadFNV);
    expect(bundle.session_id).toBe('session-001');
    expect(bundle.frame_stats).toEqual(STATS_OK);
    expect(bundle.peel_steps).toEqual(STEPS);
    expect(bundle.receipts).toEqual(RECEIPTS);
    expect(bundle.manifest).toEqual(manifest);
    expect(bundle.created_at).toMatch(/T/);
    expect(serializeAuditBundleJson(bundle)).toContain('payload_sha256');
  });

  it('rejects when payload magic is wrong', async () => {
    const payload = makePayload(64);
    const manifest: EvidenceManifest = buildManifest(payload, MANIFEST_OPTS);
    const bad = new Uint8Array([0xde, 0xad, 0xbe, 0xef, ...payload.slice(4)]);
    await expect(buildAuditBundleJson(bad, manifest, STATS_OK, STEPS, RECEIPTS, 's'))
      .rejects.toBeInstanceOf(AuditExportError);
  });

  it('rejects when payload hash mismatches manifest', async () => {
    const payload = makePayload(64);
    const manifest: EvidenceManifest = buildManifest(payload, MANIFEST_OPTS);
    const tampered = new Uint8Array(payload);
    tampered[10] ^= 0xff;
    await expect(buildAuditBundleJson(tampered, manifest, STATS_OK, STEPS, RECEIPTS, 's'))
      .rejects.toThrow(/hash/);
  });

  it('rejects when session stats indicate cross-session mix', async () => {
    const payload = makePayload(64);
    const manifest: EvidenceManifest = buildManifest(payload, MANIFEST_OPTS);
    const mixed: SessionStats = { ...STATS_OK, crossSessionMixed: true };
    await expect(buildAuditBundleJson(payload, manifest, mixed, STEPS, RECEIPTS, 's'))
      .rejects.toThrow(/cross-session/);
  });
});

describe('evidence audit-export (ZIP)', () => {
  it('builds a ZIP with manifest.json + payload.bin + audit.json', async () => {
    const payload = makePayload(96);
    const manifest: EvidenceManifest = buildManifest(payload, MANIFEST_OPTS);
    const { bytes, entries } = await buildAuditBundleZip(payload, manifest, STATS_OK, STEPS, RECEIPTS, 'session-zip-1');
    expect(bytes.byteLength).toBeGreaterThan(0);
    expect(entries.payload).toBe('payload.bin');

    // 用 unzlibSync 验证 ZIP 是合法的（fflate 提供 unzipSync 是同步 API；用 try/catch 检查 zip 魔数）
    // PK\x03\x04 是 zip magic
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes[2]).toBe(0x03);
    expect(bytes[3]).toBe(0x04);
    // 简单 sanity：解压不应抛错
    const { unzipSync } = await import('fflate');
    const unzipped = unzipSync(bytes);
    expect(unzipped['manifest.json']).toBeDefined();
    expect(unzipped['payload.bin']).toBeDefined();
    expect(unzipped['audit.json']).toBeDefined();
    const auditStr = new TextDecoder().decode(unzipped['audit.json']);
    expect(auditStr).toContain('payload_sha256');
    expect(auditStr).toContain('tamperedFrameSeqs');
    expect(auditStr).toContain('session-zip-1');
  });

  it('rejects ZIP build on integrity violation', async () => {
    const payload = makePayload(64);
    const manifest: EvidenceManifest = buildManifest(payload, MANIFEST_OPTS);
    await expect(buildAuditBundleZip(new Uint8Array([1, 2, 3]), manifest, STATS_OK, STEPS, RECEIPTS, 's'))
      .rejects.toBeInstanceOf(AuditExportError);
  });
});