/**
 * 飞检 / 等级评审 · 自查报告脱敏模板生成器
 *
 * 单条 JSON 行结构：
 *   {
 *     template: '自查报告',
 *     row: <序号>,
 *     section: '<章节占位>',
 *     indicator: '<指标占位>',
 *     evidence: '<EXAMPLE_EVIDENCE>',
 *     result: '符合' | '部分符合' | '不符合',
 *     owner: '<职能占位>',
 *     status: '待人工复核',
 *     note: '本行仅含类目占位，无真实住院号 / 处方号 / 患者姓名。'
 *   }
 *
 * 字段规则：
 *   - section / indicator 全部来自白名单
 *   - result 仅枚举三态（贴近等级评审自查口径）
 *   - owner 仅从职能白名单取
 *   - 不暴露任何真实分数 / 数值（避免被误读为真实评测）
 */

import {
  assertDesensitized,
  buildPaddedPayload,
  DEFAULT_CAPTURED_AT,
  DEFAULT_SOURCE_SYSTEM,
  type TemplateGenerateOptions,
} from './_shared.js';

const LABEL = '自查报告';

const SECTIONS = [
  '医院综合管理',
  '医疗质量管理',
  '护理质量管理',
  '医院感染管理',
  '药事管理',
  '医学伦理',
  '信息安全',
  '应急管理',
  '医德医风',
  '医保管理',
] as const;

const INDICATORS = [
  '制度完备性',
  '执行规范性',
  '记录完整性',
  '复核闭环率',
  '培训覆盖率',
  '佐证材料齐备',
  '多部门协同',
  '数据上报及时性',
] as const;

const RESULTS = ['符合', '部分符合', '不符合'] as const;

const OWNERS = [
  '医务科',
  '护理部',
  '院感科',
  '信息科',
  '医保办',
  '药剂科',
  '病案室',
  '质控办',
] as const;

export interface SelfCheckRow {
  template: typeof LABEL;
  row: number;
  section: string;
  indicator: string;
  evidence: string;
  result: typeof RESULTS[number];
  owner: string;
  status: '待人工复核';
  note: string;
}

export function selfCheckRow(
  row: number,
  section: string,
  indicator: string,
  result: typeof RESULTS[number],
  owner: string,
): string {
  assertDesensitized('section', section);
  assertDesensitized('indicator', indicator);
  assertDesensitized('result', result);
  assertDesensitized('owner', owner);
  const record: SelfCheckRow = {
    template: LABEL,
    row,
    section,
    indicator,
    evidence: '<EXAMPLE_EVIDENCE>',
    result,
    owner,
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
    `note=desensitized; sections=${SECTIONS.length}; indicators=${INDICATORS.length}\n`;

  const sampleRow = selfCheckRow(0, SECTIONS[0], INDICATORS[0], RESULTS[0], OWNERS[0]) + '\n';

  return buildPaddedPayload(targetBytes, header, sampleRow, (seq) => padRow(seq, targetBytes));
}

export const SELF_CHECK_SECTIONS = SECTIONS;
export const SELF_CHECK_INDICATORS = INDICATORS;
export const SELF_CHECK_RESULTS = RESULTS;
export const SELF_CHECK_OWNERS = OWNERS;
export const SELF_CHECK_LABEL = LABEL;