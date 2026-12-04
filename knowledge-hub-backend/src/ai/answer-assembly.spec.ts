import { shouldAccumulateTurnText } from './answer-assembly';

/**
 * 工单 4.6：纯拒绝轮的叙述文本不得并入 `answer`。
 *
 * 为什么必须单测：这个判据决定「用户最终看到的答案开头挂不挂一句『我将检索…』」，
 * 而它在流式循环里只表现为一个布尔条件。判据与置 `denyToolsNextRound` 同源，
 * 若哪天有人改了拒绝计数口径却不同步这里，正常轮次的真回答会被静默吞掉（比旁白更糟）。
 */
describe('shouldAccumulateTurnText', () => {
  it('纯拒绝轮（全部 tool_call 被拒）→ 文本不进 answer', () => {
    // 模型发了 1 个 web_search，被 budget_total 拒掉；同轮的「正在为您搜索…」是旁白
    expect(shouldAccumulateTurnText(1, 1)).toBe(false);
    // 一批 3 个调用全被拒
    expect(shouldAccumulateTurnText(3, 3)).toBe(false);
  });

  it('最终回答轮（无工具调用）→ 文本进 answer', () => {
    expect(shouldAccumulateTurnText(0, 0)).toBe(true);
  });

  it('部分被拒（有工具成功执行）→ 文本进 answer，不能一刀切丢掉', () => {
    // 3 个调用里 2 个被拒、1 个成功：这一轮模型确实拿到了资料，文本是真回答的一部分
    expect(shouldAccumulateTurnText(3, 2)).toBe(true);
    expect(shouldAccumulateTurnText(2, 1)).toBe(true);
  });

  it('全部成功 → 文本进 answer', () => {
    expect(shouldAccumulateTurnText(2, 0)).toBe(true);
  });
});
