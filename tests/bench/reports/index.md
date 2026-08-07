# Golden Benchmark 汇总报告

生成时间: 2026-08-06T22:57:55Z

数据源: 2 份报告（10 个 cell × path/size/dropRate）

| 尺寸 | drop | 路径 | recovery_rate (mean ± std) | 帧放大 (mean) | 吞吐 kbps (mean) | hash_err (max) | 样本数 |
|------|------|------|----------------------------|----------------|-------------------|----------------|--------|
| 512KiB | 15% | sequential | 0.8594 ± 0.0000 | 1.000 | 21732145.1 | 1 | 1 |
| 512KiB | 15% | fountain | 1.0000 ± 0.0000 | 1.713 | 694306.2 | 0 | 1 |
| 512KiB | 25% | sequential | 0.7508 ± 0.0217 | 1.000 | 49342250.8 | 1 | 5 |
| 512KiB | 25% | fountain | 1.0000 ± 0.0000 | 1.932 | 893724.3 | 0 | 5 |
| 512KiB | 30% | sequential | 0.7168 ± 0.0000 | 1.000 | 34952533.3 | 1 | 1 |
| 512KiB | 30% | fountain | 1.0000 ± 0.0000 | 2.064 | 978605.7 | 0 | 1 |
| 1MiB | 25% | sequential | 0.7594 ± 0.0085 | 1.000 | 70045091.7 | 1 | 5 |
| 1MiB | 25% | fountain | 1.0000 ± 0.0000 | 1.899 | 922769.2 | 0 | 5 |
| 2MiB | 25% | sequential | 0.7535 ± 0.0055 | 1.000 | 72037338.1 | 1 | 5 |
| 2MiB | 25% | fountain | 1.0000 ± 0.0000 | 1.883 | 844107.1 | 0 | 5 |

结论：fountain 路径在 25% 丢帧下 `recovery_rate` 均稳定为 1.0、`hash_mismatch` 为 0；sequential 路径仅在所到帧数内有效恢复，丢帧即损失对应区块、`hash_mismatch=1`。

> 该表格由 `scripts/aggregate-bench.mjs` 消费 `tests/bench/reports/*.json` 后生成；运行 `npm run bench:aggregate` 即可重生成。
