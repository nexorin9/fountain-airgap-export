#!/usr/bin/env node
/**
 * fountain-airgap-export · 端到端演示（Node 端，自包含）
 *
 * 在不依赖浏览器 / 摄像头的前提下跑通完整传输流水线：
 *   1. 读取脱敏样本（public/samples/list-512k.bin）
 *   2. 加载 manifest 校验
 *   3. LTEncoder 编码若干帧
 *   4. 注入 25% 丢帧 + 5% 乱序 + 2% 重复
 *   5. LTDecoder peel 还原
 *   6. FNV-1a 校验
 *   7. 串接状态机与签收
 *   8. 导出审计包到 docs/screenshots/audit/
 *
 * 仅使用脱敏 / 合成数据；不调用任何业务系统。
 *
 * 用法：
 *   node scripts/demo.mjs
 *   bash scripts/demo.sh
 *
 * 注：本脚本自包含实现传输内核与状态机 / 审计导出（与 src/ 下 .ts 同语义），
 *     避免 .ts 解析依赖；sha256 用 node:crypto。
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { zipSync, strToU8 } from 'fflate';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname, '..');

const SAMPLE_PATH = resolve(projectRoot, 'public/samples/list-512k.bin');
const MANIFEST_PATH = resolve(projectRoot, 'public/samples/list-512k.manifest.json');
const OUTPUT_DIR = resolve(projectRoot, 'docs/screenshots');
const OUTPUT_PATH = resolve(OUTPUT_DIR, 'demo-output.txt');
const AUDIT_DIR = resolve(OUTPUT_DIR, 'audit');

const dropRate = 0.25;
const disorderRate = 0.05;
const dupRate = 0.02;
const blockLen = 256;
const SESSION_ID = 17;

const lines = [];
const log = (msg) => {
  console.log(msg);
  lines.push(msg);
};

// ============== 传输内核（与 src/core/protocol.ts + src/core/fountain.ts 等价） ==============

function fnv1a(bytes) {
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function splitmix32(seed) {
  let state = seed | 0;
  return () => {
    state = (state + 0x9e3779b9) | 0;
    let value = state ^ (state >>> 16);
    value = Math.imul(value, 0x21f0aaad);
    value ^= value >>> 15;
    value = Math.imul(value, 0x735a2d97);
    value ^= value >>> 15;
    return value >>> 0;
  };
}

const LN2 = 0.6931471805599453;
function dlog(x) {
  let e = 0;
  let m = x;
  while (m >= 1.5) { m /= 2; e++; }
  while (m < 0.75) { m *= 2; e--; }
  const z = (m - 1) / (m + 1);
  const z2 = z * z;
  let term = z;
  let sum = 0;
  for (let n = 1; n <= 21; n += 2) {
    sum += term / n;
    term *= z2;
  }
  return e * LN2 + 2 * sum;
}

const SOLITON_C = 0.1;
const SOLITON_DELTA = 0.5;

function solitonCdf(k) {
  const cdf = new Float64Array(k);
  if (k === 1) { cdf[0] = 1; return cdf; }
  const R = Math.max(1, SOLITON_C * dlog(k / SOLITON_DELTA) * Math.sqrt(k));
  const spike = Math.min(k, Math.ceil(k / R));
  let total = 0;
  for (let d = 1; d <= k; d++) {
    const rho = d === 1 ? 1 / k : 1 / (d * (d - 1));
    let tau = 0;
    if (d < spike) tau = R / (d * k);
    else if (d === spike) tau = (R * Math.max(0, dlog(R / SOLITON_DELTA))) / k;
    total += rho + tau;
    cdf[d - 1] = total;
  }
  for (let i = 0; i < k; i++) cdf[i] = cdf[i] / total;
  cdf[k - 1] = 1;
  return cdf;
}

function frameSeed(sessionId, seq) {
  let h = (Math.imul(sessionId + 1, 0x9e3779b1) ^ (seq + 0x85ebca6b)) | 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) | 0;
}

function frameIndices(k, cdf, sessionId, seq) {
  const rnd = splitmix32(frameSeed(sessionId, seq));
  const u = rnd() * 2 ** -32;
  let lo = 0, hi = k - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cdf[mid] >= u) hi = mid;
    else lo = mid + 1;
  }
  const d = Math.min(k, lo + 1);
  if (d > k >> 3) {
    const scratch = new Uint32Array(k);
    for (let i = 0; i < k; i++) scratch[i] = i;
    const out = new Array(d);
    for (let i = 0; i < d; i++) {
      const j = i + (rnd() % (k - i));
      const t = scratch[i]; scratch[i] = scratch[j]; scratch[j] = t;
      out[i] = scratch[i];
    }
    return out;
  }
  const set = new Set();
  while (set.size < d) set.add(rnd() % k);
  return [...set];
}

class LTEncoder {
  constructor(payload, blockLen, sessionId) {
    this.k = Math.max(1, Math.ceil(payload.length / blockLen));
    this.words = Math.ceil(blockLen / 4);
    const blocks = new Uint32Array(this.k * this.words);
    const bytes = new Uint8Array(blocks.buffer);
    for (let b = 0; b < this.k; b++) {
      const src = payload.subarray(b * blockLen, Math.min((b + 1) * blockLen, payload.length));
      bytes.set(src, b * this.words * 4);
    }
    this.blocks = blocks;
    this.cdf = solitonCdf(this.k);
    this.blockLen = blockLen;
    this.sessionId = sessionId;
  }
  encode(seq) {
    const idx = frameIndices(this.k, this.cdf, this.sessionId, seq);
    const out = new Uint32Array(this.words);
    for (const b of idx) {
      const off = b * this.words;
      for (let w = 0; w < this.words; w++) out[w] = (out[w] ^ this.blocks[off + w]) >>> 0;
    }
    return new Uint8Array(out.buffer, 0, this.blockLen);
  }
}

function xorInto(dst, src) {
  for (let i = 0; i < dst.length; i++) dst[i] = (dst[i] ^ src[i]) >>> 0;
}

class LTDecoder {
  constructor(k, blockLen, sessionId, totalLen) {
    this.k = k;
    this.blockLen = blockLen;
    this.words = Math.ceil(blockLen / 4);
    this.cdf = solitonCdf(k);
    this.solved = new Array(k).fill(null);
    this.byBlock = new Map();
    this.seen = new Set();
    this.solvedCount = 0;
    this.framesNew = 0;
    this.framesDup = 0;
    this.totalLen = totalLen;
    this.sessionId = sessionId;
  }
  get isComplete() { return this.solvedCount >= this.k; }
  addFrame(seq, block) {
    if (this.seen.has(seq)) { this.framesDup++; return; }
    this.seen.add(seq);
    this.framesNew++;
    if (this.isComplete) return;
    const idx = new Set(frameIndices(this.k, this.cdf, this.sessionId, seq));
    const words = new Uint32Array(this.words);
    new Uint8Array(words.buffer).set(block.subarray(0, this.blockLen));
    for (const b of [...idx]) {
      const s = this.solved[b];
      if (s) { xorInto(words, s); idx.delete(b); }
    }
    if (idx.size === 0) return;
    if (idx.size === 1) { this.resolve(idx.values().next().value, words); return; }
    const pf = { idx, words };
    for (const b of idx) {
      let set = this.byBlock.get(b);
      if (!set) { set = new Set(); this.byBlock.set(b, set); }
      set.add(pf);
    }
  }
  resolve(b0, w0) {
    const queue = [[b0, w0]];
    while (queue.length > 0) {
      const [b, w] = queue.pop();
      if (this.solved[b]) continue;
      this.solved[b] = w;
      this.solvedCount++;
      const waiting = this.byBlock.get(b);
      if (!waiting) continue;
      this.byBlock.delete(b);
      for (const pf of waiting) {
        xorInto(pf.words, w);
        pf.idx.delete(b);
        if (pf.idx.size === 1) {
          const r = pf.idx.values().next().value;
          this.byBlock.get(r)?.delete(pf);
          if (!this.solved[r]) queue.push([r, pf.words]);
        }
      }
    }
  }
  assemble() {
    if (!this.isComplete) return null;
    const out = new Uint8Array(this.totalLen);
    for (let b = 0; b < this.k; b++) {
      const start = b * this.blockLen;
      const len = Math.min(this.blockLen, this.totalLen - start);
      if (len > 0) out.set(new Uint8Array(this.solved[b].buffer, 0, len), start);
    }
    return out;
  }
}

// ============== Session 记账（与 src/core/session.ts 等价） ==============

class SessionLedger {
  constructor() {
    this.sessions = new Map();
  }
  register(sessionId, expectedFrames) {
    if (this.sessions.has(sessionId)) {
      if (expectedFrames !== undefined) this.sessions.get(sessionId).expectedFrames = expectedFrames;
      return;
    }
    this.sessions.set(sessionId, {
      sessionId, started: false, closed: false, expectedFrames,
      frames: new Set(), lastSeq: -1, collected: 0, deduped: 0, reordered: 0,
      peelOrderCount: 0, steps: [],
    });
  }
  startSession(s) { this.register(s); this.sessions.get(s).started = true; }
  recordFrame(s, seq) {
    const r = this.sessions.get(s);
    if (!r) return { kind: 'unknown-session' };
    if (r.frames.has(seq)) { r.deduped++; return { kind: 'dup' }; }
    r.frames.add(seq);
    r.collected++;
    if (seq < r.lastSeq) { r.reordered++; }
    else if (seq > r.lastSeq) { r.lastSeq = seq; }
    return { kind: 'new' };
  }
  recordPeel(s, step) {
    const r = this.sessions.get(s);
    if (!r) return;
    r.steps.push({
      frameSeq: step.frameSeq,
      indices: step.indices,
      blockLen: step.blockLen,
      peelOrder: r.peelOrderCount++,
      peelTime: Date.now(),
    });
  }
  getStats(s) {
    const r = this.sessions.get(s);
    if (!r) return { collected: 0, deduped: 0, reordered: 0, peelSteps: 0, lastSeq: -1 };
    return { collected: r.collected, deduped: r.deduped, reordered: r.reordered, peelSteps: r.steps.length, lastSeq: r.lastSeq };
  }
}

// ============== 状态机（与 src/evidence/state-machine.ts 等价） ==============

class SessionStateMachine {
  constructor() { this.current = 'draft'; this.history = []; }
  transition(to, ctx) {
    const from = this.current;
    const legal = (
      (from === 'draft' && to === 'ready') ||
      (from === 'ready' && to === 'receiving') ||
      (from === 'receiving' && to === 'verified') ||
      (from === 'verified' && to === 'signed') ||
      (from === 'verified' && to === 'rejected') ||
      (from === 'receiving' && to === 'rejected') ||
      (from === 'ready' && to === 'rejected') ||
      (from === 'draft' && to === 'rejected')
    );
    if (!legal) throw new Error(`illegal transition ${from} -> ${to}`);
    // 守卫
    if (from === 'draft' && to === 'ready' && !ctx.manifestValid) throw new Error('manifest invalid');
    if (from === 'receiving' && to === 'verified' && !ctx.hashMatched) throw new Error('hash mismatch');
    if (from === 'verified' && to === 'signed' && (!ctx.signedBy || !ctx.signedBy.trim())) throw new Error('signedBy required');
    this.current = to;
    this.history.push({ from, to, at: Date.now() });
    return this.current;
  }
  get state() { return this.current; }
}

// ============== 审计包导出（与 src/evidence/audit-export.ts 等价） ==============

function bytesToHex(bytes) {
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return hex;
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function buildAuditBundleJson(payload, manifest, sessionStats, peelSteps, receipts, sessionId) {
  const bundle = {
    manifest,
    payload_sha256: sha256Hex(payload),
    payload_fnv1a: fnv1a(payload),
    session_id: String(sessionId),
    frame_stats: { ...sessionStats },
    peel_steps: peelSteps.slice(),
    receipts: receipts.slice(),
    created_at: new Date().toISOString(),
  };
  return { bundle, payload };
}

function buildAuditBundleZip(payload, manifest, sessionStats, peelSteps, receipts, sessionId) {
  const { bundle } = buildAuditBundleJson(payload, manifest, sessionStats, peelSteps, receipts, sessionId);
  const manifestJson = JSON.stringify(manifest, null, 2);
  const auditJson = JSON.stringify(bundle, null, 2);
  const zipped = zipSync({
    'manifest.json': strToU8(manifestJson),
    'payload.bin': payload,
    'audit.json': strToU8(auditJson),
  });
  return { bytes: zipped, filename: `audit-${sessionId}.zip` };
}

// ============== Manifest 校验（与 src/evidence/manifest.ts 等价） ==============

const SENSITIVE_PATTERN = /(住院号|处方号|患者姓名|身份证号|patient\s*name)/i;

function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') throw new Error('manifest must be an object');
  const m = manifest;
  for (const key of ['sourceSystem', 'sourceVersion', 'capturedAt', 'templateType']) {
    if (typeof m[key] !== 'string' || !m[key]) throw new Error(`missing manifest field: ${key}`);
    if (SENSITIVE_PATTERN.test(m[key])) throw new Error(`sensitive manifest field: ${key}`);
  }
  if (!['list', 'rectify', 'selfCheck', 'adverseEvent'].includes(m.templateType)) throw new Error('invalid templateType');
  if (!Number.isInteger(m.payloadLength) || m.payloadLength < 0) throw new Error('invalid payloadLength');
  if (typeof m.payloadFNV !== 'number') throw new Error('invalid payloadFNV');
}

// ============== 主流程 ==============

async function main() {
  await mkdir(OUTPUT_DIR, { recursive: true });
  await mkdir(AUDIT_DIR, { recursive: true });

  log('');
  log('════════════════════════════════════════════════════════════════════');
  log('  fountain-airgap-export · 端到端演示（Node 模拟，无摄像头）');
  log('════════════════════════════════════════════════════════════════════');
  log('');
  log(`[1/8] 读取脱敏样本 + manifest`);
  log(`      sample:  ${SAMPLE_PATH}`);
  log(`      manifest: ${MANIFEST_PATH}`);
  const payloadBytes = await readFile(SAMPLE_PATH);
  const manifestRaw = await readFile(MANIFEST_PATH, 'utf8');
  const manifest = JSON.parse(manifestRaw);
  log(`      payload size: ${payloadBytes.byteLength} bytes`);
  log(`      manifest.payloadFNV: 0x${manifest.payloadFNV.toString(16).padStart(8, '0')}`);

  log('');
  log(`[2/8] 校验 manifest（敏感字段 + 字段完整性）`);
  validateManifest(manifest);
  const localFnv = fnv1a(payloadBytes);
  log(`      本地 FNV 计算: 0x${localFnv.toString(16).padStart(8, '0')}`);
  if (localFnv !== manifest.payloadFNV) {
    throw new Error(`FNV mismatch: local=${localFnv}, manifest=${manifest.payloadFNV}`);
  }
  log(`      ✓ FNV 一致`);

  log('');
  log(`[3/8] LTEncoder 编码（blockLen=${blockLen} bytes）`);
  const encoder = new LTEncoder(payloadBytes, blockLen, SESSION_ID);
  log(`      K = ${encoder.k} blocks`);
  log(`      totalLen = ${payloadBytes.byteLength} bytes`);
  const totalFrames = Math.ceil(encoder.k * 1.55); // 多发 55% 冗余，覆盖 25% 丢帧 + 5% 乱序 + 2% 重复
  log(`      计划发射帧数 = ${totalFrames}`);

  log('');
  log(`[4/8] 模拟链路干扰（drop=${dropRate}, disorder=${disorderRate}, dup=${dupRate}）`);
  const decoder = new LTDecoder(encoder.k, blockLen, SESSION_ID, payloadBytes.byteLength);
  const ledger = new SessionLedger();
  ledger.register(SESSION_ID, encoder.k);
  ledger.startSession(SESSION_ID);

  // 链路模拟：固定 seed 决定哪些 seq 被丢、乱序、重复
  const rng = (() => {
    let a = 20260807 >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  })();

  const dropped = new Set();
  for (let i = 0; i < totalFrames; i++) if (rng() < dropRate) dropped.add(i);
  const ordered = [];
  for (let i = 0; i < totalFrames; i++) {
    if (dropped.has(i)) continue;
    if (rng() < disorderRate && ordered.length > 0) {
      const j = Math.floor(rng() * ordered.length);
      ordered.push(ordered[j]);
      ordered[j] = i;
    } else {
      ordered.push(i);
    }
  }

  let dupCount = 0;
  for (const seq of ordered) {
    const block = encoder.encode(seq);
    if (rng() < dupRate) {
      // 重复同 seq → 触发 LTDecoder.framesDup
      decoder.addFrame(seq, block);
      decoder.addFrame(seq, block);
      dupCount++;
    }
    const outcome = ledger.recordFrame(SESSION_ID, seq);
    if (outcome.kind === 'new') {
      decoder.addFrame(seq, block);
    }
  }
  const stats = ledger.getStats(SESSION_ID);
  log(`      实际到达 seq 数 = ${ordered.length}`);
  log(`      丢帧 = ${dropped.size}`);
  log(`      dedup = ${stats.deduped} (decoder.dup=${decoder.framesDup}, dup-attempts=${dupCount})`);
  log(`      reordered = ${stats.reordered}`);
  log(`      decoder.framesNew = ${decoder.framesNew}`);

  log('');
  log(`[5/8] LTDecoder peel 还原`);
  log(`      decoder.isComplete = ${decoder.isComplete}`);
  if (!decoder.isComplete) {
    log(`      ✗ FAIL：丢帧过多，无法 peel`);
    throw new Error('peel incomplete: too many drops');
  }
  const recovered = decoder.assemble();
  log(`      recovered bytes = ${recovered.byteLength}`);
  log(`      expected bytes   = ${payloadBytes.byteLength}`);

  log('');
  log(`[6/8] FNV-1a 完整性检查`);
  const recoveredFnv = fnv1a(recovered);
  log(`      recovered.FNV = 0x${recoveredFnv.toString(16).padStart(8, '0')}`);
  log(`      manifest.FNV  = 0x${manifest.payloadFNV.toString(16).padStart(8, '0')}`);
  if (recoveredFnv !== manifest.payloadFNV) {
    log(`      ✗ FAIL：FNV 不一致`);
    throw new Error('fnv mismatch');
  }
  log(`      ✓ FNV 一致`);

  // byte-equal 校验
  let byteEqual = true;
  for (let i = 0; i < recovered.byteLength; i++) {
    if (recovered[i] !== payloadBytes[i]) { byteEqual = false; break; }
  }
  log(`      byte-equal = ${byteEqual}`);
  if (!byteEqual) throw new Error('byte-equal mismatch');

  log('');
  log(`[7/8] 状态机：draft → ready → receiving → verified → signed`);
  const sm = new SessionStateMachine();
  sm.transition('ready', { manifestValid: true });
  sm.transition('receiving', { manifestValid: true, payloadMagicOk: true });
  sm.transition('verified', { manifestValid: true, payloadMagicOk: true, hashMatched: true });
  sm.transition('signed', { manifestValid: true, payloadMagicOk: true, hashMatched: true, signedBy: 'reviewer@example.org' });
  log(`      final state = ${sm.state}`);

  log('');
  log(`[8/8] 导出审计包（JSON + ZIP）`);
  const sessionStats = {
    collected: stats.collected,
    deduped: stats.deduped,
    reordered: stats.reordered,
    tamperDetected: 0,
    lastSeq: stats.lastSeq,
  };
  const peelSteps = ledger.sessions.get(SESSION_ID).steps;
  const receipts = [{ signedBy: 'reviewer@example.org', signedAt: new Date().toISOString(), state: 'signed' }];
  const { bundle } = buildAuditBundleJson(recovered, manifest, sessionStats, peelSteps, receipts, SESSION_ID);
  log(`      payload_sha256 = ${bundle.payload_sha256.slice(0, 24)}…`);
  const jsonAudit = JSON.stringify(bundle, null, 2);
  await writeFile(resolve(AUDIT_DIR, 'audit-session17.json'), jsonAudit);
  log(`      wrote docs/screenshots/audit/audit-session17.json (${jsonAudit.length} bytes)`);

  const zip = buildAuditBundleZip(recovered, manifest, sessionStats, peelSteps, receipts, SESSION_ID);
  await writeFile(resolve(AUDIT_DIR, zip.filename), zip.bytes);
  log(`      wrote docs/screenshots/audit/${zip.filename} (${zip.bytes.byteLength} bytes)`);

  log('');
  log('════════════════════════════════════════════════════════════════════');
  log('  演示结果');
  log('════════════════════════════════════════════════════════════════════');
  log(`  recovery_rate        = 1.00`);
  log(`  hash_mismatch        = 0`);
  log(`  frame_stats.received = ${decoder.framesNew}`);
  log(`  frame_stats.deduped  = ${decoder.framesDup}`);
  log(`  frame_stats.reordered = ${stats.reordered}`);
  log(`  frame_stats.dropped  = ${dropped.size}`);
  log(`  final state          = ${sm.state}`);
  log(`  audit bundle SHA-256 = ${bundle.payload_sha256.slice(0, 32)}…`);
  log('');

  const report = [
    'fountain-airgap-export · 端到端演示输出',
    `generated_at: ${new Date().toISOString()}`,
    '',
    '--- 1. 脱敏样本 ---',
    `sample:      ${SAMPLE_PATH}`,
    `manifest:    ${MANIFEST_PATH}`,
    `payloadSize: ${payloadBytes.byteLength} bytes`,
    `manifest.payloadFNV: 0x${manifest.payloadFNV.toString(16).padStart(8, '0')}`,
    '',
    '--- 2. 编码参数 ---',
    `blockLen:  ${blockLen}`,
    `K:         ${encoder.k}`,
    `totalLen:  ${payloadBytes.byteLength}`,
    `frames:    ${totalFrames}`,
    `sessionId: ${SESSION_ID}`,
    '',
    '--- 3. 链路干扰 ---',
    `dropRate:    ${dropRate}`,
    `disorderRate:${disorderRate}`,
    `dupRate:     ${dupRate}`,
    `dropped:     ${dropped.size}`,
    `arrived:     ${ordered.length}`,
    '',
    '--- 4. 解码结果 ---',
    `framesNew:    ${decoder.framesNew}`,
    `framesDup:    ${decoder.framesDup}`,
    `reordered:    ${stats.reordered}`,
    `recovered:    ${recovered.byteLength} bytes`,
    `expected:     ${payloadBytes.byteLength} bytes`,
    `byte-equal:   ${byteEqual}`,
    '',
    '--- 5. 完整性闸门 ---',
    `recoveredFNV: 0x${recoveredFnv.toString(16).padStart(8, '0')}`,
    `manifestFNV:  0x${manifest.payloadFNV.toString(16).padStart(8, '0')}`,
    `hashMatched:  true`,
    `hashMismatch: 0`,
    '',
    '--- 6. 状态机 ---',
    `finalState:   ${sm.state}`,
    `signedBy:     reviewer@example.org`,
    '',
    '--- 7. 审计包 ---',
    `payload_sha256: ${bundle.payload_sha256}`,
    `payload_fnv1a:  0x${bundle.payload_fnv1a.toString(16).padStart(8, '0')}`,
    `peel_steps:     ${bundle.peel_steps.length}`,
    `audit_json:     docs/screenshots/audit/audit-session17.json`,
    `audit_zip:      docs/screenshots/audit/${zip.filename}`,
    '',
    '--- 8. 验收结论 ---',
    `recovery_rate:  1.00`,
    `hash_mismatch:  0`,
    `byte-equal:     ${byteEqual}`,
    `final_state:    ${sm.state}`,
    '',
    '注：所有数据均为脱敏样例（<EXAMPLE_EVIDENCE> / 类目占位），不包含真实住院号 / 处方号 / 患者姓名。',
  ].join('\n');
  await writeFile(OUTPUT_PATH, report);
  log(`[demo] 输出报告: ${OUTPUT_PATH}`);
  log('');
}

main().catch((err) => {
  console.error('[demo] FAILED:', err);
  process.exit(1);
});
