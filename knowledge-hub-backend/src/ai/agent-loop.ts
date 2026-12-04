/**
 * Agent 工具调用循环（工程债 5.2 从 `ai-agent.service.ts` 的 `streamChatInner` 抽出）。
 *
 * 抽出的范围：原方法里第 6 段那 316 行 `for (step...)` 循环，**逐行搬运、行为零变化**。
 * 留在原方法里时，它与前置检索、引用过滤、落库混在一个 763 行的函数体中，
 * 循环内每一步的「单步执行」都只能靠通读整段才能定位；拆出来后：
 *
 * - `run()`             —— 只负责「下一步还跑不跑」（工具调用 / 最终回答 / 纯拒绝轮）
 * - `streamStep()`      —— 一次模型调用：reasoning 流、text 流（含引用过滤）、收集 tool_calls
 * - `runToolCalls()`    —— 本步所有工具调用：门控 → 计数 → 执行
 * - `invokeTool()`      —— 单个工具：调用 + 结果事件 + 回填 ToolMessage
 * - `pushDenial()`      —— 被拒的那条路径：下发 data-tool-denial + 回填拒绝 ToolMessage
 *
 * **为什么用类而不是一堆纯函数**：循环本身有状态（answer / 序号 / 是否强制无工具 / surface），
 * 这些状态只在本文件内使用、且必须跨 step 存活。做成请求级的类实例，状态天然收在
 * 一个生命周期里；若硬拆成无状态函数，就得把 5 个可变字段打包成对象在 5 个函数间来回传 ——
 * 复杂度只是换了个位置。真正**纯**的部分（引用过滤、拒绝载荷、answer 累积判据、
 * 引用登记、图谱映射）早已各自独立成模块，本文件只管编排。
 */
import type { Logger } from '@nestjs/common';
import type { ChatOpenAI } from '@langchain/openai';
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from '@langchain/core/messages';
import type { CallbackHandler } from '@langfuse/langchain';
import type { Surface } from './ui/surface';
import { buildKnowledgeSurface } from './ui/builders/knowledge';
import { buildWebSurface } from './ui/builders/web';
import { CitationStreamFilter } from './citation';
import { buildToolDenial } from './tool-denial';
import { shouldAccumulateTurnText } from './answer-assembly';
import type { ToolGate } from './tool-gate';
import type { AiStreamEvent } from './stream-events';
import type { SourceDraft } from './tools/types';

/** Agent 循环硬上限（防死循环兜底；主控为 11/12 号工单预算 4 工具各 1 次） */
const MAX_ITERATIONS = 5;

/** 参与循环的消息类型（与 service 里 messages 数组同形） */
type LoopMessage = SystemMessage | HumanMessage | AIMessage | ToolMessage;

/** 单通道事件下发（service 传入已绑定 res 的 emit） */
type EmitFn = (type: AiStreamEvent, data: Record<string, unknown>) => void;

/** surface 下发（校验失败返回 null，调用方保持原 surface 不变） */
type EmitSurfaceFn = (surface: Surface) => Surface | null;

/**
 * 四个工具的调用口。
 *
 * 用宽松签名而非各自精确签名：四个工具 schema 不同，联合类型 `invoke` 不兼容
 * （原实现因此在调用点做入参断言并加了 eslint-disable，这里沿用同样的理由）。
 */
export interface AgentToolInvoker {
  // 四个工具 schema 不同，联合类型 invoke 签名不兼容（原实现同因，故用宽签名 + 调用点断言）
  invoke: (...args: any[]) => Promise<any>;
}

/** 工具集（已装配好、绑定本次请求的 res / sources） */
export interface AgentToolSet {
  all: AgentToolInvoker[];
  retrieve: AgentToolInvoker;
  rewrite: AgentToolInvoker;
  web: AgentToolInvoker;
  graph: AgentToolInvoker;
}

/** 循环里一条 tool_call（AIMessage 回填后的形状） */
export interface AgentToolCall {
  id?: string;
  name: string;
  args: unknown;
}

/**
 * 工具返回值（原 `streamChatInner` 内的局部 `ToolOut`，原样上提）。
 * 字段按工具取子集，编排层只读需要的那些。
 */
interface ToolOut {
  summary: string;
  content: string;
  items?: Array<{
    documentId: string;
    documentTitle: string;
    excerpt: string;
  }>;
  results?: Array<{ title: string; url: string }>;
  entities?: Array<{
    name: string;
    type: string;
    description?: string;
  }>;
  relations?: Array<{
    source: string;
    relation: string;
    target: string;
  }>;
  /** 12 号：图谱服务降级时置位，外层跳过 data-graph 下发 */
  degraded?: boolean;
}

/** 模型流 chunk 里本链路会读的字段（其余忽略） */
interface ChunkLike {
  content?: unknown;
  usage_metadata?: { input_tokens?: number; output_tokens?: number };
  tool_call_chunks?: Array<{
    index?: number;
    id?: string;
    name?: string;
    args?: string;
  }>;
  additional_kwargs?: { reasoning_content?: string };
  reasoning_content?: string;
}

/** 循环依赖（全部由 service 注入，循环自身不持有请求级外部资源） */
export interface AgentLoopDeps {
  /** 事件下发（已绑定 res） */
  emit: EmitFn;
  /** surface 下发（已绑定 res） */
  emitSurface: EmitSurfaceFn;
  /** 主模型（每轮按是否强制无工具决定是否 bindTools） */
  baseModel: ChatOpenAI;
  /** 主模型名（用量上报用） */
  chatModelName: string;
  /** 本轮对话消息数组（循环会往里 push AIMessage / ToolMessage） */
  messages: LoopMessage[];
  tools: AgentToolSet;
  /** 工具门控与预算 */
  gate: ToolGate;
  /** 本轮引用池（citeFilter 用它算合法编号上限） */
  sources: SourceDraft[];
  /** 工具调用的 LangChain 回调（工单 13 trace） */
  callbacks: CallbackHandler[];
  logger: Pick<Logger, 'warn'>;
  tracing: {
    usageEnabled: boolean;
    recordUsage: (
      stage: string,
      u: { model?: string; input?: number; output?: number },
    ) => void;
  };
  /** 客户端是否已断连（读 service 里的闭包变量） */
  isAborted: () => boolean;
  /** 前置管线已产出的 surface（可能为 null，循环里可能被工具结果覆盖） */
  initialSurface: Surface | null;
}

/** 循环产出：answer 与 surface 交给 service 收尾（引用过滤 / 落库） */
export interface AgentLoopResult {
  /** 累积的答案正文（纯拒绝轮的旁白已按工单 4.6 排除） */
  answer: string;
  /** 最后一次通过校验的界面蓝图 */
  surfaceToPersist: Surface | null;
  /** 流式引用过滤器（service 读 droppedCount 记日志） */
  citeFilter: CitationStreamFilter;
}

/** 提取 thinking 增量（qwen 经 compatible-mode 返回 reasoning_content） */
function extractReasoning(chunk: unknown): string {
  const c = chunk as {
    additional_kwargs?: { reasoning_content?: string };
    reasoning_content?: string;
  };
  if (c?.additional_kwargs?.reasoning_content)
    return c.additional_kwargs.reasoning_content;
  if (typeof c?.reasoning_content === 'string') return c.reasoning_content;
  return '';
}

function safeParseArgs(args: string): Record<string, unknown> {
  try {
    return args ? (JSON.parse(args) as Record<string, unknown>) : {};
  } catch {
    return { query: args };
  }
}

/** 一次模型流的分步结果 */
interface StepOutcome {
  /** 本步产出的文本（已过引用过滤） */
  content: string;
  /** 本步收集到的 tool_call（按 index 归并） */
  toolCalls: Map<number, { id: string; name: string; args: string }>;
}

/**
 * 请求级 Agent 循环。一次对话一个实例，`run()` 返回后即弃。
 */
export class AgentLoop {
  private readonly citeFilter: CitationStreamFilter;
  private answer = '';
  private textSeq = 0;
  private reasoningSeq = 0;
  /**
   * 工单 22：纯拒绝轮的「下一轮强制无工具」开关。
   *
   * 工具常驻后，模型可能发出一批**全部被门控拒绝**的调用。那种轮次里模型没产出任何文本，
   * 拒绝理由刚 push 进 messages 却没人消费 —— 若直接跳出循环，`answer` 为空，
   * 用户会看到「（本次回答未生成内容）」。所以不 break，而是让下一轮不绑工具：
   * 模型先读到拒绝理由，再基于已有信息生成答案。
   */
  private denyToolsNextRound = false;
  private surfaceToPersist: Surface | null;

  constructor(private readonly deps: AgentLoopDeps) {
    /**
     * 工单 24 P0：流式引用过滤。越界编号在**下发前**就丢掉，
     * 而不是等生成完再改（那时用户已经看到了 `[3]`）。
     * 合法上限实时读 `sources.length` —— 工具调用会不断登记新来源。
     */
    this.citeFilter = new CitationStreamFilter(() => deps.sources.length);
    this.surfaceToPersist = deps.initialSurface;
  }

  /**
   * 手写 tool-calling 循环（v2 事件）；每轮按意图门控 + 剩余预算动态绑定工具（11 号工单）。
   */
  async run(): Promise<AgentLoopResult> {
    const { messages, tools, isAborted } = this.deps;

    for (let step = 1; step <= MAX_ITERATIONS && !isAborted(); step++) {
      this.deps.emit('start-step', { step });
      // 工单 22：工具常驻（不再按 allowed() 裁剪），只在纯拒绝轮的下一轮强制空集
      const runtimeTools = this.denyToolsNextRound ? [] : tools.all;
      this.denyToolsNextRound = false;
      const stream = await (
        runtimeTools.length > 0
          ? this.deps.baseModel.bindTools(runtimeTools)
          : this.deps.baseModel
      ).stream(messages);

      const outcome = await this.streamStep(stream);

      // 无工具调用 → 最终回答，结束循环
      if (outcome.toolCalls.size === 0) {
        this.answer += outcome.content;
        messages.push(new AIMessage(outcome.content));
        break;
      }

      // 有工具调用：回填 AIMessage(tool_calls) 并逐个执行
      const aiWithTools = new AIMessage({
        content: outcome.content || '',
        tool_calls: [...outcome.toolCalls.values()].map((tc) => ({
          id: tc.id || `call_${tc.name}`,
          name: tc.name,
          args: safeParseArgs(tc.args),
        })),
      });
      messages.push(aiWithTools);

      const deniedCount = await this.runToolCalls(
        aiWithTools.tool_calls ?? [],
        step,
      );

      // 本轮工具调用全部被意图门控/预算拦截 → 下一轮不绑工具，强制基于已有信息生成
      // （工单 22：原实现是 break，但那样刚 push 的拒绝 ToolMessage 不会再有模型调用去消费，
      //   该轮 content 为空时会触发「本次回答未生成内容」兜底）
      const callCount = aiWithTools.tool_calls?.length ?? 0;
      const pureRejection = callCount > 0 && deniedCount === callCount;
      if (pureRejection) {
        this.denyToolsNextRound = true;
      }
      /**
       * 工单 4.6：本步文本是否并入 answer。
       *
       * 纯拒绝轮里模型的 content 是「我将检索…」这类**打算做什么**的旁白 ——
       * 这一轮没有任何资料进来，把它拼进最终答案只会让回答开头挂一句没头没尾的话。
       * 判据与上面置 `denyToolsNextRound` 的完全同源（同一处 `pureRejection`），
       * 不另造一套定义。边界：
       * - 只影响 `answer`（落库 / 用户最终看到的答案）；已发出的 text-delta 不撤回
       * - 最终回答轮（无 tool_call）在上方已累积并 break，走不到这里
       * - 部分被拒 / 全部成功的轮次照常累积（模型确实拿到了资料、文本是真回答的一部分）
       */
      if (shouldAccumulateTurnText(callCount, deniedCount)) {
        this.answer += outcome.content;
      }
    }

    return {
      answer: this.answer,
      surfaceToPersist: this.surfaceToPersist,
      citeFilter: this.citeFilter,
    };
  }

  /**
   * 消费一次模型流：reasoning 增量、正文增量（过引用过滤）、tool_call 片段。
   *
   * 返回本步的文本与归并后的 tool_call 集合。事件按原顺序发出：
   * reasoning-start → reasoning-delta* → reasoning-end → text-start → text-delta* → text-end。
   */
  private async streamStep(stream: AsyncIterable<unknown>): Promise<StepOutcome> {
    const { emit, tracing, chatModelName, isAborted } = this.deps;
    let content = '';
    let textOpened = false;
    let reasoningOpened = false;
    /** 本步的 usage（OpenAI 流式协议把它放在最后一帧，choices 为空的那个 chunk） */
    let stepUsage: { input_tokens?: number; output_tokens?: number } | undefined;
    const toolCalls = new Map<
      number,
      { id: string; name: string; args: string }
    >();

    for await (const raw of stream) {
      if (isAborted()) break;
      const chunk = raw as ChunkLike;
      // 工单 24 §s09：usage 帧只在最后一帧出现且 content 为空，不能靠 content 判断
      if (tracing.usageEnabled) {
        const um = chunk.usage_metadata;
        if (um) stepUsage = um;
      }
      // reasoning 思考流（qwen thinking：reasoning_content 在 additional_kwargs 或顶层）
      const reasoning = extractReasoning(chunk);
      if (reasoning) {
        if (!reasoningOpened) {
          this.reasoningSeq += 1;
          emit('reasoning-start', { id: `reasoning_${this.reasoningSeq}` });
          reasoningOpened = true;
        }
        emit('reasoning-delta', {
          id: `reasoning_${this.reasoningSeq}`,
          delta: reasoning,
        });
      }
      const delta = typeof chunk.content === 'string' ? chunk.content : '';
      if (delta) {
        const safe = this.citeFilter.push(delta);
        if (safe) {
          if (!textOpened) {
            this.textSeq += 1;
            emit('text-start', { id: `text_${this.textSeq}` });
            textOpened = true;
          }
          content += safe;
          emit('text-delta', { id: `text_${this.textSeq}`, delta: safe });
        }
      }
      for (const tc of chunk.tool_call_chunks ?? []) {
        const cur = toolCalls.get(tc.index ?? 0) ?? {
          id: '',
          name: '',
          args: '',
        };
        cur.id = tc.id ?? cur.id;
        cur.name = tc.name ?? cur.name;
        cur.args += tc.args ?? '';
        toolCalls.set(tc.index ?? 0, cur);
      }
    }
    // 流结束：把过滤器残留的尾部吐出去，否则末字若是个孤立的 `[` 会被吞掉
    const citeTail = this.citeFilter.flush();
    if (citeTail) {
      if (!textOpened) {
        this.textSeq += 1;
        emit('text-start', { id: `text_${this.textSeq}` });
        textOpened = true;
      }
      content += citeTail;
      emit('text-delta', { id: `text_${this.textSeq}`, delta: citeTail });
    }
    if (reasoningOpened)
      emit('reasoning-end', { id: `reasoning_${this.reasoningSeq}` });
    if (textOpened) emit('text-end', { id: `text_${this.textSeq}` });
    /**
     * 工单 4.6：**不能在这里无条件累积** —— 此时还不知道本步 tool_call 会不会被拒。
     * 累积推迟到本步末尾（拿到 `deniedCount` 之后），纯拒绝轮的旁白不进 answer。
     * 事件流里的 text-delta 已照常发出（前端已渲染，不回溯撤销）。
     */
    // 每步单独记一条：Agent 循环一轮里有工具调用时会产生多步，合并会丢掉「多轮检索贵在哪」
    if (stepUsage) {
      tracing.recordUsage('answer', {
        model: chatModelName,
        input: stepUsage.input_tokens,
        output: stepUsage.output_tokens,
      });
    }

    return { content, toolCalls };
  }

  /**
   * 执行本步所有 tool_call，返回被拒个数。
   *
   * 门控在**调用前**判定：被拒的不计预算、不执行、不发过程状态，
   * 只下发 data-tool-denial 并回一条拒绝 ToolMessage（保证 tool_calls 配对）。
   */
  private async runToolCalls(
    toolCalls: AgentToolCall[],
    step: number,
  ): Promise<number> {
    const { gate, isAborted } = this.deps;
    let deniedCount = 0;

    for (const tc of toolCalls) {
      if (isAborted()) break;
      const rawQuery = (tc.args as Record<string, unknown>)?.query;
      const query = typeof rawQuery === 'string' ? rawQuery : '';
      const name = tc.name;

      // 预算/门控拦截（11 号工单：代码强制；仍回 ToolMessage 保证 tool_calls 配对）
      if (!gate.allowed(name)) {
        deniedCount += 1;
        this.pushDenial(name, tc, step);
        continue;
      }
      gate.consume(name);

      this.emitToolStatus(name);
      await this.invokeTool(name, tc, query);
    }

    return deniedCount;
  }

  /** 工具开始执行前的过程状态（三种工具各一句，其余工具不发） */
  private emitToolStatus(name: string): void {
    if (name === 'retrieve_knowledge') {
      this.deps.emit('data-status', {
        stage: 'retrieve',
        text: '正在检索知识库...',
      });
    } else if (name === 'web_search') {
      this.deps.emit('data-status', {
        stage: 'web',
        text: '正在搜索网页...',
      });
    } else if (name === 'retrieve_graph') {
      this.deps.emit('data-status', {
        stage: 'graph',
        text: '正在检索知识图谱...',
      });
    }
  }

  /**
   * 单个工具：调用 → 下发结果事件（data-retrieve / data-web-search / data-graph）→ 回填 ToolMessage。
   * 异常降级为一条失败 ToolMessage（流不中断），并按工具补发空结果事件。
   */
  private async invokeTool(
    name: string,
    tc: AgentToolCall,
    query: string,
  ): Promise<void> {
    const { tools, messages, callbacks, logger, emitSurface } = this.deps;
    try {
      /* eslint-disable @typescript-eslint/no-unnecessary-type-assertion -- tsc 需要入参断言：StructuredToolCallInput 不接受 Record<string, any> */
      let out: ToolOut;
      // 工单 13：工具调用挂回调，生成 tool 观察（输入输出可追溯）
      if (name === 'retrieve_knowledge') {
        out = (await tools.retrieve.invoke(tc.args as { query: string }, {
          callbacks,
        })) as ToolOut;
      } else if (name === 'rewrite_query') {
        out = (await tools.rewrite.invoke(
          tc.args as { reason: string; terms: string[] },
          { callbacks },
        )) as ToolOut;
      } else if (name === 'web_search') {
        out = (await tools.web.invoke(tc.args as { query: string }, {
          callbacks,
        })) as ToolOut;
      } else if (name === 'retrieve_graph') {
        out = (await tools.graph.invoke(tc.args as { query: string }, {
          callbacks,
        })) as ToolOut;
      } else {
        out = {
          summary: '工具不可用',
          content: `工具 ${name} 不可用，请基于已有信息回答。`,
        };
      }
      /* eslint-enable @typescript-eslint/no-unnecessary-type-assertion */
      if (name === 'retrieve_knowledge') {
        // 过程展示用：同一文档多 chunk 去重，避免内联列表重复标题（仅展示切题子集）
        const seenDoc = new Set<string>();
        const items = (out.items ?? []).filter((it) => {
          if (seenDoc.has(it.documentId)) return false;
          seenDoc.add(it.documentId);
          return true;
        });
        this.deps.emit('data-retrieve', { query, items });
        // 生成式 UI 切片：同一份数据额外下发一份界面蓝图。
        // 双写期前端优先读 surface，旧事件保留给未迁移的消费方（AiProcessTimeline）。
        this.surfaceToPersist =
          emitSurface(buildKnowledgeSurface({ query, items })) ??
          this.surfaceToPersist;
      } else if (name === 'web_search') {
        const results = out.results ?? [];
        this.deps.emit('data-web-search', {
          query,
          results,
        });
        // 三种「主结果形态」互斥（知识库 / 联网 / 图谱），后到的覆盖先到的 —
        // 与前端 onSurface 的「一轮只展示最后一份蓝图」语义一致。
        // memory / sources 不接 surface：它们在本轮**最后**才下发，接了必然覆盖掉
        // 主结果卡片（用户会看到卡片刚出现就被来源列表替换），而它们各自的
        // 专用 UI（时间线记忆卡 / 正文下方引用块）已经稳定，没必要搬进 surface。
        this.surfaceToPersist =
          emitSurface(buildWebSurface({ query, results })) ?? this.surfaceToPersist;
      } else if (name === 'retrieve_graph') {
        // 降级（服务不可用）不下发事件，前端时间线不出现图谱卡
        if (!out.degraded) {
          // 只走时间轴（data-graph），不进结果区 surface —— 同一张图不画两遍
          this.deps.emit('data-graph', {
            query,
            entities: out.entities ?? [],
            relations: out.relations ?? [],
          });
        }
      }
      messages.push(
        new ToolMessage({
          tool_call_id: tc.id ?? `call_${name}`,
          content: out.content,
        }),
      );
    } catch (err) {
      logger.warn(
        `工具 ${name} 执行异常: ${err instanceof Error ? err.message : err}`,
      );
      const msg = `工具 ${name} 执行失败，请基于已有信息回答并向用户说明。`;
      if (name === 'retrieve_knowledge') {
        this.deps.emit('data-retrieve', { query, items: [] });
      } else if (name === 'web_search') {
        this.deps.emit('data-web-search', { query, results: [] });
      } else if (name === 'retrieve_graph') {
        this.deps.emit('data-graph', {
          query,
          entities: [],
          relations: [],
        });
      }
      messages.push(
        new ToolMessage({
          tool_call_id: tc.id ?? `call_${name}`,
          content: msg,
        }),
      );
    }
  }

  /**
   * 工具被门控/预算拒绝：下发结构化拒绝帧 + 回填拒绝 ToolMessage。
   */
  private pushDenial(name: string, tc: AgentToolCall, step: number): void {
    const { gate, messages, emit } = this.deps;
    // 工单 22：拒绝原因结构化 —— 区分「本轮不该用」（intent_gate）与
    // 「这次用完了」（budget_total / budget_per_tool），两者对模型的启示不同
    const denial = buildToolDenial(name, gate.intentToolNames, gate.budget);
    /**
     * G3 4.4.3：把拒绝**下发到事件流**。
     *
     * 24R §六 与 s11 的记录一直写着「能观测到的只有成功执行的工具，拒绝只存在于
     * Langfuse 的 ToolMessage 里，所以『第 5 次被拦』只能间接推断」。结果是「预算拦截」
     * 这条能力**从未被真正验证过**（三次跑出三种结果）。
     * 现在拒绝载荷（reason / budget_remaining / remediation）直接进 SSE，
     * 评测可以断言「真的拒绝了什么、还剩多少」。
     * 前端 `src/api/ai.ts` 的 switch 有 default 分支，未知事件类型直接忽略（已核）。
     */
    emit('data-tool-denial', { ...denial, step });
    messages.push(
      new ToolMessage({
        tool_call_id: tc.id ?? `call_${name}`,
        content: `工具 ${name} 本轮不可用（${denial.remediation}）。请立即基于已有信息回答。`,
        // ToolMessage.content 必须是字符串，结构化部分挂 kwargs：
        // 不进 prompt，供 Langfuse（工单 13）与评测断言读取
        additional_kwargs: { tool_denial: denial },
      }),
    );
  }
}
