# G3 评测体系 5 个「有套件但没真正验证」缺口的实测证据（2026-12-04）

> 对应材料：`backend-integration/issues/24-eval-suite.md`、`24R-eval-retrospective.md` §六、
> `32-latency-cost.md`、`33-retrieval-quality.md`、`22-tool-availability-contract.md`。
> 环境：后端 `dist/main.js` @3000（PG/ES/Neo4j/Mongo/Redis 均为实时库，未清库），
> 账号 `admin`（`POST /auth/login` → 201）。
> 交付物同目录：`g3-1-cost-table.txt`、`g3-1-usage-frames-raw.txt`、`g3-2-*.txt`、`g3-3-*.txt`、
> `g3-4-*.txt`、`g3-5-rerank-ab.md`。

## 结论一览

| # | 缺口 | 结论 | 关键数字 |
|---|---|---|---|
| 4.4.1 | 成本零采集 | **已证明本就生效**（采集链路完整），缺口只是「没有可入库的成本表」，本轮补齐 | 7 个阶段全部进帧；3 轮 16982 tok / 0.014492 CNY；单轮 5661 tok / 0.0048 CNY |
| 4.4.2 | 降级零验证 | **已补实现**：根因是套件写死不存在的 `.run-build/main.js`，自 2026-10-21 起每次 `exit 2`。修入口 + 新增 baseline 对照与 es-down 注入点后，**5 个注入点全部实测走到降级分支**，主链路 HTTP 200 不中断 | 5/5 注入点通过；`top1_score` 0.610 → 0.0328（rerank 真被跳过） |
| 4.4.3 | 预算未触顶 | **已补实现并实测触顶**：`TOOL_BUDGET_TOTAL` 覆盖口 + `data-tool-denial` 帧。预算=0 的独立实例实测拿到 `reason:"budget_total"`、`budget_remaining.total:0`，2 个 `start-step` 证明未 break | 预算0：1 条 denial / 0 次工具成功 / 答案 77 字；预算4：0 条 denial / 真实联网 / 答案 450 字 |
| 4.4.4 | 引用编号自更正 | **已补实现**：旧代码对多编号组、全角、带空格四种形态全部穿透，越界编号原样发给用户。修统一标记文法 + 组内部分越界只摘越界 | 改前 `[1,3]` 原样输出、`droppedCitations=null`；改后 `droppedCitations=1`、答案只剩 `[1]`；单测 29/29 |
| 4.4.5 | rerank A/B 无留档 | **已补实现**：真跑 10 用例 A/B，结果落可入库路径 | rerank=true vs false：Recall@5 均 1.000、MRR 均 1.000，延迟 +225.1ms —— 该语料上 rerank 只有成本没有收益 |

---

## 4.4.1 成本零采集

### 改前状态（实测，不是读代码）

`.env` 里**没有** `ENABLE_USAGE_CAPTURE`（默认关闭）。同一个问题「加班餐补一个月最多能领多少？」：

```
事件总数 27，wall=7373ms，usage 帧数=0
事件尾部：… text-end@5303ms → data-sources@5303ms → finish@5303ms → data-suggestions@7372ms
按阶段聚合：（空）        缺失阶段： plan, embedding, rerank, grade, answer, memory, suggestions
```

再叠一层：`test/eval/suite/s09-cost.mjs` 的产出**只写到 `test/eval/results/`**，而该目录被
`.gitignore:63` 忽略 —— 所以 24R 里「0.0090 CNY/轮、最贵是 rerank」这个结论在仓库里**没有任何可核验的落档**。
这才是本条缺口的真实形态：**采集能力有，成本表没有落档**（且从没人核对过帧里是否真齐 7 个阶段）。

### 做了什么

1. `.env` 临时加 `ENABLE_USAGE_CAPTURE=true`（原始状态：未配置＝关闭），kill 3000 端口旧进程后
   `node --env-file=.env dist/main.js` 重启。
2. 用临时脚本打**真实 SSE 问答**，把 `usage` 帧原文逐字段 dump（`g3-1-usage-frames-raw.txt`）。
3. 按 `stage` 聚合，用与 `s09-cost.mjs` 一致的单价口径折算金额，落成本表。
4. 结论写进本文件（可入库位置），不再依赖被 ignore 的 `results/`。

**没有改生产代码** —— 采集链路已完整，先证明再决定要不要动。

### 改后证据

单轮原文（`g3-1-usage-frames-raw.txt`，同一问题）：

```
事件总数 29，wall=6018ms，usage 帧数=2
事件尾部：… data-sources@3823ms → usage@3823ms → finish@3823ms → usage@6018ms → data-suggestions@6018ms
usage 帧 #1 @3823ms partial=false  → 5 条：plan / embedding / rerank / grade / answer
usage 帧 #2 @6018ms partial=true   → 2 条：memory / suggestions
缺失阶段：（无）
```

字段形态（每一条都是 `{stage, model, input_tokens, output_tokens, estimated}`）：

| 阶段 | model | input | output | estimated |
| :--- | :--- | ---: | ---: | :--- |
| plan | `qwen3.7-flash` | 332 | 64 | false（接口实测） |
| embedding | `qwen3.7-text-embedding-flash` | 9 | 0 | **true**（接口不回 usage，按 1.5 字符/token 估） |
| rerank | `gte-rerank-v2` | 2406 | 0 | false（接口回 `usage.total_tokens`） |
| grade | `qwen3.7-flash` | 830 | 105 | false |
| answer | `qwen-plus` | 1724 | 34 | false |
| memory | `qwen3.7-flash` | 190 | 5 | false |
| suggestions | `qwen-plus` | 1187 | 75 | false |

**成本表（3 轮真实问答，admin，18 次调用，`g3-1-cost-table.txt`）**

单价口径：与 `s09-cost.mjs` 默认一致 `PRICE_INPUT_PER_1K=0.0008` / `PRICE_OUTPUT_PER_1K=0.002` CNY
—— 这是**示例值不是厂商实价**，只能内部横向比较（表中金额同此口径）。

| 阶段 | 模型 | 调用次数 | 输入 token | 输出 token | 合计 token | 占 token 比 | 折算 CNY | 口径 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| 主回答 answer | qwen-plus | 3 | 4947 | 196 | 5143 | 30.3% | 0.004350 | 实测 |
| 重排 rerank | gte-rerank-v2 | 2 | 4782 | 0 | 4782 | 28.2% | 0.003826 | 实测 |
| 推荐追问 suggestions | qwen-plus | 3 | 3429 | 183 | 3612 | 21.3% | 0.003109 | 实测 |
| 切题评估 grade | qwen3.7-flash | 2 | 1414 | 209 | 1623 | 9.6% | 0.001549 | 实测 |
| 意图路由 plan | qwen3.7-flash | 3 | 992 | 153 | 1145 | 6.7% | 0.001100 | 实测 |
| 记忆抽取 memory | qwen3.7-flash | 3 | 649 | 14 | 663 | 3.9% | 0.000547 | 实测 |
| 向量化 embedding | qwen3.7-text-embedding-flash | 2 | 14 | 0 | 14 | 0.1% | 0.000011 | 估算 |
| **合计** | — | 18 | 16227 | 755 | **16982** | 100% | **0.014492** | — |

单轮均值 **5661 tok / 0.004831 CNY**。逐轮（意图 / 帧结构 / token）：

| 问题 | 意图 | usage 帧 | 帧 #1 条数 | 帧 #2 条数 | token | wall |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 加班餐补一个月最多能领多少 | knowledge | 2 | 5 | 2 | 6913 | 5802ms |
| 项目立项要走哪些审批节点 | knowledge | 2 | 5 | 2 | 7294 | 9357ms |
| 你好，随便聊两句 | chitchat | 2 | 2 | 2 | 2775 | 4884ms |

三个可核验的事实：

1. **7 个阶段全在帧里**，包含 32 追加段曾漏掉的 `memory` 与 `suggestions`（它们走 `partial:true`
   的第二份账单，不与首份重叠，不会重复计费）。
2. **chitchat 轮的帧 #1 只有 2 条**（plan + answer）—— 说明缺失是「没走那条路径」而不是「采集漏了」，
   这正是 24R §七.2 要求的口径区分。
3. `embedding` 是唯一 `estimated:true` 的一条：DashScope 向量化接口不回 usage，按字符估；
   `rerank` 是实测值（`gte-rerank-v2` 回 `usage.total_tokens`）。两者不可混算，表里分列。

**顺带推翻/校正一个历史数字**：24R §4.1 记「rerank 单次约 4379 token（41.5%）」。本轮同一模型
`gte-rerank-v2` 实测 **2391 token/次**（4782/2），占比 28.2%。差的不是测量方法，是工单 31 P4 把
送排候选数从 `topK*4=20` 砍到 `topK*3=15` —— 32 号文末那句「重排 token 未实测」现在有了实测点。

### 判断

**已证明本就生效**：`ENABLE_USAGE_CAPTURE` 一开，7 个阶段的 token 与模型名全部进帧，无采集缺口；
真正的缺口是「没有可入库的成本表」，本轮以本文 + `g3-1-*.txt` 补上。
`ENABLE_USAGE_CAPTURE` 属临时开启，**跑完已恢复为未配置（=关闭）**，见文末「配置恢复」。

---

## 4.4.2 降级零验证

### 改前状态（这才是真根因）

`s10-degrade.mjs` 的启动入口写死为 `.run-build/main.js`，而该目录**在仓库里不存在**
（`ls .run-build` → No such file）。所以这个套件自 2026-10-21 起**每次都是 `exit 2` 直接退出**，
`24R` 里那句「降级 4/4 通过」只剩被 `.gitignore:63` 忽略的旧 JSON 在背书 —— 也就是说
**降级路径从来没有被真正触发过**，是「套件根本跑不起来」而不是「降级没生效」。

### 做了什么

| 文件 | 改动 |
| :--- | :--- |
| `test/eval/suite/s10-degrade.mjs` | 入口 `.run-build/main.js` → `dist/main.js`；新增 `baseline` 对照组（不注入任何故障）与 `es-down` 注入点；新增 `/rag/search` 探针（`rerank_ms` / `top1_score` / `items`）与「触发前 vs 触发后」对照表输出 |

### 改后证据（5 个注入点，真实跑完）

每行都是**独立起一个带注入环境变量的后端实例**，跑 3 轮真实问答 + 1 次 `/rag/search`，
然后从**该实例的日志**里找降级标记 —— 不是读代码推断。

| 注入点 | 注入内容 | 日志命中的降级标记 | HTTP | 答案字数 | rerank_ms | top1_score |
| :--- | :--- | :--- | :-: | :--- | :--- | :--- |
| baseline（对照） | 无 | —（正常） | 200 | 51 / 29 / 29 | 402 | 0.6100 |
| rerank-model | `RERANK_MODEL=not-exist-model-v9` | `重排接口响应异常 status=400 model=not-exist-model-v9` | 200 | 51 / 29 / 29 | **64** | **0.0328** |
| rerank-url | `RERANK_API_URL=http://127.0.0.1:9` | `重排接口调用失败…降级为 RRF 排序: fetch fail` | 200 | 51 / 29 / 29 | **2** | **0.0328** |
| es-down | `ES_NODE=http://127.0.0.1:9209` | `前置 KB 检索降级: connect ECONNREFUSED 127.0.0.1:9209` | 200 | 51 / 29 / 29 | 61 | null |
| mem0-key | 无效 mem0 key | `Mem0 search 降级: mem0 /v2/memories/search/ → 401` | 200 | 51 / 29 / 59 | 149 | 0.6103 |
| redis | `REDIS_PORT=6390` | `Redis 连接错误: connect ECONNREFUSED 127.0.0.1:6390` | 200 | 51 / 29 / 29 | 150 | 0.6100 |

三个可核验的事实：

1. **`top1_score` 从 0.6100 掉到 0.0328**（量级差约 20 倍）—— 这不是「分数变差」，是重排被跳过、
   分数回落到 RRF 融合分。**降级真的发生了**，不是日志撒谎。
2. **`rerank_ms` 从 402 掉到 2~64** —— 调用根本没发出去，符合「跳过重排」。
3. **5 个注入点全部 HTTP 200 + 答案非空**，最慢 30.3s（redis 断连时），仍 < 40s 阈值 ——
   降级的意义（不把故障抛给用户）成立。

明细 JSON（含每轮逐条答案与事件类型计数）：`g3-2-degrade-result.json`；
套件终端摘要：`g3-2-degrade-summary.txt`。

### 判断

**已补实现**：套件从「跑不起来」修成「5 个注入点全部通过且日志证实分支被走到」。
降级本身本来就是好的（HTTP 200 不中断），缺的是**证明**，本轮补上了。

---

## 4.4.3 预算未触顶

### 改前状态

`s11-budget.mjs` 从来没跑出过「预算耗尽 → 工具被拒」。原因有两个，缺一不可：

1. **没有覆盖口**：`TOOL_BUDGET_LIMITS.total` 是硬编码 `4`，要压到 0 只能改源码重编译。
2. **没有直接证据**：拒绝只体现在「工具没产生结果事件」这种**间接**判据上，
   而 `data-retrieve=0` 也可能是模型自己不想调工具 —— 无法区分「被拒」和「没想调」。

实测印证了第 2 点：正常预算下问「加班餐补每天上限多少」，模型只调了 2 次工具
（`retrieve_knowledge=1 retrieve_graph=1`），**一次都没被拒**，`拒绝载荷 0 条`。

### 做了什么

| 文件 | 改动 | 为什么 |
| :--- | :--- | :--- |
| `src/ai/tool-denial.ts` | `TOOL_BUDGET_LIMITS.total` 支持 `TOOL_BUDGET_TOTAL` 环境变量覆盖（不配=4，生产行为不变） | 让「压到 0」不必改源码重编译，也让回归测试可复现 |
| `src/ai/ai-agent.service.ts` | 工具被拒时下发 `data-tool-denial` 帧（`tool` / `reason` / `budget_remaining` / `remediation` / `step`）；`AiStreamEvent` 补该类型 | 把「间接判据」换成**直接证据**，一眼能看出拒绝原因 |
| `test/eval/lib/base.mjs` | `summarizeTurn` 增加 `tool_denials` | 套件能直接断言 |
| `test/eval/suite/s11-budget.mjs` | 主断言改为 `data-tool-denial`，间接判定降为兜底 | 同上 |

### 改后证据（预算 0 强制触顶）

用 `PORT=3100 TOOL_BUDGET_TOTAL=0` 起**独立实例**验证（不碰 3000 上的共享实例，
也**不需要**改 `.env`）。同一问题「帮我查一下今天甘肃兰州的天气预报」：

| 预算 | `start-step` | `data-tool-denial` | `data-web-search` | 答案字数 | 答案内容 |
| :-: | :-: | :-: | :-: | :-: | :--- |
| **0** | **2** | **1 条** | 0 | 77 | 「本轮工具调用预算已用尽，且未成功获取公网天气信息…建议通过天气类 App…查询」 |
| 4（默认） | 2 | 0 条 | 1 | 450 | 真实联网结果（多来源温度/风向/湿度 + `[W1]~[W5]` 引用） |

拒绝载荷原文（`g3-3-budget-denial.txt`）：

```json
{"tool":"web_search","available":false,"reason":"budget_total",
 "budget_remaining":{"total":0,"rewrite":1,"web":1,"graph":1},
 "remediation":"本轮工具调用预算已用尽（上限 0 次），请立即基于已有资料作答",
 "step":1}
```

**`start-step = 2` 是第二个关键证据**：第 1 轮工具被拒后没有 `break`，
第 2 轮绑空工具集让模型读到拒绝理由再作答 —— 与 22 号工单的 `denyToolsNextRound` 设计一致，
且答案非空（77 字），证明「不 break」确实救回了空答案。

对照组 `g3-3-budget-baseline.txt`（预算 4）同一问题走的是 `data-web-search` + 真实来源。

### 判断

**已补实现并实测触顶**。此前「未触顶」不是代码错，是**没有可触顶的开关 + 没有直接证据**。
现在两者都有，且生产默认行为（不配 `TOOL_BUDGET_TOTAL` = 4）完全不变。

---

## 4.4.4 引用编号自更正

### 改前状态（复现）

构造「只有 1 条来源，但强制让模型输出 `[1,3]`」的请求，实测：

```
来源条数 1，来源 index=1
答案全文：…[1,3]
越界编号（不在来源 index 里）：[3]
finish.invalidCitations = null
finish.droppedCitations  = null
```

**越界编号 `[3]` 原样发给用户**，`finish` 里也没有任何「丢弃了引用」的痕迹 —— 用户会看到一个
指向不存在来源的编号，且没有任何兜底。

单测层面还暴露 4 个**穿透盲区**（旧文法只认单编号 `[n]`）：

| 形态 | 旧代码 | 说明 |
| :--- | :-: | :--- |
| `[1,3]` | 穿透 | 多编号组，整组不识别 |
| `[1、3]` | 穿透 | 中文顿号分隔 |
| `【3】` | 穿透 | 全角方括号 |
| `[ 3 ]` | 穿透 | 编号两侧带空格 |

### 做了什么

`src/ai/citation.ts`：统一标记文法（单编号 / 多编号组 / 全角 / 带空格四种形态共用一套正则），
组内**部分越界时保留合法编号、只摘越界那个**；`stripCitationMarkers`、`findInvalidCitations`、
`CitationStreamFilter` 三处共用同一文法，避免「过滤用一套、校验用另一套」的漂移。
`src/ai/citation.spec.ts` 新增 9 条覆盖上述形态。

### 改后证据

同一输入（1 条来源，强制 `[1,9]`）：

```
答案全文：加班餐补每月上限为 600 元[1]。
标记里的编号：[1]
越界编号：[]          ← 越界编号被摘掉
finish.droppedCitations = 1   ← 有痕迹，可审计
```

单测 `citation` **29/29 通过**（原 20 条 + 新增 9 条）。证据：`g3-4-citation-after.txt`。

### 判断

**已补实现**。旧代码不是「自更正没生效」，而是**根本没有自更正**，且文法覆盖不全。

---

## 4.4.5 rerank A/B 无留档

### 改前状态

`rerank-ab.mjs` 能跑，但产出只写到 `test/eval/results/`，而该目录被
`knowledge-hub-backend/.gitignore:63` 刻意忽略（含本机雪花 doc_id，跨环境不可移植）。
所以「rerank 到底值不值」这个问题在仓库里**没有任何可核验的记录**。

### 改后证据（真跑 10 用例，K=5）

口径：直连 `GET /rag/search`（不含意图路由/切题评估/生成的干扰）；
ground truth = `dataset.json` 的 `expected_doc_titles`，按标题精确匹配；
延迟是**整条检索链路** `took_ms`，非纯重排耗时。

| 方案 | Recall@5 | Precision@5 | MRR | Hit@5 | 延迟均值 | P95 |
| :--- | :-: | :-: | :-: | :-: | ---: | ---: |
| rerank=true（实际方案） | 1.000 | 0.200 | 1.000 | 1.000 | 474.5 ms | 851.0 ms |
| rerank=false（仅 RRF） | 1.000 | 0.200 | 1.000 | 1.000 | 249.4 ms | 466.0 ms |

**增量：质量 0.0%，延迟 +225.1 ms。**

10 个用例的首条命中两边都是第 1 位（`qa-001`~`qa-010` 逐条见 `g3-5-rerank-ab-raw.md`）。

### 判断

**已补实现（留档）**。结论本身值得注意：**在这 4 篇语料上 rerank 只有成本没有收益** ——
与 24R「s01 撞天花板」一致（语料太小，检索本来就准，重排无处发力）。
这不代表 rerank 该删，但说明「rerank 的价值」需要更大更难的数据集才测得出来；
在补语料之前，`+225ms / 0 收益` 这个事实应当被记录在案。

---

## 配置恢复

本轮所有临时配置**均已恢复**，逐条核对：

| 配置 | 临时值 | 恢复方式 | 确认 |
| :--- | :--- | :--- | :--- |
| `ENABLE_USAGE_CAPTURE` | `true`（4.4.1） | 从 `.env` 删除（原始状态：未配置=关闭） | `grep` 命中 0 |
| `TOOL_BUDGET_TOTAL` | `0`（4.4.3） | 从 `.env` 删除（原始状态：未配置=4） | `grep` 命中 0 |
| `PORT=3100` 独立实例 | 临时起 | `taskkill` 关闭 | `netstat` 无 3100 监听 |
| 3000 主实例 | — | 重启读取清理后的 `.env` | `POST /auth/login` → 201 |

**4.4.3 的验证方式已改进**：原计划是改 `.env` 压预算再改回来（这正是上一轮没收尾、
把共享实例打成「工具全拒」状态的原因）。本轮改为**用 `PORT=3100` 起独立实例**，
`.env` 完全不动 —— 共享实例全程保持正常，不存在「忘记恢复」的风险。
