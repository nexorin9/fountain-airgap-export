#!/usr/bin/env bash
#
# fountain-airgap-export · 端到端演示脚本
#
# 流程：依赖安装 → 构建 → 启动静态服务 → 探针 → 端到端 peel / 校验 / 审计包导出
# 仅使用脱敏 / 合成数据；不调用任何医院业务系统。
#
# 用法：
#   bash scripts/demo.sh
#   npm run demo
#
# 退出码：0 = 成功；非 0 = 失败（具体阶段由日志指引）

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${PROJECT_ROOT}"

LOG_DIR="${PROJECT_ROOT}/logs"
mkdir -p "${LOG_DIR}"
LOG_FILE="${LOG_DIR}/demo-$(date +%Y%m%d-%H%M%S).log"
echo "[demo] 日志: ${LOG_FILE}"

# 1. 依赖安装（仅当 node_modules 缺失）
if [ ! -d "node_modules" ]; then
  echo "[demo] 安装依赖..."
  npm ci 2>&1 | tee -a "${LOG_FILE}"
else
  echo "[demo] node_modules 已存在，跳过 npm ci"
fi

# 2. 生成脱敏样例包（4 × 3 = 12 个 + 12 个 manifest.json）
echo "[demo] 生成脱敏样例包..."
node scripts/generate-fixtures.mjs 2>&1 | tee -a "${LOG_FILE}"

# 3. 构建（如未构建）
if [ ! -d "src/app/dist" ]; then
  echo "[demo] 构建 SPA..."
  npm run build 2>&1 | tee -a "${LOG_FILE}"
else
  echo "[demo] dist 已存在，跳过 npm run build"
fi

# 4. 启动静态服务（后台）+ 探针
echo "[demo] 启动静态服务（后台）..."
PORT=8443 node scripts/serve.mjs >"${LOG_DIR}/demo-server.log" 2>&1 &
SERVER_PID=$!
trap 'kill ${SERVER_PID} 2>/dev/null || true' EXIT
sleep 1

echo "[demo] 健康探针..."
for i in 1 2 3 4 5; do
  if curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:8443/health | grep -q '^200$'; then
    echo "[demo] /health OK"
    break
  fi
  sleep 1
done

echo "[demo] 就绪探针..."
curl -sS http://127.0.0.1:8443/ready || echo "[demo] /ready 失败（继续运行演示）"

# 5. 端到端 peel / 校验 / 审计包导出
echo "[demo] 端到端：编码 → 25% 丢帧 → peel → FNV → 状态机 → 审计包..."
node scripts/demo.mjs 2>&1 | tee -a "${LOG_FILE}"

# 6. 样例输出摘要
if [ -f "docs/screenshots/demo-output.txt" ]; then
  echo "[demo] 输出样例摘要（docs/screenshots/demo-output.txt 顶部）:"
  head -n 20 docs/screenshots/demo-output.txt
fi

# 7. 关闭服务
echo "[demo] 关闭静态服务..."
kill ${SERVER_PID} 2>/dev/null || true
wait ${SERVER_PID} 2>/dev/null || true

echo "[demo] ✅ 演示完成"
echo "[demo] 关键产物："
echo "  - docs/screenshots/demo-output.txt     （演示报告）"
echo "  - docs/screenshots/audit/audit-session17.json  （审计包 JSON）"
echo "  - docs/screenshots/audit/audit-session17.zip   （审计包 ZIP）"
echo "  - public/samples/*.{bin,manifest.json}（12 类脱敏样例包）"
