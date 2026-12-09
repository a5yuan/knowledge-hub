# 前端 knowledge-hub-front

> 摘自根 README 2026-12-09 版本，因根 README 精简而独立成篇。

## 技术栈

| 分类     | 选型                                                                                    |
| -------- | --------------------------------------------------------------------------------------- |
| 框架     | Vue 3.5（Composition API，`<script setup lang="ts">`）                                  |
| 构建     | Vite 6 + TypeScript 5.7（strict + `noUnusedLocals/Parameters`）                         |
| UI 库    | Element Plus 2.9（图标全局注册）                                                        |
| 状态管理 | Pinia 3                                                                                 |
| 路由     | vue-router 4（history 模式）                                                            |
| HTTP     | axios 1.20                                                                              |
| 富文本   | TipTap 2.27（starter-kit + image + table）                                              |
| Markdown | markdown-it 15 + DOMPurify 3（AI 回答与文档正文渲染，见 ADR-0006）                      |
| 图表     | ECharts 6（按需 `echarts.use([...])` 摇树）+ 自研 `GraphCanvas`（力导图）               |
| Mock     | MSW 2.15（Service Worker 拦截，接口全覆盖）                                             |
| 样式     | 原生 scoped CSS + 全局 `styles/index.css`，覆盖 Element Plus CSS 变量（主色 `#1a66ff`） |
| 规范     | ESLint 9 flat config + Prettier（无分号 / 单引号 / printWidth 100）                     |

## 目录结构（src/）

```
src/
├── api/          # 每个资源一个模块（14 个）+ http.ts / endpoint.ts / session.ts / refresh.ts
│   └── adapters/ # snake_case ⇄ camelCase 隔离层（后端字段名只允许出现在这里）
├── components/
│   ├── charts/   # VChart.vue（ECharts 包装）、GraphCanvas.vue（知识图谱力导图）
│   ├── editor/   # RichEditor.vue（TipTap 包装）、json.ts
│   └── markdown/ # MarkdownView.vue、render.ts（markdown-it + DOMPurify）
├── directives/   # permission.ts（v-permission 权限指令）
├── layouts/      # MainLayout.vue（顶栏 + 横向菜单）
├── mocks/        # MSW：browser / db（内存数据库）/ seed / parse / content /
│                 #       identity（会话桥）/ handlers/
├── router/       # 路由表 + 全局前置守卫
├── stores/       # user.ts（唯一 Pinia store）
├── styles/       # index.css
├── types/        # api.ts（完整领域契约）
└── views/        # login / dashboard / documents / search / ai-qa /
                  # knowledge-graph / profile / admin
```

## 路由

| 路径                     | 名称             | 功能                                                     |
| ------------------------ | ---------------- | -------------------------------------------------------- |
| `/login`                 | login            | 登录（独立布局，`public: true`）                         |
| `/`                      | —                | 重定向到 `/dashboard`                                    |
| `/dashboard`             | dashboard        | 首页大盘：统计卡片 + 趋势折线 + 分类环形 + 最近操作      |
| `/documents`             | documents        | 文档管理（核心页）：四分区 + 目录树 + 列表/卡片          |
| `/documents/reviews`     | document-reviews | 审核工作台（`requiresReviewer`）                         |
| `/documents/:id/edit`    | document-editor  | TipTap 在线编辑                                          |
| `/documents/:id/preview` | document-preview | 文档预览 / 下载                                          |
| `/search`                | search           | 智能搜索（高亮、热门、历史、高级筛选）                   |
| `/ai-qa`                 | ai-qa            | AI 智能问答（Agent 对话 + 过程时间线 + 引用卡片）        |
| `/knowledge-graph`       | knowledge-graph  | 知识图谱（全景图 + 检索 + 统计面板）                     |
| `/profile`               | profile          | 个人中心                                                 |
| `/admin/*`               | admin-*          | 系统管理：`users` / `roles` / `teams`（`requiresAdmin`） |

全局守卫顺序：会话恢复 → public 页跳转 → 登录校验 → `requiresAdmin` → `requiresReviewer` → `meta.permission` 权限码校验（顺序即优先级，权限码校验必须排在登录校验之后）。

## 状态管理

`src/stores/user.ts` 持有 `user`，派生 `isLoggedIn` / `isAdmin` / `canReview` / `roleLabel`，动作 `login` / `restoreSession`（单飞 Promise 避免并发重复请求 `/auth/me`）/ `logout` / `setUser`，并提供 `hasPermission(code)` 供路由守卫与 `v-permission` 指令共用。

Token 不在 store 内，由 `src/api/session.ts` 统一管理**四个会话键**：`kh_token`（access）、`kh_refresh_token`、`kh_token_exp`、`kh_mock_token`（Mock 通道专用），外加版本闸 `kh_session_v`（不匹配即整体失效）。

## 请求层与双通道

`src/api/endpoint.ts` 是**通道决策的唯一入口**，任何 API 模块都不得写字面量路径：

- `baseURL` 编码「走哪个通道」：`/api` = MSW Mock，`/real` = 真实后端
- `url` 编码「资源路径」：Mock 用复数（`/documents`），真实用单数（`/document`）；复数→单数的重写只存在于 `REAL_ROOT` 常量内
- 逃生舱：`localStorage['kh_api_mode']` 可让单个资源回退 Mock，无需改代码重启

`vite.config.ts` 配了两个代理（`server` 与 `preview` **必须成对**，否则构建产物下真实请求会落到 SPA fallback）：

| 前缀       | 目标                    | 说明                                                                                      |
| ---------- | ----------------------- | ----------------------------------------------------------------------------------------- |
| `/real`    | `http://127.0.0.1:3000` | 代理层剥掉 `/real`；用 `127.0.0.1` 而非 `localhost`（Windows 上 Node 可能优先解析 `::1`） |
| `/storage` | `http://127.0.0.1:9000` | RustFS 对象存储，剥前缀直转发                                                             |

`src/api/http.ts`：请求拦截按通道选 Token（`/real` 用 access token，`/api` 用 mock token 并回落 `kh_token`）；响应拦截 401 → **单飞刷新**（`refresh.ts`）成功后重放一次，失败则清凭证跳登录；`request<T>()` 拆包 `{ code, data, message }`，`code !== 0` 抛错。

## Mock 策略（重要）

开发期默认启用 MSW，**尚未接真实后端的资源全部跑在 Mock 上**：

- `src/mocks/db.ts` 是模块级单例内存库，权限与筛选全部实现为纯函数：`canSeeDocument`（admin 全见 / 本人可见 / company 全员可见 / department 同部门可见，不可见即**完全隐藏**而非置灰）、`canManageDocument`、`inZone`、`filterDocuments`、`paginate`、`relevanceScore`。
- `src/mocks/seed.ts` 提供与原型对齐的演示数据；演示账号 `admin` / `li` / `qian` / `wang`，密码均为 `123456`。
- `src/mocks/parse.ts` 模拟解析流程 pending → processing(2-4s) → 90% done / 10% failed。
- `src/mocks/identity.ts` 是**会话桥**：真实登录用户会被镜像进 Mock 内存库并签发 `mock_<userId>_<ts>` token，使 `/api` 端点组在真实登录态下可用。
- `main.ts` 中 **`await worker.start()` 早于 `app.use(router)`**，避免首个守卫的 `/auth/me` 被绕过。
- 关闭 Mock 接真实后端：设置 `VITE_ENABLE_MOCK=false`（生产构建由 `import.meta.env.DEV` 兜底，永不启用 Mock）。

**项目没有任何 `.env*` 文件**，仅消费 `VITE_ENABLE_MOCK`、`BASE_URL`、`DEV` 三个变量。

## 文档能力细节

- **文档管理页**：四分区（我的 / 公开 / 部门 / 归档）、目录树、300ms 防抖搜索、列表⇄卡片切换、排序、行内与批量操作（删除/归档/恢复/移动）、解析状态 **2s 轮询**。
- **在线编辑**：1.5s 防抖自动保存，`saved/dirty/saving` 三态、保存合并、失败重试、`beforeunload` 用 `fetch(keepalive: true)` 兜底、路由离开前等待在途保存。
- **预览**：PDF 用原生 `iframe` 加载 blob URL（iframe 首次导航不受 Service Worker 控制，故不能用 mock 路由直接给 URL）；在线文档只读复用 `RichEditor`；Markdown 用 `MarkdownView`；office/txt 提示下载查看。

## 常用命令

```bash
cd knowledge-hub-front

pnpm install
pnpm dev        # 开发，http://localhost:5173（Mock 默认开启）
pnpm build      # vue-tsc -b && vite build
pnpm preview
pnpm lint
pnpm format
```

## 项目治理

- `docs/adr/` 记录 6 条架构决策：0001 技术选型、0002 混合内容模型、0003 Mock 优先与接口隔离、0004 AI/图谱一期先落 `parseStatus`、0005 双通道混合模式、0006 Markdown 正文渲染。
- `.scratch/knowledge-hub-mvp/spec.md` 是 MVP 的**唯一事实来源**（含数据模型 §6 与 REST 契约 §7），后端实现需与之对齐，冲突必须显式修订 spec。
- `.scratch/knowledge-hub-mvp/issues/01~13` 为已完成工单；`CLAUDE.md` + `docs/agents/`（issue-tracker / domain）定义了 issue 跟踪与领域文档约定。
