/* eslint-disable @typescript-eslint/require-await -- 测试桩故意用 async 返回已 resolve 的值，无需 await */
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { AgentLoop, type AgentLoopDeps } from './agent-loop';
import { createToolGate } from './tool-gate';
import type { Surface } from './ui/surface';
import type { SourceDraft } from './tools/types';
import type { AiStreamEvent } from './stream-events';

/**
 * AgentLoop 单测（工程债 5.2）。
 *
 * `ai-agent.characterization.spec.ts` 从 `streamChatInner` 外部钉住端到端行为；
 * 本文件直接驱动循环本身，把「单步流式 / 门控 / 回填 / 是否 break」这几条分支
 * 从 HTTP 与 Nest 容器里剥出来断言 —— 这是拆分最核心的一块，值得单独一层测试。
 */

interface Chunk {
  content?: string;
  tool_call_chunks?: Array<{ index: number; id?: string; name?: string; args?: string }>;
  usage_metadata?: { input_tokens?: number; output_tokens?: number };
  reasoning_content?: string;
}

interface Step {
  text?: string;
  reasoning?: string;
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }>;
  usage?: { input_tokens?: number; output_tokens?: number };
}

function toChunks(step: Step): Chunk[] {
  const out: Chunk[] = [];
  if (step.reasoning) out.push({ content: '', reasoning_content: step.reasoning });
  if (step.text) out.push({ content: step.text });
  (step.toolCalls ?? []).forEach((tc, i) =>
    out.push({
      content: '',
      tool_call_chunks: [
        { index: i, id: `call_${i}`, name: tc.name, args: JSON.stringify(tc.args) },
      ],
    }),
  );
  if (step.usage) out.push({ content: '', usage_metadata: step.usage });
  return out;
}

function fakeModel(steps: Step[]) {
  let cursor = 0;
  const streamOnce = () => {
    const step = steps[Math.min(cursor, steps.length - 1)];
    cursor += 1;
    const chunks = toChunks(step);
    return {
      // eslint-disable-next-line @typescript-eslint/require-await -- 对齐 LangChain 异步生成器形状
      async *[Symbol.asyncIterator]() {
        for (const c of chunks) yield c;
      },
    };
  };
  return {
    bindTools: () => ({ stream: streamOnce }),
    stream: streamOnce,
  };
}

interface HarnessOptions {
  steps: Step[];
  intentTools: string[];
  /** 各工具返回的 content（默认 `<name> 结果`） */
  toolContent?: Record<string, string>;
  /** 某个工具抛错 */
  toolThrows?: string;
  usageEnabled?: boolean;
  initialSurface?: Surface | null;
  /** 第 n 次检查 isAborted 时返回 true（模拟中途断连） */
  abortAfter?: number;
}

function makeLoop(opts: HarnessOptions) {
  const events: Array<{ type: AiStreamEvent; data: Record<string, unknown> }> = [];
  const messages: Array<unknown> = [];
  const sources: SourceDraft[] = [];
  const usage: Array<{ stage: string }> = [];
  const invocations: Record<string, number> = {};
  const surfaces: Surface[] = [];
  let abortChecks = 0;

  const tool = (name: string) => ({
    invoke: async () => {
      invocations[name] = (invocations[name] ?? 0) + 1;
      if (opts.toolThrows === name) throw new Error('工具炸了');
      return {
        summary: name,
        content: opts.toolContent?.[name] ?? `${name} 结果`,
      };
    },
  });

  const deps: AgentLoopDeps = {
    emit: (type, data) => events.push({ type, data }),
    emitSurface: (s) => {
      surfaces.push(s);
      return s;
    },
    baseModel: fakeModel(opts.steps) as never,
    chatModelName: 'qwen-plus',
    messages: messages as never,
    tools: {
      all: [
        tool('retrieve_knowledge'),
        tool('rewrite_query'),
        tool('web_search'),
        tool('retrieve_graph'),
      ] as never,
      retrieve: tool('retrieve_knowledge') as never,
      rewrite: tool('rewrite_query') as never,
      web: tool('web_search') as never,
      graph: tool('retrieve_graph') as never,
    },
    gate: createToolGate(new Set(opts.intentTools)),
    sources,
    callbacks: [],
    logger: { warn: () => {} },
    tracing: {
      usageEnabled: opts.usageEnabled ?? false,
      recordUsage: (stage) => usage.push({ stage }),
    },
    isAborted: () => {
      abortChecks += 1;
      return opts.abortAfter !== undefined && abortChecks > opts.abortAfter;
    },
    initialSurface: opts.initialSurface ?? null,
  };

  return { deps, events, messages, sources, usage, invocations, surfaces };
}

const types = (events: Array<{ type: string }>) => events.map((e) => e.type);

describe('AgentLoop', () => {
  it('最终回答轮（无 tool_call）：文本进 answer 并 break，只跑 1 步', async () => {
    const h = makeLoop({ steps: [{ text: '直接回答。' }], intentTools: [] });
    const out = await new AgentLoop(h.deps).run();

    expect(out.answer).toBe('直接回答。');
    expect(types(h.events).filter((t) => t === 'start-step')).toHaveLength(1);
    // 事件顺序：start-step → text-start → text-delta → text-end
    expect(types(h.events)).toEqual([
      'start-step',
      'text-start',
      'text-delta',
      'text-end',
    ]);
    // 回填 AIMessage 到消息数组（供下一轮上下文）
    expect(h.messages.at(-1)).toBeInstanceOf(AIMessage);
  });

  it('reasoning 流：reasoning-start/delta/end 包住 text 事件', async () => {
    const h = makeLoop({
      steps: [{ reasoning: '我在想…', text: '答案。' }],
      intentTools: [],
    });
    await new AgentLoop(h.deps).run();

    expect(types(h.events)).toEqual([
      'start-step',
      'reasoning-start',
      'reasoning-delta',
      'text-start',
      'text-delta',
      'reasoning-end',
      'text-end',
    ]);
  });

  it('usage：每步单独记一条（多步不会被合并）', async () => {
    const h = makeLoop({
      steps: [
        { toolCalls: [{ name: 'retrieve_knowledge', args: { query: 'a' } }], usage: { input_tokens: 10, output_tokens: 2 } },
        { text: '答案。', usage: { input_tokens: 20, output_tokens: 5 } },
      ],
      intentTools: ['retrieve_knowledge'],
      usageEnabled: true,
    });
    await new AgentLoop(h.deps).run();

    expect(h.usage).toHaveLength(2);
    expect(h.usage.every((u) => u.stage === 'answer')).toBe(true);
  });

  it('usage 关闭时不记录（链路与改动前逐字节一致）', async () => {
    const h = makeLoop({
      steps: [{ text: '答案。', usage: { input_tokens: 10, output_tokens: 2 } }],
      intentTools: [],
      usageEnabled: false,
    });
    await new AgentLoop(h.deps).run();
    expect(h.usage).toHaveLength(0);
  });

  it('工具成功：下发 data-status 与结果事件，并回填 ToolMessage', async () => {
    const h = makeLoop({
      steps: [
        { toolCalls: [{ name: 'retrieve_knowledge', args: { query: '加班' } }] },
        { text: '答案 [1]。' },
      ],
      intentTools: ['retrieve_knowledge'],
    });
    // 真实工具会在执行时往引用池登记来源（编号由此产生）。桩工具必须照做，
    // 否则 [1] 会被引用过滤器当成越界丢掉 —— 那是正确行为，不是本用例要测的东西。
    (h.deps.tools.retrieve as unknown as { invoke: unknown }).invoke = async () => {
      h.invocations['retrieve_knowledge'] =
        (h.invocations['retrieve_knowledge'] ?? 0) + 1;
      h.sources.push({
        kind: 'knowledge',
        title: '加班餐补制度',
        ref: 'doc-1',
        heading: null,
      });
      return {
        summary: 'ok',
        content: 'retrieve_knowledge 结果',
        items: [
          { documentId: 'doc-1', documentTitle: '加班餐补制度', excerpt: '摘要' },
        ],
      };
    };
    const out = await new AgentLoop(h.deps).run();

    expect(h.invocations['retrieve_knowledge']).toBe(1);
    expect(types(h.events)).toContain('data-status');
    expect(types(h.events)).toContain('data-retrieve');
    expect(out.answer).toBe('答案 [1]。');
    // 消息序列：AIMessage(tool_calls) → ToolMessage → AIMessage(最终回答)
    const toolMsgs = h.messages.filter((m) => m instanceof ToolMessage);
    expect(toolMsgs).toHaveLength(1);
    expect((toolMsgs[0] as ToolMessage).content).toBe('retrieve_knowledge 结果');
  });

  it('工具抛错：降级为失败 ToolMessage + 空结果事件，流不中断', async () => {
    const h = makeLoop({
      steps: [
        { toolCalls: [{ name: 'web_search', args: { query: 'x' } }] },
        { text: '改用已有信息作答。' },
      ],
      intentTools: ['web_search'],
      toolThrows: 'web_search',
    });
    const out = await new AgentLoop(h.deps).run();

    const webEvents = h.events.filter((e) => e.type === 'data-web-search');
    expect(webEvents).toHaveLength(1);
    expect(webEvents[0].data.results).toEqual([]);
    expect(out.answer).toBe('改用已有信息作答。');
  });

  it('retrieve_graph 降级（degraded）时不下发 data-graph', async () => {
    const events: string[] = [];
    const h = makeLoop({
      steps: [
        { toolCalls: [{ name: 'retrieve_graph', args: { query: 'x' } }] },
        { text: '答案。' },
      ],
      intentTools: ['retrieve_graph'],
    });
    // 覆盖 graph 工具返回 degraded
    (h.deps.tools.graph as unknown as { invoke: unknown }).invoke = async () => ({
      summary: '降级',
      content: '图谱不可用',
      degraded: true,
    });
    await new AgentLoop(h.deps).run();
    events.push(...types(h.events));
    expect(events).not.toContain('data-graph');
  });

  it('纯拒绝轮：旁白不进 answer，下一轮不绑工具', async () => {
    const h = makeLoop({
      steps: [
        { text: '我先查一下。', toolCalls: [{ name: 'web_search', args: { query: 'x' } }] },
        { text: '真回答。' },
      ],
      // 意图只允许知识库 → web_search 被 intent_gate
      intentTools: ['retrieve_knowledge'],
    });
    const out = await new AgentLoop(h.deps).run();

    expect(out.answer).toBe('真回答。');
    expect(types(h.events)).toContain('data-tool-denial');
    expect(h.invocations['web_search']).toBeUndefined();
    // 第 2 步确实执行了（否则拿不到真回答）
    expect(types(h.events).filter((t) => t === 'start-step')).toHaveLength(2);
  });

  it('部分被拒：本步文本仍进 answer（模型确实拿到了资料）', async () => {
    const h = makeLoop({
      steps: [
        {
          text: '我查一下。',
          toolCalls: [
            { name: 'retrieve_knowledge', args: { query: 'a' } },
            { name: 'web_search', args: { query: 'b' } },
          ],
        },
        { text: '最终答案。' },
      ],
      intentTools: ['retrieve_knowledge'],
    });
    const out = await new AgentLoop(h.deps).run();

    // 1 个成功 + 1 个被拒 → 不是纯拒绝轮，旁白保留
    expect(out.answer).toBe('我查一下。最终答案。');
    expect(h.invocations['retrieve_knowledge']).toBe(1);
  });

  it('MAX_ITERATIONS 硬上限：模型一直发工具调用也会在 5 步后停', async () => {
    // 每步都发一个 retrieve_knowledge（无单项上限，但总预算 4 会先耗尽 → 纯拒绝 → 空工具轮）
    const steps: Step[] = Array.from({ length: 8 }, (_, i) => ({
      toolCalls: [{ name: 'retrieve_knowledge', args: { query: `q${i}` } }],
    }));
    const h = makeLoop({ steps, intentTools: ['retrieve_knowledge'] });
    await new AgentLoop(h.deps).run();

    const stepsRun = types(h.events).filter((t) => t === 'start-step').length;
    expect(stepsRun).toBeLessThanOrEqual(5);
  });

  it('中途断连：不再执行后续步骤', async () => {
    const h = makeLoop({
      steps: [
        { toolCalls: [{ name: 'retrieve_knowledge', args: { query: 'a' } }] },
        { text: '不该跑到这里。' },
      ],
      intentTools: ['retrieve_knowledge'],
      abortAfter: 2, // 第 2 步循环条件检查时判为已断连
    });
    const out = await new AgentLoop(h.deps).run();

    expect(out.answer).toBe('');
    expect(types(h.events).filter((t) => t === 'start-step')).toHaveLength(1);
  });

  it('surface：工具结果覆盖 initialSurface，且随结果返回', async () => {
    const initial: Surface = {
      surfaceId: 'init',
      root: 'root',
      nodes: { root: { type: 'stack', props: {} } },
    };
    const h = makeLoop({
      steps: [
        { toolCalls: [{ name: 'retrieve_knowledge', args: { query: 'a' } }] },
        { text: '答案。' },
      ],
      intentTools: ['retrieve_knowledge'],
      initialSurface: initial,
    });
    // retrieve 工具返回带 items，buildKnowledgeSurface 才能产出蓝图
    (h.deps.tools.retrieve as unknown as { invoke: unknown }).invoke = async () => ({
      summary: 'ok',
      content: 'ok',
      items: [{ documentId: 'd1', documentTitle: '文档', excerpt: '摘要' }],
    });
    const out = await new AgentLoop(h.deps).run();

    expect(h.surfaces).toHaveLength(1);
    expect(out.surfaceToPersist?.surfaceId).not.toBe('init');
  });

  it('引用过滤：越界编号在下发前就被丢掉（answer 与事件流都不含它）', async () => {
    const h = makeLoop({
      steps: [{ text: '结论 [1]，补充 [3]。' }],
      intentTools: [],
    });
    // sources 为空 → 任何 [n] 都越界
    const out = await new AgentLoop(h.deps).run();

    expect(out.answer).toBe('结论 ，补充 。');
    expect(out.citeFilter.droppedCount).toBe(2);
  });
});
