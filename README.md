# Knowledge Hub · 企业级知识库

把企业里的文档从「上传」一路串到「AI 能答」：解析、分层索引、权限过滤检索、知识图谱、带引用的问答，一条链路全在这一个仓库里。

![CI](https://github.com/a5yuan/knowledge-hub/actions/workflows/ci.yml/badge.svg)
![tests](https://img.shields.io/badge/tests-360%20backend%20%2B%2033%20frontend-brightgreen)
![license](https://img.shields.io/badge/license-MIT-blue)
![node](https://img.shields.io/badge/node-%E2%89%A520-339933?logo=node.js&logoColor=white)

![AI 问答全流程](docs/images/readme/hero.gif)

*一次真实提问：意图路由 → 检索知识库 → 逐 token 流式回答 → 引用卡片可点回原文 → 建议追问。*

## 解决的问题

企业文档散在网盘、IM 和离职同事的电脑里：搜不到、不知道哪份还有效、问了也答不准。

这里的做法是把文档和它的权限一起写进每一层索引。检索只返回当前用户看得见的内容；回答必须带引用，点一下能回到原文；图谱则把文档里的实体和关系抽出来，可以反过来从「某个人 / 某项制度 / 某个项目」找回相关文档。

### 一条文档的旅程

```
上传 ──► RustFS（原始文件）
     ──► 解析（txt / md 直读，其余走 MinerU）
     ──► MongoDB 存正文，PostgreSQL 存元数据与状态
     ──► 发布 / 审核通过 ──► RabbitMQ 三类事件
                              ├─ rag.queue    → 分块 + 向量化 → ES kh_chunk
                              ├─ kg.queue     → 实体关系抽取 → Neo4j
                              └─ search.queue → 整篇快照   → ES kh_document

检索 ──► BM25 / KNN（可选融合）→ 精排 → 可见性过滤 → 切题片段
问答 ──► 意图路由 → 预检索 → 切题评估 → 工具循环 → 流式回答 + 引用
```

入库是「发布驱动」的：草稿不建索引，发布后才触发 RAG、图谱、全文三条消费者。分块不在上传时发生，两个消费者各自回查正文再切——同一份文档被切两次，换来的是两条管线可以独立演进。外围依赖（重排、LLM、记忆、tracing）失败时只记日志并降级，不把 500 抛给用户。

## 界面

|  |  |
|---|---|
| ![AI 问答](docs/images/readme/ai-qa.png) | ![知识图谱](docs/images/readme/knowledge-graph.png) |
| 直接问业务问题，答案是流式的，每条结论都能点开引用原文核对。 | 从「人 / 制度 / 项目」出发看关联，点实体可以顺着关系找到背后的文档。 |
| ![文档管理](docs/images/readme/documents.png) | ![搜索](docs/images/readme/search.png) |
| 上传、分类、在线编辑、提交审核；发布状态与权限范围一眼可见。 | 全文检索带高亮、热门词和历史记录，也可以按分类、标签、团队收窄范围。 |

### 已实现的功能

- **文档**：上传（≤10MB）、异步解析与状态轮询、分类 / 标签 / 团队、在线编辑（1.5s 防抖自动保存）、归档与逻辑删除
- **审核**：发布 / 提审 / 通过 / 驳回，待审列表与数量提醒，审核人角色
- **检索**：全文高亮、热门词、历史记录；RAG 分块检索带可见性过滤和精排
- **问答**：意图路由、多轮会话、长期记忆、工具调用（检索 / 改写 / 联网 / 图谱）、流式回答、引用卡片与推荐追问
- **图谱**：全景图、实体搜索、节点 / 边查询，关系可见性按声明来源文档判定
- **管理**：角色与权限码、团队与成员

## 工程亮点

### 1. 消融实验推翻了「混合检索一定更好」的假设

- **难题**：团队默认 BM25 + 向量双路融合优于单路。但生产语料只有 4 篇同质文档，任何方案都能跑满分，做不出判断。
- **怎么解**：构造一套带 hard negative 的合成语料——6 篇文档标题只差型号（制造 KNN 失效面）、4 篇口语化问题对应全书面语正文（制造 BM25 失效面），再拿同精度脚本逐臂对比，ES 查询 DSL 和 RRF 实现逐行复制自生产代码。
- **结果**：40 切片 / 20 篇 / 12 用例上，纯 KNN 的 Recall@5 是 1.000，双路 RRF 反而 0.917。原因是 RRF 按「共识」打分：两路都召回才加分，而两路质量差距大时，强单路的正确答案会被另一路挤掉。据此给检索加了 `mode=hybrid|knn|bm25|weighted` 消融开关。

### 2. 三层索引的可见性靠事件对齐，而不是重建

- **难题**：全文索引、向量分块、图谱三处各自冗余了文档的归属与可见性属性。文档改权限后若重建索引，成本和延迟都不可接受；不重建，索引就会过期。
- **怎么解**：属性变化只发一条轻量「索引更新」事件，只改属性不重建；正确性交给定时对账兜底——脚本分 doc / chunk / graph 三层各报一份差集。
- **结果**：做过一次真实清理，孤儿 Chunk 从 45 降到 25、悬空实体从 36 清零。「谁该更新哪个字段」有据可查，不再靠开发者记得。

### 3. 手写 Agent 循环，重构前先把行为锁住

- **难题**：不用框架的 agent 抽象，自己写「意图路由 → 预检索 → 切题评估 → 工具门控 → 流式回答」的循环。纯拒绝轮（这轮工具全被拒）的文本是「我打算做什么」的旁白，混进正文用户就会看到「正在为您搜索…」而不是答案。
- **怎么解**：用 `shouldAccumulateTurnText` 专门判断一段文本能不能当回答正文。要拆 763 行的 `streamChatInner` 时，先补 47 条特征测试再动手。
- **结果**：拆成 6 个模块，拆分前后逐轮比对 SSE 事件序列与来源条数，全部一致。

### 4. 发现内存测错了，就重测一遍

- **难题**：第一次测知识图谱页关标签的效果，结论是省 5.2MB。后来发现测量时没有强制 GC，读的是含未回收垃圾的堆——同一份代码两次能读出 14.9MB 和 37.1MB。
- **怎么解**：改成 `window.gc()` 跑两轮、连续 6 次取最小值，再重新对比。
- **结果**：结论反转——关标签只省 0.1MB，真正省下 1.7MB 的是关箭头和过渡动画。同一次排查里还发现 ECharts 的 `progressive` 对 graph 不生效，差点加了一段静默空转的配置。

### 5. 业务日期和审计时刻不是一种东西

- **难题**：公告的发布 / 过期是「哪一天」，`created_at` 是「哪一刻」。数据库 session 时区是 UTC，`CURRENT_DATE` 取到的是 UTC 的今天，与北京差 8 小时——公告会晚 8 小时出现、再多挂 8 小时。
- **怎么解**：两类时间用两种列型。业务日期用 `date`，按 `(NOW() AT TIME ZONE 'Asia/Shanghai')::date` 取日历日；审计时刻用 `timestamptz`。另外把 pg 默认把 `date` 读成「本地零点 Date」的行为全局覆盖为字符串，避免「哪一天」再次绑到 Node 进程的时区。
- **结果**：语义在类型层面分开，跨时区部署不再出现差 8 小时这种只能靠人肉排查的问题。

## 量化结果

| 指标 | 数值 | 测试规模 / 条件 |
|---|---|---|
| 检索 Recall@5（纯 KNN） | 1.000 | 合成 v2，40 切片 / 20 篇 / 12 用例，含 hard negative |
| 检索 MRR（纯 KNN / 双路 RRF） | 0.958 / 0.917 | 同上 |
| 检索 Recall@5（纯 BM25 / 纯 KNN） | 0.900 / 1.000 | 合成 v1，18 切片 / 8 篇 / 10 用例，无 hard negative |
| 检索 Recall@5（生产语料，四臂） | 1.000 | 34 切片 / 4 篇 / 10 用例——报告自评「完全无判别力」，仅作回归基线 |
| 后端测试 | 39 套 / 360 条 | Jest 单测 |
| 前端测试 | 33 条 | Vitest |
| 前端主包体积 | 1,286,724 B → 433,070 B（gzip 139,428 B） | `vite build` 产物 |
| AI 问答首 token（TTFT） | 3,258 ms | = 意图路由 1,215 + 检索与切题 1,623 + 首 token 317 |
| `GET /rag/search` | 384 ms | 其中 310 ms（81%）是到 DashScope 的网络往返，本地计算 80 ms |
| 知识图谱页 JS 净堆 | 13.3 MB | 251 实体 + 161 关系，强制 GC 后取最小值 |
| CI | 3 个 job | Backend（lint + build + test）/ Frontend（test + build）/ Docker build |

### 怎么复现

```bash
cd knowledge-hub-backend

pnpm run eval:seed                  # 上传并发布评测语料（需后端与中间件已启动）
pnpm run eval                       # 跑真实 SSE 对话 → 八项指标 → 回写 Langfuse

node test/eval/recall-ablation.mjs       # 生产语料上的四臂消融
node test/eval/recall-ablation-synth.mjs # 合成 v2 语料（含 hard negative），跑完自动清理
```

消融脚本不依赖后端，只连 ES 和 embedding 端点；ES 查询与 RRF 实现逐行复制自生产代码，避免「测的不是生产逻辑」。

## 技术栈

| 分组 | 选型 |
|---|---|
| 前端 | Vue 3.5（Composition API）· Pinia 3 · Element Plus 2.9 · Vite 6 · TypeScript 5.7 · ECharts 6 · TipTap 2 |
| 后端 | NestJS 11 · TypeORM · TypeScript 5.7 · class-validator · zod（仅约束 LLM 结构化输出）· JWT + RBAC |
| 存储 | PostgreSQL 16（pgvector 镜像）· MongoDB 7（正文）· Elasticsearch 8.17 + IK 分词 · Neo4j + APOC · Redis 7 · RustFS（S3 兼容）· RabbitMQ 3.13 |
| AI | LangChain · Qwen（`qwen-plus` 对话 / `qwen-turbo` 路由）· DashScope 向量化（1024 维）与 `text-rerank` · Mem0 长期记忆 · MinerU 文档解析 · Langfuse 可观测 |
| 工程化 | pnpm · Jest · Vitest · ESLint 9 + Prettier · GitHub Actions · Docker Compose |

## 几个刻意的取舍

| 决定 | 为什么不选另一条路 |
|---|---|
| Markdown 是正文的规范形式 | 编辑器产出和解析结果都归一成 Markdown，渲染时才做 sanitize；PDF / Word 的版式差异不会泄漏进检索与问答 |
| 可见性按「声明来源」判定 | 图谱里的关系可能来自多篇文档，按实体判可见会把不该看的也放出来 |
| 索引属性靠事件更新，对账兜底 | 改一次权限就重建三层索引的成本不可接受；事件负责及时，对账负责最终正确 |
| 前端用资源表隔离真实 / Mock 通道 | 后端未覆盖的资源不阻塞页面开发，切换通道不改视图层签名 |

## 快速开始

> 环境要求：Node ≥ 20、pnpm、Docker Compose。

```bash
# 1) 起中间件（PG / Mongo / ES / Neo4j / Redis / RabbitMQ / RustFS）
cd knowledge-hub-backend
docker compose -f docker.compose.yml up -d

# 2) 起后端（.env.example 复制后至少填 OPENAI_API_KEY，向量化 / LLM / 重排共用）
cp .env.example .env
pnpm install && pnpm run start:dev     # http://localhost:3000

# 3) 起前端
cd ../knowledge-hub-front
pnpm install && pnpm dev               # http://localhost:5173
```

> 前端可以单独启动看界面骨架，但**15 个资源已全部接入真实后端**（`/real` → `:3000`），后端没起时页面能打开、数据是空的。仓库里仍保留 MSW 这套 Mock 设施（`VITE_ENABLE_MOCK`）用于无后端演示，只是不再是默认路径。后端初始账号 `admin` / `reviewer` / `user`，密码均为 `123456`。

### 验证

```bash
curl http://localhost:3000/     # 返回 Hello World! 表示后端已起
```

浏览器打开 http://localhost:5173，用 `admin / 123456` 登录；能进入「文档管理」并看到列表，说明前端通道（Mock 或真实后端）已就绪。

## 目录结构

```
企业级知识库/
├── knowledge-hub-backend/   # NestJS API：文档域、三层索引、RAG 检索、AI Agent、知识图谱
├── knowledge-hub-front/     # Vue 3 SPA：文档管理、搜索、AI 问答、知识图谱、系统管理
├── docs/                    # 架构说明、ADR、工程记录、演示素材
├── scripts/                 # 仓库级脚本：可见性回归、截图与演示录制
├── AGENTS.md                # 给 AI 编码工具的任务路由表（单一真相源）
├── GLOSSARY.md              # 领域术语：可见性、索引陈旧、对账、权限码
└── README.md
```

## 已知限制

> 以下每条都对着代码核实过（2026-12-09），不再是从旧文档搬来的陈旧说法。

- **无请求限流**：后端没有速率限制，直接暴露公网需要前置网关补上。
- **无死信队列**：消息消费失败重试 3 次后退避 ack，长期一致性靠对账脚本兜底。
- **无迁移工具**：表结构由 `init.sql` 维护，改表要手写 DDL 并在各环境执行。
- **文档列表的「文件类型 / 上传人 / 解析状态」三列还是空的**：列表接口没有返回这三个字段
  （解析状态存在 MongoDB 的 `document_content` 里，列表没去取）。文档详情与编辑器里信息是完整的。
- **Office 不能在线预览**：Word / Excel / PPT 只能下载（PDF 可内嵌、txt / md 可直接读）。
- **只有中文界面**，没有多语言切换。
- **CI 的 lint 非阻塞**：仓库既有代码有大量 eslint/prettier 问题，当前只做「本 PR 改动文件」的阻塞检查。
- **后端镜像约 886MB**，还有瘦身空间。

## 文档索引

| 文档 | 内容 |
|---|---|
| [docs/README.md](docs/README.md) | 全量文档索引 |
| [docs/architecture/backend.md](docs/architecture/backend.md) | 后端详解：目录、数据模型、API、消息拓扑、环境变量 |
| [docs/architecture/frontend.md](docs/architecture/frontend.md) | 前端详解：路由、状态、请求层双通道、Mock 策略 |
| [docs/engineering/perf-baseline-2026-12-07.md](docs/engineering/perf-baseline-2026-12-07.md) | 性能基线实测与瓶颈拆解 |
| [recall-ablation-report.md](knowledge-hub-backend/test/eval/recall-ablation-report.md) | 检索消融实验的完整报告与复现方式 |
| [docs/engineering/pitfalls.md](docs/engineering/pitfalls.md) | 已知陷阱，每条标注来源与实测日期 |
| [docs/engineering/subsystems/ai.md](docs/engineering/subsystems/ai.md) | AI Agent 编排子系统的细节 |
| [GLOSSARY.md](GLOSSARY.md) | 领域术语：可见性、索引陈旧、对账、权限码 |
| [AGENTS.md](AGENTS.md) | 任务路由表与硬约定（改代码前先读） |

## 许可证

[MIT](LICENSE)
