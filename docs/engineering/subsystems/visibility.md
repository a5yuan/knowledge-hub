---
status: current
updated: 2026-11-30
---

# 可见性：事实存在哪、谁会写它、为什么总会漏

**改了这里的任何一处，都要同时读 `docs/adr/0001`、`0002` 与本文件。**

一句话：**一份文档的归属只有一个真相源（关系库），但它的副本散在三套索引里；
写入有两条路径（重建 / 字段更新），兜底靠对账。** 这三件事任何一处没跟上，症状都是
「看着对、其实错」——搜索正常、图谱正常，只是某个人看到了不该看的东西。

## 一、事实分布

| 位置 | 存了什么 | 谁写 | 是否真相源 |
|---|---|---|---|
| PG `kh_document` | 归属与可见性的唯一真相：`author_id / team_id / status / is_public / deleted` | `DocumentService.create / update / publish / archive / remove` | **是** |
| ES `kh_document` | 同名属性的副本（+ 正文快照、标签） | `DocIndexService.indexDocument / updateMeta` | 否 |
| ES `kh_chunk` | 四字段副本 + `doc_title`（召回阶段过滤用） | `VectorIndexService.bulkIndexChunks / updateChunkMeta` | 否 |
| Neo4j `Document` 节点 | 四字段副本 + `title` | `KgService.buildGraph / updateDocMeta` | 否 |
| Neo4j `RELATED_TO` 边 | `docs: [docId...]` —— **声明过这条关系的文档集合** | `KgService.buildGraph`（累积追加） | 否 |
| Neo4j `MENTIONS` 边 | `description` —— 该分块对实体的描述 | `KgService.buildGraph` | 否 |

判定语义见 `GLOSSARY.md`（文档可见性 / 可见性作用域 / 关系可见性）。

## 二、三条写入路径

| 触发 | 做什么 | 代码 |
|---|---|---|
| **首次发布**（status 0→1） | 重投三个队列 → 重新分块 + 嵌入 + 抽取，属性随消息负载写入 | `DocumentService.dispatchPublish` |
| **属性变更**（改团队/公开性/标题/摘要/分类/目录/状态） | 只更新索引里的属性，**不重新分块、不嵌入** | `DocumentService.syncIndexAttributes` → 三个 `updateMeta` |
| **对账**（`scripts/reconcile-index.mjs --fix`） | 按五类差集修复：重投、删除残留、字段更新 | 脚本 |

正文变化不在上表：**正文变了必须重建**，它走的是第一条路径（重新发布）。
把两者混起来，要么内容陈旧（该重建没重建），要么成本失控（改个团队就重新嵌入）。

## 三、判据同源（最容易破的地方）

判据分散在三个函数里，语义必须一一对应：

| 场景 | 函数 | 文件 |
|---|---|---|
| ES 检索（文档级 / 分块级） | `buildVisibilityFilter` | `src/es/visibility-scope.ts` |
| PG 列表与详情 | `isDocVisible` | 同上 |
| Neo4j 图谱查询 | `docVisibleClause` / `entityVisibleClause` / `relationVisibleClause` | `src/kg/graph-visibility.ts` |

规则（满足任一即可见，与 `kh_document` 字段一一对应）：

1. 自己的文档（`author_id = 当前用户`），任何状态
2. 已发布（`status = 1`）且 `is_public = true` —— 全员
3. 已发布且 `team_id ∈ 用户所在团队`
4. 可审核（admin / reviewer）可见 `status = 2` 的待审文档（否则审核流中断）
5. 超管（ROLE_ADMIN）免过滤

**图谱侧多一条**：关系可见 ≠ 实体可见。一条 `张三 —负责→ 财务部` 可能由 A 团队的文档
声明，而「张三」同时被公开文档提到过 —— 按实体判定会把 A 团队的关系泄露给所有人。
所以关系按 `rel.docs` 与可见文档求交集（ADR 0001）。**没有 `rel.docs` 的旧边一律不可见**，
这是 fail-closed：重建之前图谱看起来"变空"是预期，不是故障。

## 四、对账口径（`scripts/reconcile-index.mjs`）

| 类 | 判据 | 修复动作 |
|---|---|---|
| `missing_in_chunks` | status=1 且未删、**Mongo 正文非空且 `parse_state=success`**，`kh_chunk` 无分块 | 重投 rag |
| `missing_in_es_doc` | status=1 且未删，`kh_document` 无快照（正文可为空） | **只报告**（快照需正文） |
| `missing_in_graph` | 同 `missing_in_chunks` 的正文判据，Neo4j 无 `Document` 节点 | 重投 kg |
| `residual` | 非发布态或已删，索引里仍有残留 | 三套索引删除 |
| `stale_fields` | 已发布且存在，但四字段/标题与 PG 不一致 | 字段级更新 |

默认 dry-run；`--fix` 会触发嵌入与 LLM 抽取（有成本）。

## 五、写代码时必须遵守的三条

1. **改任何影响可见性或展示属性的字段，必须走 `update()`**。绕过 API 直接改 PG（脚本、手工 SQL）
   不会发事件，索引会留在旧值 —— 只能等对账发现。
2. **新增任何一个「能返回文档/实体/关系」的入口，必须接 scope**。图谱这一层踩过两次：
   `/kg/nodes`、`/kg/edges` 曾经连 `@CurrentUser` 都没有；Agent 的 `retrieve_graph` 工具
   走 `ToolDeps` 绕开 HTTP，是第二个漏点。统一注入口是 `DocumentService` 的 controller 参数
   与 `ToolDeps.scope`。
3. **不要给实体节点写全局 `description`**。它是跨文档共享的，后写覆盖；描述只能挂在
   `MENTIONS` 边上、按可见文档读。
4. **索引消费者写入前必须回查 PG 当前 `status/deleted`**。消息是事件、不是真相：
   approve 投递快照后立刻 archive，清理会先跑（快照还不存在，no-op），晚到的快照消息再把
   `status=1` 写回去（工单 35 实测）。Search 消费者已 fail-closed（非已发布即丢弃并清快照），
   新增消费者照此办理。

## 六、已知未覆盖面（写在这里，免得下次以为已经全了）

- **统计与大盘聚合是「全平台口径」**（spec §5.4 的决定）：`docTotal` 数的是全部未归档文档，
  不按查看者过滤。这是产品选择，不是缺陷 —— 若要改成按人统计，先改 spec 再改代码。
- 操作日志：**已修**（2026-11-30）。非管理员只能看自己的操作 —— 日志行带 `target_title`
  快照，全员可见等于泄露别人团队文档的标题。管理员不受限。
- 审核队列（`/document/reviews/pending`）：只有审核人/管理员可达（`ROLE_REVIEWER` 守卫），
  未再叠加按文档过滤。
- 导出 / 批量操作路径未验证。
- 公告、部门、团队等非文档域不涉及本机制。
- 前端菜单与路由：`hasPermission` 已改 fail-closed，但**路由 meta 的权限码未与服务端码表对齐**，
  直接输 URL 仍可能进入没有菜单入口的页面（页面内数据仍受后端过滤）。
