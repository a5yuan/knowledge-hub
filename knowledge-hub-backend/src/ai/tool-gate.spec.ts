import { createToolGate } from './tool-gate';
import { TOOL_BUDGET_LIMITS } from './tool-denial';

/**
 * 工具门控与预算（工程债 5.2）。
 *
 * 这些断言此前只能靠跑真实对话观察（`budget` / `allowed` 是 `streamChatInner` 的闭包局部变量）。
 * 抽成模块后，「什么时候该拒」第一次可以被直接断言。
 *
 * ⚠️ 判定顺序是语义的一部分：意图 → 总预算 → 单工具预算。
 * 顺序错了，`buildToolDenial` 给出的 reason 就会与模型实际遇到的情况不符
 * （例如把「本轮不该用」报成「预算用完了」）。
 */
describe('createToolGate', () => {
  const KB_TOOLS = ['retrieve_knowledge', 'retrieve_graph', 'rewrite_query'];

  it('意图外的工具一律拒绝（不改计数）', () => {
    const gate = createToolGate(new Set(KB_TOOLS));
    expect(gate.allowed('web_search')).toBe(false);
    expect(gate.budget.total).toBe(0);
  });

  it('意图内工具放行，consume 后单项与总数同步累加', () => {
    const gate = createToolGate(new Set(KB_TOOLS));
    expect(gate.allowed('rewrite_query')).toBe(true);
    gate.consume('rewrite_query');
    expect(gate.budget).toEqual({ total: 1, rewrite: 1, web: 0, graph: 0 });
  });

  it('单工具预算用尽后拒绝（rewrite / web / graph 各 1 次）', () => {
    const gate = createToolGate(
      new Set([...KB_TOOLS, 'web_search']),
    );
    gate.consume('rewrite_query');
    expect(gate.allowed('rewrite_query')).toBe(false);

    gate.consume('web_search');
    expect(gate.allowed('web_search')).toBe(false);

    gate.consume('retrieve_graph');
    expect(gate.allowed('retrieve_graph')).toBe(false);
    // retrieve_knowledge 没有单项上限，只受总预算约束
    expect(gate.allowed('retrieve_knowledge')).toBe(true);
  });

  it('总预算用尽后拒绝任何工具', () => {
    const gate = createToolGate(new Set([...KB_TOOLS, 'web_search']));
    // 填满总预算（上限来自 TOOL_BUDGET_LIMITS，默认 4）
    gate.consume('retrieve_knowledge');
    gate.consume('retrieve_graph');
    gate.consume('rewrite_query');
    gate.consume('web_search');
    expect(gate.budget.total).toBe(TOOL_BUDGET_LIMITS.total);
    expect(gate.allowed('retrieve_knowledge')).toBe(false);
  });

  it('intentToolNames 与 budget 是同一份引用（拒绝载荷不能读到快照）', () => {
    const names = new Set(KB_TOOLS);
    const gate = createToolGate(names);
    expect(gate.intentToolNames).toBe(names);
    // 外部直接改计数（代调检索会这么干）后，allowed 立刻反映新值
    gate.budget.total = TOOL_BUDGET_LIMITS.total;
    expect(gate.allowed('retrieve_knowledge')).toBe(false);
  });
});
