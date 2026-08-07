import { fnv1a } from '../core/protocol.js';

export type EvidenceTemplate = 'list' | 'rectify' | 'selfCheck' | 'adverseEvent';

export interface EvidenceManifest {
  sourceSystem: string;
  sourceVersion: string;
  capturedAt: string;
  templateType: EvidenceTemplate;
  payloadLength: number;
  hashAlgorithm: 'FNV-1a';
  payloadFNV: number;
}

const SENSITIVE = /(住院号|处方号|患者姓名|身份证号|patient\s*name)/i;

export function buildManifest(payload: Uint8Array, opts: Omit<EvidenceManifest, 'payloadLength' | 'hashAlgorithm' | 'payloadFNV'>): EvidenceManifest {
  for (const [key, value] of Object.entries(opts)) {
    if (!value || SENSITIVE.test(String(value))) throw new Error(`manifest field ${key} contains sensitive data`);
  }
  return { ...opts, payloadLength: payload.byteLength, hashAlgorithm: 'FNV-1a', payloadFNV: fnv1a(payload) };
}

export function validateManifest(manifest: unknown): EvidenceManifest {
  if (!manifest || typeof manifest !== 'object') throw new Error('manifest must be an object');
  const m = manifest as Record<string, unknown>;
  for (const key of ['sourceSystem','sourceVersion','capturedAt','templateType']) {
    if (typeof m[key] !== 'string' || !m[key]) throw new Error(`missing manifest field: ${key}`);
    if (SENSITIVE.test(m[key] as string)) throw new Error(`sensitive manifest field: ${key}`);
  }
  if (!['list','rectify','selfCheck','adverseEvent'].includes(m.templateType as string)) throw new Error('invalid templateType');
  if (!Number.isInteger(m.payloadLength) || (m.payloadLength as number) < 0) throw new Error('invalid payloadLength');
  if (typeof m.payloadFNV !== 'number') throw new Error('invalid payloadFNV');
  return manifest as EvidenceManifest;
}
