# ─────────────────────────────────────────────────────────────────────────────
# 后端生产镜像：多阶段构建
#   builder：装全量依赖 + nest build（产出 dist/）
#   runner ：只带 dist + 生产依赖，非 root 运行
#
# 构建上下文 = knowledge-hub-backend/
#   docker build -f Dockerfile -t knowledge-hub-backend:latest .
# 或从仓库根目录：
#   docker build -f knowledge-hub-backend/Dockerfile -t knowledge-hub-backend:latest knowledge-hub-backend
#
# 注意：本镜像**不包含 .env**（.dockerignore 已排除）。运行时通过
#   docker run --env-file .env ...  或编排的 environment/env_file 注入。
# ─────────────────────────────────────────────────────────────────────────────
ARG NODE_VERSION=22-alpine

# ── 阶段 1：构建 ──────────────────────────────────────────────────────────────
FROM node:${NODE_VERSION} AS builder

# pnpm 版本与本机一致（packageManager 未声明，用 corepack 固定大版本）
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@12.18.0 --activate

WORKDIR /app

# 先只拷 manifest + lockfile：依赖不变时这一层走缓存，改代码不会重装依赖
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# --frozen-lockfile：CI/镜像里必须严格按 lockfile 装，避免隐式升级
RUN pnpm install --frozen-lockfile

# 再拷源码并编译
COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src
RUN pnpm run build

# 只保留生产依赖（--prod 会移除 devDependencies；install 而非 prune 是为了
# 让 pnpm 重新解析出干净的 node_modules 布局，避免带上 builder 的 dev 链接）
RUN pnpm install --frozen-lockfile --prod

# ── 阶段 2：运行时 ────────────────────────────────────────────────────────────
FROM node:${NODE_VERSION} AS runner

# tini：PID 1 信号转发，确保 SIGTERM 能到达 node（否则容器停止要等 10s 超时）
# curl：HEALTHCHECK 用（alpine 默认没有）
RUN apk add --no-cache tini curl

# node 镜像自带 uid/gid 1000 的 node 用户，直接用，不额外创建
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000

# 生产依赖 + 编译产物（--chown 保证非 root 用户可读）
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/package.json ./package.json

USER node

EXPOSE 3000

# 存活探针：进程活着就 200，不查依赖 —— 依赖故障不应触发容器重启
# start-period 给 Nest 启动 + 数据库连接池初始化留时间
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT}/health/live" || exit 1

# tini 做 PID 1；node 直接跑编译产物（不需要 ts-node / nest CLI）
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/main.js"]
