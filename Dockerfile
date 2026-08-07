# fountain-airgap-export · 多阶段构建镜像
#
# 飞检 / 等级评审隔离网下的脱敏证据单向交付：发射端 + 接收端 SPA + 离线静态服务。
# 镜像暴露 8443 端口；/health 与 /ready 两个编排层探针由 scripts/serve.mjs 提供。
# 不与 HIS / EMR / LIS / 邮件 / IM 通信；payload 仅在浏览器本地 + 屏幕 → 摄像头之间流转。

# ---------- Stage 1: deps ----------
FROM node:20-alpine AS deps
WORKDIR /app

# 仅复制依赖清单，最大化构建缓存命中
COPY package.json package-lock.json* ./

# 院内环境若无法访问 npm registry，可改用 --registry=<内网镜像>;此处默认 npmjs
RUN npm ci --omit=dev --ignore-scripts \
 && npm cache clean --force

# ---------- Stage 2: builder ----------
FROM node:20-alpine AS builder
WORKDIR /app

# 复用 deps 阶段的 node_modules（仅含运行时依赖），避免重复安装
COPY --from=deps /app/node_modules ./node_modules

# 复制构建所需全部源码
COPY package.json package-lock.json* tsconfig.json vite.config.ts vitest.config.ts vitest.workspace.ts ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts
COPY config.yaml ./.env.example ./

# 安装 devDependencies 以便 vite build / tsc
RUN npm ci --include=dev --ignore-scripts \
 && npm cache clean --force

# 构建 SPA（vite 输出到 src/app/dist；scripts/serve.mjs 默认读取该路径）
RUN npm run build

# 验证 dist 产物存在；缺失则构建失败
RUN test -f src/app/dist/index.html || (echo "[docker] vite build 未产出 src/app/dist/index.html" && exit 1)

# ---------- Stage 3: runtime ----------
FROM node:20-alpine AS runtime
WORKDIR /app

# tini 提供 PID 1 与 SIGTERM 转发；alpine 内置 wget 便于 /health 探针自测
RUN apk add --no-cache tini wget

# 仅复制运行时所需：package.json + node_modules（生产依赖）+ 构建产物 + 脚本 + 配置
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/src/app/dist ./src/app/dist
COPY --from=builder /app/src/evidence/templates ./src/evidence/templates
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/config.yaml ./config.yaml
COPY --from=builder /app/.env.example ./.env.example

# public/samples 在镜像中可为空目录（运行时由挂载卷或 fixtures 任务生成）
RUN mkdir -p /app/public/samples

# 非 root 用户运行；alpine 自带 node 用户（uid 1000）
USER node

ENV NODE_ENV=production
ENV PORT=8443
EXPOSE 8443

# tini 转发信号；curl 等价物用 wget --spider 做容器内自检
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --quiet --spider --tries=1 http://127.0.0.1:${PORT}/health || exit 1

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "scripts/serve.mjs"]
