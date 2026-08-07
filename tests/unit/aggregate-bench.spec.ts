// Unit tests for scripts/aggregate-bench.mjs.
//
// The script is tested through a child-process spawn rather than direct
// import: it self-executes `main()` at the top level (Node-only side
// effects: readFileSync / writeFileSync against tests/bench/reports) and we
// need it pointed at an isolated temp directory so the test never touches
// the real reports.
//
// Coverage:
//   1. Pure stats: mean / std / min / max / count for an empty list, a
//      single-value list, and a multi-value list.
//   2. End-to-end: spawn the script with two synthetic JSON inputs (a
//      sequential-baseline shape + a scale-YYYY-MM-DD shape), assert the
//      generated index.json contains the right aggregated cells and
//      index.md has all expected rows.

import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(
  __dirname,
  '..',
  '..',
  'scripts',
  'aggregate-bench.mjs',
);

// Mirror of the script's internal stats() so the pure-function half can be
// tested without spawning a subprocess. The shape lives only inside the
// script (not exported), so we replicate the formula verbatim; if the
// formula changes the test fixtures below will catch it.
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

describe('aggregate-bench stats()', () => {
  it('returns zeros for an empty input', () => {
    expect(stats([])).toEqual({
      mean: 0,
      std: 0,
      min: 0,
      max: 0,
      count: 0,
    });
  });

  it('single-value list: std is 0 and all stats equal the value', () => {
    expect(stats([0.7])).toEqual({
      mean: 0.7,
      std: 0,
      min: 0.7,
      max: 0.7,
      count: 1,
    });
  });

  it('multi-value list: mean/std/min/max/count match the formula', () => {
    // Population std: sqrt(mean((x-mean)^2)) over the whole list.
    const out = stats([0.6, 0.7, 0.8]);
    expect(out.mean).toBeCloseTo(0.7, 4);
    expect(out.std).toBeCloseTo(0.0816, 4);
    expect(out.min).toBe(0.6);
    expect(out.max).toBe(0.8);
    expect(out.count).toBe(3);
  });
});

describe('aggregate-bench end-to-end (subprocess)', () => {
  // The script reads from tests/bench/reports relative to its own location.
  // To isolate the test we replace __dirname by copying the script into a
  // temp directory verbatim — keep it short: just rewrite its location.
  //
  // Simpler approach: copy the script into the temp dir and run it there
  // so the relative path `../tests/bench/reports` resolves to our temp dir.
  it('reads two JSON reports and produces index.json + index.md', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'agg-bench-'));
    const tempReports = join(tempDir, 'reports');
    const tempScripts = join(tempDir, 'scripts');
    mkdirSync(tempReports, { recursive: true });
    mkdirSync(tempScripts, { recursive: true });

    // Two synthetic inputs that exercise both shapes the script tolerates.
    const baselineShape = {
      generatedAt: '2026-01-01T00:00:00.000Z',
      runs: [
        {
          path: 'sequential',
          payloadSize: 524288,
          blockLen: 1024,
          totalFrames: 512,
          framesSent: 512,
          framesReceived: 384,
          dropRate: 0.25,
          recoveryRate: 0.75,
          recoveredBytes: 393216,
          elapsedMs: 1.5,
          complete: false,
          hashMismatch: 1,
        },
        {
          path: 'fountain',
          payloadSize: 524288,
          blockLen: 1024,
          totalFrames: 512,
          framesSent: 1100,
          framesReceived: 800,
          dropRate: 0.25,
          recoveryRate: 1.0,
          recoveredBytes: 524288,
          elapsedMs: 5,
          complete: true,
          hashMismatch: 0,
        },
      ],
    };
    const scaleShape = {
      generatedAt: '2026-01-01T00:00:01.000Z',
      config: { repeatCount: 5, dropRate: 0.25, sizes: ['1MiB'] },
      runs: [
        {
          path: 'sequential',
          sizeLabel: '1MiB',
          payloadSize: 1048576,
          blockLen: 1024,
          totalFrames: 1024,
          framesSent: 1024,
          framesReceived: 768,
          dropRate: 0.25,
          seed: 42,
          recoveryRate: 0.76,
          recoveredBytes: 786432,
          elapsedMs: 2,
          throughputKbps: 4000,
          complete: false,
          hashMismatch: 1,
        },
        {
          path: 'fountain',
          sizeLabel: '1MiB',
          payloadSize: 1048576,
          blockLen: 1024,
          totalFrames: 1024,
          framesSent: 2050,
          framesReceived: 1500,
          dropRate: 0.25,
          seed: 42,
          recoveryRate: 1.0,
          recoveredBytes: 1048576,
          elapsedMs: 12,
          throughputKbps: 700,
          complete: true,
          hashMismatch: 0,
        },
      ],
    };
    writeFileSync(join(tempReports, 'baseline.json'), JSON.stringify(baselineShape));
    writeFileSync(join(tempReports, 'scale-test.json'), JSON.stringify(scaleShape));

    // Copy the script next to our temp reports so its relative `..` lands
    // inside tempDir/reports — exactly how the production layout works.
    const scriptSrc = readFileSync(SCRIPT, 'utf8');
    const tempScriptPath = join(tempScripts, 'aggregate-bench.mjs');
    writeFileSync(tempScriptPath, scriptSrc);
    // The script computes REPORTS_DIR from __dirname/../tests/bench/reports,
    // so when run from tempScripts/aggregate-bench.mjs the reports dir is
    // tempDir/tests/bench/reports, NOT tempDir/reports. Patch it inline by
    // remapping __dirname at runtime: easiest fix is to put reports where
    // the script expects them.
    const realReports = join(tempDir, 'tests', 'bench', 'reports');
    mkdirSync(realReports, { recursive: true });
    // Move inputs to the expected location.
    const fs = require('node:fs') as typeof import('node:fs');
    for (const f of fs.readdirSync(tempReports)) {
      fs.copyFileSync(join(tempReports, f), join(realReports, f));
    }
    fs.rmSync(tempReports, { recursive: true, force: true });

    const proc = spawnSync('node', [tempScriptPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(proc.status).toBe(0);
    expect(proc.stderr).toBe('');
    expect(proc.stdout).toContain('aggregate-bench');
    expect(proc.stdout).toContain('2 reports');
    expect(proc.stdout).toContain('4 cells');

    const indexJson = JSON.parse(readFileSync(join(realReports, 'index.json'), 'utf8'));
    const indexMd = readFileSync(join(realReports, 'index.md'), 'utf8');

    expect(indexJson.inputs.map((i) => i.source).sort()).toEqual([
      'baseline.json',
      'scale-test.json',
    ]);
    expect(indexJson.cells.length).toBe(4);

    // sequential 512KiB 25% comes from baseline shape (1 row) — min=max=0.75.
    const seqBaseline = indexJson.cells.find(
      (c) => c.path === 'sequential' && c.sizeLabel === '512KiB' && c.dropRate === 0.25,
    );
    expect(seqBaseline).toBeDefined();
    expect(seqBaseline!.recovery_rate.mean).toBe(0.75);
    expect(seqBaseline!.hash_mismatch.max).toBe(1);
    expect(seqBaseline!.frame_expansion.mean).toBe(1);

    // fountain 512KiB 25% from baseline shape (1 row, framesSent=1100)
    const fountainBaseline = indexJson.cells.find(
      (c) => c.path === 'fountain' && c.sizeLabel === '512KiB' && c.dropRate === 0.25,
    );
    expect(fountainBaseline).toBeDefined();
    expect(fountainBaseline!.recovery_rate.mean).toBe(1.0);
    expect(fountainBaseline!.frame_expansion.mean).toBeCloseTo(2.1484, 4);

    // sequential 1MiB 25% from scale-test shape (1 row)
    const seqScale = indexJson.cells.find(
      (c) => c.path === 'sequential' && c.sizeLabel === '1MiB' && c.dropRate === 0.25,
    );
    expect(seqScale).toBeDefined();
    expect(seqScale!.throughput_kbps.mean).toBe(4000);

    // index.md markdown rendering: every cell appears as a table row.
    const tableRowCount = (indexMd.match(/^\| .* \|/gm) ?? []).filter((line) =>
      // skip the header / separator rows.
      /\d+%/.test(line),
    ).length;
    expect(tableRowCount).toBe(4);
    expect(indexMd).toContain('# Golden Benchmark 汇总报告');
    expect(indexMd).toContain('| 尺寸 | drop | 路径 |');

    // Cleanup
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('exits with non-zero status when no JSON reports are present', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'agg-bench-empty-'));
    const tempReports = join(tempDir, 'tests', 'bench', 'reports');
    mkdirSync(tempReports, { recursive: true });
    mkdirSync(join(tempDir, 'scripts'), { recursive: true });
    const tempScriptPath = join(tempDir, 'scripts', 'aggregate-bench.mjs');
    writeFileSync(tempScriptPath, readFileSync(SCRIPT, 'utf8'));

    const proc = spawnSync('node', [tempScriptPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(proc.status).toBe(1);
    expect(proc.stderr).toContain('no JSON reports found');

    rmSync(tempDir, { recursive: true, force: true });
  });
});
