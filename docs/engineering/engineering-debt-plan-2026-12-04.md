# 工程债派发计划（2026-12-04）

> 需求来源：`docs/engineering/requirements-backlog-2026-12-04.md` §5
> 核实时间：2026-12-04 16:40，全部实测，清单准确。

## 实测复核

| # | 项 | 清单记录 | 本次实测 | 一致 |
|---|---|---|---|---|
| 5.1 | 前端零测试 | 无 test 脚本、无 vitest/jest | scripts 只有 dev/build/preview/lint/format；devDeps 无任何测试框架；`src/` 下 0 个 `*.spec.*` / `*.test.*` | ✅ |
| 5.2 | `ai-agent.service.ts` 1806 行 | 单方法约 700 行 | **1845 行**；`streamChatInner` 228→991 = **763 行** | ✅ 更严重 |
| 5.3 | 主包 1.28 MB | `index-*.js` = 1,281,119 B | `index-CRGSLZMK.js` = **1,281,050 B**（另 VChart 578 KB / RichEditor 344 KB 已分包） | ✅ |
| 5.4 | 无 CI / Dockerfile / Swagger / 健康检查 | 仓库内无对应文件 | 无 `.github/workflows`；无根 Dockerfile（只有 `elasticsearch/Dockerfile`）；`grep SwaggerModule` 0 命中 | ✅ |
| 5.5 | refresh token 无服务端吊销 | 泄露窗口 7 天 | PG 里**没有**任何 token / refresh 表；refresh 是纯 JWT 无状态校验 | ✅ |
| 5.6 | 硬编码色值 312 处、无暗色主题 | grep 实测 | **323 处** hex 色值；无 `prefers-color-scheme`、无 dark 主题 | ✅ 略增 |

## 分组（按文件冲突边界切，保证可并行）

| Agent | 范围 | 会动的文件 | 明确不碰 |
|---|---|---|---|
| **A** 前端基建 | 5.1 测试基建 + 5.3 主包瘦身 | `knowledge-hub-front/package.json`、`vite.config.ts`、新增 `src/**/__tests__`、`src/test-setup.ts` | 不改任何 `.vue` 的样式、不改 `src/styles/index.css` |
| **B** 前端样式 | 5.6 硬编码色值 → CSS 变量 + 暗色主题 | `src/styles/*.css`、`src/views/**/*.vue`、`src/components/**/*.vue` | 不改 `package.json`、不改 `vite.config.ts` |
| **C** 后端 auth | 5.5 refresh token 服务端吊销 | `src/auth/*`、新增迁移/实体 | 不改 `src/ai/*` |
| **D** 运维 | 5.4 CI + Dockerfile + Swagger + 健康检查 | `.github/workflows/*`、`Dockerfile`、`docker-compose*.yml`、`src/main.ts`（只加 Swagger/健康检查挂载）、新增 health 模块 | 不改 `src/ai/*`、不改 `src/auth/*` |

**5.2（ai-agent 拆分）单独排最后**：`streamChatInner` 763 行、刚在 4.6 改过，风险最高，不与任何 agent 并行。

## 并行约束（重要）

- **后端只有一份 `dist/` 与 3000 端口**。C 与 D 都会构建，会互相覆盖 `dist/`。
  → 两个 agent 都**只改源码 + 跑自己相关的 jest**，**不要重启 3000 端口**。
  → 最后由主控统一 `nest build` + 重启一次。
- **前端只有一个 `node_modules`**。A 要 `pnpm add -D vitest ...`，B 要改样式。
  → A 装依赖期间 B 不要跑 `pnpm build`（会读到半装状态）。B 只做源码编辑 + 最后 `vue-tsc` 检查。
- 每个 agent 都要产出：改前改后数字 + 可复现命令 + 提交 hash。

## 验收标准

| # | 验收 |
|---|---|
| 5.1 | `pnpm test` 能跑；至少覆盖 3 个核心纯函数/组件；CI 里能跑 |
| 5.3 | 主包 < 1 MB；给出 manualChunks 前后对比表；首屏不回归 |
| 5.4 | CI 跑 lint+build+test；`docker build` 成功；`/health` 返回 200 且含依赖状态；`/api-docs` 可访问 |
| 5.5 | 登出后 refresh 立即失效；改密后旧 refresh 失效；有测试证明 |
| 5.6 | 硬编码色值归零或集中到变量；`prefers-color-scheme: dark` 生效；截图证据 |
