// Sequential QR baseline — every frame carries a single fixed-position chunk.
// No redundancy, no recovery: any frame loss is permanent data loss. This is
// the reference path the fountain QR pipeline is benchmarked against.
//
// In a one-way optical channel (camera looking at a screen, no back-channel),
// the sequential baseline will lose exactly (drop_rate × total) chunks and
// fail to assemble. The fountain path instead sends random XOR combinations
// of source blocks, so a lost frame costs only a tiny amount of time, never
// correctness — that's the gap this module exists to measure.
//
// The frame layout is intentionally minimal so the bench test can attribute
// every byte of variance to channel loss rather than framing overhead:
//
//   ┌──────────┬──────────┬─────────────────────┐
//   │ seq u32  │ total u32│ chunk (≤ chunkLen)  │
//   └──────────┴──────────┴─────────────────────┘
//   0          4           8                  8+chunkLen

export const SEQ_HEADER_LEN = 8;

/** Decode one self-describing frame. Returns null on truncation. */
export function parseSeqFrame(bytes: Uint8Array): { seq: number; total: number; chunk: Uint8Array } | null {
  if (bytes.length <= SEQ_HEADER_LEN) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const seq = view.getUint32(0, true);
  const total = view.getUint32(4, true);
  if (total === 0) return null;
  return { seq, total, chunk: bytes.subarray(SEQ_HEADER_LEN) };
}

/** Encode one chunk into a self-describing frame. */
export function packSeqFrame(seq: number, total: number, chunk: Uint8Array): Uint8Array {
  const out = new Uint8Array(SEQ_HEADER_LEN + chunk.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, seq >>> 0, true);
  view.setUint32(4, total >>> 0, true);
  out.set(chunk, SEQ_HEADER_LEN);
  return out;
}

export class SequentialEncoder {
  readonly total: number;
  readonly chunkLen: number;

  constructor(payload: Uint8Array, chunkLen: number) {
    if (chunkLen <= 0) throw new RangeError('chunkLen must be > 0');
    this.chunkLen = chunkLen;
    this.total = Math.max(1, Math.ceil(payload.length / chunkLen));
  }

  /** One chunk for slot `seq` (0-based). Out-of-range seq throws. */
  encode(seq: number, payload: Uint8Array): Uint8Array {
    if (!Number.isInteger(seq) || seq < 0 || seq >= this.total) {
      throw new RangeError(`seq ${seq} out of range 0..${this.total - 1}`);
    }
    const start = seq * this.chunkLen;
    const end = Math.min(start + this.chunkLen, payload.length);
    const chunk = payload.subarray(start, end);
    return packSeqFrame(seq, this.total, chunk);
  }

  /** Materialize every frame — bench only, real senders stream one at a time. */
  encodeAll(payload: Uint8Array): Uint8Array[] {
    const frames: Uint8Array[] = new Array(this.total);
    for (let i = 0; i < this.total; i++) frames[i] = this.encode(i, payload);
    return frames;
  }
}

export interface SequentialDecodeResult {
  ok: boolean;
  /** True if every slot landed and the payload assembled. */
  complete: boolean;
  /** Slot indices that arrived. */
  received: number[];
  /** Slot indices still missing when complete=false. */
  missing: number[];
}

export class SequentialDecoder {
  readonly total: number;
  readonly chunkLen: number;
  readonly totalLen: number;
  private readonly chunks = new Map<number, Uint8Array>();
  private readonly seen = new Set<number>();
  framesIngested = 0;
  framesDup = 0;

  constructor(total: number, chunkLen: number, totalLen: number) {
    this.total = total;
    this.chunkLen = chunkLen;
    this.totalLen = totalLen;
  }

  get collected(): number {
    return this.chunks.size;
  }

  get isComplete(): boolean {
    return this.chunks.size === this.total;
  }

  addFrame(bytes: Uint8Array): { ok: boolean; accepted?: boolean; seq?: number; reason?: string } {
    this.framesIngested++;
    const parsed = parseSeqFrame(bytes);
    if (!parsed) return { ok: false, reason: 'parse-failed' };
    if (parsed.total !== this.total) return { ok: false, reason: 'total-mismatch', seq: parsed.seq };
    if (parsed.seq >= this.total) return { ok: false, reason: 'seq-out-of-range', seq: parsed.seq };
    if (this.seen.has(parsed.seq)) {
      this.framesDup++;
      return { ok: true, accepted: false, seq: parsed.seq };
    }
    this.seen.add(parsed.seq);
    this.chunks.set(parsed.seq, parsed.chunk);
    return { ok: true, accepted: true, seq: parsed.seq };
  }

  /** Assemble received chunks in order. Missing tail bytes stay zero — the
   *  receiver distinguishes failure by `isComplete`, not by zero-padding. */
  assemble(): Uint8Array | null {
    if (!this.isComplete) return null;
    const out = new Uint8Array(this.totalLen);
    for (let i = 0; i < this.total; i++) {
      const chunk = this.chunks.get(i)!;
      const start = i * this.chunkLen;
      const len = Math.min(this.chunkLen, this.totalLen - start);
      if (len > 0) out.set(chunk, start);
    }
    return out;
  }

  /** Snapshot of decode state for benchmark reporting. */
  snapshot(): SequentialDecodeResult {
    const received: number[] = [];
    const missing: number[] = [];
    for (let i = 0; i < this.total; i++) {
      if (this.seen.has(i)) received.push(i);
      else missing.push(i);
    }
    return { ok: true, complete: this.isComplete, received, missing };
  }
}