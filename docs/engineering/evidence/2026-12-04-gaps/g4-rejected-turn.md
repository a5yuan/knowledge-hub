# G4 4.6 被拒轮次的叙述文本不应并入 answer

- 工单来源：`backend-integration/issues/22-tool-availability-contract.md` §「这轮暴露的一个小瑕疵（未修）」
- 日期：2026-12-04
- 原始 SSE 证据：`g4-raw/`（修复前 `g4_before_web{1,2,3}.sse`，修复后 `g4_after_web{1,2,3}.sse`，正常轮 `g4_normal_web.sse`）

## 1. 复现

### 手法
工单 22 的验证手法：临时把工具总预算压到 0（`.env` 追加 `TOOL_BUDGET_TOTAL=0`），
任何 tool_call 必然被 `budget_total` 拒绝。用**联网意图**的提问触发纯拒绝轮 ——
`web` 意图的 `INTENT_DIRECTIVES` 强制模型调用 `web_search`，必被拒。

输入：`{"content":"最近有哪些人工智能领域的重大新闻？"}`（意图判为 `web`）

### 修复前事件流（3/3 稳定复现）

```
EVENT_ORDER: start -> data-session -> data-status -> data-plan -> data-status -> data-status
  -> data-memory -> start-step
  -> text-start -> text-delta×6 -> text-end          ← 第 1 轮：模型说「正在为您搜索…」
  -> data-tool-denial                                ← web_search 被 budget_total 拒
  -> start-step
  -> text-start -> text-delta×7 -> text-end          ← 第 2 轮：无工具，直接作答
  -> data-sources -> finish -> data-suggestions
STEPS: 2
DENIALS: [{"tool":"web_search","available":false,"reason":"budget_total",
           "budget_remaining":{"total":0,...},"step":1}]
ANSWER_LEN: 53
ANSWER: "正在为您搜索最近人工智能领域的重大新闻。\n\n当前无法获取公网信息，因此无法提供最近人工智能领域的重大新闻。"
```

第 1 轮的旁白「正在为您搜索最近人工智能领域的重大新闻。」被并入了最终 `answer`。
落库的 assistant 消息同样带这句（`GET /ai/sessions/:id/messages`）：

```
ASSISTANT: "正在为您搜索最近人工智能领域的重大新闻。\n\n当前无法获取公网信息，因此无法提供最近人工智能领域的重大新闻。"
```

三次运行均复现（`g4_before_web1/2/3.sse`），旁白措辞略有差异（句号/省略号），
但「旁白 + 正文」的拼装结构一致。

## 2. 修复

### 判据（复用既有，不另造）
纯拒绝轮的原判据是循环末尾置 `denyToolsNextRound` 的那段：

```ts
const callCount = aiWithTools.tool_calls?.length ?? 0;
if (callCount > 0 && deniedCount === callCount) { denyToolsNextRound = true; }
```

抽出 `pureRejection` 布尔量，**同一处计算**同时驱动 `denyToolsNextRound` 与 answer 累积，
不存在第二套定义。

### 改动点

**新增 `src/ai/answer-assembly.ts`**（纯函数，可单测）：

```ts
export function shouldAccumulateTurnText(callCount: number, deniedCount: number): boolean {
  // 全部被拒 = 纯拒绝轮：本步文本只是「打算做什么」，不进 answer。
  return !(callCount > 0 && deniedCount === callCount);
}
```

**`src/ai/ai-agent.service.ts`**：

1. 删除流结束处的无条件 `answer += content`（原第 647 行），改为只在**无工具调用**的
   最终回答轮累积（`if (toolCalls.size === 0) { answer += content; ... break; }`）。
2. 循环末尾用同一个 `pureRejection` 判据决定是否累积：

```ts
const callCount = aiWithTools.tool_calls?.length ?? 0;
const pureRejection = callCount > 0 && deniedCount === callCount;
if (pureRejection) { denyToolsNextRound = true; }
if (shouldAccumulateTurnText(callCount, deniedCount)) { answer += content; }
```

### 为什么这样改
- `answer` 的累积必须在**知道本步工具是否被拒之后**发生，所以从「流结束处」挪到「本步末尾」。
- `text-delta` 事件照常发出（前端已渲染，事后撤销会闪烁，且它是流式协议的一部分）；
  只改 `answer`（落库 / 用户最终看到的答案）。
- 最终回答轮（无 tool_call）走 `break` 前显式累积，语义不变。
- 部分被拒 / 全部成功 / 全部成功但无文本的轮次：`shouldAccumulateTurnText` 返回 true，照常累积 ——
  模型确实拿到了资料，文本是真回答的一部分，不能一刀切丢。

## 3. 修复后验证

同一输入（预算仍为 0），3 次运行：

| 运行 | 事件流第 1 轮 | 落库 assistant 消息 |
|---|---|---|
| after_web1 | text-delta×6 → denial → 第 2 轮正文 | `"当前无法获取公网信息，因此无法提供最近人工智能领域的重大新闻。"` |
| after_web2 | 同上 | `"当前无法获取公网信息，因此无法提供最近人工智能领域的重大新闻。"` |
| after_web3 | 同上 | `"当前无法联网获取最新人工智能领域新闻，工具不可用。"` |

- 旁白「正在为您搜索…」**不再出现在落库答案**中。
- 答案主体完整、非空（53/54/48 字，均为完整句子）。
- SSE 的 `text-delta` 仍照常下发第 1 轮旁白（符合「不撤回流事件」的要求）；
  因此**验证口径以落库消息为准**，不能只看 SSE 拼接。

### 正常轮回归（预算恢复 4）
输入同上，`g4_normal_web.sse`：

```
STEPS: 2   DENIALS: []   SOURCES: 4 条（web）
ANSWER_LEN: 631
ANSWER: "正在为您搜索最近人工智能领域的重大新闻……\n\n以下是2024年人工智能领域的几项重大新闻与进展：..."
```

有成功工具调用的轮次旁白 + 正文均保留，正文完整 —— 未受影响。

## 4. 单测

新增 `src/ai/answer-assembly.spec.ts`，覆盖四种情况：

- 纯拒绝轮（1/1、3/3）→ 不进 answer
- 最终回答轮（0/0）→ 进 answer
- 部分被拒（3/2、2/1）→ 进 answer（不能一刀切）
- 全部成功（2/0）→ 进 answer

```
Test Suites: 1 passed, 1 total
Tests:       4 passed, 4 total
```

全量 jest：

```
Test Suites: 30 passed, 30 total
Tests:       275 passed, 275 total
```

`npx nest build` 通过（exit 0）。

## 5. 配置恢复

| 配置 | 临时值 | 恢复后 | 确认方式 |
|---|---|---|---|
| `.env` `TOOL_BUDGET_TOTAL` | `0`（TEMP-VERIFY 注释 + 行） | **整行删除**（原文件本就没有该键，代码回落到默认 4） | `grep -n "TEMP-VERIFY\|TOOL_BUDGET_TOTAL" .env` → 无输出 |

- 另一 agent 先前留下的 `ENABLE_USAGE_CAPTURE=true` 是 G3 4.4.1 的临时开关，不属于本任务，未动。
- 恢复后重启后端（`node --env-file=.env dist/main.js`），`POST /auth/login` 返回 201，
  正常轮回归通过（`DENIALS: []`，说明预算回到 4）。

## 6. 后端在线状态

- 进程：`node --env-file=.env dist/main.js`，监听 3000
- 登录冒烟：`201`
- 运行的是含本次修复的 `dist/`（`grep shouldAccumulateTurnText dist/ai/ai-agent.service.js` 命中）

## 7. 未做

- 未 `git add` / `git commit`。
- 未改前端、未动评测脚本、未动其他 agent 的改动。
