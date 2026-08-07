/**
 * 评审清单脱敏模板 · 单元测试
 *
 * 覆盖矩阵：
 *   - 尺寸范围（512 KiB / 1 MiB / 2 MiB）
 *   - 字段存在（template / row / category / evidence / owner / status）
 *   - 敏感词拒绝（住院号 / 处方号 / 患者姓名 / 身份证号 / patient name）
 *   - 字节精确性（输出 byteLength 必须等于 targetBytes）
 */

import { describe, expect, it } from 'vitest';
import {
  generate,
  REVIEW_LIST_CATEGORIES,
  REVIEW_LIST_LABEL,
  REVIEW_LIST_OWNERS,
  reviewListRow,
} from '../../../src/evidence/templates/review-list.js';
import { SENSITIVE_PATTERN } from '../../../src/evidence/templates/_shared.js';

const SIZES = [
  { name: '512k', bytes: 512 * 1024 },
  { name: '1m', bytes: 1024 * 1024 },
  { name: '2m', bytes: 2 * 1024 * 1024 },
] as const;

describe('evidence/templates/review-list', () => {
  describe('size coverage', () => {
    it.each(SIZES)('produces exact $name bytes ($bytes)', ({ name, bytes }) => {
      expect(name).toBeTruthy();
      const payload = generate({ targetBytes: bytes, templateType: 'list' });
      expect(payload).toBeInstanceOf(Uint8Array);
      expect(payload.byteLength).toBe(bytes);
    });
  });

  describe('header + field presence', () => {
    it('contains template label in header', () => {
      const bytes = generate({ targetBytes: 8192, templateType: 'list' });
      const text = new TextDecoder().decode(bytes);
      expect(text).toContain(`# ${REVIEW_LIST_LABEL}`);
      expect(text).toContain('template=list');
      expect(text).toContain('note=desensitized');
    });

    it('contains <EXAMPLE_EVIDENCE> placeholders throughout', () => {
      const bytes = generate({ targetBytes: 8192, templateType: 'list' });
      const text = new TextDecoder().decode(bytes);
      // 至少出现 5 次（header note + 每条 row + pad）
      const matches = text.match(/<EXAMPLE_EVIDENCE>/g) ?? [];
      expect(matches.length).toBeGreaterThanOrEqual(5);
    });

    it('first parsed row contains expected field keys', () => {
      const rowJson = reviewListRow(0, REVIEW_LIST_CATEGORIES[0], REVIEW_LIST_OWNERS[0]);
      const parsed = JSON.parse(rowJson);
      expect(parsed).toMatchObject({
        template: REVIEW_LIST_LABEL,
        row: 0,
        category: REVIEW_LIST_CATEGORIES[0],
        evidence: '<EXAMPLE_EVIDENCE>',
        owner: REVIEW_LIST_OWNERS[0],
        status: '待人工复核',
      });
      expect(parsed).toHaveProperty('note');
    });
  });

  describe('sensitive field rejection', () => {
    it.each([
      '某住院号',
      'patient name: 张三',
      'PATIENT_ID: Z000123',
      '处方号 XYZ',
      '真实身份证号 110101199001011234',
    ])('rejects category containing %s', (bad) => {
      expect(() => reviewListRow(1, bad, REVIEW_LIST_OWNERS[0])).toThrow(/sensitive/);
    });

    it.each(['某住院号', 'patientName', '处方号'])('rejects owner containing %s', (bad) => {
      expect(() => reviewListRow(1, REVIEW_LIST_CATEGORIES[0], bad)).toThrow(/sensitive/);
    });

    it('rejects when sourceSystem contains sensitive keyword', () => {
      expect(() => generate({ targetBytes: 1024, templateType: 'list', sourceSystem: '某住院号系统' })).toThrow(/sensitive/);
    });

    it('generated payload never contains sensitive keywords', () => {
      const bytes = generate({ targetBytes: 64 * 1024, templateType: 'list' });
      const text = new TextDecoder().decode(bytes);
      expect(SENSITIVE_PATTERN.test(text)).toBe(false);
    });
  });

  describe('determinism + boundary', () => {
    it('same seed produces identical bytes', () => {
      const a = generate({ targetBytes: 4096, templateType: 'list' });
      const b = generate({ targetBytes: 4096, templateType: 'list' });
      expect(a).toEqual(b);
    });

    it('rejects targetBytes below MIN', () => {
      expect(() => generate({ targetBytes: 63, templateType: 'list' })).toThrow(/targetBytes/);
    });

    it('rejects non-integer targetBytes', () => {
      expect(() => generate({ targetBytes: 1024.5, templateType: 'list' })).toThrow(/targetBytes/);
    });
  });
});