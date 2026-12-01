# 代码评审记录：2026-11-30

- **仓库**：企业级知识库
- **评审范围**：`main` 分支当日 22 个提交（`HEAD~22..HEAD`）
- **评审时间**：2026-11-30
- **说明**：4 条 important 已逐条回读源码确认；其余为评审员结论。

## 一、当日提交概览

| 时间 | 提交 | 内容 |
|---|---|---|
| 09:47 | `4a22812` | docs: 落定可见性术语与两条架构决策（ADR 0001/0002） |
| 10:29 | `67be2b8` | feat(scripts): 可见性越权回归脚本（工单27） |
| 10:29 | `ab53c0e` | fix(web): 权限码加载失败改为 fail-closed，去掉假待审角标 |
| 11:01 | `96c6f25` | feat(scripts): 按 docId 重放 rag/kg 管线 |
| 12:25 | `a01fae2` | feat(kg): 图谱写入补来源与归属（工单29 §A） |
| 12:44 | `aa7ef42` | feat(kg): 图谱查询接可见性，四个入口 + Agent 工具（工单29 §B） |
| 12:49 | `20bc834` | fix(kg): 抽取调用加超时 |
| 12:49 | `4929258` | fix(document): 归档时索引清理失败不再静默 |
| 13:56 | `8a7b7ed` | feat(document): 属性变更只更新索引字段 |
| 13:56 | `20e88aa` | test(evidence): 越权回归结果更新 |
| 14:17 | `e6920fc` | feat(scripts): 索引对账脚本 |
| 14:17 | `4931104` | fix(mq): 消费失败改为有限重试 3 次 |
| 14:17 | `bcb3e48` | refactor(ai): 删除旧 /ai/chat 链路 |
| 14:18 | `cc18470` | test(evidence): 回归结果复核 |
| 14:24 | `92e56e2` | docs: 新增可见性子系统文档 |
| 14:41 | `31254bc` | fix(kg): 抽取加硬超时，单块失败降级 |
| 14:45 | `5f982ff` | test(web): C4 权限 fail-closed 浏览器实测 |
| 14:55 | `91435d8` | fix(operation): 非管理员只能看自己的操作 |
| 15:28 | `0a171b0` | perf(ai): 追问移出关键路径 + SSE 心跳 |
| 15:29 | `74ce861` | docs(ai): 补事件时序 |
| 15:41 | `a8cf8a9` | fix(ai): 切题评估正文与上下文一致 |
| 15:41 | `4c8790c` | fix(rag): 阈值只在 rerank 生效分支套用 |

## 二、Important（已确认）

### 1. 改作者/目录后索引不跟

- **位置**：`knowledge-hub-backend/src/document/attribute-diff.ts:10`
- **问题**：`ATTRIBUTE_FIELDS` 里有 `folder_id`，却没有 `author_id`。`author_id` 在 kh_document / kh_chunk / Neo4j 都有副本，ES 可见性规则也依赖它；`folder_id` 反而在任何索引里都没有副本。
- **影响**：管理员把文档作者从 A 改为 B，PG 已更新但三套索引仍是 A —— B 搜不到，A 仍按「本人文档」规则看到不该看的文档。`reconcile-index.mjs` 不比较 `author_id`，永远发现不了这条漂移。
- **修复建议**：把 `author_id` 加进 `AttributeSnapshot`、三处字段映射与 reconcile 的 stale 判定；把 `folder_id` 从同步集合移出（或补进索引 mapping）。

### 2. P4 的「答完不再转圈」未真正生效

- **位置**：`knowledge-hub-front/src/views/ai-qa/Index.vue:282`
- **问题**：后端 `ai-agent.service.ts:918-923` 在发出 `finish` 后仍 `await generateSuggestions(...)`（默认 8s 超时）才走到 `finally { res.end() }`；前端要等 `streamChat()` 返回才在 `finally` 里置 `streaming=false`。
- **影响**：finish 后仍有约 8 秒输入框 disabled、流式气泡转圈，P4 想消除的等待并未消失；评测 `wall_ms` 把这段时间算进去，指标反而倒退。
- **修复建议**：前端在 `onFinish` 里提交助手消息并置 `streaming=false`，suggestions 到达后单独回填；或后端 finish 后立即结束 SSE，追问改走另一条通道。

### 3. `--purge` 不看队列，会删掉不重建的向量

- **位置**：`knowledge-hub-backend/scripts/reindex-doc.mjs:96`
- **问题**：`--purge` 无条件清 `kh_chunk`，但 `--queues kg` 不会重建向量。
- **影响**：`--all --purge --queues kg` 一次就把语义检索的语料清空，之后所有 kNN 检索返回空，只能人工再跑一次 rag 重放恢复。
- **修复建议**：仅当 `queues` 含 `rag` 时才允许 `--purge`，或按队列分别执行 purge。

### 4. 追问挪走后 usage 账单漏了 suggestions

- **位置**：`knowledge-hub-backend/src/ai/ai-agent.service.ts:874`
- **问题**：`usageSnapshot()` 在第 874 行下发，`generateSuggestions`（含 `recordInvokeUsage('suggestions')`）在第 919 行才执行，这次调用用量永远晚于下发。
- **影响**：`ENABLE_USAGE_CAPTURE=true` 时 `s09-cost.mjs` 每轮少 suggestions 行，折算金额偏低；Langfuse 里 span 仍在，两处口径对不上。
- **修复建议**：追问生成后补发一次 usage，或把 suggestions 用量并入后续事件。

## 三、Pre-existing / Nit

| 级别 | 位置 | 问题 | 修复建议 |
|---|---|---|---|
| pre-existing | `kg/kg.service.ts:391`、`:625` | 图谱节点查询与 Agent 预检仍返回实体上全局 description，`mentionCount` 也把不可见文档算进去，违反 ADR 0001 第 3 条；`searchGraph` 已改，这两处没跟上 | 改为经可见文档的 MENTIONS 边取描述与计数 |
| pre-existing | `document.service.ts:714` | 已发布文档改标签后 `kh_document.tags` 不更新，`/search?tags=` 漏召回新标签、仍命中已删标签 | 标签名纳入属性同步写 `kh_document.tags`，或 tag 变更时重发完整快照 |
| nit | `kg.service.ts:469` | overview 的 `relatedCount` 没套关系可见性，节点关联数与被过滤的 edges 自相矛盾 | 计数查询追加 `WHERE ${relationVis}` |
| nit | `reconcile-index.mjs:125` | 对账只比较、修复 `kh_chunk`，`kh_document` 与 Neo4j 节点的陈旧不在差集里，却报「对账完成」 | 把两处字段纳入 stale_fields 判定与 `--fix` |
| nit | `scripts/visibility-regression.mjs:164` | C2 算出的 `outsiderEdges` 只出现在失败文案，不参与断言；关系过滤改坏仍 PASS | 把 `outsiderEdges.length > 0` 并入 leaked 条件 |
| nit | `document.service.ts:812` | 某个索引同步失败后仍无条件打「属性同步完成」，误导值班 | 记录失败索引，仅全成功时打「完成」 |

## 四、建议处理顺序

1. **第 2 条**：P4 收益没兑现，影响最大且改动集中在前端收尾逻辑。
2. **第 1 条**：可见性正确性问题，涉及权限泄漏。
3. **第 3 条**：数据可恢复性风险，改动小。
4. **第 4 条**：成本统计准确性，补一次下发即可。
5. 其余 pre-existing / nit 可并入后续工单。

---

## 五、被评审方核实（2026-12-01）

上面 4 条 important 与 6 条 pre-existing/nit，逐条回读源码后的结论：

| # | 结论 | 关键证据 / 差异 |
|---|---|---|
| 1 改作者索引不跟 | ✅ 属实 | `author_id` 在 `doc-index.ts:116`、`vector-index.ts:36` 有 mapping，`visibility-scope.ts:55/90` 依赖它；`ATTRIBUTE_FIELDS`、`snapshotOf()` 均无 |
| 2 P4 未真正生效 | ⚠️ 机制属实，**两个数字错** | 见下 |
| 3 `--purge` 不看队列 | ✅ 属实 | `reindex-doc.mjs:96` 无条件 purge；`kg-pipeline.service.ts` 零 ES 写入 |
| 4 usage 漏 suggestions | ✅ 属实，且是 `0a171b0` 引入的回归 | 改前 `generateSuggestions`(862) 在 `usageSnapshot`(869) 之前，改后反了 |
| 5 图谱两处仍全局 description | ✅ 属实 | `kg.service.ts:394`（子图种子）、`:625`（searchNodes returnCypher） |
| 6 改标签不更新 `tags` | ✅ 属实 | `docFields` 无 tags；只有 `dispatchIndex:649` 投 |
| 7 overview `relatedCount` 未过滤 | ✅ 属实 | `:469` 的 `OPTIONAL MATCH` 后无 WHERE，而 `:474` 的边列表有 |
| 8 对账只覆盖 kh_chunk | ✅ 属实 | `firstChunk` 只比分块层，结尾仍无条件打「对账完成」 |
| 9 C2 `outsiderEdges` 不参与断言 | ✅ 属实，**是被评审方自己的测试漏洞** | `visibility-regression.mjs:164` 的 `leaked` 不含它 |
| 10 同步完成日志无条件 | ✅ 属实 | `document.service.ts:812` 在 catch 之后仍打 |

### 第 2 条的两处更正

| 评审原话 | 实际 |
|---|---|
| 「仍有约 **8 秒**输入框 disabled」 | 8s 是 `SUGGEST_TIMEOUT_MS` 上限；工单 32 实测为 **1.9~2.4s** |
| 「评测 `wall_ms` 指标反而倒退」 | `wall_ms` 确实包含到流关闭（`test/eval/lib/base.mjs:122`），但**改前也包含**（suggestions 原本就在 finish 之前），不存在倒退 |

### 评审未发现、被评审方补充的一条

`folder_id` 在 `ATTRIBUTE_FIELDS` 里，但 `grep -rn folder_id src/es src/kg` **零命中**。
只改目录时 `docFields` 为空对象，`updateMeta(doc.id, {})` 仍会被调用，
ES 对 `{"doc": {}}` 预计回 400，被 catch 成「属性同步失败」——**假告警**。

⚠️ **已实测（2026-12-01 10:35），原推断错误**：ES 8 对 `{"doc": {}}` 返回
**HTTP 200 / result=noop**，不是 400。所以 `folder_id` 那条**不会产生假告警**，
只白发一次无效的 HTTP 往返。

仍成立的部分：`folder_id` 确实不在任何索引里，该从 `ATTRIBUTE_FIELDS` 移除；
`kh_document` 那条 task 确实缺空判断（chunk / neo4j 两条都有）。
不成立的部分："制造假告警"这个后果判断是错的。

这条错误的来源：Docker 挂掉期间按 ES 文档惯例推断，没实测就写进了记录。
**推断必须标注，不能与实测混写。**

### 总评

10 条里 9 条属实、行号准确、修复建议均可执行，并抓到了被评审方自己引入的一个回归（第 4 条）
和一个自己写的测试漏洞（第 9 条）——这两条的价值高于其余。

唯一硬伤是把配置上限（8s）当成实测值，并据此推断出一个不存在的指标倒退。
引用这份文档时，第 2 条的「8 秒」与「指标倒退」两处需按上表更正。

处理：本轮只核实、只记录，**未改代码**。逐条写回工单 27/28/29/30/32 的「追加」段。
