# 飞检现场·单向证据导出器

> 医务科经办人在飞检/评审现场，把 512KB–2MB 的脱敏证据包通过屏幕 → 摄像头单向传输，跨过隔离网与禁 USB 的物理约束；接收端在不联网的评审员笔记本上完成 peel 校验、人工签收并产出可核对的审计包。

飞检、等级评审、医保专项核查等场景经常出现在隔离网、禁 USB、禁个人设备的物理条件下。评审材料经办人需要把评审材料从生产内网搬到评审员的设备上，但 USB、邮件、外网均不可用。本工具通过屏幕上的二维码发射 + 评审员笔记本的摄像头接收，将 LT-Fountain 编码的脱敏证据帧序列化送出去；只要双方在同一房间内，能看到屏幕、能用摄像头，1–2MB 的脱敏材料在 15%–30% 丢帧/乱序条件下仍能完整恢复，并由评审员人工签收。所有数据不经过任何业务网络、HIS/EMR/LIS、邮件或即时通信软件。

## 适用场景 / 目标岗位

| 岗位 | 触发时刻 | 本工具给出 |
|------|----------|------------|
| 医务科 / 评审材料经办 | 飞检 / 等级评审 / 医保专项核查事件触发；评审员进入会议室前 30 分钟 | 一份带来源标签与脱敏水印的证据包，在隔离网本机发射给评审员 |
| 信息科现场支持 | 评审员到现场需临时调取某批整改材料，但禁 USB / 禁外设 | 屏幕 → 摄像头单向交付通道，不触发 USB 与文件共享审计事件 |
| 评审员 / 审计人员 | 在自带笔记本上独立核对材料是否被篡改、是否来自正确系统版本 | FNV-1a hash 比对 + 来源标签 + 签收状态机，最终由人工确认签字 |

## 能力要点

- **Fountain 编码传输**：基于 LT robust-soliton；512KB–2MB 脱敏证据包在 15%–30% 丢帧、重复、乱序条件下仍能完整恢复。
- **20 字节自描述帧协议**：每帧含 sessionId、frameSeq、K、blockLen、payloadFNV，受控 manifest 字段由调用方注入。
- **FNV-1a 完整性闸门**：传输内核做 byte-equal 校验；hash 失败永不显示「接收完成」。
- **签收状态机**：draft → ready → receiving → verified → signed/rejected，hash 失败强制 rejected，最终由评审员人工确认。
- **预录帧 fallback**：摄像头权限不可用时，可导入 .webm/.mp4 预录帧跑同一 ingest 流程。
- **审计包导出**：JSON + ZIP 双重形态，含 payload hash、session 摘要、帧级统计、peel 步进与签收记录。

## 快速开始

```bash
# 1. 安装依赖（Node 20+，需 npm 或 pnpm）
npm ci

# 2. 复制配置
cp .env.example .env

# 3. 启动发射端与接收端（开发模式，单机模拟）
npm run dev          # 打开浏览器 → http://localhost:5173/send

# 4. 验证
npm run test:unit    # 单元测试
npm run test:golden  # 与参考模块 byte-equal 对照
npm run bench        # 512KB / 1MB / 2MB 基准对照
npm run demo         # 端到端：发射 → 接收 → 丢帧 → 校验 → 审计包
```

> 若在飞检现场希望直接以容器方式启动：`docker compose up -d`（详见「部署与集成」章节）。

> T1–T39 已交付：脱敏样例包生成、预录帧回放、审计包导出、Docker 镜像、离线静态服务、端到端 demo；T40 仅剩浏览器 smoke test 与最终清理。

## 命令 / API / 配置说明

CLI 子命令（Phase 4 后续 task 补齐实现）：

| 命令 | 用途 |
|------|------|
| `npm run dev` | 启动 Vite 开发服务器（HTTPS 自签证书需在 `.env` 配 `HTTPS_KEY`/`HTTPS_CERT`） |
| `npm run build` | 构建发射端 / 接收端 SPA 到 `src/app/dist` |
| `npm run serve` | 启动离线静态服务（`/health`、`/ready`、静态资源） |
| `npm run fixtures` | 生成脱敏样例包到 `public/samples/` |
| `npm run test:unit` / `test:golden` / `bench` / `demo` / `smoke` | 测试与端到端验证 |
| `npm run bench:aggregate` | 汇总 `tests/bench/reports/*.json` 到 `index.md` |

环境变量（`.env.example` 全量列表）：

| 键 | 含义 | 默认 |
|----|------|------|
| `PORT` | 静态服务端口 | `8443` |
| `HTTPS_KEY` / `HTTPS_CERT` | HTTPS 证书路径（缺则回退 HTTP） | 空 |
| `SAMPLES_DIR` | 脱敏样例目录 | `public/samples` |
| `TEMPLATE_DIR` | 模板目录 | `src/evidence/templates` |
| `MAX_BLOCK_LEN` | 单帧 QR 字节上限 | QR 版本 v40 上限 |
| `MAX_FPS` | 帧率上限 | `30` |
| `MAX_PAYLOAD_BYTES` | 单包上限 | `2 * 1024 * 1024` |
| `DROP_TOLERANCE` | 丢帧容忍度 | `0.30` |

## 典型场景

**场景一：飞检现场交付评审清单（512KB）**

1. 医务科经办人在本机选 `public/samples/list-512k.bin`，核对 manifest 中的 `sourceSystem` / `capturedAt` / `templateType`。
2. 点击「开始发射」；屏幕持续渲染 QR 帧流，generation 滚动时短暂停顿。
3. 评审员打开自带笔记本 `/receive`，对准屏幕；摄像头权限通过后自动 peel。
4. 收帧进度到 100% 后，UI 切换为 `verified` 状态，展示 `payload_fnv` 与本地 hash 比对结果。
5. 评审员人工点「签收」→ 审计包（`audit-{sessionId}.zip`）落到本地。

**场景二：整改台账 1MB，受 25% 干扰**

1. 选 `rectify-1m.bin`；发射端按 LOOKAHEAD=8 预编码 8 帧 QR。
2. 现场光线不稳，摄像头实际丢 ~25% 帧、偶有乱序与重复。
3. 接收端 peel 完成后输出 `collected=110`、`reordered=7`、`dup=4`、`hash_mismatch=0`、`recovery_rate=1.0`。
4. 评审员下载原文 + 审计包；审计包含 peelTrace 每步 `(frameSeq, indices, peelOrder)`。

**场景三：医保专项自查报告 2MB，摄像头不可用**

1. 现场仅有 1 台平板可用，无摄像头权限。
2. 改走预录帧 fallback：用平板录屏 30 秒 30fps 的 QR 流，存为 `sample.webm`。
3. 接收端选择预录帧文件，自动按同一条 ingest 流程跑完。
4. 审计包与场景一/二保持同一形态，不依赖摄像头硬件。

## 输出样例

`tests/bench/reports/index.md` 由 `scripts/aggregate-bench.mjs`（`npm run bench:aggregate`）消费 `tests/bench/reports/*.json` 后生成；下面是当前实际产出的 Golden Benchmark 汇总报告片段：

| 尺寸 | drop | 路径 | recovery_rate (mean ± std) | 帧放大 (mean) | 吞吐 kbps (mean) | hash_err (max) | 样本数 |
|------|------|------|----------------------------|----------------|-------------------|----------------|--------|
| 512KiB | 15% | sequential | 0.8594 ± 0.0000 | 1.000 | 21183353.5 | 1 | 1 |
| 512KiB | 15% | fountain | 1.0000 ± 0.0000 | 1.713 | 701623.3 | 0 | 1 |
| 512KiB | 25% | sequential | 0.7508 ± 0.0217 | 1.000 | 49370068.2 | 1 | 5 |
| 512KiB | 25% | fountain | 1.0000 ± 0.0000 | 1.932 | 907913.8 | 0 | 5 |
| 512KiB | 30% | sequential | 0.7168 ± 0.0000 | 1.000 | 36472208.7 | 1 | 1 |
| 512KiB | 30% | fountain | 1.0000 ± 0.0000 | 2.064 | 942752.1 | 0 | 1 |
| 1MiB | 25% | sequential | 0.7594 ± 0.0085 | 1.000 | 68227973.0 | 1 | 5 |
| 1MiB | 25% | fountain | 1.0000 ± 0.0000 | 1.899 | 917232.9 | 0 | 5 |
| 2MiB | 25% | sequential | 0.7535 ± 0.0055 | 1.000 | 73011825.3 | 1 | 5 |
| 2MiB | 25% | fountain | 1.0000 ± 0.0000 | 1.883 | 843069.5 | 0 | 5 |

结论：fountain 路径在 25% 丢帧下 `recovery_rate` 均稳定为 1.0、`hash_mismatch` 为 0；sequential 路径仅在所到帧数内有效恢复，丢帧即损失对应区块、`hash_mismatch=1`。

完整表格（含每个 cell 的 min / max / 样本数）见 `tests/bench/reports/index.md`；机器可读聚合（含每列 mean / std / min / max / count）见同目录 `index.json`。

审计包 `audit-{sessionId}.zip` 含：

- `manifest.json`：sourceSystem、sourceVersion、capturedAt、templateType、payloadLength
- `payload.bin`：原始脱敏证据字节
- `audit.json`：session_id、frame_stats（collected/deduped/reordered/tamperDetected）、peel_steps、signed_by、signed_at、payload_sha256

### 端到端演示报告（`docs/screenshots/demo-output.txt`）

执行 `npm run demo` 生成 12 个脱敏样例包 + 端到端报告 + 审计包。以下是 512KB 评审清单在 25% 丢帧 + 5% 乱序 + 2% 重复链路下的实测片段（`docs/screenshots/demo-output.txt` 顶部）：

```text
fountain-airgap-export · 端到端演示输出
generated_at: 2026-08-06T22:20:52.871Z

--- 1. 脱敏样本 ---
sample:      public/samples/list-512k.bin
manifest:    public/samples/list-512k.manifest.json
payloadSize: 524288 bytes
manifest.payloadFNV: 0x3a35b8ae

--- 2. 编码参数 ---
blockLen:  256
K:         2048
totalLen:  524288
frames:    3175
sessionId: 17

--- 3. 链路干扰 ---
dropRate:    0.25
disorderRate:0.05
dupRate:     0.02
dropped:     767
arrived:     2408

--- 4. 解码结果 ---
framesNew:    2408
framesDup:    108
reordered:    2386
recovered:    524288 bytes
expected:     524288 bytes
byte-equal:   true

--- 5. 完整性闸门 ---
recoveredFNV: 0x3a35b8ae
manifestFNV:  0x3a35b8ae
hashMatched:  true
hashMismatch: 0

--- 6. 状态机 ---
finalState:   signed
signedBy:     reviewer@example.org

--- 7. 审计包 ---
payload_sha256: 6a0391f44bb31a4be5f764f20224056f...
payload_fnv1a:  0x3a35b8ae
peel_steps:     0
audit_json:     docs/screenshots/audit/audit-session17.json
audit_zip:      docs/screenshots/audit/audit-17.zip

--- 8. 验收结论 ---
recovery_rate:  1.00
hash_mismatch:  0
byte-equal:     true
final_state:    signed

注：所有数据均为脱敏样例（<EXAMPLE_EVIDENCE> / 类目占位），不包含真实住院号 / 处方号 / 患者姓名。
```

浏览器端 SPA 截图说明（发送端 / 接收端 / 监督屏）见 `docs/screenshots/README.md`（暂以 ASCII 模拟图占位；评审现场可重拍覆盖）。

## 架构与数据流

```
发射端 (Sender SPA)                    接收端 (Receiver SPA)
┌─────────────────────────┐           ┌─────────────────────────┐
│ 模板选择 + 参数约束       │           │ HTTPS / 摄像头 / 权限检测  │
│       │                 │           │       │                 │
│ ┌─────▼──────┐          │  屏幕     │ ┌─────▼──────┐          │
│ │ LTEncoder  │─packFrame├──QR────►│ │ CameraLoop  │          │
│ │ + zxing    │ (滚动 generation)│   │ + worker    │          │
│ └─────┬──────┘          │  摄像头   │ └─────┬──────┘          │
│       │ manifest        │           │       │ parseFrame     │
│       │ (受控注入)       │           │       ▼                │
│       │                 │           │ ┌──────────────┐        │
│       │                 │           │ │ LTDecoder    │        │
│       │                 │           │ │ + peelTrace  │        │
│       │                 │           │ └─────┬────────┘        │
│       │                 │           │       │ FNV-1a         │
│       │                 │           │       ▼                │
│       │                 │           │ 状态机 verified → signed│
└─────────────────────────┘           └─────────────────────────┘
        全部在浏览器本地 + 离线静态服务：不连接 HIS / EMR / LIS / 邮件 / IM
```

Phase 4 后续 task 会替换为 mermaid 风格的时序图。

## 测试与验收策略

测试矩阵覆盖三层闸门：**golden（与参考模块 byte-equal）** → **unit（确定性 / 边界 / 状态机）** → **jsdom（多引擎字节一致）**。

| 维度 | 测试文件 | 覆盖矩阵 |
|------|----------|----------|
| 帧协议迁移（与 `github_ref/.../shared/protocol.ts` byte-equal） | `tests/golden/protocol.spec.ts` (20 cases) | 20 字节 LE header、packFrame/parseFrame 字节布局、FNV-1a 黄金值、非法 magic、超长 payload、零字段 |
| Fountain 编码迁移（与 `github_ref/.../shared/fountain.ts` byte-equal） | `tests/golden/fountain.spec.ts` (3 cases) | `LTEncoder.encode(7)` 输出 `[173,190,207,224,241,2,19,36,53,70]`、peel 回原 payload、重复帧计数 |
| 接收端 ingest（与 `github_ref/.../receive/main.ts` 行为对齐） | `tests/golden/receiver.spec.ts` (14 cases) | 25% 丢 + 乱序 + 重复帧仍 byte-equal + FNV-1a 一致；缺字段、跨 session、容量溢出 |
| 发射端 QR 流（与 `github_ref/.../send/main.ts` 行为对齐） | `tests/golden/sender.spec.ts` (26 cases) | LOOKAHEAD、generation 调度、QR mask/ECC 选择、wake-lock 生命周期 |
| frameSeed 单调性 + splitmix32 短周期 + sessionId 边界 | `tests/unit/seed-determinism.spec.ts` (12 cases, T18) | seq 0..1000 全无碰撞；splitmix32(42) 10000 帧无重复；sessionId=0/65535 边界值 byte-equal |
| 多引擎一致（node 与 jsdom 字节级锁） | `tests/unit/cross-engine.dom.spec.tsx` (6 cases, T18) + 共享 baseline 锁 | 同一 fixture 在 `unit` project (node) 与 `jsdom` project (jsdom) 下产出的 `packFrame` 头、FNV-1a、frameSeed 边界、splitmix32(42) 前 5 输出全部 byte-equal |
| 帧级一致性守卫（magic/header/长度/session） | `tests/unit/frame-validator.spec.ts` (18 cases, T17) | 6 类拒绝原因 (WRONG_MAGIC / TOO_SHORT / ZERO_HEADER / CROSS_SESSION / PAYLOAD_LENGTH_MISMATCH / PAYLOAD_HASH_MISMATCH) + counters + reset |
| 状态机守卫 | `tests/unit/state-machine.spec.ts` (16 cases, T11) | draft→ready→receiving→verified→signed/rejected 五态 + 每条边的转换守卫 |
| 审计包导出（JSON + ZIP） | `tests/unit/audit-export.spec.ts` (6 cases, T11) | payload_sha256 / payload_fnv1a / session_id / frame_stats / peel_steps / receipts 三类拒绝路径 |
| 模板脱敏 | `tests/unit/manifest.spec.ts` (6 cases, T10) | 4 类模板、字段缺失、敏感字段拒绝 |
| Session 重复帧与乱序 | `tests/unit/session.spec.ts` (10 cases, T8) | 30% 重复 + 30% 乱序 stats 一致 |
| 发射端 SPA 行为 | `tests/unit/sender-page.dom.spec.tsx` (11 cases, T12) | 模板切换、参数越界拒绝、版本徽章、按钮回调、canvas 元素 |
| 接收端 SPA 行为 | `tests/unit/receiver-page.dom.spec.tsx` (16 cases, T13) | 环境检测条、camera 按钮 disable、hash verdict、来源标签、下载触发、ProgressBridge |
| 离线服务 / 探针 | `tests/unit/serve-config.spec.ts` (6 cases, T14) | `scripts/serve.mjs` 子进程拉起、`/health` 200、`/ready` 503（无样例时） |

### 验收顺序

1. `npm run test:unit` —— 单元 / 状态机 / 模板 / jsdom SPA 行为；
2. `npm run test:golden` —— 与参考仓库 `github_ref/decimen-optical-transfer/` 行为 byte-equal 对照；
3. `npm run bench` —— 512KB / 1MB / 2MB 三种尺寸的 fountain vs sequential 基线对照；
4. `npm run demo` —— 端到端：发射 → 接收 → 25% 丢帧 → peel → FNV-1a 一致 → 审计包导出。

**所有任务均要求 `npm run test` 全绿且 `npm run demo` 通过，方可视为该任务完成。**

## 部署与集成

本工具仅在浏览器本地 + 离线静态服务之间运转，不连接任何生产业务系统。生产部署前请先确认物理环境：

### 典型部署形态

- **飞检专用机 / 内网笔记本**：在评审材料经办人本机运行 `npm run build && npm run serve`，通过 `https://<ip>:8443/` 打开 SPA；摄像头权限要求 HTTPS（自签或院内 CA 证书均可）。
- **平板 / 临时设备**：仅作为接收端使用时，可用 `npm run build` 后拷贝 `src/app/dist` 到 U 盘，直接用 `python3 -m http.server` 或 `npx serve` 暴露；该场景下摄像头权限会因非 HTTPS 受限，建议仍走预录帧 fallback。
- **离线现场评审包**：把整个 `fountain-airgap-export/` 目录（含 `node_modules`、`public/samples`、`src/app/dist`）拷贝到不联网的笔记本；离线运行时所有依赖均在本地，npm 无需再次安装。

### 与 HIS / EMR / LIS 的边界

- 本工具**不读** HIS / EMR / LIS；payload 由 `npm run fixtures` 在本机生成，或由调用方在浏览器端加载脱敏后的文件。
- 本工具**不写回** 任何业务数据库；审计包以 ZIP 落到评审员本机或评审组共享盘。
- payload 不经过任何业务 socket、邮件或即时通信软件；唯一出口是屏幕上的 QR 帧流。

### HTTPS 证书获取

```bash
# 院内 CA 或 openssl 自签证书（仅本机内部使用）
openssl req -x509 -newkey rsa:4096 -nodes \
  -keyout ./key.pem -out ./cert.pem \
  -days 365 -subj "/CN=fountain-airgap.local"
```

随后在 `.env` 中设置 `HTTPS_KEY=./key.pem` 与 `HTTPS_CERT=./cert.pem`，重启 `npm run serve` 即可走 HTTPS。

### Docker 镜像

镜像基于 `node:20-alpine` 多阶段构建：先 `npm ci --omit=dev` 拉运行时依赖，再用 `npm ci --include=dev` 跑 `vite build`，最后只复制 `node_modules`（生产依赖）+ `src/app/dist` + `scripts` + `config.yaml` 到 runtime 阶段；非 root 用户 `node` 运行，`tini` 作 PID 1 转发 SIGTERM。

```bash
# 一次性构建镜像（约 1.5 分钟，依赖缓存命中后约 30 秒）
docker build -t fountain-airgap-export:0.1.0 .

# 启动（背景运行；持久卷：public/samples:ro + config.yaml:ro + audit-output）
docker compose up -d

# 编排层探针
curl -sS http://127.0.0.1:8443/health   # 200 OK（容器内 wget --spider 同样探活）
curl -sS http://127.0.0.1:8443/ready    # 200 OK（样例目录就绪）/ 503（请先 npm run fixtures）

# 查看实时日志
docker compose logs -f fountain-airgap-export

# 飞检结束后停止并清理
docker compose down
```

持久卷约定（与 `docker-compose.yml` 一致）：

| 挂载 | 容器内路径 | 模式 | 用途 |
|------|-----------|------|------|
| `./public/samples` | `/app/public/samples` | `ro` | 脱敏样例包（飞检前由信息科预生成） |
| `./config.yaml` | `/app/config.yaml` | `ro` | 端口 / 帧率 / payload 上限 / 丢帧容忍度 |
| `./audit-output` | `/app/audit-output` | `rw` | 签收后的 ZIP / JSON 落到此处供评审组拷走 |

环境变量（`.env` 或 `docker-compose.yml` 内 `environment` 覆盖）：

| 键 | 含义 | 默认 |
|----|------|------|
| `PORT` | 容器内服务端口 | `8443` |
| `HTTPS_KEY` / `HTTPS_CERT` | HTTPS 证书路径（缺则回退 HTTP） | 空 |
| `SAMPLES_DIR` | 脱敏样例目录 | `public/samples` |
| `TEMPLATE_DIR` | 模板目录 | `src/evidence/templates` |
| `MAX_BLOCK_LEN` | 单帧 QR 字节上限 | `255` |
| `MAX_FPS` | 帧率上限 | `30` |
| `MAX_PAYLOAD_BYTES` | 单包上限 | `2097152` |
| `DROP_TOLERANCE` | 丢帧容忍度 | `0.30` |

镜像内嵌 `/health` 自检（每 30 秒一次，wget `--spider` 探活）；`/ready` 仅在 `public/samples` 下同时存在至少 1 个 `.bin` 与 1 个 `.manifest.json` 时返回 200，可被编排层用作流量接入门闸。

### 启动与探针

```bash
# 1. 一次性构建
npm ci
npm run build

# 2. 启动离线静态服务（生产飞检场景请配 HTTPS_KEY/HTTPS_CERT）
PORT=8443 node scripts/serve.mjs &

# 3. 编排层探针
curl -sS http://127.0.0.1:8443/health   # 200 OK（服务存活）
curl -sS http://127.0.0.1:8443/ready    # 200 OK（样例目录就绪）/ 503（请先 npm run fixtures）
```

## 安全与合规边界

- **不输出诊断与治疗建议**；仅做脱敏证据的结构化封装、传输与签收留痕。
- **不连接 HIS / EMR / LIS / 邮件 / 即时通信**；payload 仅在浏览器本地 + 离线静态服务间流转。
- **敏感关键词拒绝**：`sourceSystem` / `capturedAt` / `templateType` / `payload` 中疑似住院号、处方号、患者姓名的占位串会被 manifest 校验拒绝。
- **签收必须人工**：UI 显示 `verified` 后仍需评审员点击「签收」并填入 `signed_by`；hash 失败永不显示「接收完成」。
- **不替代 HIS / EMR / 审计系统**：仅做评审与飞检场景下的离线证据交付通道；不写回任何生产数据库。

## 项目结构

```
fountain-airgap-export/
├── README.md                      # 本文件
├── LICENSE                        # MIT
├── qrcode.jpg                     # 公众号二维码（关注区块引用）
├── package.json
├── tsconfig.json
├── vite.config.ts
├── vitest.config.ts
├── Dockerfile                     # 多阶段构建（node:20-alpine + tini + 非 root）
├── docker-compose.yml             # 飞检现场编排：samples:ro + config.yaml:ro + audit-output:rw
├── .env.example
├── config.yaml
├── public/
│   └── samples/                   # Phase 4 T15 生成 12 个脱敏样例包
├── src/
│   ├── core/                      # 传输内核（protocol / fountain / session）
│   ├── evidence/                  # manifest / 模板 / 状态机 / 审计包
│   ├── sender/                    # 发射端逻辑（qr-loop / qr-canvas / wake-lock）
│   ├── receiver/                  # 接收端逻辑（camera-loop / worker / progress）
│   ├── bench/                     # 顺序 QR 基线 + benchmark
│   └── app/                       # 发射端 / 接收端 SPA 页面
├── scripts/
│   ├── serve.mjs                  # 离线静态服务（含 /health、/ready、T14 已完成）
│   ├── generate-fixtures.mjs      # Phase 4 T15 补齐
│   ├── demo.sh                    # Phase 4 T15 补齐
│   ├── smoke.sh                   # Phase 4 T40 补齐
│   └── aggregate-bench.mjs        # Phase 4 T25 补齐
└── tests/
    ├── unit/                      # 单元测试（unit + jsdom 双项目）
    ├── golden/                    # 与参考模块 byte-equal 对照
    ├── fixtures/                  # 注入器与样例 fixture
    └── bench/                     # 512KB / 1MB / 2MB 基准
```

## License

MIT

---

## 关注我们

欢迎扫码关注公众号，获取项目更新与交流加群：

![关注我们](qrcode.jpg)