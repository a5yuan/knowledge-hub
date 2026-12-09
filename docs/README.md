# 文档索引

`docs/` 收录项目的架构说明、架构决策、工程规范与演示素材；根目录的 `README.md` 是给人看的入口，`AGENTS.md` 是给 AI 编码工具的任务路由表。

## 架构

| 文档 | 一句话说明 |
|---|---|
| [architecture/backend.md](architecture/backend.md) | 后端 knowledge-hub-backend：技术栈、目录结构、架构约定、数据模型、API 一览、异步消息拓扑、环境变量与常用命令 |
| [architecture/frontend.md](architecture/frontend.md) | 前端 knowledge-hub-front：技术栈、目录结构、路由、状态管理、请求层双通道、Mock 策略与文档能力细节 |

## 架构决策（ADR）

| 文档 | 一句话说明 |
|---|---|
| [adr/0001-relation-visibility-by-provenance.md](adr/0001-relation-visibility-by-provenance.md) | 图谱关系与实体描述的可见性按「声明来源文档」判定，而不是按实体判定 |
| [adr/0002-index-visibility-field-sync.md](adr/0002-index-visibility-field-sync.md) | 索引里的可见性属性靠事件驱动的字段更新维持，不靠重建 |
| [adr/0003-time-column-semantics.md](adr/0003-time-column-semantics.md) | 时间列分「业务日期」与「审计时刻」两类，不统一成一种类型 |

## 工程规范与记录

| 文档 | 一句话说明 |
|---|---|
| [engineering/code-standards.md](engineering/code-standards.md) | 硬性代码标准：只收违反后不会立刻报错、但需人工排查才能发现的约束 |
| [engineering/pitfalls.md](engineering/pitfalls.md) | 已知陷阱与当前缺陷，每条标注来源（实测日期 / 工单号 / 文件位置） |
| [engineering/genui-surface.md](engineering/genui-surface.md) | Surface 设计稿（未实施）：从硬编码事件到 catalog 驱动的界面契约 |
| [engineering/requirements-backlog-2026-12-04.md](engineering/requirements-backlog-2026-12-04.md) | 全栈需求清单，含当前基线表与逐条验收标准 |
| [engineering/engineering-debt-plan-2026-12-04.md](engineering/engineering-debt-plan-2026-12-04.md) | 工程债派发计划，按需求清单 §5 拆分并实测核实 |
| [engineering/code-review-2026-11-30.md](engineering/code-review-2026-11-30.md) | 2026-11-30 当日 22 个提交的代码评审记录 |
| [engineering/perf-baseline-2026-12-07.md](engineering/perf-baseline-2026-12-07.md) | 性能基线实测，回答「RAG 提速 100 倍」的可行性 |
| [engineering/subsystems/ai.md](engineering/subsystems/ai.md) | 子系统：AI Agent 编排（`knowledge-hub-backend/src/ai/`） |
| [engineering/subsystems/api.md](engineering/subsystems/api.md) | 子系统：前端 API 层（`knowledge-hub-front/src/api/`） |
| [engineering/subsystems/auth.md](engineering/subsystems/auth.md) | 子系统：认证与权限（`knowledge-hub-backend/src/auth/`） |
| [engineering/subsystems/document.md](engineering/subsystems/document.md) | 子系统：文档主域（`knowledge-hub-backend/src/document/`） |
| [engineering/subsystems/visibility.md](engineering/subsystems/visibility.md) | 可见性：事实存在哪、谁会写它、为什么总会漏 |
| [engineering/evidence/2026-12-04-gaps/README.md](engineering/evidence/2026-12-04-gaps/README.md) | 可见性收口四个「未验证面」的实测证据（其余证据目录：`2026-12-04-debt`、`2026-12-04-p2`、`2026-12-08-kg-label`、`2026-12-08-kg-tier2`，多为截图与原始输出） |

## 术语与领域语言

| 文档 | 一句话说明 |
|---|---|
| [glossary.md](glossary.md) | 团队术语表：只收容易各说各话的词，定义以代码里能验证的行为为准 |
| [GLOSSARY.md](GLOSSARY.md) | 领域语言：一份文档谁能看见、什么时候能看见，以及派生出的检索索引如何同步 |

## 演示素材

| 文档 | 一句话说明 |
|---|---|
| [demo/企业知识库-RAG全流程演示-2026-10-09.mp4](demo/企业知识库-RAG全流程演示-2026-10-09.mp4) | RAG 全流程演示视频（原始版，无音轨） |
| [demo/企业知识库-RAG全流程演示-精简版-2026-10-10.mp4](demo/企业知识库-RAG全流程演示-精简版-2026-10-10.mp4) | 精简版演示视频 |
| [demo/企业知识库-RAG全流程演示-精简版-无声-2026-10-10.mp4](demo/企业知识库-RAG全流程演示-精简版-无声-2026-10-10.mp4) | 精简版无声演示视频 |
| [demo/企业知识库-RAG全流程演示-配音版-2026-10-10.mp4](demo/企业知识库-RAG全流程演示-配音版-2026-10-10.mp4) | 带旁白配音的演示视频 |
| [demo/演示视频-时长清单.txt](demo/演示视频-时长清单.txt) | 各演示视频的时长与编码规格清单 |
| [demo/旁白时间码表.txt](demo/旁白时间码表.txt) | 配音版旁白时间码表 |
| [demo/旁白时间码表-精简版.txt](demo/旁白时间码表-精简版.txt) | 精简版旁白时间码表 |
| [demo/narration/讲稿.md](demo/narration/讲稿.md) | 配音版演示讲稿 |
| [demo/narration/讲稿-精简版.md](demo/narration/讲稿-精简版.md) | 精简版演示讲稿 |
| [images/rag-real-request.png](images/rag-real-request.png) | RAG 真实请求链路截图（其余截图目录：`images/rag-run-20261101`、`images/visibility-baseline-20261130`、`images/p4-finish-20261201`） |

## 仓库级入口

| 文档 | 一句话说明 |
|---|---|
| [../AGENTS.md](../AGENTS.md) | AI 编码工具的地图与任务路由表（单一真相源） |
| [../CLAUDE.md](../CLAUDE.md) | 兼容指针，只负责把读者引到 `AGENTS.md` |
| [../README.md](../README.md) | 项目根 README，人类读者的入口 |
