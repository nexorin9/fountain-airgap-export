#!/usr/bin/env bash
#
# fountain-airgap-export · 浏览器/服务端 smoke test
#
# 流程：依赖安装（如缺失）→ 生成脱敏样例 → 构建 SPA → 启动离线静态服务（后台）→
#       /health 探针 → /ready 探针 → 端到端 ingest fixture（5 帧 fountain + 25% 丢帧）
#       → FNV-1a hash 校验 → 落盘 docs/screenshots/smoke-report.json → 关闭服务
#
# 仅使用脱敏 / 合成数据；不调用任何医院业务系统、摄像头、生产接口。
#
# 用法：
#   bash scripts/smoke.sh
#   npm run smoke
#
# 退出码：0 = 全绿；非 0 = 失败（具体阶段由日志指引）

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${PROJECT_ROOT}"

LOG_DIR="${PROJECT_ROOT}/logs"
mkdir -p "${LOG_DIR}"
LOG_FILE="${LOG_DIR}/smoke-$(date +%Y%m%d-%H%M%S).log"
echo "[smoke] 日志: ${LOG_FILE}"

REPORT_DIR="${PROJECT_ROOT}/docs/screenshots"
mkdir -p "${REPORT_DIR}"
REPORT_PATH="${REPORT_DIR}/smoke-report.json"

PORT="${SMOKE_PORT:-8443}"
SERVER_URL="http://127.0.0.1:${PORT}"
SERVER_PID=""

cleanup() {
  if [ -n "${SERVER_PID}" ]; then
    echo "[smoke] 关闭静态服务 (pid=${SERVER_PID})..."
    kill "${SERVER_PID}" 2>/dev/null || true
    wait "${SERVER_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT

# ---------- 1. 依赖（如缺失） ----------
if [ ! -d "node_modules" ]; then
  echo "[smoke] 安装依赖..."
  npm ci 2>&1 | tee -a "${LOG_FILE}"
else
  echo "[smoke] node_modules 已存在，跳过 npm ci"
fi

# ---------- 2. 脱敏样例（如缺失） ----------
if [ ! -f "public/samples/list-512k.bin" ]; then
  echo "[smoke] 生成脱敏样例包..."
  npm run fixtures 2>&1 | tee -a "${LOG_FILE}"
else
  echo "[smoke] 脱敏样例已存在，跳过 fixtures"
fi

# ---------- 3. 构建（如缺失） ----------
if [ ! -f "src/app/dist/index.html" ]; then
  echo "[smoke] 构建 SPA..."
  npm run build 2>&1 | tee -a "${LOG_FILE}"
else
  echo "[smoke] dist 已存在，跳过 npm run build"
fi

# ---------- 4. 启动静态服务（后台） ----------
echo "[smoke] 启动静态服务（端口=${PORT}，后台）..."
PORT="${PORT}" node scripts/serve.mjs >"${LOG_DIR}/smoke-server.log" 2>&1 &
SERVER_PID=$!
sleep 1

# ---------- 5. /health 探针 ----------
HEALTH_OK=0
for i in 1 2 3 4 5 6 7 8 9 10; do
  if curl -sS -o /dev/null -w '%{http_code}' "${SERVER_URL}/health" 2>/dev/null | grep -q '^200$'; then
    HEALTH_OK=1
    echo "[smoke] /health OK (${i}s)"
    break
  fi
  sleep 1
done
if [ "${HEALTH_OK}" -ne 1 ]; then
  echo "[smoke] ❌ /health 未在 10 秒内返回 200"
  cat "${LOG_DIR}/smoke-server.log" | tail -n 30
  exit 11
fi

# ---------- 6. /ready 探针 ----------
READY_BODY="$(curl -sS "${SERVER_URL}/ready" || echo 'curl failed')"
READY_OK=0
if echo "${READY_BODY}" | grep -q '"status":"ready"'; then
  READY_OK=1
  echo "[smoke] /ready OK: ${READY_BODY}"
else
  echo "[smoke] ❌ /ready 未返回 ready: ${READY_BODY}"
  exit 12
fi

# ---------- 7. 端到端 ingest fixture（5 帧 fountain + 25% 丢帧 + hash 校验） ----------
echo "[smoke] 端到端 ingest fixture..."
node scripts/smoke-ingest.mjs 2>&1 | tee -a "${LOG_FILE}"
INGEST_RC=${PIPESTATUS[0]}
if [ "${INGEST_RC}" -ne 0 ]; then
  echo "[smoke] ❌ ingest fixture 失败（rc=${INGEST_RC}）"
  exit 13
fi

# ---------- 8. 落盘 smoke-report.json ----------
TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
HEALTH_BODY="$(curl -sS "${SERVER_URL}/health")"
cat > "${REPORT_PATH}" <<EOF
{
  "ts": "${TS}",
  "project": "fountain-airgap-export",
  "port": ${PORT},
  "server_url": "${SERVER_URL}",
  "checks": {
    "health": { "ok": true, "body": $(printf '%s' "${HEALTH_BODY}" | python3 -c 'import sys,json; print(json.dumps(sys.stdin.read()))') },
    "ready":  { "ok": ${READY_OK}, "body": $(printf '%s' "${READY_BODY}" | python3 -c 'import sys,json; print(json.dumps(sys.stdin.read()))') },
    "ingest_fixture": { "ok": true, "frames": 5, "drop_rate": 0.25, "hash_check": "fnv1a_byte_equal" }
  },
  "verdict": "pass"
}
EOF
echo "[smoke] ✅ 报告已写入: ${REPORT_PATH}"
echo "[smoke] ✅ 全部 smoke 检查通过"