# tests/

测试分层目录。所有测试与 fixture 与 `fountain-airgap-export/` 同级。

## 目录划分

| 子目录        | 用途                                                                                       | 运行环境   |
|---------------|--------------------------------------------------------------------------------------------|------------|
| `unit/`       | 单元测试，覆盖核心模块的逻辑边界、单点功能、状态机转换守卫等。                             | `node`     |
| `golden/`     | 与 `github_ref/` 中参考模块（或本地参考实现）byte-equal 对照的 golden 测试。               | `node`     |
| `fixtures/`   | 注入器、合成 payload 与样例二进制；`generate-fixtures.mjs`、`injectors/{drop,disorder,tamper}.mjs`。 | 脚本       |
| `bench/`      | 512KB / 1MB / 2MB 合成证据包与 fountain/sequential 双路径 benchmark。                     | `node`     |

## 运行命令

```bash
# 全部单元测试
npm run test:unit

# 全部 golden 测试（与参考模块 byte-equal 对照）
npm run test:golden

# 全部测试（含 golden/bench）
npm run test

# 512KB/1MB/2MB benchmark
npm run bench

# 汇总 benchmark 报告
npm run bench:aggregate
```

## jsdom 子集（unit/*.dom.spec.ts）

需要浏览器/DOM API 的单元测试放进 `tests/unit/*.dom.spec.ts`，由 vitest `jsdom` 项目承载（jsdom 环境）。

不混入 `node` 环境的 `unit` 项目。

## 加入新测试的规则

- 单元测试：每个新增 src 模块至少一个 `.spec.ts`。
- Golden：迁移自 `github_ref/` 的核心模块，必须有 golden `.spec.ts`。
- Fixture：≥512KB 的合成数据用脚本生成，**禁止硬编码**真实住院号/处方号/患者姓名。
- Benchmark：每个 benchmark 写明 fixture 尺寸、丢帧率、断言项。
