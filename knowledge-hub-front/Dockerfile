# ─────────────────────────────────────────────────────────────────────────────
# 前端生产镜像：Vite 构建 → nginx 托管静态文件
#
# 构建上下文 = knowledge-hub-front/
#   docker build -f Dockerfile -t knowledge-hub-front:latest .
#
# 前端是纯静态 SPA，运行期不需要 Node。
# 注意：构建期不注入 VITE_ENABLE_MOCK=true —— 生产包默认走真实后端。
# ─────────────────────────────────────────────────────────────────────────────
ARG NODE_VERSION=22-alpine

# ── 阶段 1：构建 ──────────────────────────────────────────────────────────────
FROM node:${NODE_VERSION} AS builder

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@12.18.0 --activate

WORKDIR /app

# 依赖层：manifest + lockfile 不变则复用缓存
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

# 源码层
COPY . .

# `pnpm build` = vue-tsc -b && vite build（类型检查不过就不会产出 dist）
RUN pnpm run build

# ── 阶段 2：nginx 运行时 ──────────────────────────────────────────────────────
FROM nginx:1.27-alpine AS runner

# 站点配置：SPA history fallback + 静态资源缓存 + /real 反代到后端
COPY nginx.conf /etc/nginx/conf.d/default.conf

# 构建产物
COPY --from=builder /app/dist /usr/share/nginx/html

EXPOSE 80

# nginx 镜像自带 /docker-entrypoint.d 健康检查脚本，这里显式指到首页
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q --spider http://127.0.0.1/ || exit 1

CMD ["nginx", "-g", "daemon off;"]
