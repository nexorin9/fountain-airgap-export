import { describe, expect, it } from 'vitest';
import { buildManifest, validateManifest } from '../../src/evidence/manifest.js';
import { templates } from '../../src/evidence/templates.js';

const opts = { sourceSystem: '院内脱敏导出', sourceVersion: '1.0', capturedAt: '2026-08-07T00:00:00Z', templateType: 'list' as const };

describe('evidence manifest', () => {
  it.each(Object.entries(templates))('builds %s template with verifiable metadata', (name, make) => {
    const payload = make(512);
    const manifest = buildManifest(payload, { ...opts, templateType: name as keyof typeof templates });
    expect(payload).toHaveLength(512);
    expect(manifest.payloadLength).toBe(512);
    expect(manifest.payloadFNV).toBeTypeOf('number');
    expect(new TextDecoder().decode(payload)).toContain('<EXAMPLE_EVIDENCE>');
    expect(validateManifest(manifest)).toEqual(manifest);
  });

  it('rejects missing fields', () => expect(() => validateManifest({ payloadLength: 1 })).toThrow(/sourceSystem/));
  it('rejects sensitive metadata', () => expect(() => buildManifest(new Uint8Array([1]), { ...opts, sourceSystem: '患者姓名' })).toThrow(/sensitive/));
});
