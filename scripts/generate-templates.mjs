#!/usr/bin/env node
/**
 * fountain-airgap-export · 4 类脱敏模板批量生成器（T26 配套脚本）
 *
 * 与 scripts/generate-fixtures.mjs 的定位差异：
 *   - generate-fixtures.mjs 是首版内联生成脚本（包含 fixtures 整套 manifest 校验）
 *   - 本脚本（generate-templates.mjs）专为 T26 的 4 类脱敏模板拆模块服务：
 *     · 模板字段（category / issue / section / eventType 等）一律从与 src/evidence/templates/*
 *       完全同步的内联白名单取值；
 *     · 生成结果与该模块下 `generate({ targetBytes, templateType })` 输出 byte-equal 同源
 *       （受确定性约束：splitmix32 路径未使用，header / row 模板字符串逐字符一致即可保证）；
 *     · 输出 4 × 3 = 12 个 .bin + 12 个 .manifest.json 至 public/samples/。
 *
 * 用法：
 *   node scripts/generate-templates.mjs                  # 默认写到 public/samples/
 *   node scripts/generate-templates.mjs --out tmp/        # 自定义输出目录
 *
 * 产物命名：
 *   list-512k.bin / list-512k.manifest.json
 *   list-1m.bin / list-1m.manifest.json
 *   list-2m.bin / list-2m.manifest.json
 *   rectify-512k.bin / rectify-512k.manifest.json
 *   rectify-1m.bin / ...
 *   selfcheck-512k.bin / ...
 *   adverse-512k.bin / ...
 *
 * 安全边界：所有字段仅含类目占位（<EXAMPLE_EVIDENCE> 等），不出现真实
 * 住院号 / 处方号 / 患者姓名 / 身份证号；含敏感词的 sourceSystem 立即抛错。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname, '..');

// ============================================================
// 4 类脱敏模板 · 与 src/evidence/templates/* 完全同步的内联字面量
// ============================================================

const LABELS = {
  list: '评审清单',
  rectify: '整改台账',
  selfCheck: '自查报告',
  adverseEvent: '不良事件台账',
};

const REVIEW_LIST_CATEGORIES = [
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
];
const REVIEW_LIST_OWNERS = ['医务科', '护理部', '院感科', '信息科', '医保办', '药剂科', '病案室', '质控办'];

const RECTIFY_ISSUES = [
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
];
const RECTIFY_OWNERS = ['医务科', '护理部', '院感科', '信息科', '医保办', '药剂科', '病案室', '质控办', '后勤保障部', '财务科'];
const RECTIFY_SEVERITIES = ['一般', '较重', '严重'];
const RECTIFY_DEADLINES = ['2026-Q3', '2026-Q4', '2027-Q1', '2027-Q2'];

const SELFCHECK_SECTIONS = ['医院综合管理', '医疗质量管理', '护理质量管理', '医院感染管理', '药事管理', '医学伦理', '信息安全', '应急管理', '医德医风', '医保管理'];
const SELFCHECK_INDICATORS = ['制度完备性', '执行规范性', '记录完整性', '复核闭环率', '培训覆盖率', '佐证材料齐备', '多部门协同', '数据上报及时性'];
const SELFCHECK_RESULTS = ['符合', '部分符合', '不符合'];
const SELFCHECK_OWNERS = ['医务科', '护理部', '院感科', '信息科', '医保办', '药剂科', '病案室', '质控办'];

const ADVERSE_TYPES = ['用药安全', '跌倒 / 坠床', '压疮', '手术安全', '输血安全', '检验前差错', '影像检查差错', '院内感染', '医疗设备', '信息安全', '其他'];
const ADVERSE_DEPARTMENTS = ['内科', '外科', '妇产科', '儿科', '急诊科', '重症医学科', '手术室', '麻醉科', '检验科', '影像科', '药剂科', '信息科'];
const ADVERSE_SEVERITIES = ['Ⅰ级', 'Ⅱ级', 'Ⅲ级', 'Ⅳ级'];
const ADVERSE_REPORTED_AT = ['2026-Q3', '2026-Q4', '2027-Q1', '2027-Q2'];

const SENSITIVE_PATTERN = /(住院号|处方号|患者姓名|身份证号|patient\s*name|patientId|patient_id)/i;
const MIN_BYTES = 64;
const MAX_BYTES = 8 * 1024 * 1024;

function assertDesensitized(name, value) {
  if (typeof value !== 'string') throw new Error(`field ${name} must be a string`);
  if (SENSITIVE_PATTERN.test(value)) throw new Error(`field ${name} contains sensitive data: ${value}`);
}

function fnv1a(bytes) {
  let h = 0x811c9dc5;
  for (const b of bytes) {
    h ^= b;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function buildPaddedPayload(targetBytes, header, sampleRow, padRowFn) {
  if (!Number.isInteger(targetBytes) || targetBytes < MIN_BYTES) throw new Error(`targetBytes must be an integer >= ${MIN_BYTES}`);
  if (targetBytes > MAX_BYTES) throw new Error(`targetBytes must be <= ${MAX_BYTES}`);
  const enc = new TextEncoder();
  const headerBytes = enc.encode(header);
  if (headerBytes.byteLength >= targetBytes) return headerBytes.slice(0, targetBytes);
  const rowBytes = enc.encode(sampleRow);
  const remaining = targetBytes - headerBytes.byteLength;
  if (remaining < rowBytes.byteLength) return headerBytes.slice(0, targetBytes);
  const fullRows = Math.floor(remaining / rowBytes.byteLength);
  const tailBytes = remaining - fullRows * rowBytes.byteLength;
  const parts = [header];
  for (let i = 0; i < fullRows; i++) parts.push(sampleRow);
  if (tailBytes > 0) {
    let lo = 0, hi = padRowFn(0).length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      const trial = parts.join('') + padRowFn(0).slice(0, mid);
      if (enc.encode(trial).byteLength <= targetBytes) lo = mid;
      else hi = mid - 1;
    }
    if (lo > 0) parts.push(padRowFn(0).slice(0, lo));
  }
  const out = enc.encode(parts.join(''));
  if (out.byteLength === targetBytes) return out;
  if (out.byteLength > targetBytes) return out.slice(0, targetBytes);
  const padded = new Uint8Array(targetBytes);
  padded.set(out);
  return padded;
}

// ============================================================
// 4 类生成函数（与 src/evidence/templates/*.ts 同源字面量）
// ============================================================

function reviewListRow(row, category, owner) {
  assertDesensitized('category', category);
  assertDesensitized('owner', owner);
  return JSON.stringify({
    template: LABELS.list,
    row,
    category,
    evidence: '<EXAMPLE_EVIDENCE>',
    owner,
    status: '待人工复核',
    note: '本行仅含类目占位，所有受保护字段均已脱敏。',
  });
}

function generateReviewList(targetBytes) {
  const capturedAt = '2026-08-07T00:00:00Z';
  const sourceSystem = '院内脱敏样例';
  assertDesensitized('sourceSystem', sourceSystem);
  assertDesensitized('capturedAt', capturedAt);
  const header = `# ${LABELS.list}\ntemplate=list; size=${targetBytes}\nsource=${sourceSystem}\ncapturedAt=${capturedAt}\nnote=desensitized; categories=${REVIEW_LIST_CATEGORIES.length}; owners=${REVIEW_LIST_OWNERS.length}\n`;
  const sampleRow = reviewListRow(0, REVIEW_LIST_CATEGORIES[0], REVIEW_LIST_OWNERS[0]) + '\n';
  const padRow = (i) => JSON.stringify({ template: LABELS.list, pad: '<EXAMPLE_EVIDENCE>', row: i, target: targetBytes }) + '\n';
  return buildPaddedPayload(targetBytes, header, sampleRow, padRow);
}

function rectifyLedgerRow(row, issue, owner, severity, deadline) {
  assertDesensitized('issue', issue);
  assertDesensitized('owner', owner);
  assertDesensitized('severity', severity);
  assertDesensitized('deadline', deadline);
  return JSON.stringify({
    template: LABELS.rectify,
    row,
    issue,
    evidence: '<EXAMPLE_EVIDENCE>',
    owner,
    severity,
    deadline,
    status: '待人工复核',
    note: '本行仅含类目占位，所有受保护字段均已脱敏。',
  });
}

function generateRectifyLedger(targetBytes) {
  const capturedAt = '2026-08-07T00:00:00Z';
  const sourceSystem = '院内脱敏样例';
  assertDesensitized('sourceSystem', sourceSystem);
  assertDesensitized('capturedAt', capturedAt);
  const header = `# ${LABELS.rectify}\ntemplate=rectify; size=${targetBytes}\nsource=${sourceSystem}\ncapturedAt=${capturedAt}\nnote=desensitized; issues=${RECTIFY_ISSUES.length}; owners=${RECTIFY_OWNERS.length}\n`;
  const sampleRow = rectifyLedgerRow(0, RECTIFY_ISSUES[0], RECTIFY_OWNERS[0], RECTIFY_SEVERITIES[0], RECTIFY_DEADLINES[0]) + '\n';
  const padRow = (i) => JSON.stringify({ template: LABELS.rectify, pad: '<EXAMPLE_EVIDENCE>', row: i, target: targetBytes }) + '\n';
  return buildPaddedPayload(targetBytes, header, sampleRow, padRow);
}

function selfCheckRow(row, section, indicator, result, owner) {
  assertDesensitized('section', section);
  assertDesensitized('indicator', indicator);
  assertDesensitized('result', result);
  assertDesensitized('owner', owner);
  return JSON.stringify({
    template: LABELS.selfCheck,
    row,
    section,
    indicator,
    evidence: '<EXAMPLE_EVIDENCE>',
    result,
    owner,
    status: '待人工复核',
    note: '本行仅含类目占位，所有受保护字段均已脱敏。',
  });
}

function generateSelfCheck(targetBytes) {
  const capturedAt = '2026-08-07T00:00:00Z';
  const sourceSystem = '院内脱敏样例';
  assertDesensitized('sourceSystem', sourceSystem);
  assertDesensitized('capturedAt', capturedAt);
  const header = `# ${LABELS.selfCheck}\ntemplate=selfCheck; size=${targetBytes}\nsource=${sourceSystem}\ncapturedAt=${capturedAt}\nnote=desensitized; sections=${SELFCHECK_SECTIONS.length}; indicators=${SELFCHECK_INDICATORS.length}\n`;
  const sampleRow = selfCheckRow(0, SELFCHECK_SECTIONS[0], SELFCHECK_INDICATORS[0], SELFCHECK_RESULTS[0], SELFCHECK_OWNERS[0]) + '\n';
  const padRow = (i) => JSON.stringify({ template: LABELS.selfCheck, pad: '<EXAMPLE_EVIDENCE>', row: i, target: targetBytes }) + '\n';
  return buildPaddedPayload(targetBytes, header, sampleRow, padRow);
}

function adverseEventRow(row, eventType, severity, department, reportedAt) {
  assertDesensitized('eventType', eventType);
  assertDesensitized('severity', severity);
  assertDesensitized('department', department);
  assertDesensitized('reportedAt', reportedAt);
  return JSON.stringify({
    template: LABELS.adverseEvent,
    row,
    eventType,
    evidence: '<EXAMPLE_EVIDENCE>',
    severity,
    department,
    reportedAt,
    status: '待人工复核',
    note: '本行仅含类目占位，所有受保护字段均已脱敏。',
  });
}

function generateAdverseEvent(targetBytes) {
  const capturedAt = '2026-08-07T00:00:00Z';
  const sourceSystem = '院内脱敏样例';
  assertDesensitized('sourceSystem', sourceSystem);
  assertDesensitized('capturedAt', capturedAt);
  const header = `# ${LABELS.adverseEvent}\ntemplate=adverseEvent; size=${targetBytes}\nsource=${sourceSystem}\ncapturedAt=${capturedAt}\nnote=desensitized; eventTypes=${ADVERSE_TYPES.length}; departments=${ADVERSE_DEPARTMENTS.length}\n`;
  const sampleRow = adverseEventRow(0, ADVERSE_TYPES[0], ADVERSE_SEVERITIES[0], ADVERSE_DEPARTMENTS[0], ADVERSE_REPORTED_AT[0]) + '\n';
  const padRow = (i) => JSON.stringify({ template: LABELS.adverseEvent, pad: '<EXAMPLE_EVIDENCE>', row: i, target: targetBytes }) + '\n';
  return buildPaddedPayload(targetBytes, header, sampleRow, padRow);
}

// ============================================================
// CLI
// ============================================================

const SIZES = [
  { name: '512k', bytes: 512 * 1024 },
  { name: '1m', bytes: 1024 * 1024 },
  { name: '2m', bytes: 2 * 1024 * 1024 },
];

const TEMPLATES = [
  { key: 'list', generate: generateReviewList, templateType: 'list' },
  { key: 'rectify', generate: generateRectifyLedger, templateType: 'rectify' },
  { key: 'selfcheck', generate: generateSelfCheck, templateType: 'selfCheck' },
  { key: 'adverse', generate: generateAdverseEvent, templateType: 'adverseEvent' },
];

const DEFAULT_OUT = resolve(projectRoot, 'public', 'samples');

function parseArgs(argv) {
  const out = { outDir: DEFAULT_OUT, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') out.outDir = resolve(process.cwd(), argv[++i] ?? '');
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

function printHelp() {
  console.log(`usage: node scripts/generate-templates.mjs [--out <dir>]

Generates 4 × 3 = 12 desensitized evidence bundles to <outDir>.

Defaults: --out ${DEFAULT_OUT}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  await mkdir(args.outDir, { recursive: true });

  const capturedAt = '2026-08-07T00:00:00Z';
  const sourceSystem = '院内脱敏样例';
  const sourceVersion = '1.0';

  let total = 0;
  for (const t of TEMPLATES) {
    for (const s of SIZES) {
      const payload = t.generate(s.bytes);
      if (payload.byteLength !== s.bytes) {
        throw new Error(`size mismatch for ${t.key}-${s.name}: expected ${s.bytes}, got ${payload.byteLength}`);
      }
      const manifest = {
        sourceSystem,
        sourceVersion,
        capturedAt,
        templateType: t.templateType,
        payloadLength: payload.byteLength,
        hashAlgorithm: 'FNV-1a',
        payloadFNV: fnv1a(payload),
      };
      const binPath = join(args.outDir, `${t.key}-${s.name}.bin`);
      const manifestPath = join(args.outDir, `${t.key}-${s.name}.manifest.json`);
      await writeFile(binPath, payload);
      await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
      total++;
      console.log(`[generate-templates] ${t.key}-${s.name}.bin (${payload.byteLength} bytes, fnv=0x${manifest.payloadFNV.toString(16).padStart(8, '0')})`);
    }
  }

  console.log(`[generate-templates] wrote ${total} desensitized bundles to ${args.outDir}`);
  console.log(`[generate-templates] each: <EXAMPLE_EVIDENCE> / category only — no 住院号 / 处方号 / 患者姓名 / 身份证号`);
}

main().catch((err) => {
  console.error('[generate-templates] failed:', err);
  process.exit(1);
});