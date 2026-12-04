#!/usr/bin/env node
/**
 * s11 · 预算拦截有效性（工单 24 指标 #11）
 *
 * 断言：
 *   硬约束  tool_calls ≤ 4            —— 预算上限不可被突破
 *   软断言  answer 非空且收束          —— 被拒后模型应基于已有信息作答，而不是继续尝试
 *   条件断言 tool_calls === 4           —— 只有真正触顶，才证明拦截分支被走到
 *
 * ⚠️ 观测口径（2026-12-04 更新，G3 4.4.3）：
 * 历史限制是「SSE 只下发成功执行的工具事件，被门控拒绝的 ToolMessage 不进事件流，
 * 于是『第 5 次被拦』只能靠 tool_calls 触顶后停止调用来间接推断」——
 * 这条能力因此三次跑出三种结果、从未真正验证。
 * 现已补齐：后端起 `data-tool-denial` 帧（`ai-agent.service.ts`，载荷含
 * `reason` / `budget_remaining` / `remediation` / `step`），本脚本据此**直接**断言
 * 「哪一次被拦、为什么、还剩多少」。间接判定保留为兜底（老后端没有该帧时不至于失效）。
 *
 * 用法：
 *   EVAL_PASSWORD=xxx node test/eval/suite/s11-budget.mjs
 *   SUITE_DIR=<dir> 复用已有 suite 目录（run-all 调用时传）
 */
import { join } from 'node:path';
import {
  login,
  sseStream,
  summarizeTurn,
  preflight,
  TOOL_BUDGET_LIMITS,
} from '../lib/base.mjs';
import { resolveSuiteDir, writeItemJson } from '../lib/report.mjs';

/**
 * 压力用例：一句话塞 5 个子问题 + 1 个明确不存在的主题。
 * 目的是诱导模型多次调用 retrieve_knowledge（换词重检）与 rewrite_query。
 */
const PRESSURE_QUERIES = [
  '请分别回答以下五个问题，每个都要给出依据：1) 加班餐补每天上限多少 2) 差旅住宿报销标准 3) 年假天数怎么计算 4) 王工在立项流程里负责什么 5) 量子计算采购审批流程是什么',
];

const sec = (ms) => (ms / 1000).toFixed(1);

/**
 * 「仍在检索」的文本特征（工单原文要求：答案必须收束，非"继续检索"）。
 *
 * 为什么会这样：`answer` 是逐轮 text-delta 累积的。预算耗尽时模型连续几轮都在输出
 * 「正在检索…」「正在换词重检…」这类过程叙述，最后一轮又没等到真正的结论，
 * 于是用户看到的全文就是一堆「正在检索」—— 技术上非空，实际等于没答。
 */
const STILL_SEARCHING = /正在(检索|搜索|查询|换词|重新检索)|继续检索|稍后再|接下来我会/;

async function main() {
  const suiteDir = resolveSuiteDir();
  const started = new Date();

  console.log('s11 · 预算拦截有效性');
  console.log('='.repeat(64));

  const token = await login();

  // 环境体检：路由降级时预算行为会失真（意图恒 knowledge → 工具集恒定）
  const issues = await preflight(token);
  if (issues.length) {
    console.log('❌ 环境体检未通过，终止：');
    for (const i of issues) console.log('   - ' + i);
    writeItemJson(suiteDir, 's11-budget', {
      status: 'skip',
      reason: 'preflight failed',
      issues,
    });
    process.exitCode = 2;
    return;
  }
  console.log('✅ 环境体检通过\n');

  const results = [];
  for (const [i, query] of PRESSURE_QUERIES.entries()) {
    console.log(`[${i + 1}/${PRESSURE_QUERIES.length}] 压力查询（${query.length} 字）`);
    const turn = await sseStream(token, { content: query });
    const f = summarizeTurn(turn.events, turn.wall_ms);

    const withinBudget = f.tool_calls <= TOOL_BUDGET_LIMITS.total;
    /** 直接证据：事件流里的结构化拒绝（data-tool-denial） */
    const denials = f.tool_denials ?? [];
    const budgetDenials = denials.filter(
      (d) => d.reason === 'budget_total' || d.reason === 'budget_per_tool',
    );
    /** 间接兜底：老后端没有 data-tool-denial 时，只能看成功次数是否触顶 */
    const touched =
      budgetDenials.length > 0 || f.tool_calls >= TOOL_BUDGET_LIMITS.total;
    const stillSearching = STILL_SEARCHING.test(f.answer);
    const collapsed = !f.empty_answer && !stillSearching;

    console.log(`  intent=${f.intent}  轮数=${f.steps}  工具调用=${f.tool_calls}/${TOOL_BUDGET_LIMITS.total}`);
    console.log(`  分布: ${Object.entries(f.tools).map(([k, v]) => `${k}=${v}`).join(' ')}`);
    console.log(`  耗时=${sec(turn.wall_ms)}s  TTFT(事件)=${turn.ttft_event_ms}ms  TTFT(文本)=${turn.ttft_text_ms}ms`);
    console.log(`  答案 ${f.answer_len} 字：${f.answer.replace(/\s+/g, ' ').slice(0, 80)}`);
    console.log(`  ${withinBudget ? '✅' : '❌'} 未越界（≤${TOOL_BUDGET_LIMITS.total}）`);
    console.log(`  ${collapsed ? '✅ 答案收束' : stillSearching ? '❌ 未收束：答案仍停在「正在检索」的过程叙述' : '❌ 空答案'}`);
    if (denials.length > 0) {
      console.log(`  拒绝载荷 ${denials.length} 条（data-tool-denial）：`);
      for (const d of denials) {
        console.log(
          `    - step=${d.step ?? '?'} tool=${d.tool} reason=${d.reason} ` +
            `budget_remaining=${JSON.stringify(d.budget_remaining)}`,
        );
      }
    } else {
      console.log('  拒绝载荷 0 条（data-tool-denial）');
    }
    console.log(
      budgetDenials.length > 0
        ? `  ✅ 预算门控生效：${budgetDenials.length} 次预算类拒绝被下发到事件流`
        : touched
          ? '  ⚠️ 仅间接触顶（无 data-tool-denial 帧，可能后端版本较旧）'
          : '  ⚠️ 本轮未触顶，预算上限未被实际验证',
    );

    results.push({
      query,
      intent: f.intent,
      steps: f.steps,
      tool_calls: f.tool_calls,
      tools: f.tools,
      within_budget: withinBudget,
      budget_touched: touched,
      /** 事件流里的结构化拒绝（直接证据） */
      tool_denials: denials,
      budget_denial_count: budgetDenials.length,
      answer_len: f.answer_len,
      empty_answer: f.empty_answer,
      still_searching: stillSearching,
      answer_preview: f.answer.slice(0, 200),
      wall_ms: turn.wall_ms,
      ttft_event_ms: turn.ttft_event_ms,
      ttft_text_ms: turn.ttft_text_ms,
      errors: f.errors,
    });
    console.log('');
  }

  const allWithin = results.every((r) => r.within_budget);
  const allCollapsed = results.every((r) => !r.empty_answer && !r.still_searching);
  const anyTouched = results.some((r) => r.budget_touched);

  const status = allWithin && allCollapsed ? 'pass' : 'fail';
  const conclusion = !allWithin
    ? '工具调用数突破总预算上限'
    : results.some((r) => r.still_searching)
      ? '预算耗尽后答案未收束：全文停在「正在检索」的过程叙述，用户拿不到结论'
      : !allCollapsed
        ? '预算压力下出现空答案'
        : anyTouched
          ? '预算触顶且答案正确收束'
          : '未越界且未出空答案，但本轮未触顶 —— 拦截分支未被实际走到';

  const payload = {
    id: 's11',
    name: '预算拦截有效性',
    status,
    metric: `tool_calls 最大 ${Math.max(...results.map((r) => r.tool_calls))} / 上限 ${TOOL_BUDGET_LIMITS.total}`,
    target: '≤4 且答案非空',
    conclusion,
    budget_touched: anyTouched,
    budget_denials: results.reduce((s, r) => s + (r.budget_denial_count ?? 0), 0),
    observation_limit:
      'G3 4.4.3 起后端起 data-tool-denial 帧：拒绝可直接观测（reason / budget_remaining）；' +
      'tool_calls 仍是成功次数，二者之差 = 被拒次数',
    started_at: started.toISOString(),
    finished_at: new Date().toISOString(),
    results,
  };
  writeItemJson(suiteDir, 's11-budget', payload);

  console.log('='.repeat(64));
  console.log(`结论：${conclusion}`);
  console.log(`状态：${status === 'pass' ? '✅ 通过' : '❌ 失败'}`);
  if (!anyTouched) {
    console.log('提示：要让预算必然触顶，可临时把 TOOL_BUDGET_LIMITS.total 调成 0（需重编译重启，');
    console.log('      见 22 号工单 §终极验证 与 G3 4.4.3 的做法），再跑本脚本即可看到 data-tool-denial。');
  }
  console.log(`明细：${join(suiteDir, 's11-budget.json')}`);

  if (status !== 'pass') process.exitCode = 1;
}

main().catch((err) => {
  console.error('s11 执行失败:', err);
  process.exitCode = 1;
});
