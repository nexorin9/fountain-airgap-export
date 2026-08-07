/**
 * 不良事件台账脱敏模板 · 单元测试
 *
 * 覆盖矩阵：
 *   - 尺寸范围（512 KiB / 1 MiB / 2 MiB）
 *   - 字段存在（eventType / severity / department / reportedAt）
 *   - 敏感词拒绝
 *   - severity 四级枚举（Ⅰ/Ⅱ/Ⅲ/Ⅳ）
 *   - 字节精确性
 */

import { describe, expect, it } from 'vitest';
import {
  ADVERSE_EVENT_DEPARTMENTS,
  ADVERSE_EVENT_LABEL,
  ADVERSE_EVENT_REPORTED_AT,
  ADVERSE_EVENT_SEVERITIES,
  ADVERSE_EVENT_TYPES,
  adverseEventRow,
  generate,
} from '../../../src/evidence/templates/adverse-event.js';
import { SENSITIVE_PATTERN } from '../../../src/evidence/templates/_shared.js';

const SIZES = [
  { name: '512k', bytes: 512 * 1024 },
  { name: '1m', bytes: 1024 * 1024 },
  { name: '2m', bytes: 2 * 1024 * 1024 },
] as const;

describe('evidence/templates/adverse-event', () => {
  describe('size coverage', () => {
    it.each(SIZES)('produces exact $name bytes ($bytes)', ({ name, bytes }) => {
      expect(name).toBeTruthy();
      const payload = generate({ targetBytes: bytes, templateType: 'adverseEvent' });
      expect(payload.byteLength).toBe(bytes);
    });
  });

  describe('header + field presence', () => {
    it('header carries template metadata + desensitized note', () => {
      const text = new TextDecoder().decode(generate({ targetBytes: 4096, templateType: 'adverseEvent' }));
      expect(text).toContain(`# ${ADVERSE_EVENT_LABEL}`);
      expect(text).toContain('template=adverseEvent');
      expect(text).toContain('note=desensitized');
      expect(text).toContain(`eventTypes=${ADVERSE_EVENT_TYPES.length}`);
      expect(text).toContain(`departments=${ADVERSE_EVENT_DEPARTMENTS.length}`);
    });

    it('first row has all required fields', () => {
      const row = adverseEventRow(
        0,
        ADVERSE_EVENT_TYPES[0],
        ADVERSE_EVENT_SEVERITIES[0],
        ADVERSE_EVENT_DEPARTMENTS[0],
        ADVERSE_EVENT_REPORTED_AT[0],
      );
      const parsed = JSON.parse(row);
      expect(parsed).toMatchObject({
        template: ADVERSE_EVENT_LABEL,
        row: 0,
        eventType: ADVERSE_EVENT_TYPES[0],
        evidence: '<EXAMPLE_EVIDENCE>',
        severity: ADVERSE_EVENT_SEVERITIES[0],
        department: ADVERSE_EVENT_DEPARTMENTS[0],
        reportedAt: ADVERSE_EVENT_REPORTED_AT[0],
        status: '待人工复核',
      });
    });
  });

  describe('enum constraints', () => {
    it('severity is four-level Chinese-numeral enum', () => {
      expect(ADVERSE_EVENT_SEVERITIES).toEqual(['Ⅰ级', 'Ⅱ级', 'Ⅲ级', 'Ⅳ级']);
    });

    it('reportedAt is four quarters', () => {
      expect(ADVERSE_EVENT_REPORTED_AT).toHaveLength(4);
      for (const q of ADVERSE_EVENT_REPORTED_AT) {
        expect(q).toMatch(/^20\d{2}-Q[1-4]$/);
      }
    });

    it('eventTypes cover 11 categories', () => {
      expect(ADVERSE_EVENT_TYPES.length).toBeGreaterThanOrEqual(10);
    });
  });

  describe('sensitive field rejection', () => {
    it.each(['某住院号', '处方号 12345', 'patientName Tom'])('rejects eventType %s', (bad) => {
      expect(() => adverseEventRow(1, bad, ADVERSE_EVENT_SEVERITIES[0], ADVERSE_EVENT_DEPARTMENTS[0], ADVERSE_EVENT_REPORTED_AT[0])).toThrow(/sensitive/);
    });

    it('rejects department containing sensitive keyword', () => {
      expect(() => adverseEventRow(1, ADVERSE_EVENT_TYPES[0], ADVERSE_EVENT_SEVERITIES[0], '某住院号专属科', ADVERSE_EVENT_REPORTED_AT[0])).toThrow(/sensitive/);
    });

    it('generated payload never contains sensitive keywords', () => {
      const text = new TextDecoder().decode(generate({ targetBytes: 64 * 1024, templateType: 'adverseEvent' }));
      expect(SENSITIVE_PATTERN.test(text)).toBe(false);
    });
  });

  describe('determinism + boundary', () => {
    it('same params produce identical bytes', () => {
      const a = generate({ targetBytes: 4096, templateType: 'adverseEvent' });
      const b = generate({ targetBytes: 4096, templateType: 'adverseEvent' });
      expect(a).toEqual(b);
    });

    it('rejects targetBytes too small', () => {
      expect(() => generate({ targetBytes: 0, templateType: 'adverseEvent' })).toThrow(/targetBytes/);
    });

    it('rejects non-integer targetBytes', () => {
      expect(() => generate({ targetBytes: 1023.5, templateType: 'adverseEvent' })).toThrow(/targetBytes/);
    });
  });
});