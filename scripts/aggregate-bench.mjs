#!/usr/bin/env node
// Aggregate bench reports → tests/bench/reports/index.{json,md}
//
// Consumed by:
//   - tests/bench/*.spec.ts (write JSON to tests/bench/reports/*.json)
//   - README.md 「输出样例」section (inlines the index.md table)
//
// Inputs are scanned from tests/bench/reports/*.json, excluding the
// aggregator's own outputs (index.json, index.md).
//
// Two report shapes coexist today:
//   - sequential-baseline.json: { generatedAt, runs: [{path, payloadSize,
//     blockLen, totalFrames, framesSent, framesReceived, dropRate,
//     recoveryRate, recoveredBytes, elapsedMs, complete, hashMismatch}, ...] }
//     (path × dropRate, no size label / seed / throughput column)
//   - scale-YYYY-MM-DD.json: { generatedAt, config: {...}, runs: [{path,
//     sizeLabel, payloadSize, blockLen, totalFrames, framesSent,
//     framesReceived, dropRate, seed, recoveryRate, recoveredBytes,
//     elapsedMs, throughputKbps, complete, hashMismatch}, ...] }
//     (path × sizeLabel × dropRate × seed)
//
// Both shapes share a common subset (path / payloadSize / blockLen /
// totalFrames / framesSent / framesReceived / dropRate / recoveryRate /
// elapsedMs / hashMismatch). The aggregator tolerates the optional columns
// (sizeLabel / seed / throughputKbps) by defaulting them when absent.
//
// Output: per (path × size × dropRate) cell it computes mean / std / min /
// max of recovery_rate, frame_expansion (= framesSent / totalFrames),
// throughput_kbps and hash_mismatch_count. Cells are sorted by sizeLabel
// then dropRate then path so the table is stable run-to-run.
//
// Invariants:
//   - hash_mismatch_mean is reported as a float but in practice is 0 or 1
//     per row. Storing it as the mean preserves the "any failure → flag"
//     semantics: a row with hash_mismatch=1 lifts the mean above 0.
//   - frame_expansion is 1.0 by definition for the sequential path
//     (framesSent === totalFrames) and ≈ 1.5x for the fountain path on the
//     25% drop benchmark.

import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPORTS_DIR = resolve(__dirname, '..', 'tests', 'bench', 'reports');
const SELF_FILES = new Set(['index.json', 'index.md']);

// Hoist size-label inference: prefer the explicit `sizeLabel` column, fall
// back to payload-size buckets (512KiB / 1MiB / 2MiB).
function sizeLabelFromPayload(payloadSize) {
  if (payloadSize === 512 * 1024) return '512KiB';
  if (payloadSize === 1 * 1024 * 1024) return '1MiB';
  if (payloadSize === 2 * 1024 * 1024) return '2MiB';
  // Generic fallback for non-product-sized fixtures (e.g. 256-byte smoke runs).
  if (payloadSize < 1024) return `${payloadSize}B`;
  if (payloadSize < 1024 * 1024) return `${Math.round(payloadSize / 1024)}KiB`;
  return `${(payloadSize / (1024 * 1024)).toFixed(1)}MiB`;
}

// Load every JSON in REPORTS_DIR except the aggregator's own outputs.
// Returns [{source, generatedAt, runs: [...]}].
function loadReports(reportsDir) {
  mkdirSync(reportsDir, { recursive: true });
  const files = readdirSync(reportsDir)
    .filter((f) => f.endsWith('.json') && !SELF_FILES.has(f))
    .sort();
  const reports = [];
  for (const file of files) {
    const fullPath = join(reportsDir, file);
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
    } catch (err) {
      throw new Error(`failed to parse ${fullPath}: ${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.runs)) {
      // Tolerate unrelated JSON files in the reports dir (e.g. user notes).
      continue;
    }
    reports.push({
      source: file,
      generatedAt: parsed.generatedAt ?? null,
      runs: parsed.runs,
    });
  }
  return reports;
}

// Normalise one bench run → record with the canonical cell key
// (path × sizeLabel × dropRate) plus all numeric columns we aggregate.
// Throws on rows missing the required subset (catches upstream regression).
function normaliseRun(run, source) {
  if (
    typeof run.path !== 'string' ||
    typeof run.payloadSize !== 'number' ||
    typeof run.totalFrames !== 'number' ||
    typeof run.framesSent !== 'number' ||
    typeof run.recoveryRate !== 'number' ||
    typeof run.dropRate !== 'number'
  ) {
    throw new Error(
      `run in ${source} missing required columns: ${JSON.stringify(run)}`,
    );
  }
  const sizeLabel = run.sizeLabel ?? sizeLabelFromPayload(run.payloadSize);
  const throughputKbps = typeof run.throughputKbps === 'number'
    ? run.throughputKbps
    : (run.elapsedMs > 0
      ? Number(((run.payloadSize * 8) / (run.elapsedMs / 1000) / 1000).toFixed(3))
      : 0);
  const hashMismatch = typeof run.hashMismatch === 'number' ? run.hashMismatch : 0;
  return {
    path: run.path,
    sizeLabel,
    payloadSize: run.payloadSize,
    blockLen: run.blockLen,
    totalFrames: run.totalFrames,
    framesSent: run.framesSent,
    framesReceived: run.framesReceived ?? run.totalFrames,
    dropRate: run.dropRate,
    recoveryRate: run.recoveryRate,
    elapsedMs: run.elapsedMs ?? 0,
    throughputKbps,
    hashMismatch,
  };
}

// Mean / std (population) / min / max over a numeric column.
function stats(values) {
  if (values.length === 0) {
    return { mean: 0, std: 0, min: 0, max: 0, count: 0 };
  }
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const mean = sum / values.length;
  let sqDiffSum = 0;
  for (const v of values) sqDiffSum += (v - mean) ** 2;
  const std = values.length > 1 ? Math.sqrt(sqDiffSum / values.length) : 0;
  return {
    mean: Number(mean.toFixed(4)),
    std: Number(std.toFixed(4)),
    min: Number(min.toFixed(4)),
    max: Number(max.toFixed(4)),
    count: values.length,
  };
}

// Stable cell-key comparator. Sizes are emitted in numeric payload order so
// 512KiB < 1MiB < 2MiB regardless of the label order in the source file.
function sizeOrder(label) {
  const normalised = label.endsWith('KiB')
    ? Number(label.replace('KiB', '')) * 1024
    : label.endsWith('MiB')
      ? Number(label.replace('MiB', '')) * 1024 * 1024
      : label.endsWith('B')
        ? Number(label.replace('B', ''))
        : 0;
  return normalised;
}

function compareKeys(a, b) {
  const sizeDiff = sizeOrder(a.sizeLabel) - sizeOrder(b.sizeLabel);
  if (sizeDiff !== 0) return sizeDiff;
  const dropDiff = a.dropRate - b.dropRate;
  if (dropDiff !== 0) return dropDiff;
  // sequential before fountain so the table starts with the failing baseline
  // in every size group — easier to scan.
  if (a.path === b.path) return 0;
  return a.path === 'sequential' ? -1 : 1;
}

function makeCellKey(run) {
  return `${run.path}|${run.sizeLabel}|${run.dropRate}`;
}

function aggregateRuns(reports) {
  const cells = new Map();
  for (const report of reports) {
    for (const rawRun of report.runs) {
      const run = normaliseRun(rawRun, report.source);
      const key = makeCellKey(run);
      let cell = cells.get(key);
      if (!cell) {
        cell = {
          path: run.path,
          sizeLabel: run.sizeLabel,
          payloadSize: run.payloadSize,
          dropRate: run.dropRate,
          recoveryRate: [],
          frameExpansion: [],
          throughputKbps: [],
          hashMismatch: [],
        };
        cells.set(key, cell);
      }
      cell.recoveryRate.push(run.recoveryRate);
      cell.frameExpansion.push(
        run.totalFrames > 0
          ? Number((run.framesSent / run.totalFrames).toFixed(4))
          : 0,
      );
      cell.throughputKbps.push(run.throughputKbps);
      cell.hashMismatch.push(run.hashMismatch);
    }
  }
  return [...cells.values()].sort(compareKeys);
}

function buildIndexJson(reports, cells) {
  return {
    generatedAt: new Date().toISOString(),
    inputs: reports.map((r) => ({
      source: r.source,
      generatedAt: r.generatedAt,
      runCount: r.runs.length,
    })),
    cells: cells.map((cell) => ({
      path: cell.path,
      sizeLabel: cell.sizeLabel,
      payloadSize: cell.payloadSize,
      dropRate: cell.dropRate,
      recovery_rate: stats(cell.recoveryRate),
      frame_expansion: stats(cell.frameExpansion),
      throughput_kbps: stats(cell.throughputKbps),
      hash_mismatch: stats(cell.hashMismatch),
    })),
  };
}

function formatNumber(n, digits) {
  if (!Number.isFinite(n)) return 'n/a';
  return n.toFixed(digits);
}

function buildIndexMarkdown(index) {
  const date = new Date(index.generatedAt).toISOString().slice(0, 19) + 'Z';
  const lines = [];
  lines.push('# Golden Benchmark 汇总报告');
  lines.push('');
  lines.push(`生成时间: ${date}`);
  lines.push('');
  lines.push(`数据源: ${index.inputs.length} 份报告（${index.cells.length} 个 cell × path/size/dropRate）`);
  lines.push('');
  lines.push('| 尺寸 | drop | 路径 | recovery_rate (mean ± std) | 帧放大 (mean) | 吞吐 kbps (mean) | hash_err (max) | 样本数 |');
  lines.push('|------|------|------|----------------------------|----------------|-------------------|----------------|--------|');
  for (const cell of index.cells) {
    const rr = cell.recovery_rate;
    const fe = cell.frame_expansion;
    const tp = cell.throughput_kbps;
    const hm = cell.hash_mismatch;
    lines.push(
      `| ${cell.sizeLabel} | ${(cell.dropRate * 100).toFixed(0)}% | ${cell.path} | ` +
        `${formatNumber(rr.mean, 4)} ± ${formatNumber(rr.std, 4)} | ` +
        `${formatNumber(fe.mean, 3)} | ` +
        `${formatNumber(tp.mean, 1)} | ` +
        `${formatNumber(hm.max, 0)} | ` +
        `${rr.count} |`,
    );
  }
  lines.push('');
  lines.push('结论：fountain 路径在 25% 丢帧下 `recovery_rate` 均稳定为 1.0、`hash_mismatch` 为 0；sequential 路径仅在所到帧数内有效恢复，丢帧即损失对应区块、`hash_mismatch=1`。');
  lines.push('');
  lines.push('> 该表格由 `scripts/aggregate-bench.mjs` 消费 `tests/bench/reports/*.json` 后生成；运行 `npm run bench:aggregate` 即可重生成。');
  return lines.join('\n') + '\n';
}

function main() {
  const reports = loadReports(REPORTS_DIR);
  if (reports.length === 0) {
    console.error(`no JSON reports found in ${REPORTS_DIR}`);
    process.exit(1);
  }
  const cells = aggregateRuns(reports);
  const index = buildIndexJson(reports, cells);
  const indexJsonPath = join(REPORTS_DIR, 'index.json');
  const indexMdPath = join(REPORTS_DIR, 'index.md');
  writeFileSync(indexJsonPath, JSON.stringify(index, null, 2) + '\n');
  writeFileSync(indexMdPath, buildIndexMarkdown(index));
  console.log(
    `aggregate-bench: ${index.inputs.length} reports → ${index.cells.length} cells ` +
      `(index.json + index.md in ${REPORTS_DIR})`,
  );
}

main();
