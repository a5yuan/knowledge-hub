/**
 * `AiAgentService.streamChatInner` 的特征测试（characterization test，工程债 5.2）。
 *
 * 为什么需要它：这条链路（意图路由 → 前置检索 → 工具循环 → 切题评估 → 引用过滤 → 落库）
 * 此前只有各**零件**的单测（tool-denial / answer-assembly / citation / 各工具），
 * 没有任何一条测试真正驱动 `streamChatInner` 本身。拆分 763 行方法时，
 * 零件单测全绿也证明不了「拼起来的顺序没变」。
 *
 * 本文件把三类最容易在重构中悄悄改变的行为钉死：
 * 1. **事件序列**：工具被拒时 `data-tool-denial` 是否真的下发（G3 4.4.3 的唯一直接证据）
 * 2. **answer 累积**：纯拒绝轮的旁白不进 answer（工单 4.6），落库内容与事件流文本不同
 * 3. **预算计数**：`budget` 的累加与拒绝原因（intent_gate / budget_total / budget_per_tool）
 *
 * 做法：注入全套桩依赖 + 假模型流，收集 `res.write` 的 SSE 帧做断言。
 * 不连数据库、不连模型、不起 HTTP。
 */
import type { Response } from 'express';
import type { ChatTrace } from '../observability/tracing.service';
import { AiAgentService, type AiChatStreamParams } from './ai-agent.service';

/* ─────────────────────────── 桩 ─────────────────────────── */

const NOOP_TRACE: ChatTrace = {
  callbacks: () => [],
  setSession: () => {},
  finish: () => {},
  traceId: () => 'trace-test',
};

interface Frame {
  type: string;
  data: Record<string, unknown>;
}

/** 假 Response：把 SSE 帧解析成 {type,data} 列表 */
function makeRes(): { res: Response; frames: Frame[] } {
  const frames: Frame[] = [];
  const res = {
    setHeader: () => {},
    flushHeaders: () => {},
    on: () => {},
    end: () => {},
    writableEnded: false,
    write: (chunk: string): boolean => {
      for (const line of chunk.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        const payload = line.slice(6).trim();
        if (!payload) continue;
        frames.push(JSON.parse(payload) as Frame);
      }
      return true;
    },
  };
  return { res: res as unknown as Response, frames };
}

/** 模型流的一个 chunk（只带本链路会读的字段） */
interface Chunk {
  content?: string;
  tool_call_chunks?: Array<{
    index: number;
    id?: string;
    name?: string;
    args?: string;
  }>;
  usage_metadata?: { input_tokens?: number; output_tokens?: number };
}

/** 一步模型输出：文本 + 若干工具调用 */
interface StepSpec {
  text?: string;
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }>;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/** 把 StepSpec 转成 chunk 序列 */
function chunksOf(step: StepSpec): Chunk[] {
  const out: Chunk[] = [];
  if (step.text) out.push({ content: step.text });
  (step.toolCalls ?? []).forEach((tc, i) => {
    out.push({
      content: '',
      tool_call_chunks: [
        { index: i, id: `call_${i}`, name: tc.name, args: JSON.stringify(tc.args) },
      ],
    });
  });
  if (step.usage) out.push({ content: '', usage_metadata: step.usage });
  return out;
}

/**
 * 假主模型：按 `steps` 依次吐流。
 * `bindTools` 与直接 `stream` 都返回同一套流（本链路只关心 chunk 内容）。
 */
function makeFakeModel(steps: StepSpec[]) {
  let cursor = 0;
  const streamOnce = () => {
    const step = steps[Math.min(cursor, steps.length - 1)];
    cursor += 1;
    const chunks = chunksOf(step);
    return {
      // eslint-disable-next-line @typescript-eslint/require-await -- 故意用异步生成器对齐 LangChain 的 IterableReadableStream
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
  /** 意图路由返回的 JSON（原样塞进 model.invoke 的 content） */
  planJson: string;
  /** 主模型的分步输出 */
  steps: StepSpec[];
  /** 知识库检索命中（空数组 = 0 命中） */
  kbItems?: Array<{ doc_id: string; doc_title: string; content: string }>;
  /** 工具返回值：按工具名给 content */
  toolContent?: Record<string, string>;
}

interface Harness {
  service: AiAgentService;
  res: Response;
  frames: Frame[];
  /** 落库的 assistant 消息 */
  persisted: Array<{ role: string; content: string; sources: unknown }>;
  /** 工具实际被执行的次数（按名字） */
  invocations: Record<string, number>;
}

function makeHarness(opts: HarnessOptions): Harness {
  const { res, frames } = makeRes();
  const persisted: Harness['persisted'] = [];
  const invocations: Record<string, number> = {};

  const config = {
    get: <T>(_key: string, def?: T): T | undefined => def,
  };

  const kbItems = opts.kbItems ?? [];
  const ragSearch = {
    search: async () => ({ items: kbItems }),
  };

  const kg = {
    getSubgraphByDocIds: async () => ({ entities: [], edges: [] }),
    searchGraph: async () => ({ entities: [], edges: [], docEdges: [] }),
  };

  const sessions = {
    ensureSession: async () => 'sess-1',
    appendMessage: async (
      _sid: string,
      _uid: string,
      role: string,
      content: string,
      sources?: unknown,
    ) => {
      persisted.push({ role, content, sources });
    },
  };

  const memoryCache = {
    loadWindow: async () => ({ messages: [], summary: '' }),
    writeBack: async () => [],
    summarizeOverflow: async () => {},
  };

  const mem0 = {
    available: false,
    search: async () => [],
    add: async () => {},
  };

  const tracing = {
    enabled: false,
    usageEnabled: false,
    current: () => [],
    recordUsage: () => {},
    usageSnapshot: () => [],
    runChat: async <T>(
      _o: unknown,
      fn: (t: ChatTrace) => Promise<T>,
    ): Promise<T> => fn(NOOP_TRACE),
  };

  const service = new AiAgentService(
    config as never,
    ragSearch as never,
    kg as never,
    sessions as never,
    memoryCache as never,
    mem0 as never,
    tracing as never,
  );

  /**
   * 模型桩打在主模型/轻量模型的装配处（`models` 是 service 的私有字段）。
   *
   * 工程债 5.2 之前 `buildModel` / `buildUtilityModel` 直接挂在 service 上；
   * 拆分后它们属于 `AgentModelFactory`。测试桩必须跟着实现走 ——
   * 打错位置不会报错，只会让 `planIntent` 静默降级（本文件首轮就是这么翻车的）。
   */
  const models = (service as unknown as { models: Record<string, unknown> })
    .models;

  // 主模型：按步骤吐流
  models.buildModel = () => makeFakeModel(opts.steps);

  // 轻量模型：意图路由（planIntent）与切题评估（gradeChunks）共用。
  // 用 system prompt 区分调用方：含「意图路由」→ 回 planJson；含「切题评估」→ 全 on_topic。
  models.buildUtilityModel = () => ({
    invoke: async (msgs: Array<{ content: unknown }>) => {
      const raw = msgs?.[0]?.content;
      const sys = typeof raw === 'string' ? raw : '';
      if (sys.includes('意图路由')) return { content: opts.planJson };
      return {
        content: JSON.stringify({
          grades: kbItems.map((_, i) => ({ index: i, grade: 'on_topic' })),
        }),
      };
    },
  });

  // 四个工具：不碰 RAG / Neo4j，直接回固定 content，并记录调用次数。
  // 通过覆写 makeXxxTool 绕开真实 tool() 装配 —— 本测试只关心循环如何消费返回值。
  const mkTool = (name: string) => ({
    invoke: async () => {
      invocations[name] = (invocations[name] ?? 0) + 1;
      return {
        summary: name,
        content: opts.toolContent?.[name] ?? `${name} 结果`,
      };
    },
  });
  (service as unknown as Record<string, unknown>).makeRetrieveTool = () =>
    mkTool('retrieve_knowledge');
  (service as unknown as Record<string, unknown>).makeRewriteTool = () =>
    mkTool('rewrite_query');
  (service as unknown as Record<string, unknown>).makeWebTool = () =>
    mkTool('web_search');
  (service as unknown as Record<string, unknown>).makeGraphTool = () =>
    mkTool('retrieve_graph');

  return { service, res, frames, persisted, invocations };
}

/** 跑一次完整对话，返回收集到的事件帧 */
async function run(
  h: Harness,
  params: AiChatStreamParams = { content: '测试问题' },
): Promise<Frame[]> {
  await h.service.streamChat(h.res, 'user-1', params);
  return h.frames;
}

const typesOf = (frames: Frame[]): string[] => frames.map((f) => f.type);

/** 拼接本轮所有 text-delta（前端看到的内容） */
function streamedText(frames: Frame[]): string {
  const byId = new Map<string, string>();
  for (const f of frames) {
    if (f.type !== 'text-delta') continue;
    const id = String(f.data.id);
    const delta = f.data.delta;
    byId.set(id, (byId.get(id) ?? '') + (typeof delta === 'string' ? delta : ''));
  }
  return [...byId.values()].join('');
}

/* ─────────────────────── 用例 ─────────────────────── */

describe('streamChatInner 特征测试（重构安全网）', () => {
  /**
   * 工具被拒 → `data-tool-denial` 必须下发，且带结构化 reason。
   *
   * 这条帧是「门控真的拦了」的唯一直接证据（G3 4.4.3）。此前只能从 Langfuse
   * 的 ToolMessage 里间接推断，导致「预算拦截」这条能力三次跑出三种结果。
   */
  it('意图门控拒绝：下发 data-tool-denial（reason=intent_gate）', async () => {
    const h = makeHarness({
      planJson: JSON.stringify({
        intent: 'web',
        rewritten_query: '测试问题',
        suggested_terms: [],
        needRetrieve: false,
        isChitchat: false,
      }),
      steps: [
        // 第 1 步：意图=web，却调 retrieve_knowledge → 被意图门控拒绝
        { text: '我先查一下知识库。', toolCalls: [{ name: 'retrieve_knowledge', args: { query: 'x' } }] },
        // 第 2 步：denyToolsNextRound=true → 不绑工具，直接作答
        { text: '根据公网信息，答案如下。' },
      ],
    });

    const frames = await run(h);
    const denials = frames.filter((f) => f.type === 'data-tool-denial');

    expect(denials).toHaveLength(1);
    expect(denials[0].data).toMatchObject({
      tool: 'retrieve_knowledge',
      available: false,
      reason: 'intent_gate',
      step: 1,
    });
    // 预算未被消耗（拒绝不计费）
    expect(denials[0].data.budget_remaining).toEqual({
      total: 4,
      rewrite: 1,
      web: 1,
      graph: 1,
    });
    // 被拒的工具一次都没真正执行
    expect(h.invocations['retrieve_knowledge']).toBeUndefined();
  });

  /**
   * 纯拒绝轮的旁白不进 answer（工单 4.6）。
   *
   * 关键区分：`text-delta` 已照常下发（前端已渲染，不回溯撤销），
   * 但**落库的答案**里不能有那句「我先查一下知识库」——
   * 否则用户刷新后看到回答开头挂一句没头没尾的话。
   */
  it('纯拒绝轮：旁白进事件流但不进 answer（落库内容）', async () => {
    const h = makeHarness({
      planJson: JSON.stringify({
        intent: 'web',
        rewritten_query: '测试问题',
        suggested_terms: [],
        needRetrieve: false,
        isChitchat: false,
      }),
      steps: [
        { text: '我先查一下知识库。', toolCalls: [{ name: 'retrieve_knowledge', args: { query: 'x' } }] },
        { text: '根据公网信息，答案如下。' },
      ],
    });

    const frames = await run(h);
    const assistant = h.persisted.find((p) => p.role === 'assistant');

    // 事件流里两段文本都在（旁白已发给前端）
    expect(streamedText(frames)).toBe('我先查一下知识库。根据公网信息，答案如下。');
    // 落库答案只有真回答
    expect(assistant?.content).toBe('根据公网信息，答案如下。');
  });

  /**
   * 全部工具被拒的轮次不能直接 break —— 否则 answer 为空，
   * 用户看到「（本次回答未生成内容）」（工单 22）。必须让下一轮不绑工具再答一次。
   */
  it('纯拒绝轮：不 break，下一轮无工具继续生成（避免空回答兜底）', async () => {
    const h = makeHarness({
      planJson: JSON.stringify({
        intent: 'chitchat',
        rewritten_query: '测试问题',
        suggested_terms: [],
        needRetrieve: false,
        isChitchat: true,
      }),
      steps: [
        { text: '我将检索。', toolCalls: [{ name: 'web_search', args: { query: 'x' } }] },
        { text: '你好，有什么可以帮你？' },
      ],
    });

    const frames = await run(h);
    const assistant = h.persisted.find((p) => p.role === 'assistant');

    // chitchat 意图下工具集为空 → 任何工具都是 intent_gate
    expect(frames.filter((f) => f.type === 'data-tool-denial')).toHaveLength(1);
    // 第 2 步确实跑到了（有 start-step step=2），且答案非空
    expect(frames.some((f) => f.type === 'start-step' && f.data.step === 2)).toBe(true);
    expect(assistant?.content).toBe('你好，有什么可以帮你？');
  });

  /**
   * 单工具预算：web_search 每轮 1 次。第二次调用 → budget_per_tool。
   * 这钉住 `budget.web` 的累加（少加一次就会放行第二次）。
   */
  it('单工具预算：web_search 第二次调用被拒（reason=budget_per_tool）', async () => {
    const h = makeHarness({
      planJson: JSON.stringify({
        intent: 'web',
        rewritten_query: '测试问题',
        suggested_terms: [],
        needRetrieve: false,
        isChitchat: false,
      }),
      steps: [
        { toolCalls: [{ name: 'web_search', args: { query: 'a' } }] },
        { toolCalls: [{ name: 'web_search', args: { query: 'b' } }] },
        { text: '综合两次结果作答。' },
      ],
    });

    const frames = await run(h);
    const denials = frames.filter((f) => f.type === 'data-tool-denial');

    expect(h.invocations['web_search']).toBe(1); // 只真正执行了 1 次
    expect(denials).toHaveLength(1);
    expect(denials[0].data).toMatchObject({
      tool: 'web_search',
      reason: 'budget_per_tool',
    });
    // 第 1 次调用后 budget.web 已用尽
    expect(denials[0].data.budget_remaining).toMatchObject({ web: 0, total: 3 });
  });

  /**
   * 总预算：4 次用尽后第 5 次调用 → budget_total。
   * 四种工具各调一次（4 次放行），第 5 步再调一次 retrieve_knowledge 应被总预算拒绝。
   */
  it('总预算：第 5 次工具调用被拒（reason=budget_total）', async () => {
    const h = makeHarness({
      planJson: JSON.stringify({
        intent: 'knowledge_then_web',
        rewritten_query: '测试问题',
        suggested_terms: [],
        needRetrieve: false,
        isChitchat: false,
      }),
      steps: [
        { toolCalls: [{ name: 'retrieve_knowledge', args: { query: 'a' } }] },
        { toolCalls: [{ name: 'retrieve_graph', args: { query: 'b' } }] },
        { toolCalls: [{ name: 'rewrite_query', args: { reason: 'r', terms: ['c'] } }] },
        { toolCalls: [{ name: 'web_search', args: { query: 'd' } }] },
        // 第 5 步：预算已用尽
        { toolCalls: [{ name: 'retrieve_knowledge', args: { query: 'e' } }] },
      ],
    });

    const frames = await run(h);
    const denials = frames.filter((f) => f.type === 'data-tool-denial');

    expect(denials).toHaveLength(1);
    expect(denials[0].data).toMatchObject({
      tool: 'retrieve_knowledge',
      reason: 'budget_total',
      step: 5,
    });
    expect(denials[0].data.budget_remaining).toMatchObject({ total: 0 });
    // 前 4 次都真的执行了
    expect(h.invocations['retrieve_knowledge']).toBe(1);
    expect(h.invocations['retrieve_graph']).toBe(1);
    expect(h.invocations['rewrite_query']).toBe(1);
    expect(h.invocations['web_search']).toBe(1);
  });

  /**
   * 无工具调用 = 最终回答轮：文本进 answer 并 break。
   * 这是最常走的路径（闲聊 / 前置检索已够用），必须与重构前一致。
   */
  it('最终回答轮：文本进 answer，且不再有后续 step', async () => {
    const h = makeHarness({
      planJson: JSON.stringify({
        intent: 'chitchat',
        rewritten_query: '你好',
        suggested_terms: [],
        needRetrieve: false,
        isChitchat: true,
      }),
      steps: [{ text: '你好！' }],
    });

    const frames = await run(h, { content: '你好' });
    const assistant = h.persisted.find((p) => p.role === 'assistant');

    expect(assistant?.content).toBe('你好！');
    expect(frames.filter((f) => f.type === 'start-step')).toHaveLength(1);
    expect(typesOf(frames)).toContain('finish');
  });

  /**
   * 前置知识库检索命中：`data-retrieve` / `data-grade` / `data-surface` 依次下发，
   * 且 sources 走引用过滤后下发 `data-sources`。
   * 这条钉住「拆分后前置管线的发出顺序」。
   */
  it('知识库预检索命中：事件序列含 data-grade/data-retrieve/data-surface/data-sources', async () => {
    const h = makeHarness({
      planJson: JSON.stringify({
        intent: 'knowledge',
        rewritten_query: '加班餐补',
        suggested_terms: ['加班', '餐补'],
        needRetrieve: true,
        isChitchat: false,
      }),
      kbItems: [
        { doc_id: 'doc-1', doc_title: '考勤与加班餐补制度', content: '每月上限 600 元。' },
      ],
      steps: [{ text: '每月上限 600 元 [1]。' }],
    });

    const frames = await run(h, { content: '加班餐补一个月最多能领多少' });
    const types = typesOf(frames);

    expect(types).toContain('data-plan');
    expect(types).toContain('data-grade');
    expect(types).toContain('data-retrieve');
    expect(types).toContain('data-surface');
    expect(types).toContain('data-sources');
    expect(types).toContain('finish');
    // data-grade 必须早于 data-retrieve（时间轴上评估在检索之前）
    expect(types.indexOf('data-grade')).toBeLessThan(types.indexOf('data-retrieve'));

    // 答案引用了 [1] → 来源保留 1 条
    const sources = frames.find((f) => f.type === 'data-sources');
    expect((sources?.data.sources as unknown[]).length).toBe(1);
  });
});
