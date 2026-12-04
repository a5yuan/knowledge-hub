/**
 * 工具门控与预算（工程债 5.2 从 `ai-agent.service.ts` 抽出）。
 *
 * 抽出的是循环里那对 `budget` + `allowed()`。它们此前是 `streamChatInner` 的闭包局部变量，
 * 于是「预算怎么算」这件事只能在跑真实对话时观察；现在它是一个可单测的小对象，
 * 与 `createSourceRegistry` / `buildToolDenial` 同一形状（`tool-denial.ts` 只负责
 * **拒绝载荷怎么拼**，本文件负责**什么时候该拒**）。
 *
 * ⚠️ 判定顺序与拒绝原因三态严格对应（`tool-denial.ts` 的 `ToolDenialReason`）：
 * 意图 → 总预算 → 单工具预算。改这里的顺序会让 `buildToolDenial` 给出的 reason 失真。
 */
import { TOOL_BUDGET_LIMITS, type BudgetUsage } from './tool-denial';

/**
 * 11/12 号工单：单轮工具调用预算（代码强制，不依赖 prompt 遵从）。
 * 数值来源统一在 tool-denial.ts 的 TOOL_BUDGET_LIMITS —— 拒绝载荷里的 budget_remaining
 * 与这里循环用的上限必须是同一份，否则「还剩几次」会和实际放行逻辑打架。
 */
const MAX_TOOL_CALLS = TOOL_BUDGET_LIMITS.total;
const MAX_REWRITE_CALLS = TOOL_BUDGET_LIMITS.rewrite;
const MAX_WEB_CALLS = TOOL_BUDGET_LIMITS.web;
const MAX_GRAPH_CALLS = TOOL_BUDGET_LIMITS.graph;

/**
 * 单轮工具门控。
 *
 * `budget` 暴露成只读引用而非快照：`buildToolDenial` 需要**当前**已消耗量来算
 * `budget_remaining`，复制一份会让拒绝载荷与实际计数漂移。
 */
export interface ToolGate {
  /** 本轮允许使用的工具名集合（意图门控，`toolsForIntent` 的产物） */
  readonly intentToolNames: Set<string>;
  /** 已消耗计数（与 `buildToolDenial` 同形） */
  readonly budget: BudgetUsage;
  /** 这次调用是否放行（不改计数） */
  allowed(name: string): boolean;
  /** 记一次放行的调用（按工具名累加对应单项） */
  consume(name: string): void;
}

/** 用本轮意图允许的工具集建门控；计数从 0 开始 */
export function createToolGate(intentToolNames: Set<string>): ToolGate {
  const budget: BudgetUsage = { total: 0, rewrite: 0, web: 0, graph: 0 };

  const allowed = (name: string): boolean => {
    if (!intentToolNames.has(name)) return false;
    if (budget.total >= MAX_TOOL_CALLS) return false;
    if (name === 'rewrite_query' && budget.rewrite >= MAX_REWRITE_CALLS)
      return false;
    if (name === 'web_search' && budget.web >= MAX_WEB_CALLS) return false;
    if (name === 'retrieve_graph' && budget.graph >= MAX_GRAPH_CALLS)
      return false;
    return true;
  };

  return {
    intentToolNames,
    budget,
    allowed,
    consume(name: string): void {
      budget.total += 1;
      if (name === 'rewrite_query') budget.rewrite += 1;
      if (name === 'web_search') budget.web += 1;
      if (name === 'retrieve_graph') budget.graph += 1;
    },
  };
}
