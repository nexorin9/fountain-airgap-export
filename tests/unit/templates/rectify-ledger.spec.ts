/**
 * 整改台账脱敏模板 · 单元测试
 *
 * 覆盖矩阵：
 *   - 尺寸范围（512 KiB / 1 MiB / 2 MiB）
 *   - 字段存在（issue / severity / deadline / owner）
 *   - 敏感词拒绝
 *   - severity / deadline 枚举约束
 *   - 字节精确性
 */

import { describe, expect, it } from 'vitest';
import {
  generate,
  RECTIFY_LEDGER_DEADLINES,
  RECTIFY_LEDGER_ISSUES,
  RECTIFY_LEDGER_LABEL,
  RECTIFY_LEDGER_OWNERS,
  RECTIFY_LEDGER_SEVERITIES,
  rectifyLedgerRow,
} from '../../../src/evidence/templates/rectify-ledger.js';
import { SENSITIVE_PATTERN } from '../../../src/evidence/templates/_shared.js';

const SIZES = [
  { name: '512k', bytes: 512 * 1024 },
  { name: '1m', bytes: 1024 * 1024 },
  { name: '2m', bytes: 2 * 1024 * 1024 },
] as const;

describe('evidence/templates/rectify-ledger', () => {
  describe('size coverage', () => {
    it.each(SIZES)('produces exact $name bytes ($bytes)', ({ name, bytes }) => {
      expect(name).toBeTruthy();
      const payload = generate({ targetBytes: bytes, templateType: 'rectify' });
      expect(payload.byteLength).toBe(bytes);
    });
  });

  describe('header + field presence', () => {
    it('header contains template metadata + note', () => {
      const text = new TextDecoder().decode(generate({ targetBytes: 4096, templateType: 'rectify' }));
      expect(text).toContain(`# ${RECTIFY_LEDGER_LABEL}`);
      expect(text).toContain('template=rectify');
      expect(text).toContain(`issues=${RECTIFY_LEDGER_ISSUES.length}`);
      expect(text).toContain(`owners=${RECTIFY_LEDGER_OWNERS.length}`);
    });

    it('first row contains all required fields', () => {
      const row = rectifyLedgerRow(
        0,
        RECTIFY_LEDGER_ISSUES[0],
        RECTIFY_LEDGER_OWNERS[0],
        RECTIFY_LEDGER_SEVERITIES[0],
        RECTIFY_LEDGER_DEADLINES[0],
      );
      const parsed = JSON.parse(row);
      expect(parsed).toMatchObject({
        template: RECTIFY_LEDGER_LABEL,
        row: 0,
        issue: RECTIFY_LEDGER_ISSUES[0],
        evidence: '<EXAMPLE_EVIDENCE>',
        owner: RECTIFY_LEDGER_OWNERS[0],
        severity: RECTIFY_LEDGER_SEVERITIES[0],
        deadline: RECTIFY_LEDGER_DEADLINES[0],
        status: '待人工复核',
      });
    });
  });

  describe('enum constraints', () => {
    it('exposes 3 severities and 4 deadlines', () => {
      expect(RECTIFY_LEDGER_SEVERITIES).toEqual(['一般', '较重', '严重']);
      expect(RECTIFY_LEDGER_DEADLINES).toHaveLength(4);
      for (const d of RECTIFY_LEDGER_DEADLINES) {
        expect(d).toMatch(/^20\d{2}-Q[1-4]$/);
      }
    });
  });

  describe('sensitive field rejection', () => {
    it.each(['某住院号', '处方号 12345', '患者姓名 李四'])('rejects issue %s', (bad) => {
      expect(() => rectifyLedgerRow(1, bad, RECTIFY_LEDGER_OWNERS[0], RECTIFY_LEDGER_SEVERITIES[0], RECTIFY_LEDGER_DEADLINES[0])).toThrow(/sensitive/);
    });

    it('generated payload never contains sensitive keywords', () => {
      const text = new TextDecoder().decode(generate({ targetBytes: 64 * 1024, templateType: 'rectify' }));
      expect(SENSITIVE_PATTERN.test(text)).toBe(false);
    });

    it('rejects sourceSystem sensitive override', () => {
      expect(() => generate({ targetBytes: 1024, templateType: 'rectify', sourceSystem: '某住院号' })).toThrow(/sensitive/);
    });
  });

  describe('determinism + boundary', () => {
    it('same params produce identical bytes', () => {
      const a = generate({ targetBytes: 4096, templateType: 'rectify' });
      const b = generate({ targetBytes: 4096, templateType: 'rectify' });
      expect(a).toEqual(b);
    });

    it('rejects targetBytes too small', () => {
      expect(() => generate({ targetBytes: 32, templateType: 'rectify' })).toThrow(/targetBytes/);
    });
  });
});