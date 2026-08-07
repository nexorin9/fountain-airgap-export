#!/usr/bin/env node
/**
 * fountain-airgap-export · 预录帧 fixture 打包脚本
 *
 * 把 PNG 帧目录（或合成流）打包成单个 .bin 文件，每帧恰好
 * HEADER_LEN(20) + blockLen 字节，供
 * src/receiver/recorded-frame-fixture.ts → loadFixture() 使用。
 *
 * 用法（ffmpeg 解码后）：
 *   node scripts/recorded-frames-to-bin.mjs \
 *       --frames-dir <tmpframes> \
 *       --output tests/fixtures/recorded-frames/sample.bin \
 *       --session-id 0x1234 \
 *       --block-len 256
 *
 * 用法（合成 payload，离线/CI 友好）：
 *   node scripts/recorded-frames-to-bin.mjs \
 *       --synthetic \
 *       --output tests/fixtures/recorded-frames/sample.bin \
 *       --session-id 0x1234 \
 *       --payload-bytes 4096 \
 *       --block-len 128 \
 *       --drop-rate 0.20 \
 *       --dup-rate 0.05 \
 *       --seed 0xC0FFEE
 *
 * 合成路径不依赖 PNG 也不依赖 ffmpeg：在 CI / 离线环境也能复现同样
 * 字节布局的 fixture，便于 tests/unit/recorded-frame.spec.ts 直接消费。
 */

import { readdir, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname, '..');

// 与 src/core/protocol.ts 同步
const HEADER_LEN = 20;
const MAGIC0 = 0xd1;
const MAGIC1 = 0x0c;

/** 与 src/core/protocol.ts fnv1a 等价。 */
function fnv1a(bytes) {
  let h = 0x811c9dc5;
  for (const b of bytes) {
    h ^= b;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** splitmix32 (与 src/core/protocol.ts 一致) */
function splitmix32(seed) {
  let state = seed | 0;
  return () => {
    state = (state + 0x9e3779b9) | 0;
    let v = state ^ (state >>> 16);
    v = Math.imul(v, 0x21f0aaad);
    v ^= v >>> 15;
    v = Math.imul(v, 0x735a2d97);
    v ^= v >>> 15;
    return v >>> 0;
  };
}

/** frameSeed (与 src/core/fountain.ts 一致) */
function frameSeed(sessionId, seq) {
  let h = (Math.imul(sessionId + 1, 0x9e3779b1) ^ (seq + 0x85ebca6b)) | 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) | 0;
}

/** solitonCdf（与 src/core/fountain.ts 等价 — 同步实现） */
function dlog(x) {
  let e = 0;
  let m = x;
  while (m >= 1.5) { m /= 2; e++; }
  while (m < 0.75) { m *= 2; e--; }
  const z = (m - 1) / (m + 1);
  const z2 = z * z;
  let term = z, sum = 0;
  for (let n = 1; n <= 21; n += 2) {
    sum += term / n;
    term *= z2;
  }
  return e * 0.6931471805599453 + 2 * sum;
}

function solitonCdf(k) {
  const cdf = new Float64Array(k);
  if (k === 1) { cdf[0] = 1; return cdf; }
  const SOLITON_C = 0.1, SOLITON_DELTA = 0.5;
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

function xorInto(dst, src) {
  for (let i = 0; i < dst.length; i++) dst[i] = (dst[i] ^ src[i]) >>> 0;
}

class LTEncoder {
  constructor(payload, blockLen, sessionId) {
    this.k = Math.max(1, Math.ceil(payload.length / blockLen));
    this.words = Math.ceil(blockLen / 4);
    this.blocks = new Uint32Array(this.k * this.words);
    const bytes = new Uint8Array(this.blocks.buffer);
    for (let b = 0; b < this.k; b++) {
      const src = payload.subarray(b * blockLen, Math.min((b + 1) * blockLen, payload.length));
      bytes.set(src, b * this.words * 4);
    }
    this.cdf = solitonCdf(this.k);
    this.sessionId = sessionId;
    this.blockLen = blockLen;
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

function packFrame(header, block) {
  const out = new Uint8Array(HEADER_LEN + block.length);
  const view = new DataView(out.buffer);
  view.setUint8(0, MAGIC0);
  view.setUint8(1, MAGIC1);
  view.setUint16(2, header.sessionId, true);
  view.setUint32(4, header.seq, true);
  view.setUint16(8, header.k, true);
  view.setUint16(10, header.blockLen, true);
  view.setUint32(12, header.totalLen, true);
  view.setUint32(16, header.payloadFnv, true);
  out.set(block, HEADER_LEN);
  return out;
}

function parseArgs(argv) {
  const args = { synthetic: false, dropRate: 0.20, dupRate: 0.05, seed: 0xC0FFEE };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    switch (k) {
      case '--frames-dir': args.framesDir = v; i++; break;
      case '--output': args.output = v; i++; break;
      case '--session-id': args.sessionId = parseInt(v, 16); i++; break;
      case '--block-len': args.blockLen = parseInt(v, 10); i++; break;
      case '--synthetic': args.synthetic = true; break;
      case '--payload-bytes': args.payloadBytes = parseInt(v, 10); i++; break;
      case '--drop-rate': args.dropRate = parseFloat(v); i++; break;
      case '--dup-rate': args.dupRate = parseFloat(v); i++; break;
      case '--seed': args.seed = parseInt(v, 16); i++; break;
      default:
        console.error(`unknown arg: ${k}`);
        process.exit(64);
    }
  }
  if (!args.output) { console.error('--output is required'); process.exit(64); }
  if (!args.sessionId) args.sessionId = 0x1234;
  if (!args.blockLen) args.blockLen = 256;
  return args;
}

async function fromPngDir(args) {
  if (!args.framesDir) {
    console.error('--frames-dir is required unless --synthetic is set');
    process.exit(64);
  }
  const files = (await readdir(args.framesDir)).filter((f) => f.endsWith('.png')).sort();
  if (!files.length) {
    console.error(`no PNG files in ${args.framesDir}`);
    process.exit(1);
  }
  // 每帧从 PNG 像素派生一个 blockLen 字节序列（hash 截断）
  const encoder = new TextEncoder();
  const blocks = [];
  for (const f of files) {
    const buf = await import('node:fs/promises').then((m) => m.readFile(resolve(args.framesDir, f)));
    const hash = fnv1a(new Uint8Array(buf));
    const block = new Uint8Array(args.blockLen);
    const seedRng = splitmix32(hash);
    for (let i = 0; i < args.blockLen; i += 4) {
      const w = seedRng();
      block[i] = w & 0xff;
      if (i + 1 < args.blockLen) block[i + 1] = (w >>> 8) & 0xff;
      if (i + 2 < args.blockLen) block[i + 2] = (w >>> 16) & 0xff;
      if (i + 3 < args.blockLen) block[i + 3] = (w >>> 24) & 0xff;
    }
    blocks.push(block);
  }
  return { blocks, payload: null, payloadFnv: 0 };
}

function fromSynthetic(args) {
  const payloadBytes = args.payloadBytes ?? 4096;
  const payload = new Uint8Array(payloadBytes);
  const rng = splitmix32(args.seed);
  for (let i = 0; i < payload.length; i++) payload[i] = rng() & 0xff;
  const encoder = new LTEncoder(payload, args.blockLen, args.sessionId);
  const maxSeq = Math.ceil(encoder.k * 2.5) + 8;
  // 先 pack 出全部 frame bytes（seq 写入 header），再对 frame 字节数组做 drop/dup/disorder
  const totalLen = payload.byteLength;
  const payloadFnv = fnv1a(payload);
  const frames = [];
  for (let seq = 0; seq < maxSeq; seq++) {
    const block = encoder.encode(seq);
    frames.push(packFrame({
      sessionId: args.sessionId,
      seq,
      k: encoder.k,
      blockLen: args.blockLen,
      totalLen,
      payloadFnv,
    }, block));
  }
  return { frames, payload, payloadFnv };
}

async function main() {
  const args = parseArgs(process.argv);
  const { frames: rawFrames, payload, payloadFnv } = args.synthetic
    ? fromSynthetic(args)
    : await fromPngDir(args);

  let finalFrames = rawFrames;
  if (args.synthetic) {
    // drop / dup 应用在 frame 字节数组上（seq 已在 header 中，保留原始编号）
    const rng = splitmix32(args.seed ^ 0xA11CE);
    const out = [];
    for (const f of rawFrames) {
      const r = rng() * 2 ** -32;
      if (r < args.dropRate) continue;
      out.push(f);
      if (rng() * 2 ** -32 < args.dupRate) out.push(f);
    }
    // 反向按 4 帧块交换（与 receiver.spec.ts distort() 一致）—— 注意 seq
    // 不变，只是投递顺序被打乱。
    const chunkSize = 4;
    const chunks = [];
    for (let i = 0; i < out.length; i += chunkSize) chunks.push(out.slice(i, i + chunkSize));
    chunks.reverse();
    finalFrames = chunks.flat();
  }

  const concat = new Uint8Array(finalFrames.reduce((a, b) => a + b.length, 0));
  let off = 0;
  for (const u of finalFrames) { concat.set(u, off); off += u.length; }

  await mkdir(dirname(args.output), { recursive: true });
  await writeFile(args.output, concat);
  // 让 payload/payloadFnv 不被 GC 警告（合成路径已写入 header，这里只是签名留存）
  void payload; void payloadFnv;
  console.log(`[recorded-frames-to-bin] wrote ${concat.length} bytes (${finalFrames.length} frames, session=0x${args.sessionId.toString(16)}, blockLen=${args.blockLen}) → ${args.output}`);
}

function packPngSession(args, blocks) {
  // PNG 路径没有真 payload：totalLen 设为 0（解析会被协议拒绝；fixture
  // 仅用于路径验证而非端到端 peel）
  const out = [];
  for (let seq = 0; seq < blocks.length; seq++) {
    out.push(packFrame({
      sessionId: args.sessionId,
      seq,
      k: blocks.length,
      blockLen: args.blockLen,
      totalLen: blocks.length * args.blockLen,
      payloadFnv: 0,
    }, blocks[seq]));
  }
  const concat = new Uint8Array(out.reduce((a, b) => a + b.length, 0));
  let off = 0;
  for (const u of out) { concat.set(u, off); off += u.length; }
  return concat;
}

main().catch((err) => {
  console.error('[recorded-frames-to-bin] failed:', err);
  process.exit(1);
});