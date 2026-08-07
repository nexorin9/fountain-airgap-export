import { z } from 'zod';
import type { EvidenceManifest } from './manifest.js';

const SENSITIVE = /(住院号|处方号|患者姓名|身份证号|患者姓名|patient\s*name)/i;
const SENSITIVE_NUMBER = /\b\d{8,}\b/;

const field = (label: string) => z.string().trim().min(1, `${label} 不能为空`).max(64, `${label} 不得超过 64 个字符`)
  .refine((value) => !SENSITIVE.test(value) && !SENSITIVE_NUMBER.test(value), `${label} 含疑似敏感标识，请改用脱敏类目`);

export const EvidenceManifestSchema = z.object({
  sourceSystem: field('sourceSystem'),
  sourceVersion: field('sourceVersion'),
  capturedAt: z.string().datetime({ offset: true, message: 'capturedAt 必须是带时区的 ISO 8601 时间' }),
  templateType: z.enum(['list', 'rectify', 'selfCheck', 'adverseEvent']),
  payloadLength: z.number().int().nonnegative(),
  hashAlgorithm: z.literal('FNV-1a'),
  payloadFNV: z.number().int().nonnegative().max(0xffffffff),
});

export type ManifestValidationIssue = { path: string; code: string; message: string; suggestion: string };

export function validateEvidenceManifest(value: unknown): EvidenceManifest {
  const result = EvidenceManifestSchema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues.map((issue) => ({
    path: issue.path.join('.') || '(root)',
    code: issue.code,
    message: issue.message,
    suggestion: issue.code === 'invalid_type' ? '补齐字段并使用正确的数据类型' : '请使用脱敏类目并按 README 的字段约束修正',
  }));
  throw new ManifestSchemaError(issues);
}

export class ManifestSchemaError extends Error {
  constructor(public readonly issues: ManifestValidationIssue[]) {
    super(`manifest schema rejected: ${issues.map((item) => `${item.path}: ${item.message}`).join('; ')}`);
    this.name = 'ManifestSchemaError';
  }
}
