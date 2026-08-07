/**
 * 审计包导出：JSON / ZIP 两种形态
 *
 * - JSON：直接序列化 { manifest, sessionStats, peelSteps, receipts, payload_sha256, session_id, ... }
 * - ZIP：用 fflate 打包 manifest.json / payload.bin / audit.json
 *
 * 拒绝条件（抛 AuditExportError）：
 *   - payload hash 与 manifest.payloadFNV 不一致
 *   - 跨 session 混帧（sessionStats.crossSessionMixed === true）
 *   - payload magic 错（payload.length < 4 或前 4 字节 ≠ 已知魔数）
 */

import { fnv1a } from '../core/protocol.js';
import { zipSync, strToU8 } from 'fflate';
import type { EvidenceManifest } from './manifest.js';

export interface SessionStats {
  collected: number;
  deduped: number;
  reordered: number;
  tamperDetected: number;
  /** Unique payload-hash-rejected frame sequences in first-observed order. */
  tamperedFrameSeqs?: number[];
  lastSeq: number;
  crossSessionMixed?: boolean;
}

export interface AuditFrameStats extends SessionStats {
  tamperedFrameSeqs: number[];
}

export interface PeelStep {
  frameSeq: number;
  indices: number[];
  blockLen: number;
  peelOrder: number;
  peelTime: number;
}

export interface Receipt {
  signedBy: string;
  signedAt: string;
  state: 'signed' | 'rejected';
  comment?: string;
}

export interface AuditBundle {
  manifest: EvidenceManifest;
  payload_sha256: string; // hex
  payload_fnv1a: number;
  session_id: string;
  frame_stats: AuditFrameStats;
  peel_steps: PeelStep[];
  receipts: Receipt[];
  created_at: string;
}

export class AuditExportError extends Error {
  reason: string;
  constructor(reason: string) {
    super(`audit export rejected: ${reason}`);
    this.name = 'AuditExportError';
    this.reason = reason;
  }
}

const PAYLOAD_MAGIC = 0x4d414e46; // 'MANF'，与 src/evidence/manifest-payload.ts 一致

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const cryptoObj: Crypto = (globalThis as { crypto?: Crypto }).crypto ?? new (await import('node:crypto')).webcrypto();
  const digest = await cryptoObj.subtle.digest('SHA-256', bytes);
  return bytesToHex(new Uint8Array(digest));
}

function checkPayloadMagic(payload: Uint8Array): boolean {
  if (payload.byteLength < 4) return false;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return view.getUint32(0, true) === PAYLOAD_MAGIC;
}

function assertBundleIntegrity(payload: Uint8Array, manifest: EvidenceManifest, sessionStats: SessionStats): void {
  if (!checkPayloadMagic(payload)) throw new AuditExportError('payload magic mismatch');
  if (sessionStats.crossSessionMixed === true) throw new AuditExportError('cross-session frames mixed');
  if (fnv1a(payload) !== manifest.payloadFNV) throw new AuditExportError('payload hash mismatch');
}

export async function buildAuditBundleJson(
  payload: Uint8Array,
  manifest: EvidenceManifest,
  sessionStats: SessionStats,
  peelSteps: PeelStep[],
  receipts: Receipt[],
  sessionId: string,
): Promise<{ bundle: AuditBundle; payload: Uint8Array }> {
  assertBundleIntegrity(payload, manifest, sessionStats);
  const bundle: AuditBundle = {
    manifest,
    payload_sha256: await sha256Hex(payload),
    payload_fnv1a: fnv1a(payload),
    session_id: sessionId,
    frame_stats: {
      ...sessionStats,
      tamperedFrameSeqs: [...(sessionStats.tamperedFrameSeqs ?? [])],
    },
    peel_steps: peelSteps.slice(),
    receipts: receipts.slice(),
    created_at: new Date().toISOString(),
  };
  return { bundle, payload };
}

export interface AuditBundleZip {
  bytes: Uint8Array;
  filename: string;
  entries: { manifest: string; payload: string; audit: string };
}

export async function buildAuditBundleZip(
  payload: Uint8Array,
  manifest: EvidenceManifest,
  sessionStats: SessionStats,
  peelSteps: PeelStep[],
  receipts: Receipt[],
  sessionId: string,
): Promise<AuditBundleZip> {
  const { bundle } = await buildAuditBundleJson(payload, manifest, sessionStats, peelSteps, receipts, sessionId);
  const manifestJson = JSON.stringify(manifest, null, 2);
  const auditJson = JSON.stringify(bundle, null, 2);
  const zipped = zipSync({
    'manifest.json': strToU8(manifestJson),
    'payload.bin': payload,
    'audit.json': strToU8(auditJson),
  });
  return {
    bytes: zipped,
    filename: `audit-${sessionId}.zip`,
    entries: { manifest: manifestJson, payload: 'payload.bin', audit: auditJson },
  };
}

export function serializeAuditBundleJson(bundle: AuditBundle): string {
  return JSON.stringify(bundle, null, 2);
}