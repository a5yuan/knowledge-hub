---
status: current
updated: 2026-12-04
scope: 全栈（后端 NestJS + 前端 Vue3）
---

# 需求与缺陷清单（2026-12-04 快照）

> 本文件是「待开发 / 待修」需求的唯一汇总入口，取代此前分散在对话里的临时清单。
> 每条都带**可复现证据**（文件行号、实测数字、提交 hash）。修完不删行，改状态并补证据。
>
> 状态图例：`✅ 已修` / `🔧 修中` / `⬜ 待修` / `❓ 待决策` / `🚫 明确不修`

---

## 0. 本轮进度速览

| 组 | 总数 | ✅ 已修 | ⬜ 待修 | ❓/🚫 |
|---|---|---|---|---|
| P0 安全与正确性 | 2 | 2 | 0 | 0 |
| P1 数据正确性 | 5 | **5** | 0 | 0 |
| P2 体验 | 4 | **4** | 0 | 0 |
| 功能缺口 | 6 | **6** | 0 | 0 |
| 工程债 | 6 | **6** | 0 | 0 |
| 待决策 | 2 | **2** | 0 | 0 |
| **合计** | **25** | **25** | **0** | **0** |

### 当前基线（2026-12-04 20:30 实测，覆盖各条提交时的快照数字）

| 项 | 数值 | 怎么测的 |
|---|---|---|
| 后端测试 | **39 套 / 360 条全绿** | `npx jest` |
| 前端测试 | **3 文件 / 33 条全绿** | `npx vitest run` |
| 前端类型 | `vue-tsc -b` 无错 | — |
| 图谱实体 | **251**（空描述 0） | `GET /kg/overview` → `stats.entities` |
| 图谱关系边 | **161** | `stats.relatedEdges` |
| MENTIONS 边 | **253** | `stats.mentionEdges` |
| 公告表 | 4 条，`publish_time`/`expire_time` 均为 `date` | `information_schema` |

> ⚠️ 各小节里的「38 suites / 354 tests」「32 套 302 条」等是**该条提交当时**的实测值，保留原样以便追溯。要看现状用上面这张表。
>
> ⚠️ 统计 `/kg/overview` 时注意 `nodes` 里混了 `kind: "document"` 的文档节点 —— 文档节点本来就没有 `description`，别把它算成「空描述实体」。实体数看 `stats.entities`（本轮我就先踩了这个坑，把 7 个文档节点误当成空描述实体）。

---

## 1. P0 安全与正确性

### 1.1 署名字段可被伪造 `✅ 已修`

- **原问题**：`author_id` / `create_by` 直接取自请求体（`document.service.ts` update 第 117 行同款），任何登录用户可替他人署名，从而绕过「仅作者可见」这条可见性规则。
- **修复**：
  - `a5b9ce9` 新增 `kh_document.operated_by` 列（BIGINT，`idx_kh_document_operated_by`），线上回填 42 行。
  - `19b45b2` 非 admin 传他人署名 → 403；代传目标用户不存在 → 400；`PATCH` 接入同一套校验。
- **语义定案**：`author_id` = 被署名作者（决定可见性）、`create_by` = 创建人（强制取 token）、`operated_by` = 真实操作人（仅审计）。
- **测试**：26/223 → 27/244 全绿。

### 1.2 两套时钟未统一 `✅ 已修`

- **原问题**：`utcLiteral` / `localLiteral` 在 `stats.service.ts` 还有 5 个调用点，DB 默认写 UTC 字面、应用 `new Date()` 写本地字面，同一张表里混着两种时钟。
- **修复**：`6099541` 一条 `ALTER TABLE ... TYPE timestamptz USING ... AT TIME ZONE` 走捷径，33 列全部转 `timestamptz`；`init.sql` 裸 `TIMESTAMP` 归零；`grep -rE "utcLiteral|localLiteral"` 零命中。
- **验收**：27/244 无回归。备份 `work/pg-before-tz.sql`（1.9 MB）保留。
- **遗留**：`kh_announcement.publish_time` 实测按 UTC 落库，与工单「业务日期」语义相反 —— 见 §6.2。

---

## 2. P1 数据正确性

### 2.1 3 篇已发布文档缺索引 `✅ 已修`

- **对象**：`[E2E] 预算审批流程-v1`、`[E2E] 全员公告-v1`、`[E2E] 张三私有笔记-v1`（id `7534101800…` 三篇，`status=1`、`deleted=false`）。
- **根因（已定位）**：三篇的 `parseState=pending`、正文长度 0，从未被解析就发布了；管线按设计跳过非 `success` 的文档，所以 chunks=0、doc 快照各 1。
- **不是** MQ 丢消息 —— 这条曾被误判。
- **修复**（`16263f3`，走「判据对齐」这条修法）：`scripts/reconcile-index.mjs` 的 `missing_in_chunks` / `missing_in_graph` 判据改成与管线同一套 —— Mongo 正文非空 **且** `parse_state=success`，否则不计入差集，单独统计为「空正文已发布」。
- **验收**：`node scripts/reconcile-index.mjs` 输出 `空正文已发布 3 篇（不计 missing_*）`，`missing_*` 差集 0 条 —— 不会再永久误报。
- **遗留语义**：这三篇是 `create(status=1)` 直发（§7 认定是设计意图）+ 在线新建空正文的夹具，API 层面查得到、索引层查不到属预期。`approve` 路径已有空正文守卫（`document.service.ts` 第 571 行），只有直发能绕过；要彻底消掉得动 §7 那条设计边界，不在本轮范围。

### 2.2 1 篇已归档文档仍有残留 `✅ 已修`

- **原对象**：`verify-guard`（`status=1` 但 `deleted=true`），chunks=18、doc=1；原 `[E2E] 已归档制度-v1` 已被它替换。
- **根因线索**：ES 快照 `created_at` 02:22:37.325 晚于归档日志 02:22:36.650 —— **快照是归档之后才建出来的**，`_version=1`、`status=1`。
- **修复分两层**：
  1. 代码（`16263f3`）：`pipeline/search-index.service.ts` 写入前回查 PG，非「已发布且未删除」直接丢弃消息并 `removeDoc`（fail-closed），竞态从源头堵死。
  2. 存量数据：本次 `reconcile-index.mjs --fix` 清掉 12 篇残留（`verify-guard`、`qilong-browser-test`、9 篇 `[G1]`/`g1-*` 测试文档、2 篇同批夹具），三套索引各删一遍。
- **验收**：复跑对账 `差集 0 条`；ES 直查 `kh_document` / `kh_chunk` 的 `doc_id:7534156803827830784` 均 `count=0`。

### 2.3 17 条 MENTIONS 描述仍为 null `✅ 已修`

- 原状态：MENTIONS 276 条，17 条无描述（旧文档未重建）。
- **现状实测**：MENTIONS **297 条，空描述 0 条**；`MATCH (e:Entity) WHERE e.description IS NOT NULL` 也是 **0** —— 描述已完全下沉到边上，实体节点全局值零残留，符合 ADR 0001 §3。
- 补齐方式是旧文档重建（`buildGraph` 走 `mr.description = coalesce(m.description, mr.description)`），无需另写回填脚本。

### 2.4 `last(collect())` 描述顺序不确定 `✅ 已修`

- 4 处：`kg.service.ts` 的 `searchGraph` 实体分支、`searchSeeds`、`overview` 实体行、`nodes(entity)`，全部是
  `last([x IN collect(mr.description) WHERE x IS NOT NULL])`。`collect()` 不保证产出顺序，`last()` 可能取到旧描述。
- **修复**（`50631c2`）：
  - 新增 `src/kg/latest-description.ts`：把「排序键 + 描述」打包成列表取 `max()` ——
    `max(CASE WHEN mr.description IS NOT NULL THEN [coalesce(mr.updated_at, 0), chk.chunkIndex, mr.description] END)`。
    列表比较是字典序（写入时间 → `chunkIndex`），结果与输入顺序无关；`CASE` 让空描述不参与聚合，计数语义不变。
  - `buildGraph` 写 `MENTIONS` 边时补 `mr.updated_at = timestamp()`，作为第一排序键；历史边无该属性，`coalesce(..., 0)` 让它们稳定排在新边之后（重新发布过的文档自然胜出）。
  - 4 个调用点统一改用 `latestDescriptionAgg()` / `descriptionFromKey()` / `latestDescriptionOr()`，不再各写一份 Cypher。
- **测试**：新增 `src/kg/latest-description.spec.ts`（含源码守卫：`kg.service.ts` 里不允许再出现 `last(collect(...))`，且 `MENTIONS` 写入必须落 `updated_at`）。后端全量 **38 suites / 354 tests 全绿**。
- **实测验收**：`work/verify-latest-desc.mjs` 对 287 个实体逐条比对「新 Cypher vs JS 参考实现」→ **不一致 0 个**；同一查询连跑 3 次结果字节一致；`EXPLAIN` 计划中 `collect` 出现 **0** 次。另 `work/verify-kg-queries.mjs` 跑通总览（287 行 / 445 ms）、节点分页（含 SKIP）、种子实体三条查询，空描述均为 0。
- **API 侧验收**：编译后另起 3010 实例（不影响 3000 上的服务），`work/verify-api-kg.mjs` 打 `/kg/search`（5 条实体）、`/kg/overview`（287 条）、`/kg/nodes`（两页不重叠、连打 3 次描述一致）全部 200 且描述非空。

### 2.5 36 个实体一条提及边都不挂 `✅ 已修`

- **发现方式**：2.4 的 API 验收里 `/kg/overview` 有 36 个实体 `description=null`，追下去发现它们**没有任何 MENTIONS 边**（不是描述丢了，是实体本身悬空）。
- **为什么会存在**：`buildGraph` 只在写 MENTIONS 的同时 MERGE 实体，`removeDocGraph` 也会清「不再被任何 Chunk 提及」的实体 —— 没有提及边的实体本不该存在。这批是历史 E2E 直删 PG/Neo4j 时绕过这两条路径留下的。
- **危害**：`/kg/overview` 与 `/kg/nodes` 会把它们当正常节点列出来，名称/描述/提及数全空，用户看到一堆没有出处的孤立点；其中 25 个还挂着 32 条同样没有出处的 RELATED_TO 边（ADR 0001 要求边记 provenance，这些边对非超管本来就不可见）。
- **修复**：
  - `scripts/reconcile-index.mjs` 新增差集类 `orphan_entities`（判据：`NOT EXISTS { ()-[:MENTIONS]->(e) }`），`--fix` 用 `DETACH DELETE` 清掉，且删除语句里重新判一次条件（防止扫描与修复之间刚发布的新实体被误删）。
  - 已执行：删 36 个实体 + 32 条悬空 RELATED_TO。
- **验收**：对账从 `孤儿实体 36 个` → **0 个**；`/kg/overview` 实体 287 → **251**、空描述 36 → **0**、relatedEdges 177 → 161；`/kg/nodes` 分页仍正常。

---

## 3. P2 体验 `✅ 4/4 已修`

> 本轮（2026-12-04）集中修复，由 4 个子 agent 并行/串行完成，每项均带**真实浏览器截图证据**（Chrome 无头驱动 + 真实后端数据）。
> 证据目录：`docs/engineering/evidence/2026-12-04-p2/`

### 3.1 Element Plus 无中文包 `✅ 已修`

- **原问题**：`main.ts` 里 `app.use(ElementPlus)` 没有 `locale`，分页显示 `10/page` / `Go to`，日期选择器英文月份/星期。
- **修前证据**：`grep -n "locale\|zhCn" src/main.ts` → 无匹配；截图 `00-selftest.png` 中分页为 `10/page`。
- **修法**：引入 `element-plus/es/locale/lang/zh-cn`，`app.use(ElementPlus, { locale: zhCn })`。日期面板的月份/星期取自语言包本身（`el.datepicker.month*` / `el.datepicker.weeks.*`），不经 dayjs，故未引入 dayjs locale。
- **证据**：
  - `p2-1-locale-a-documents-pagination.png` —— 分页变为 `10条/页` / `前往 ... 页`
  - `p2-1-locale-b-date-picker.png` —— 日期面板 `2026 年 12 月` / `2027 年 1 月`，表头 `日 一 二 三 四 五 六`
  - 说明：真实后端模式下日期范围控件按设计 `disabled`（后端 `SearchQueryDto` 不支持日期范围），取证时临时解除 `disabled` 展开面板，面板仍是产品组件 + 真实语言包渲染。

### 3.2 文档列表 2s 轮询清勾选 `✅ 已修`

- **原问题**：`documents/Index.vue` 的 `setInterval(() => fetchList({ silent: true }), 2000)`，而 `fetchList` 末尾无条件 `selected.value = []` —— 只要列表里有 `pending`/`processing` 文档，每 2 秒把批量勾选全部清空。
- **附带问题**：无请求序号，慢响应可能覆盖翻页后的新结果。
- **修法**：
  - `silent` 轮询时先按 `id` 抓勾选快照，换完 `list` 后 `nextTick` 用 `toggleRowSelection` 把仍存在的行重新勾上；已消失的行自然落选
  - 非 silent（切分区/筛选/翻页/改条数/刷新/排序）仍走 `clearSelection()` 清空 —— 这是正确行为
  - `el-table` 补 `row-key="id"`（跨刷新认行的前提）
  - 加 `reqSeq` 自增序号：`seq !== reqSeq` 的响应整份丢弃，不写列表、不碰 loading、不弹错误
- **证据**：
  - `p2-2-polling-a-selection-kept.png` —— 勾选 2 行后等 6 秒（期间列表请求 3 次，真实轮询中），仍是「已选 2 项」，第一行解析状态「解析中」
  - `p2-2-polling-b-manual-refresh-clears.png` —— 点刷新后勾选归 0、批量条消失，未改过头
- **验证细节**：txt 走直读分支，`pending` 窗口 <1s 不足以触发轮询，故改用 PDF（MinerU 云端 `running` 约 13–14s）构造真实轮询场景。

### 3.3 零响应式断点 `✅ 已修`

- **原问题**：全仓 `@media` 数量实测 **0**；AI 问答页三栏最小宽度 1000px+，窄屏横向溢出。
- **根因**：`MainLayout` 的 `el-menu` 未设 `:ellipsis="false"`，菜单项不收缩，把 header 顶到 **1250px**，这是全站 375/768 溢出的源头。
- **修法**：断点定 768 / 1024 两档。
  - `index.css`：`:focus-visible` 焦点环、`.skip-link`、`.sr-only`、媒体查询分组约定；`img/video/canvas/svg/iframe` 兜底 `max-width: 100%`
  - `MainLayout`：≤1024 顶部菜单横向滚动；≤768 收进 `el-drawer` + 汉堡按钮
  - `ai-qa`：≤1024 三栏→两栏；≤768 单栏，会话列表进抽屉
  - `documents`：≤1024 侧栏 200→168；≤768 侧栏整行堆叠、筛选项自适应；表格容器横向滚动（不动 template）
  - `dashboard`：统计卡改 `repeat(auto-fit, minmax(220px, 1fr))`
  - `knowledge-graph` / `admin/*` / `search` / `profile` / `documents/Reviews`：各自的堆叠与换行
- **证据**（每张都实测 `documentElement` 与 `.layout-main` 两层 overflow）：

  | 截图 | 视口 | overflow |
  |---|---|---|
  | `p2-3-responsive-a-documents-375.png` | 375 | 0 / 0 |
  | `p2-3-responsive-b-documents-768.png` | 768 | 0 / 0 |
  | `p2-3-responsive-c-aiqa-375.png` | 375 | 0 / 0 |
  | `p2-3-responsive-d-aiqa-1440.png` | 1440 | 0 / 0 |
  | `p2-3-responsive-e-dashboard-375.png` | 375 | 0 / 0 |
  | `p2-3-responsive-f-desktop-1440-documents.png` | 1440 | 0 / 0（对照 `00-selftest.png` 无回归） |

  附加：`g-kg-375` / `k-reviews-375` 修前是**假合格**（页面级 0，但 `.layout-main` 内 649 / 73），已修到 0；13 个路由 × 4 个宽度全部 `doc=0 且 inner=0`。

### 3.4 零无障碍 `✅ 已修`

- **原问题**：全仓 `aria-*` 属性实测 **0**；图标按钮无 `aria-label`、表单控件未关联 label、表格无 `aria-sort`、无 skip link、焦点环被 reset 掉。
- **修法**（增量补充，未回退其它改动）：
  - `index.css`：`:focus-visible` 全局焦点环（Element Plus 内部节点用 `!important` 夺回被 `outline:none` 吃掉的部分）、`.skip-link`、`.sr-only`
  - `MainLayout`：skip link → `#main-content`；`<nav aria-label="主导航">`；汉堡 `aria-expanded` / `aria-controls` / 动态 `aria-label`；铃铛 `role="status" aria-live="polite"` + `.sr-only` 文案；抽屉 `aria-label`
  - `documents`：侧栏分区改真 `<button aria-pressed>`；搜索/筛选补 `aria-label`；表格 `aria-label`；行操作图标按钮 `aria-label` 带文档标题；`aria-sort` 用 `label-class-name` 定位后补写；列表状态 `.sr-only aria-live`
  - `components`：`VChart` 加 `ariaLabel` prop → `role="img"`（ECharts 画在 canvas 上，读屏器原本拿到空白）；编辑器撤销/重做、图谱缩放补 `aria-label`
  - `admin/*` 7 张表补 `aria-label`；`knowledge-graph` 与 `admin/Layout` 的内层 `<main>` 降级为 `<section>`（避免双 main 地标）
  - 动态播报：搜索结果条数、AI 流式阶段（只播「正在生成回答」+ `aria-busy`，不逐 token）、预览页解析状态
- **证据**：

  | 指标 | 改前 | 改后 |
  |---|---|---|
  | `[aria-label]` | 21（全部来自 EP 内部） | **65** |
  | `[role]` | 104 | 105 |
  | `[aria-sort]` | 0 | 1 |
  | `[aria-live]` | 0 | 2 |

  截图：
  - `p2-4-a11y-a-skiplink-focus.png` —— Tab 一次后「跳到主内容」真实聚焦可见
  - `p2-4-a11y-b-focus-visible.png` —— 焦点环落在导航项，`outline: solid 3px rgb(26,102,255)`
  - `p2-4-a11y-c-aria-inventory.png` —— 只读检测浮层，数字为当前 DOM 现查
  - `p2-4-a11y-d-nav-drawer-keyboard.png` —— 375 宽键盘开抽屉，`aria-expanded=true` 可见

- **已知未覆盖**（记录，不阻塞）：`el-upload` 拖拽区是带 click 的 div，键盘不可达且入口 input 由 EP 内部渲染，改它需动 EP 内部或自造 dropzone；`el-avatar` 的 `alt` 在无 `src` 的 icon 插槽形态下是 no-op，等接真实头像 URL 才生效。

---

## 4. 功能缺口 `✅ 6/6 已完成`

证据目录：`docs/engineering/evidence/2026-12-04-gaps/`（`README.md` 是索引）。

| # | 缺口 | 出处 | 结论 | 提交 |
|---|---|---|---|---|
| 4.1 | **C4 浏览器实测没做** | 回归一直 SKIP | ✅ **PASS**：admin 菜单含审核工作台/系统管理，user 登录后两项均不出现（fail-closed）。见 `g1-c4-menu-baseline.png` / `g1-c4-menu-fail-closed.png` | 前序 `5f982ff` |
| 4.2 | **导出 / 批量操作可见性未验** | 31 号工单风险节 | ✅ **发现真实越权并已修**：user 对 admin 私有文档 archive **201** / PATCH **200** / DELETE **200** / save-draft **201** / 读 reviews **200**。修后 404（不可见）/ 403（可见不可写）/ pending 403 | `2a308be` |
| 4.3 | **统计 / 操作日志 / 公告页是否泄露标题未验** | 31 号工单风险节 | ✅ **三条都不成立**：`/stats/dashboard` 只有聚合数字+分类字典名（全平台口径是 spec §5.4 的产品决定）；操作日志泄露早已修（`91435d8`）；`kh_announcement` 根本不引用 `kh_document`，「公告泄露文档标题」这个假设不成立 | — |
| 4.4 | **eval 五条缺口** | 成本零采集、降级零验证、预算未触顶、引用编号自更正、rerank A/B 无留档 | ✅ **五条全部实测**，详见下方 4.4 小节 | `4e9357a`、`1361bfd` |
| 4.5 | 抽取召回率极不均衡 | 26 号工单，各文档 mentions 从 0 到 427，制度类文档 0 实体进图 | ✅ **已修**：根因是 prompt「没有可抽取内容时返回空数组」成了制度类的逃生出口（真实正文重放 3 次实证 0/0/0）。补抽后考勤 **0 → 8** 实体、入职指南 11→15；全库 Entity 270→287、MENTIONS 279→297、RELATED_TO 167→177；`/kg/search` 加班 0→4 | `ae4bcee` |
| 4.6 | 被拒轮次文本并入 answer | 22 号工单「这轮暴露的一个小瑕疵（未修）」 | ✅ **已修**：纯拒绝轮的「正在为您搜索…」旁白不再进 answer。预算 0 实测 4 次，直查 PG `kh_ai_message` 落库内容全部以正文开头；正常轮 554/556 字未受影响 | `531eb8a` |

### 4.4 评测五条缺口明细

| 子项 | 改前 | 改后 |
|---|---|---|
| 4.4.1 成本零采集 | `usage` 帧数 = 0，7 阶段全缺 | 采集链路本就完整，缺的是**可入库成本表**。已补：3 轮 18 次调用 **16982 tok / 0.014492 CNY**，单轮 5661 tok / 0.004831 CNY；answer 30.3% / rerank 28.2% / suggestions 21.3% |
| 4.4.2 降级零验证 | 套件入口写死**不存在的** `.run-build/main.js`，自 2026-10-21 起每次 `exit 2` —— 降级从没被触发过，「4/4 通过」是被 ignore 的旧 JSON 在背书 | 入口改 `dist/main.js` + 新增 baseline 对照与 es-down 注入点，**5 个注入点全部实测走到降级分支**（rerank-model / rerank-url / es-down / mem0-key / redis），主链路全 HTTP 200；`top1_score` 0.6100→0.0328 证明重排真被跳过 |
| 4.4.3 预算未触顶 | 硬编码 `total=4` 无覆盖口；拒绝只有「工具没产生结果」这种间接判据，无法区分「被拒」与「没想调」 | 新增 `TOOL_BUDGET_TOTAL` 覆盖口 + `data-tool-denial` 帧。预算 0 实测：1 条 denial `reason=budget_total`、`budget_remaining.total=0`、2 个 `start-step`（未 break）；对照组预算 4：0 denial、真实联网、450 字 |
| 4.4.4 引用编号自更正 | 越界编号**原样发给用户**（`[1,3]` 直出），`droppedCitations=null`；另有 4 种形态穿透（`[1、3]`、`【3】`、`[ 3 ]`、多编号组） | 统一标记文法，组内部分越界只摘越界那个。改后 `droppedCitations=1`、答案只剩 `[1]`；citation 单测 29/29 |
| 4.4.5 rerank A/B 无留档 | 产出只写被 `.gitignore:63` 忽略的 `results/` | 真跑 10 用例 A/B 并落可入库路径：rerank=true vs false **Recall@5 均 1.000、MRR 均 1.000**，延迟 **+225.1ms** —— 这 4 篇语料上 rerank 只有成本没有收益（与 24R「s01 撞天花板」一致） |

---

## 5. 工程债 `✅ 6/6 已完成`

派发计划与文件边界：`docs/engineering/engineering-debt-plan-2026-12-04.md`
证据目录：`docs/engineering/evidence/2026-12-04-debt/`（11 张亮/暗截图）

| # | 项 | 实测证据（改前） | 结论 | 提交 |
|---|---|---|---|---|
| 5.1 | 前端零测试 | scripts 只有 dev/build/preview/lint/format，**无 test**；devDeps 无任何测试框架；`src/` 下 0 个 `*.spec.*` | ✅ **已修**：vitest + @vue/test-utils + jsdom，**3 文件 33 条**全绿。覆盖 `toBackendListQuery`（筛选参数组装 / zone 语义 / 雪花 ID 分流）、`hasPermission`（admin 短路 + fail-closed 越权防护）、`renderMarkdown`（XSS 姿态：script 转义、`javascript:` 锚点、`rel=noopener`） | `885594e` |
| 5.2 | `ai-agent.service.ts` 1806 行 | 实测 **1845 行**；`streamChatInner` 228→991 = **763 行** | ✅ **已修**：`streamChatInner` **763 → 186 行**，主文件 **1845 → 1181 行**。拆出 `agent-loop.ts`(577)/`model-factory.ts`(211)/`graph-presearch.ts`(227)/`agent-prompt.ts`(99)/`tool-gate.ts`(67)/`stream-events.ts`(41)。**先补 47 条特征测试再动手**，jest 32 套 302 条 → 37 套 349 条；真实 SSE 三题类型集合/事件顺序/来源条数全一致，KB 题答案逐字相同；预算 0 下 `data-tool-denial` 仍可达 | `4711a0f` |
| 5.3 | 主包 1.28 MB（gzip 413 KB） | `index-CRGSLZMK.js` = **1,286,724 B** / gzip 415,425 B | ✅ **已修**：主包 **433,070 B（−66.4%）**，gzip 139,428 B（−276 KB）；全部 JS 2,526,769 → 2,191,349 B。①EP 全量→按需（91→46 组件，−853 KB）②**删掉** manualChunks 对 EP 的手工切分反而再省 335 KB | `885594e` |
| 5.4 | 无 CI / Dockerfile / Swagger / 健康检查 | 无 `.github/workflows`；无根 Dockerfile（只有 `elasticsearch/Dockerfile`）；`grep SwaggerModule` **0 命中** | ✅ **已修**：`/health`（live/ready 语义分离）+ `/api-docs`（63 path / 18 tag / bearer）+ 前后端多阶段 Dockerfile + 3-job CI | `40b7650` |
| 5.5 | refresh token 无服务端吊销 | PG 里**无任何** token/refresh 表，refresh 是纯 JWT 无状态 | ✅ **已修**：`kh_refresh_token` 白名单（存 sha256 哈希）。登出后 refresh → **401**，旧 token 重放 → **401**，改密/禁用/删除全失效；顺手修掉「同一秒登录两次 token 字节相同」撞唯一索引的真缺陷（加 `jti`）。**前端登出也已接上**（`stores/user.ts` 先调接口再清本地，失败不阻断，3 条测试钉住） | `6133765` + 本次前端改动 |
| 5.6 | 硬编码色值 312 处、无暗色主题 | 实测 **323 处** hex；`prefers-color-scheme` **0 命中** | ✅ **已修**：组件/样式代码中硬编码 **309 → 0**（全部收进 `tokens.css`，383 处 `var()` 引用）；暗色双通道（系统偏好 + `data-theme`）；11 张截图 + 程序化 WCAG 对比度审计 | `d7e81bc` |

### 5.3 那个反直觉的发现（值得单独记）

按常规做法给 `element-plus` 挂 `manualChunks` **反而让产物变大 335 KB**：EP chunk 1,092 KB / 91 个组件全在（含 `el-calendar`、`el-carousel`、`el-tour`、`el-transfer`、`el-cascader` 这些一处都没用到的）。去掉后同一入口只剩 544 KB / 50 个组件。

原因：`manualChunks` 为某模块指定 chunk 时，Rollup 需先把该模块**完整**纳入，跨 chunk 的未使用导出不再参与摇树；EP 组件间共享 hooks/props，一旦成独立 chunk 就退化为整块保留。最终只保留 `vue-vendor` 这一刀（体量小、必然全用到）。

### 5.x 剩余与妥协（如实记录）

| 项 | 状态 | 说明 |
|---|---|---|
| 5.2 遗留：`runPreRetrieval` 仍 ~170 行 | ⚠️ 判断为得不偿失 | ctx 6 进 6 出，本质是「一条直线 + 5 个事件下发」，硬拆只会把 ctx 拆得更碎。它是 service 里现在第二大的方法 |
| 5.2 发现 3 个原有 bug | ⬜ 未修，另开工单 | ①`filterCitedSources` 的 domain hint 只认半角括号，全角 `（来源: xxx）` 不算 hint → 触发「过滤为空回退全量」→ 多下发知识库来源 ②`MAX_ITERATIONS=5` 且第 5 步全被拒时无收尾轮 → answer 为空 → 用户看到「（本次回答未生成内容）」 ③`maybeForceRetrieve` 未传 `scope`（当前无功能影响，属潜在漏点） |
| 图标库 230 KB 未砍 | ⬜ | 菜单表把图标名当**字符串**存（`icon: 'Odometer'`），再经 `<component :is>` 动态解析 —— 依赖全局注册，按需插件看不到这些名字。要拿这 230 KB 必须把菜单表改成图标组件引用（改 `.vue`） |
| EP 样式仍全量 364 KB | 🚫 刻意保留 | `importStyle: false` 是主动选择：主题改造与逐组件样式切换同时做会让暗色覆盖面跟着变、冲突难定位。JS 侧收益已全额拿到 |
| 表格斑马纹暗色 | ⚠️ 代码正确未观测 | 列表只有 9 行且未开 `stripe`，没有数据能证明修复生效 |
| 富文本编辑器暗色 | ⚠️ 未视觉验证 | `/documents/:id/edit` 需真实编辑态，只补了 `html.dark .ProseMirror` 兜底样式 |
| 容器内 `/health` 200 | ⚠️ 无实测证据 | 镜像能启动、全模块初始化成功，但 compose 网络里 `RUSTFS_ENDPOINT` 指向容器内 localhost 导致退出（既有启动逻辑）。进程直跑三端点已全部实测 |
| CI lint 非阻塞 | ⚠️ 现状妥协 | 实测全仓 **4489 problems**（多数是 prettier 格式），当门禁会让 CI 从第一天起永远红。改为非阻塞 + 「只 lint 本 PR 改动文件」的阻塞步骤 |

---

## 6. 待决策 `✅ 2/2 已定`

### 6.1 路由 meta 缺权限码 `✅ 不是问题（清单写错了）`

- **原记录**：「后端权限码表里没有这两个码，得先定产品语义（全员可用 还是 走角色分配）」。
- **实际**：工单 06 §11 原文写着「ai-qa/知识图谱**无权限码恒显示**」—— 这是当初就定好的设计，不是遗漏。前后端一致（`MainLayout.vue:28-29` 硬编码菜单 + 路由无 `meta.permission`）。
- **安全性**：放开的只是「谁能用这个功能」，不是「能看到什么」。AI 问答检索走 `resolveVisibilityScope`，用户只拿得到自己可见的文档；知识图谱同理。
- **结论**：维持现状。若将来真要按角色控制，加 `ai:use` 权限码并默认全员授予即可，不需要现在动。已收录进 `docs/glossary.md`（「恒显示路由」）。

### 6.2 `kh_announcement.publish_time` 语义 `✅ 已定：按天`

- **原记录**：「实测按 UTC 落库，与工单 25 的『按 `Asia/Shanghai` 解释』相反」。
- **复核**：那个「实测」测的是**裸字面量**（`'2026-12-04 20:00:00'::timestamptz` 在 UTC session 下偏 8 小时），只影响手工 SQL 维护。应用层没有 bug —— 唯一写入方是 `publish_time: () => 'NOW()'`，`NOW()` 与列值都是绝对时刻，不存在错位。
- **用户裁决**：**按天**。公告的发布与过期是日历概念，不是时刻。
- **落地**（ADR 0003）：
  - `kh_announcement.publish_time` / `expire_time` → `DATE`（取 Asia/Shanghai 的日历日）
  - 判据 `expire_time >= 业务今天`（含等号，语义是「最后有效的那一天」）、`publish_time <= 业务今天`
  - 新增 `src/common/utils/business-date.ts`：`BUSINESS_TODAY_SQL` = `(NOW() AT TIME ZONE 'Asia/Shanghai')::date`，**不用 `CURRENT_DATE`**（那是 UTC 的今天，差 8 小时）
  - 新增 `src/common/pg-types.ts`：`date` 列读成 `'YYYY-MM-DD'` 字符串，不读成本地零点的 `Date`（否则「哪一天」会绑到进程时区）
  - 前端：公告的 `publishTime` / `expireTime` 原样透传，不再 `new Date().toISOString()`
  - **`kh_document.publish_time` 不动**：它是审计时刻（界面显示到秒），与公告的同名列同名不同义
- **实测边界**（真实库 + HTTP）：`expire=今天` 可见 ✓ / `expire=昨天` 消失 ✓ / `expire=明天` 可见 ✓ / `publish=明天` 不可见 ✓；新建公告落 `2026-12-04` 且列类型 `date` ✓
- **回归保护**：`src/announcement/announcement.date-semantics.spec.ts`（6 条）用源码断言钉死「不许 `CURRENT_DATE` / 裸 `NOW()` 比较 / `expire_time > 今天`」

### 6.3 同名不同 type 是否合并 `🚫 暂不处理`

- 当前 0 组（数据被清理过），但 `MERGE (e:Entity {name, type})` 的设计仍允许同名不同类型存在。
- 明确不修，除非出现实际数据问题。

---

## 7. 明确不修（设计边界）

| 项 | 为什么不修 |
|---|---|
| `/stats/dashboard` 全平台口径 | spec §5.4 规定大盘对全员可见，是产品决定 |
| 标签同步草稿路径 | 影响极小 |
| MQ 无死信队列 | 已有兜底 |
| `create(status=1)` 绕过提审 | 是设计意图，只补索引投递不改状态机 |

---

## 8. 更新记录

| 日期 | 变更 |
|---|---|
| 2026-12-04 | 建立本文件，汇总 24 条；P0 两条已修（`a5b9ce9` / `19b45b2` / `6099541`）；P2 体验 4 条本轮修复并附浏览器截图证据；额外修复上传弹窗 `categoryId is required` 假报错（`47ad06c` / `ae5d86d`） |
| 2026-12-04 | 更正：`verify-guard` 取代 `[E2E] 已归档制度-v1` 成为「已归档残留」对象；3 篇缺索引根因由「MQ 丢消息」更正为 `parseState=pending` 被管线按设计跳过 |
| 2026-12-04 | P2 体验 4 条全部完成，共 19 张截图存 `docs/engineering/evidence/2026-12-04-p2/`（含 3 张终态回归：`z-final-*`）；验证期间产生的 5 篇测试文档已在 PG/Mongo/ES/Neo4j 四处清理，未删文档回到 16 篇基线 |
| 2026-12-04 | **P1 收口（新增 2.5，共 5 条全修）**。2.4 改确定性取最新（新文件 `kg/latest-description.ts` + `MENTIONS.updated_at` + 源码守卫测试，全量 38 suites/354 tests 绿，287 实体实跑比对 0 差异，API 侧 `/kg/search` `/kg/overview` `/kg/nodes` 全 200）；2.2 存量 12 篇残留用 `reconcile-index --fix` 清空、复跑差集 0；2.3 实测 297/297 有描述、实体节点残留 0；2.1 判据对齐后 `missing_*` 永久误报消除（三篇空正文夹具按 §7 边界保留）；**新增 2.5**：`/kg/overview` 里 36 个空描述实体查明是「无任何 MENTIONS 边」的悬空节点，对账脚本补 `orphan_entities` 差集类并清掉（实体 287 → 251、relatedEdges 177 → 161、空描述 36 → 0）。进度表 P1 更正为 5/5 |
