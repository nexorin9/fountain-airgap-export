import { describe, expect, it } from 'vitest';
import { ManifestSchemaError, validateEvidenceManifest } from '../../src/evidence/manifest-schema';

const valid = {
  sourceSystem: '病案室脱敏导出', sourceVersion: 'v1', capturedAt: '2026-08-07T00:00:00Z',
  templateType: 'list', payloadLength: 12, hashAlgorithm: 'FNV-1a', payloadFNV: 123,
};

describe('EvidenceManifestSchema', () => {
  it('accepts a complete manifest and preserves its fields', () => {
    expect(validateEvidenceManifest(valid)).toEqual(valid);
  });

  it.each([
    ['missing sourceSystem', { ...valid, sourceSystem: undefined }],
    ['wrong payloadLength type', { ...valid, payloadLength: '12' }],
    ['invalid template', { ...valid, templateType: 'diagnosis' }],
  ])('rejects %s with field diagnostics', (_label, value) => {
    expect(() => validateEvidenceManifest(value)).toThrow(ManifestSchemaError);
    try { validateEvidenceManifest(value); } catch (error) {
      expect(error).toBeInstanceOf(ManifestSchemaError);
      expect((error as ManifestSchemaError).issues[0]?.path).not.toBe('(root)');
      expect((error as ManifestSchemaError).issues[0]?.suggestion).toBeTruthy();
    }
  });

  it.each(['患者姓名', '住院号 12345678', 'patient name'])('rejects sensitive metadata: %s', (value) => {
    expect(() => validateEvidenceManifest({ ...valid, sourceSystem: value })).toThrow(/脱敏|敏感/);
  });
});
