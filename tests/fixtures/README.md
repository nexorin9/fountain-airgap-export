# tests/fixtures

合成与脱敏样例 fixture。仅供本地测试与 demo 使用。

## 当前内容（占位，T2）

- `README.md` — 本文件
- `placeholder.bin` — 占位二进制（512 字节全 0），仅供 import 测试。
- `generate-fixtures.mjs` — 占位脚本 stub（T2），Phase 4 T10/T15 替换为完整脱敏样例生成。

## Phase 4 补齐计划

- T10：4 类模板的 `list-512k.bin` / `rectify-1m.bin` / `selfcheck-2m.bin` / `adverse-512k.bin` 与 manifest。
- T15：4 类 × 3 尺寸 = 12 个脱敏样例包与 manifest.json。
- T22：录制 30 秒 30fps 的 `.webm` 预录帧 fixture。

## 禁止

- 任何时候不得写入真实住院号、处方号、患者姓名、真实身份证号。
- 不得依赖 HIS / EMR / LIS / 医保平台回传数据。
