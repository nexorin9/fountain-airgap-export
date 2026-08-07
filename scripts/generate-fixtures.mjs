#!/usr/bin/env node
/**
 * fountain-airgap-export · 脱敏样例包生成器
 *
 * 输出 4 类脱敏模板 × 3 个尺寸 = 12 个脱敏证据包 + 12 个 manifest.json：
 *   - list-512k / list-1m / list-2m        (评审清单)
 *   - rectify-512k / rectify-1m / rectify-2m (整改台账)
 *   - selfcheck-512k / selfcheck-1m / selfcheck-2m (自查报告)
 *   - adverse-512k / adverse-1m / adverse-2m (不良事件台账)
 *
 * 仅使用脱敏 / 合成数据：
 *   - 所有字段一律 <EXAMPLE_EVIDENCE> / 类目占位
 *   - 显式禁止：住院号、处方号、患者姓名、真实身份证号
 *   - 拒绝任何包含敏感字段的 manifest 字段
 *
 * 用法：
 *   node scripts/generate-fixtures.mjs           # 写到 public/samples/
 *   npm run fixtures
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname, '..');

// 动态 import TypeScript 源码（vitest 配置中已注入 .ts 支持）
// 但这里在 scripts/ 下运行，需要通过 tsx 或直接 JS 复用。
// 为保持零依赖、避免引入 tsx，本脚本内联实现与 src/evidence/templates.ts + manifest.ts 等价的逻辑。

const LABELS = {
  list: '评审清单',
  rectify: '整改台账',
  selfCheck: '自查报告',
  adverseEvent: '不良事件台账',
};

const TEMPLATE_TYPES = Object.keys(LABELS);
const SIZES = [
  { name: '512k', bytes: 512 * 1024 },
  { name: '1m', bytes: 1024 * 1024 },
  { name: '2m', bytes: 2 * 1024 * 1024 },
];

const SENSITIVE_PATTERN = /(住院号|处方号|患者姓名|身份证号|patient\s*name)/i;

/** FNV-1a 32-bit hash（与 src/core/protocol.ts 语义一致） */
function fnv1a(bytes) {
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** 生成单条脱敏样例行（类目占位；不包含任何真实标识） */
function templateRow(type, idx) {
  const label = LABELS[type];
  const evidenceMarker = '<EXAMPLE_EVIDENCE>';
  const category = '脱敏类目';
  const status = '待人工复核';
  return JSON.stringify({
    template: label,
    row: idx,
    evidence: evidenceMarker,
    category,
    status,
    note: '本行仅含类目占位，无真实住院号 / 处方号 / 患者姓名。',
  }) + '\n';
}

/** 生成 bytes 字节的脱敏 template payload（精确填充到 targetBytes） */
function generateTemplate(type, targetBytes) {
  if (!Number.isInteger(targetBytes) || targetBytes < 64) {
    throw new Error('targetBytes must be an integer >= 64');
  }
  const encoder = new TextEncoder();
  const header = `template=${type}; size=${targetBytes}; note=desensitized\n`;
  const headerBytes = encoder.encode(header);
  // 每条 row 的字节长度（固定模板 + 序号）
  const sampleRow = templateRow(type, 0);
  const rowBytes = encoder.encode(sampleRow);
  const remaining = targetBytes - headerBytes.byteLength;
  if (remaining < rowBytes.byteLength) {
    // 头部本身已接近 targetBytes：用 header 重复 + 注释填到精确字节
    const padded = header.repeat(Math.ceil(targetBytes / headerBytes.byteLength));
    const out = encoder.encode(padded);
    return out.slice(0, targetBytes);
  }
  const fullRows = Math.floor(remaining / rowBytes.byteLength);
  const tailBytes = remaining - fullRows * rowBytes.byteLength;
  const chunks = [header];
  for (let i = 0; i < fullRows; i++) chunks.push(templateRow(type, i));
  if (tailBytes > 0) {
    // 用 JSON 字段加 padding 注释填到精确字节
    const padMarker = '<!--desensitized-pad-->';
    const padTemplate = (i) => JSON.stringify({ pad: padMarker, i, bytes: targetBytes }) + '\n';
    let p = 0;
    while (encoder.encode(chunks.join('') + padTemplate(p)).byteLength < targetBytes) p++;
    // 二分定位最后一行的字符长度
    let lo = 0, hi = padTemplate(p).length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      const trial = chunks.join('') + padTemplate(p).slice(0, mid);
      if (encoder.encode(trial).byteLength <= targetBytes) lo = mid;
      else hi = mid - 1;
    }
    chunks.push(padTemplate(p).slice(0, lo));
  }
  const out = encoder.encode(chunks.join(''));
  if (out.byteLength !== targetBytes) {
    // 兜底：精确截断/补齐
    if (out.byteLength > targetBytes) return out.slice(0, targetBytes);
    const padded = new Uint8Array(targetBytes);
    padded.set(out);
    return padded;
  }
  return out;
}

/** 校验 manifest 字段（与 src/evidence/manifest.ts 字段约束一致） */
function validateManifestField(key, value) {
  if (typeof value !== 'string' || !value) throw new Error(`manifest field ${key} empty`);
  if (SENSITIVE_PATTERN.test(value)) throw new Error(`manifest field ${key} contains sensitive data: ${value}`);
}

/** 构造 manifest 对象 */
function buildManifest(payload, opts) {
  for (const [k, v] of Object.entries(opts)) validateManifestField(k, String(v));
  return {
    sourceSystem: opts.sourceSystem,
    sourceVersion: opts.sourceVersion,
    capturedAt: opts.capturedAt,
    templateType: opts.templateType,
    payloadLength: payload.byteLength,
    hashAlgorithm: 'FNV-1a',
    payloadFNV: fnv1a(payload),
  };
}

const OUT_DIR = resolve(projectRoot, 'public', 'samples');

async function main() {
  await mkdir(OUT_DIR, { recursive: true });

  const cases = [];
  for (const type of TEMPLATE_TYPES) {
    for (const size of SIZES) {
      cases.push({ name: `${type}-${size.name}`, type, size: size.bytes });
    }
  }

  const capturedAt = '2026-08-07T00:00:00Z';
  const sourceSystem = '院内脱敏样例';
  const sourceVersion = '1.0';

  let totalBytes = 0;
  for (const c of cases) {
    const payload = generateTemplate(c.type, c.size);
    if (payload.byteLength !== c.size) {
      throw new Error(`size mismatch for ${c.name}: expected ${c.size}, got ${payload.byteLength}`);
    }
    const manifest = buildManifest(payload, {
      sourceSystem,
      sourceVersion,
      capturedAt,
      templateType: c.type,
    });
    const binPath = resolve(OUT_DIR, `${c.name}.bin`);
    const manifestPath = resolve(OUT_DIR, `${c.name}.manifest.json`);
    await writeFile(binPath, payload);
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    totalBytes += payload.byteLength;
    console.log(`[fixtures] ${c.name}.bin (${payload.byteLength} bytes, fnv=0x${manifest.payloadFNV.toString(16).padStart(8, '0')})`);
  }

  console.log(`[fixtures] generated ${cases.length} sanitized evidence bundles (${totalBytes} bytes) in ${OUT_DIR}`);
  console.log(`[fixtures] each bundle: <EXAMPLE_EVIDENCE> / category / status only — no real 住院号 / 处方号 / 患者姓名`);
}

main().catch((err) => {
  console.error('[fixtures] failed:', err);
  process.exit(1);
});
