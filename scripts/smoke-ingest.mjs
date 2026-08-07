#!/usr/bin/env node
/**
 * fountain-airgap-export · smoke ingest fixture
 *
 * 合成 1KB 脱敏 payload → LTEncoder 编 ~30 帧 → 25% 丢帧 → LTDecoder peel →
 * 校验 byte-equal 还原 + FNV-1a 一致。失败时非零退出。
 *
 * 内核与 scripts/demo.mjs 同源（与 src/core/{protocol,fountain,session}.ts 等价），
 * 这里采用 demo.mjs 已验证可跑的 LTEncoder/LTDecoder 实现以避免重复实现误差。
 *
 * 用法：node scripts/smoke-ingest.mjs
 * 仅使用脱敏 / 合成数据，不调用任何医院业务系统。
 */

import { createHash } from 'node:crypto';

// ---------- 与 demo.mjs 等价的内核 ----------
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

function fnv1a(bytes) {
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// ---------- 主流程 ----------
const PAYLOAD_LEN = 1024;            // 1 KB 合成 payload（远小于 QR v40 上限；smoke 友好）
const SESSION_ID = 0xC0DE;
const BLOCK_LEN = 128;                // → K = ceil(1024/128) = 8
const N_FRAMES = 30;                  // 远超 K × 1.5，确保 25% 丢帧也能 peel
const DROP_RATE = 0.25;

// 合成 payload（确定性，仅占位字节，不模拟真实住院号/处方号/患者姓名）
const payload = new Uint8Array(PAYLOAD_LEN);
for (let i = 0; i < PAYLOAD_LEN; i += 1) payload[i] = (i * 7 + 0x33) & 0xff;
const expectedHash = fnv1a(payload);
const expectedSha256 = createHash('sha256').update(payload).digest('hex');

// 编码 N 帧
const enc = new LTEncoder(payload, BLOCK_LEN, SESSION_ID);
const frames = [];
for (let seq = 0; seq < N_FRAMES; seq += 1) {
  frames.push({ seq, block: enc.encode(seq) });
}

// 25% 丢帧（确定性：每 4 帧丢 1 帧，索引 0,4,8,12,...）
const droppedSet = new Set();
for (let i = 0; i < frames.length; i += 4) droppedSet.add(i);
const kept = frames.filter((_, i) => !droppedSet.has(i));
const droppedCount = frames.length - kept.length;

// peel
const dec = new LTDecoder(enc.k, BLOCK_LEN, SESSION_ID, PAYLOAD_LEN);
for (const f of kept) dec.addFrame(f.seq, f.block);
const decoded = dec.assemble();

if (!decoded) {
  console.error(`[smoke-ingest] ❌ peel 失败：sent=${frames.length}, kept=${kept.length}, dropped=${droppedCount}, solved=${dec.solvedCount}/${dec.k}`);
  process.exit(1);
}

if (decoded.length !== PAYLOAD_LEN) {
  console.error(`[smoke-ingest] ❌ 解码长度不一致：期望 ${PAYLOAD_LEN}，实际 ${decoded.length}`);
  process.exit(2);
}

for (let i = 0; i < PAYLOAD_LEN; i += 1) {
  if (decoded[i] !== payload[i]) {
    console.error(`[smoke-ingest] ❌ 字节不一致于 offset=${i}`);
    process.exit(3);
  }
}

const actualHash = fnv1a(decoded);
if (actualHash !== expectedHash) {
  console.error(`[smoke-ingest] ❌ FNV-1a 不一致：期望 0x${expectedHash.toString(16)}，实际 0x${actualHash.toString(16)}`);
  process.exit(4);
}

const actualSha256 = createHash('sha256').update(decoded).digest('hex');
if (actualSha256 !== expectedSha256) {
  console.error(`[smoke-ingest] ❌ SHA-256 不一致`);
  process.exit(5);
}

console.log(`[smoke-ingest] payload     = ${PAYLOAD_LEN} bytes (synthetic, no real PHI)`);
console.log(`[smoke-ingest] session_id  = 0x${SESSION_ID.toString(16)}`);
console.log(`[smoke-ingest] K           = ${enc.k} blocks × ${BLOCK_LEN} bytes`);
console.log(`[smoke-ingest] sent        = ${frames.length}`);
console.log(`[smoke-ingest] kept        = ${kept.length}`);
console.log(`[smoke-ingest] dropped     = ${droppedCount} (drop_rate=${DROP_RATE})`);
console.log(`[smoke-ingest] deduped     = ${dec.framesDup}`);
console.log(`[smoke-ingest] decoded     = ${decoded.length} bytes (byte-equal ✓)`);
console.log(`[smoke-ingest] fnv1a       = 0x${actualHash.toString(16)} (一致 ✓)`);
console.log(`[smoke-ingest] sha256      = ${actualSha256}`);
console.log(`[smoke-ingest] ✅ smoke ingest fixture 通过`);