/**
 * 飞检 / 等级评审 · 不良事件台账脱敏模板生成器
 *
 * 单条 JSON 行结构：
 *   {
 *     template: '不良事件台账',
 *     row: <序号>,
 *     eventType: '<事件类目占位>',
 *     evidence: '<EXAMPLE_EVIDENCE>',
 *     severity: 'Ⅰ级' | 'Ⅱ级' | 'Ⅲ级' | 'Ⅳ级',
 *     department: '<科室占位>',
 *     reportedAt: '2026-Q3',
 *     status: '待人工复核',
 *     note: '本行仅含类目占位，无真实住院号 / 处方号 / 患者姓名。'
 *   }
 *
 * 字段规则：
 *   - eventType / department 全部来自白名单
 *   - severity 仅四级枚举（贴近院内不良事件分级）
 *   - reportedAt 为季度占位（不暴露真实发生日期）
 *   - status 永远 '待人工复核'（要求人工复核签收）
 */

import {
  assertDesensitized,
  buildPaddedPayload,
  DEFAULT_CAPTURED_AT,
  DEFAULT_SOURCE_SYSTEM,
  type TemplateGenerateOptions,
} from './_shared.js';

const LABEL = '不良事件台账';

const EVENT_TYPES = [
  '用药安全',
  '跌倒 / 坠床',
  '压疮',
  '手术安全',
  '输血安全',
  '检验前差错',
  '影像检查差错',
  '院内感染',
  '医疗设备',
  '信息安全',
  '其他',
] as const;

const DEPARTMENTS = [
  '内科',
  '外科',
  '妇产科',
  '儿科',
  '急诊科',
  '重症医学科',
  '手术室',
  '麻醉科',
  '检验科',
  '影像科',
  '药剂科',
  '信息科',
] as const;

const SEVERITIES = ['Ⅰ级', 'Ⅱ级', 'Ⅲ级', 'Ⅳ级'] as const;

const REPORTED_AT = ['2026-Q3', '2026-Q4', '2027-Q1', '2027-Q2'] as const;

export interface AdverseEventRow {
  template: typeof LABEL;
  row: number;
  eventType: string;
  evidence: string;
  severity: typeof SEVERITIES[number];
  department: string;
  reportedAt: typeof REPORTED_AT[number];
  status: '待人工复核';
  note: string;
}

export function adverseEventRow(
  row: number,
  eventType: string,
  severity: typeof SEVERITIES[number],
  department: string,
  reportedAt: typeof REPORTED_AT[number],
): string {
  assertDesensitized('eventType', eventType);
  assertDesensitized('severity', severity);
  assertDesensitized('department', department);
  assertDesensitized('reportedAt', reportedAt);
  const record: AdverseEventRow = {
    template: LABEL,
    row,
    eventType,
    evidence: '<EXAMPLE_EVIDENCE>',
    severity,
    department,
    reportedAt,
    status: '待人工复核',
    note: '本行仅含类目占位，所有受保护字段均已脱敏。',
  };
  return JSON.stringify(record);
}

function padRow(rowIdx: number, targetBytes: number): string {
  return JSON.stringify({ template: LABEL, pad: '<EXAMPLE_EVIDENCE>', row: rowIdx, target: targetBytes }) + '\n';
}

export function generate(opts: TemplateGenerateOptions): Uint8Array {
  const targetBytes = opts.targetBytes;
  const capturedAt = opts.capturedAt ?? DEFAULT_CAPTURED_AT;
  const sourceSystem = opts.sourceSystem ?? DEFAULT_SOURCE_SYSTEM;

  assertDesensitized('sourceSystem', sourceSystem);
  assertDesensitized('capturedAt', capturedAt);

  const header =
    `# ${LABEL}\n` +
    `template=${opts.templateType}; size=${targetBytes}\n` +
    `source=${sourceSystem}\n` +
    `capturedAt=${capturedAt}\n` +
    `note=desensitized; eventTypes=${EVENT_TYPES.length}; departments=${DEPARTMENTS.length}\n`;

  const sampleRow = adverseEventRow(0, EVENT_TYPES[0], SEVERITIES[0], DEPARTMENTS[0], REPORTED_AT[0]) + '\n';

  return buildPaddedPayload(targetBytes, header, sampleRow, (seq) => padRow(seq, targetBytes));
}

export const ADVERSE_EVENT_TYPES = EVENT_TYPES;
export const ADVERSE_EVENT_DEPARTMENTS = DEPARTMENTS;
export const ADVERSE_EVENT_SEVERITIES = SEVERITIES;
export const ADVERSE_EVENT_REPORTED_AT = REPORTED_AT;
export const ADVERSE_EVENT_LABEL = LABEL;