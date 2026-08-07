/**
 * 飞检 / 等级评审 · 评审清单脱敏模板生成器
 *
 * 单条 JSON 行结构：
 *   {
 *     template: '评审清单',
 *     row: <序号>,
 *     category: '<类目占位>',
 *     evidence: '<EXAMPLE_EVIDENCE>',
 *     owner: '<职能占位>',
 *     status: '待人工复核',
 *     note: '本行仅含类目占位，无真实住院号 / 处方号 / 患者姓名。'
 *   }
 *
 * 字段规则：
 *   - 所有 ID / 名单字段一律 `<EXAMPLE_EVIDENCE>` 占位
 *   - 类目词条来自固定白名单（评审制度类、医疗核心制度类、台账完整性类等）
 *   - 时间戳使用确定性 ISO（避免随机漂移）
 */

import {
  assertDesensitized,
  buildPaddedPayload,
  DEFAULT_CAPTURED_AT,
  DEFAULT_SOURCE_SYSTEM,
  splitmix32,
  type TemplateGenerateOptions,
} from './_shared.js';

const LABEL = '评审清单';

/** 类目白名单（确定性、可读、贴近院内实务；不包含任何敏感词） */
const CATEGORIES = [
  '评审制度类',
  '医疗核心制度类',
  '台账完整性类',
  '病历书写规范类',
  '感染管理类',
  '药事管理类',
  '护理质量类',
  '医德医风类',
  '应急管理类',
  '信息安全类',
] as const;

/** 职能占位白名单 */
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

export interface ReviewListRow {
  template: typeof LABEL;
  row: number;
  category: string;
  evidence: string;
  owner: string;
  status: '待人工复核';
  note: string;
}

/** 单条 JSON 行（不含尾部换行） */
export function reviewListRow(row: number, category: string, owner: string): string {
  // 提前断言敏感词：避免运行时漂移
  assertDesensitized('category', category);
  assertDesensitized('owner', owner);
  const record: ReviewListRow = {
    template: LABEL,
    row,
    category,
    evidence: '<EXAMPLE_EVIDENCE>',
    owner,
    status: '待人工复核',
    note: '本行仅含类目占位，所有受保护字段均已脱敏。',
  };
  return JSON.stringify(record);
}

/** 精确补齐的 pad 行模板 */
function padRow(rowIdx: number, targetBytes: number): string {
  return JSON.stringify({ template: LABEL, pad: '<EXAMPLE_EVIDENCE>', row: rowIdx, target: targetBytes }) + '\n';
}

/**
 * 主入口：生成 targetBytes 字节的评审清单脱敏样例包。
 *
 * @param opts.targetBytes 必须为正整数，范围 [64, 8 MiB]
 * @returns 长度为 targetBytes 的 Uint8Array（UTF-8 JSON 行格式）
 */
export function generate(opts: TemplateGenerateOptions): Uint8Array {
  const targetBytes = opts.targetBytes;
  let seed = opts.seed ?? 0xc0ffee;
  const capturedAt = opts.capturedAt ?? DEFAULT_CAPTURED_AT;
  const sourceSystem = opts.sourceSystem ?? DEFAULT_SOURCE_SYSTEM;

  // 字段断言
  assertDesensitized('sourceSystem', sourceSystem);
  assertDesensitized('capturedAt', capturedAt);

  const header =
    `# ${LABEL}\n` +
    `template=${opts.templateType}; size=${targetBytes}\n` +
    `source=${sourceSystem}\n` +
    `capturedAt=${capturedAt}\n` +
    `note=desensitized; categories=${CATEGORIES.length}; owners=${OWNERS.length}\n`;

  // 构造 sample row 用于测量 row 字节长度
  const sampleRow = reviewListRow(0, CATEGORIES[0], OWNERS[0]) + '\n';

  return buildPaddedPayload(targetBytes, header, sampleRow, (seq) => padRow(seq, targetBytes));
}

/** 暴露常量供测试断言使用 */
export const REVIEW_LIST_CATEGORIES = CATEGORIES;
export const REVIEW_LIST_OWNERS = OWNERS;
export const REVIEW_LIST_LABEL = LABEL;
// 仅供其他模块引用，避免 unused 警告
export const _splitmix32 = splitmix32;