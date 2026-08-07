/**
 * 飞检 / 等级评审 · 整改台账脱敏模板生成器
 *
 * 单条 JSON 行结构：
 *   {
 *     template: '整改台账',
 *     row: <序号>,
 *     issue: '<类目占位>',
 *     evidence: '<EXAMPLE_EVIDENCE>',
 *     owner: '<职能占位>',
 *     severity: '一般',
 *     deadline: '2026-Q3',
 *     status: '待人工复核',
 *     note: '本行仅含类目占位，无真实住院号 / 处方号 / 患者姓名。'
 *   }
 *
 * 字段规则：
 *   - issue / owner 字段全部白名单占位
 *   - severity 仅枚举 '一般' | '较重' | '严重'（贴近院内口径）
 *   - deadline 为季度占位（不暴露真实整改日期）
 *   - status 永远 '待人工复核'（要求人工签收）
 */

import {
  assertDesensitized,
  buildPaddedPayload,
  DEFAULT_CAPTURED_AT,
  DEFAULT_SOURCE_SYSTEM,
  type TemplateGenerateOptions,
} from './_shared.js';

const LABEL = '整改台账';

const ISSUES = [
  '台账缺失',
  '签字不规范',
  '时限超期',
  '佐证材料不足',
  '复核流程未闭环',
  '跨部门协同断点',
  '培训记录缺失',
  '应急预案未演练',
  '数据上报口径不齐',
  '授权审批链不完整',
] as const;

const OWNERS = [
  '医务科',
  '护理部',
  '院感科',
  '信息科',
  '医保办',
  '药剂科',
  '病案室',
  '质控办',
  '后勤保障部',
  '财务科',
] as const;

const SEVERITIES = ['一般', '较重', '严重'] as const;

const DEADLINES = ['2026-Q3', '2026-Q4', '2027-Q1', '2027-Q2'] as const;

export interface RectifyLedgerRow {
  template: typeof LABEL;
  row: number;
  issue: string;
  evidence: string;
  owner: string;
  severity: typeof SEVERITIES[number];
  deadline: typeof DEADLINES[number];
  status: '待人工复核';
  note: string;
}

export function rectifyLedgerRow(
  row: number,
  issue: string,
  owner: string,
  severity: typeof SEVERITIES[number],
  deadline: typeof DEADLINES[number],
): string {
  assertDesensitized('issue', issue);
  assertDesensitized('owner', owner);
  assertDesensitized('severity', severity);
  assertDesensitized('deadline', deadline);
  const record: RectifyLedgerRow = {
    template: LABEL,
    row,
    issue,
    evidence: '<EXAMPLE_EVIDENCE>',
    owner,
    severity,
    deadline,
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
    `note=desensitized; issues=${ISSUES.length}; owners=${OWNERS.length}\n`;

  const sampleRow = rectifyLedgerRow(0, ISSUES[0], OWNERS[0], SEVERITIES[0], DEADLINES[0]) + '\n';

  return buildPaddedPayload(targetBytes, header, sampleRow, (seq) => padRow(seq, targetBytes));
}

export const RECTIFY_LEDGER_ISSUES = ISSUES;
export const RECTIFY_LEDGER_OWNERS = OWNERS;
export const RECTIFY_LEDGER_SEVERITIES = SEVERITIES;
export const RECTIFY_LEDGER_DEADLINES = DEADLINES;
export const RECTIFY_LEDGER_LABEL = LABEL;