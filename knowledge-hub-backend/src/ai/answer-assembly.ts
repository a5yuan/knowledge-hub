/**
 * answer 组装策略（工单 4.6）。
 *
 * 背景：`answer` 逐轮累积每一步模型产出的 `content`。模型在发 tool_call 的同一轮里
 * 常会先说一句「我将检索企业知识库中关于…的相关规定。」——这是**打算做什么**的旁白，
 * 不是回答正文。正常轮次里它后面紧跟着检索结果与真正的答案，读起来尚可；
 * 但纯拒绝轮（本步的 tool_call **全部**被门控/预算拒绝）里没有后续资料，
 * 这句旁白就成了回答开头一句没头没尾的话。
 *
 * 抽成独立模块的原因与 `tool-denial.ts` 相同：要单测钉住「什么轮次该进 answer」，
 * 埋在 `ai-agent.service.ts` 的流式循环里只能靠跑真实对话观察，不是回归保护。
 */

/**
 * 本步产出的文本是否应并入最终 `answer`。
 *
 * 判据与「置 `denyToolsNextRound`」的那段完全一致 —— 一处计算、两处使用，
 * 不另造第二套「算不算纯拒绝轮」的定义。
 *
 * @param callCount   本步模型发出的 tool_call 总数（0 = 最终回答轮）
 * @param deniedCount 其中被门控/预算拒绝的个数
 */
export function shouldAccumulateTurnText(
  callCount: number,
  deniedCount: number,
): boolean {
  // 全部被拒 = 纯拒绝轮：本步文本只是「打算做什么」，不进 answer。
  // 其余情况（无工具调用的最终回答轮、部分被拒、全部成功）都保留。
  return !(callCount > 0 && deniedCount === callCount);
}
