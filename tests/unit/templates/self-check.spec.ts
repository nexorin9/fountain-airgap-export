/**
 * 自查报告脱敏模板 · 单元测试
 *
 * 覆盖矩阵：
 *   - 尺寸范围（512 KiB / 1 MiB / 2 MiB）
 *   - 字段存在（section / indicator / result / owner）
 *   - 敏感词拒绝
 *   - result 枚举（三态：符合 / 部分符合 / 不符合）
 *   - 字节精确性
 */

import { describe, expect, it } from 'vitest';
import {
  generate,
  SELF_CHECK_INDICATORS,
  SELF_CHECK_LABEL,
  SELF_CHECK_OWNERS,
  SELF_CHECK_RESULTS,
  SELF_CHECK_SECTIONS,
  selfCheckRow,
} from '../../../src/evidence/templates/self-check.js';
import { SENSITIVE_PATTERN } from '../../../src/evidence/templates/_shared.js';

const SIZES = [
  { name: '512k', bytes: 512 * 1024 },
  { name: '1m', bytes: 1024 * 1024 },
  { name: '2m', bytes: 2 * 1024 * 1024 },
] as const;

describe('evidence/templates/self-check', () => {
  describe('size coverage', () => {
    it.each(SIZES)('produces exact $name bytes ($bytes)', ({ name, bytes }) => {
      expect(name).toBeTruthy();
      const payload = generate({ targetBytes: bytes, templateType: 'selfCheck' });
      expect(payload.byteLength).toBe(bytes);
    });
  });

  describe('header + field presence', () => {
    it('header carries template metadata + desensitized note', () => {
      const text = new TextDecoder().decode(generate({ targetBytes: 4096, templateType: 'selfCheck' }));
      expect(text).toContain(`# ${SELF_CHECK_LABEL}`);
      expect(text).toContain('template=selfCheck');
      expect(text).toContain('note=desensitized');
      expect(text).toContain(`sections=${SELF_CHECK_SECTIONS.length}`);
      expect(text).toContain(`indicators=${SELF_CHECK_INDICATORS.length}`);
    });

    it('first row has all required fields', () => {
      const row = selfCheckRow(
        0,
        SELF_CHECK_SECTIONS[0],
        SELF_CHECK_INDICATORS[0],
        SELF_CHECK_RESULTS[0],
        SELF_CHECK_OWNERS[0],
      );
      const parsed = JSON.parse(row);
      expect(parsed).toMatchObject({
        template: SELF_CHECK_LABEL,
        row: 0,
        section: SELF_CHECK_SECTIONS[0],
        indicator: SELF_CHECK_INDICATORS[0],
        evidence: '<EXAMPLE_EVIDENCE>',
        result: SELF_CHECK_RESULTS[0],
        owner: SELF_CHECK_OWNERS[0],
        status: '待人工复核',
      });
    });
  });

  describe('enum constraints', () => {
    it('result is three-state enum', () => {
      expect(SELF_CHECK_RESULTS).toEqual(['符合', '部分符合', '不符合']);
    });

    it('all sections and indicators are non-empty Chinese strings', () => {
      for (const s of SELF_CHECK_SECTIONS) expect(s.length).toBeGreaterThan(0);
      for (const i of SELF_CHECK_INDICATORS) expect(i.length).toBeGreaterThan(0);
    });
  });

  describe('sensitive field rejection', () => {
    it.each(['某住院号', '处方号 ABC', 'patient_id=123', '患者姓名 王五'])('rejects section %s', (bad) => {
      expect(() => selfCheckRow(1, bad, SELF_CHECK_INDICATORS[0], SELF_CHECK_RESULTS[0], SELF_CHECK_OWNERS[0])).toThrow(/sensitive/);
    });

    it('rejects indicator containing sensitive keyword', () => {
      expect(() => selfCheckRow(1, SELF_CHECK_SECTIONS[0], '某住院号', SELF_CHECK_RESULTS[0], SELF_CHECK_OWNERS[0])).toThrow(/sensitive/);
    });

    it('generated payload never contains sensitive keywords', () => {
      const text = new TextDecoder().decode(generate({ targetBytes: 64 * 1024, templateType: 'selfCheck' }));
      expect(SENSITIVE_PATTERN.test(text)).toBe(false);
    });
  });

  describe('determinism + boundary', () => {
    it('same params produce identical bytes', () => {
      const a = generate({ targetBytes: 4096, templateType: 'selfCheck' });
      const b = generate({ targetBytes: 4096, templateType: 'selfCheck' });
      expect(a).toEqual(b);
    });

    it('rejects targetBytes too small', () => {
      expect(() => generate({ targetBytes: 10, templateType: 'selfCheck' })).toThrow(/targetBytes/);
    });
  });
});