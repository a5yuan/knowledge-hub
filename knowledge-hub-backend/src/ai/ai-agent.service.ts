import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Response } from 'express';
import type { ChatOpenAI } from '@langchain/openai';
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { RagSearchService } from '../rag/rag-search.service';
import { KgService } from '../kg/kg.service';
import type { VisibilityScope } from '../es/visibility-scope';
import { AiSessionService, AiSourceV2 as AiSource } from './ai-session.service';
import { MemoryCacheService } from './memory-cache.service';
import { Mem0Service, Mem0Hit } from './mem0.service';
import {
  TracingService,
  type ChatTrace,
} from '../observability/tracing.service';
// 工单 23：工具实现下沉到 ./tools/，service 只保留 tool() 注册与 deps 装配
import { retrieveKnowledge } from './tools/retrieve-knowledge';
import { rewriteQuery } from './tools/rewrite-query';
import { webSearch } from './tools/web-search';
import { retrieveGraph } from './tools/retrieve-graph';
import { createSourceRegistry } from './tools/source-registry';
import { stripHeadingOrdinals } from './context-text';
import { EXCERPT_LEN, KNOWLEDGE_CONTENT_SLICE } from './tools/constants';
import type { ToolDeps } from './tools/types';
import {
  CitationStreamFilter,
  filterCitedSources,
  findInvalidCitations,
  stripCitationMarkers,
} from './citation';
import { shouldForceRetrieve } from './force-retrieve';
// 生成式 UI：Agent 输出界面蓝图（详见 docs/engineering/genui-surface.md）
import { CATALOG } from './ui/catalog';
import { validateSurface, type Surface } from './ui/surface';
import { buildKnowledgeSurface } from './ui/builders/knowledge';
// buildGraphSurface / composeSurfaces 暂时不用：图谱走时间轴（data-graph）渲染，
// 结果区不再重复画。两者保留在 ui/builders/ 里，供将来「多图谱对比」这类结果区编排使用。
// 工程债 5.2：编排拆分 —— 提示词/意图常量、图谱预检、工具门控、模型装配、Agent 循环
import {
  INTENT_DIRECTIVES,
  INTENT_LABELS,
  SYSTEM_PROMPT,
  FALLBACK_SUGGESTIONS,
  VALID_GRADES,
  VALID_INTENTS,
  type AgentIntent,
  type ChunkGrade,
  type PlanResult,
} from './agent-prompt';
import {
  EMPTY_GRAPH_PRE,
  preSearchGraph,
  prepareGraphContext,
} from './graph-presearch';
import { createToolGate, type ToolGate } from './tool-gate';
import { AgentModelFactory } from './model-factory';
import { AgentLoop } from './agent-loop';
import type { AiStreamEvent } from './stream-events';

// 事件类型与请求参数对外契约留在本文件（controller / 评测脚本从这里取），
// 定义体搬到 stream-events.ts，避免 agent-loop 反向依赖 service 形成循环 import。
export type { AiStreamEvent };

/** 引用来源（工具登记时不含 index，finalSources 统一编号） */
type AiSourceDraft = Omit<AiSource, 'index'>;

/** 流式请求参数（controller 校验后的结构） */
export interface AiChatStreamParams {
  content: string;
  sessionId?: string;
  model?: string;
  temperature?: number;
  /** 深度思考：true 时模型切 qwen-plus-latest + enable_thinking，输出 reasoning 流 */
  enableThinking?: boolean;
}

/**
 * AI Agent 编排服务（二期工单 08 v2，POST /ai/sessions/messages SSE）：
 * - 单通道事件：`data: {"type":"...","data":{...}}`（AI SDK UIMessage Stream Protocol 形状）
 * - LangChain tool-calling 手写 while 循环；reasoning 思考流（qwen thinking）；失败全降级不报错
 * - 11 号工单 Agentic RAG：五类意图路由（data-plan）/ 切题评估 / rewrite_query 环内改写 /
 *   工具预算 3/1/1 代码强制 / 仅切题资料进上下文 / [n] 引用过滤 data-sources
 */
@Injectable()
export class AiAgentService {
  private readonly logger = new Logger(AiAgentService.name);
  /** 模型装配（工程债 5.2：ChatOpenAI 的构造知识全部下沉到 model-factory.ts） */
  private readonly models: AgentModelFactory;

  constructor(
    private readonly config: ConfigService,
    private readonly ragSearch: RagSearchService,
    private readonly kg: KgService,
    private readonly sessions: AiSessionService,
    private readonly memoryCache: MemoryCacheService,
    private readonly mem0: Mem0Service,
    private readonly tracing: TracingService,
  ) {
    this.models = new AgentModelFactory(this.config, this.tracing);
  }

  /**
   * 流式对话入口（工单 13）：外层包一个 Langfuse trace（agent 类型），
   * 内部 LangChain 调用自动嵌套其下；tracing 未启用/降级时行为与现状完全一致。
   */
  async streamChat(
    res: Response,
    userId: string,
    params: AiChatStreamParams,
    scope?: VisibilityScope,
  ): Promise<void> {
    await this.tracing.runChat({ userId, question: params.content }, (trace) =>
      this.streamChatInner(res, userId, params, scope, trace),
    );
  }

  /**
   * 流式对话主实现（09 号工单：scope 透传给 retrieve_knowledge 的混合检索）
   */
  private async streamChatInner(
    res: Response,
    userId: string,
    params: AiChatStreamParams,
    scope: VisibilityScope | undefined,
    trace: ChatTrace,
  ): Promise<void> {
    this.writeSseHeaders(res);
    let aborted = false;
    res.on('close', () => {
      aborted = true;
    });

    try {
      // 1. 会话：不存在则自动创建（title=首问前 20 字）
      const sessionId = await this.sessions.ensureSession(
        params.sessionId,
        userId,
        params.content,
      );
      // 工单 13：会话确定后登记 trace 的 session 分组，并惰性创建本轮回调（后续 LLM/工具调用共用）
      trace.setSession(sessionId);
      const callbacks = trace.callbacks();
      const messageId = `msg_${Date.now()}`;
      this.emit(res, 'start', { messageId });
      this.emit(res, 'data-session', { sessionId });

      // 2. 短期记忆窗口（Redis → miss 回填 PG，图3 第1步）+ user 消息落库
      const { messages: history, summary } = await this.memoryCache.loadWindow(
        userId,
        sessionId,
      );
      await this.sessions.appendMessage(
        sessionId,
        userId,
        'user',
        params.content,
      );
      const userEvicted = await this.memoryCache.writeBack(userId, sessionId, {
        role: 'user',
        content: params.content,
      });

      // 引用登记闭包（前置管线与工具共用，finalSources 统一编号）
      const sources: AiSourceDraft[] = [];

      // 3~4. 意图路由 + 前置检索（知识库 / 图谱 / 记忆）与对应事件下发
      const pre = await this.runPreRetrieval(res, {
        userId,
        sessionId,
        params,
        scope,
        history,
        sources,
      });
      const { plan, kbHit, memHits, intentAllowsKb, graphText } = pre;
      let surfaceToPersist: Surface | null = pre.surface;

      // 5. 工具（11 号工单：retrieve_knowledge 检索+评估捆绑 / rewrite_query 环内改写 / web_search；12 号：retrieve_graph 图谱补充检索；意图门控 + 预算计数）
      const retrieveTool = this.makeRetrieveTool(
        res,
        sources,
        params.content,
        scope,
      );
      const rewriteTool = this.makeRewriteTool(res, sources);
      const webTool = this.makeWebTool(res, sources);
      const graphTool = this.makeGraphTool(res, sources, scope);
      const allTools = [retrieveTool, rewriteTool, webTool, graphTool];
      /**
       * 工具门控与预算（工程债 5.2 抽到 `tool-gate.ts`）。
       * 判定顺序（意图 → 总预算 → 单工具预算）与 `buildToolDenial` 的拒绝三态严格对应，
       * 改顺序会让拒绝载荷里的 reason 失真 —— 那条注释跟着实现一起搬走了。
       */
      const gate = createToolGate(
        new Set<string>(this.toolsForIntent(plan.intent)),
      );

      // 5b. 工单 24 P0 兜底：「判对了却不检索」时由代码代调一次检索
      const forcedRetrieveText = await this.maybeForceRetrieve(
        res,
        { params, scope, plan, kbHit, intentAllowsKb, sources, gate },
      );

      // 6. 手写 tool-calling 循环（v2 事件）；每轮按意图门控 + 剩余预算动态绑定工具（11 号工单）
      const baseModel = this.buildModel(params);
      const chatModelName = this.models.resolveChatModelName(params);
      const messages: Array<
        SystemMessage | HumanMessage | AIMessage | ToolMessage
      > = [
        new SystemMessage(
          this.buildSystemContext(
            memHits,
            summary,
            [kbHit.text || forcedRetrieveText, graphText]
              .filter(Boolean)
              .join('\n\n'),
            plan.intent,
          ),
        ),
        /**
         * 工单 24 P0：注入历史时**剥掉 assistant 侧的引用标记**。
         *
         * `[n]` 是"本轮"的全局编号 —— 历史里的 `[1]` 指的是上一轮的第 1 条来源，
         * 本轮的第 1 条可能是完全另一个文档。带着旧编号进上下文，模型很容易沿用，
         * 于是出现"只有 1 条来源却引 [3]"这种越界编号（s05 实测到的那例）。
         * 只影响送给模型的 prompt，不动落库内容与前端展示。
         */
        ...history.map((h) =>
          h.role === 'user'
            ? new HumanMessage(h.content)
            : new AIMessage(stripCitationMarkers(h.content)),
        ),
        new HumanMessage(params.content),
      ];

      /**
       * 手写 tool-calling 循环（工程债 5.2 抽到 `agent-loop.ts`）。
       *
       * 循环内的状态（answer / 序号 / 是否强制无工具 / surface）全部收在 AgentLoop 实例里，
       * 本方法只负责装配依赖与消费结果。行为与原内联实现逐行一致：
       * 单步流式 → 收集 tool_calls → 门控/预算 → 执行 → 回填 ToolMessage → 决定是否 break。
       */
      const loop = new AgentLoop({
        emit: (type, data) => this.emit(res, type, data),
        emitSurface: (surface) => this.emitSurface(res, surface),
        baseModel,
        chatModelName,
        messages,
        tools: {
          all: allTools,
          retrieve: retrieveTool,
          rewrite: rewriteTool,
          web: webTool,
          graph: graphTool,
        },
        gate,
        sources,
        callbacks,
        logger: this.logger,
        tracing: this.tracing,
        isAborted: () => aborted,
        initialSurface: surfaceToPersist,
      });
      const loopResult = await loop.run();
      const answer = loopResult.answer;
      surfaceToPersist = loopResult.surfaceToPersist;
      const citeFilter = loopResult.citeFilter;

      if (aborted) {
        this.logger.log(
          `AI 对话客户端断连 userId=${userId} 已生成 ${answer.length} 字（已落库）`,
        );
      }

      // 7. 收尾：引用过滤 → data-sources → finish → 落库 → 记忆收尾 → 追问
      await this.finishTurn(res, {
        userId,
        sessionId,
        params,
        trace,
        messageId,
        answer,
        sources,
        surfaceToPersist,
        citeFilter,
        userEvicted,
        aborted,
        messages,
      });
    } catch (err) {
      // 顶层兜底：任何未预期异常都降级为 error + finish，不抛 500
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`AI 对话失败 userId=${userId}: ${msg}`);
      // 工单 13：失败也登记 trace 输出并标 ERROR，便于在 Langfuse 中筛出失败会话
      trace.finish({ answer: '', sources: 0 }, msg);
      this.emit(res, 'error', { message: 'AI 服务繁忙，请稍后重试' });
      this.emit(res, 'finish', {
        messageId: `msg_${Date.now()}`,
        suggestions: FALLBACK_SUGGESTIONS,
        traceId: trace.traceId(),
      });
    } finally {
      res.end();
    }
  }

  /**
   * 模型装配（工程债 5.2 抽到 `model-factory.ts`）。
   *
   * 主模型 / 轻量模型 / 追问模型的构造参数与环境变量历史（apiKey vs openAIApiKey、
   * 思考模式为什么走 modelKwargs、追问为什么仍用主模型）全部跟着实现搬走了。
   * 这里只留三个转发，service 不再直接持有 ChatOpenAI 的构造知识。
   */
  private buildModel(params: AiChatStreamParams): ChatOpenAI {
    return this.models.buildModel(params);
  }

  /**
   * 阶段3~4：意图路由 + 前置检索（工程债 5.2 从 `streamChatInner` 抽出）。
   *
   * 这一段原先占了主方法的前 170 行，但它是一条**直线**：planner → 门控判定 →
   * 并行 KB/Mem0 → 图谱预检 → 三个 data-* 事件 → surface。抽出来后主方法只剩
   * 「调它 → 拿结果 → 进循环」，读主流程不必再穿过检索细节。
   *
   * 产出（主方法后续要用的全部东西）：
   * - `plan` / `intentAllowsKb`：门控与上下文组装要用
   * - `kbHit` / `memHits` / `graphText`：进 system prompt 的资料
   * - `surface`：前置检索可能已产出一份界面蓝图（最常走的路径）
   *
   * ⚠️ 事件下发顺序与抽取前逐条一致（data-status → data-plan → data-status →
   * data-grade → data-retrieve → data-graph → data-surface → data-memory）。
   */
  private async runPreRetrieval(
    res: Response,
    ctx: {
      userId: string;
      sessionId: string;
      params: AiChatStreamParams;
      scope: VisibilityScope | undefined;
      history: Array<{ role: string; content: string }>;
      /** 本轮引用池（前置检索会往里登记知识库与图谱来源） */
      sources: AiSourceDraft[];
    },
  ): Promise<{
    plan: PlanResult;
    kbHit: { items: Array<{ documentId: string; documentTitle: string; excerpt: string; content: string }>; text: string };
    memHits: Mem0Hit[];
    intentAllowsKb: boolean;
    graphText: string;
    surface: Surface | null;
  }> {
    const { userId, sessionId, params, scope, history, sources } = ctx;

    // 3. 阶段1 意图路由 Planner（11 号工单：五类意图 + 建议检索词 + 工具门控；降级默认挂知识库）
    this.emit(res, 'data-status', { stage: 'plan', text: '识别意图...' });
    const plan = await this.planIntent(params.content, history);
    this.emit(res, 'data-plan', {
      intent: plan.intent,
      suggestedTerms: plan.suggestedTerms,
    });
    const intentLabel = INTENT_LABELS[plan.intent];
    const focus =
      plan.suggestedTerms.length > 0
        ? plan.suggestedTerms.join(' ')
        : plan.rewrittenQuery !== params.content
          ? plan.rewrittenQuery
          : '';
    this.emit(res, 'data-status', {
      stage: 'plan',
      text: focus
        ? `意图：${intentLabel} · 聚焦查询：${focus}`
        : `意图：${intentLabel}`,
    });

    // 4. 并行检索：KB RAG（意图挂知识库 且 needRetrieve 且非寒暄，用改写后 query）+ Mem0（始终，用原问题）
    const intentAllowsKb =
      plan.intent === 'knowledge' || plan.intent === 'knowledge_then_web';
    const shouldRetrieveKb =
      intentAllowsKb && plan.needRetrieve && !plan.isChitchat;
    // 门控打点：调「为什么没检索/没查图谱」时先看这行
    this.logger.log(
      `门控 intent=${plan.intent} needRetrieve=${plan.needRetrieve} isChitchat=${plan.isChitchat} 预检索=${shouldRetrieveKb} terms=[${plan.suggestedTerms.join(', ')}]`,
    );
    if (this.mem0.available)
      this.emit(res, 'data-status', {
        stage: 'memory',
        text: '回忆相关记忆...',
      });
    const [kbHit, memHits] = await Promise.all([
      shouldRetrieveKb
        ? this.pipelineKbSearch(
            res,
            plan.rewrittenQuery,
            params.content,
            sources,
            scope,
          )
        : Promise.resolve({ items: [], text: '' }),
      this.mem0.search(params.content, userId, sessionId),
    ]);

    /**
     * 图谱预检（12 号工单 `retrieve_graph` 的前置补充）。
     *
     * **为什么由代码代查而不是靠模型调工具**：预检索一旦命中，模型手里已有整段原文，
     * 实测 3/3 个关系型提问都不会再主动调 `retrieve_graph` —— 免费资料到手后
     * 没人会额外花一次工具调用。
     *
     * **为什么串行在知识库检索之后**：要拿 `kbHit` 的 documentId 限定子图范围
     * （方案 C，见 preSearchGraph 注释）。代价是本地 Neo4j 一次查询（几十毫秒），
     * 换来的是零短词噪音 —— 按实体名全库搜「生产」会命中安全生产/智能生产/生产制造。
     *
     * **为什么条件不绑 `needRetrieve`**：它回答的是「要不要查知识库」，而实测
     * planner 对「高炉炼铁涉及哪些技术」判 needRetrieve=false（以为凭通用知识就能答），
     * 会让知识库和图谱双双被跳过 —— 可图谱里明明有「高炉」。图谱查询便宜，
     * 且后面还有「≥2 实体 + ≥1 关系」门槛过滤噪音。
     */
    const kgPre =
      intentAllowsKb && !plan.isChitchat
        ? await preSearchGraph(
            { kg: this.kg, logger: this.logger },
            kbHit.items.map((it) => it.documentId),
            plan.suggestedTerms,
            plan.rewrittenQuery,
            scope,
          )
        : EMPTY_GRAPH_PRE;
    /**
     * 图谱预检结果映射 + 关系文本（工程债 5.2 抽到 `graph-presearch.ts`）。
     *
     * 这里只保留一句要点：**每条关系必须登记来源并带 [n]** —— SYSTEM_PROMPT 承诺
     * 「图谱关系同样有编号」「回答此类问题优先引用对应 [n]」。若只拼纯文本，模型会照着
     * 承诺去编不存在的编号（实测「本轮来源 1 条却写出 [2][3]」），被 `CitationStreamFilter`
     * 全部吞掉、正文引用全空。登记格式与 `tools/retrieve-graph.ts` 保持一致。
     */
    const { kgEntities, kgRelations, kgMeaningful, graphText } =
      prepareGraphContext(kgPre, sources, plan.rewrittenQuery, this.logger);

    if (kbHit.items.length > 0) {
      this.emit(res, 'data-retrieve', {
        query: plan.rewrittenQuery,
        items: kbHit.items,
      });
    }

    /**
     * 图谱走**时间轴**（data-graph），不走结果区 surface。
     *
     * 时间轴的图谱项本身就是完整展示（可折叠：mini 力导图 + 关系三元组列表），
     * 再往结果区放一份 graphMini 就是同一张图画两遍。`graphMini` 组件保留在
     * catalog 里备用（例如将来要做「多图谱对比」这类结果区编排）。
     */
    if (kgMeaningful) {
      this.emit(res, 'data-graph', {
        query: plan.rewrittenQuery,
        entities: kgEntities,
        relations: kgRelations,
      });
    }

    /**
     * 生成式 UI 切片：前置检索命中是**最常走的路径**，必须与工具路径一样下发界面蓝图，
     * 否则用户看到的卡片只在「工具调用」分支出现，而绝大多数提问在那之前就已命中。
     */
    let surface: Surface | null = null;
    if (kbHit.items.length > 0) {
      surface =
        this.emitSurface(
          res,
          buildKnowledgeSurface({ query: plan.rewrittenQuery, items: kbHit.items }),
        ) ?? surface;
    }
    if (memHits.length > 0) {
      this.emit(res, 'data-memory', {
        memories: memHits.map((m) => ({ layer: m.layer, text: m.text })),
      });
    }

    return { plan, kbHit, memHits, intentAllowsKb, graphText, surface };
  }

  /**
   * 工单 24 P0 兜底 —— 「判对了却不检索」（工程债 5.2 从 `streamChatInner` 抽出）。
   *
   * 现象（s04 实测 5/50）：意图判成 knowledge、预检索返回 0 条，
   * 模型一次工具都不调，直接用参数记忆答内部制度问题，答案里也没有任何引用。
   *
   * 处理：由代码代调一次 `retrieve_knowledge`，把结果（**包括「0 条命中」这个事实**）
   * 拼进【知识库检索资料】。检索为空时，模型至少拿到"确实查过且没有"的依据，
   * 会答「库内没有相关规定」而不是照着通用常识编一套流程。
   *
   * 为什么不用 `tool_choice` 强制首轮调用（更优雅的做法）：qwen-plus 支持，
   * 但 DeepSeek 的 thinking 模式对 required/指定函数直接返回 400（2026-10-21 实测）。
   * 兜底逻辑不能依赖供应商特性 —— 主回答模型一换，整轮对话就失败。
   *
   * 开关：`FORCE_RETRIEVE_ON_EMPTY=false` 可关闭（默认开）。代调计入工具预算。
   *
   * @returns 代调得到的检索正文（未触发或失败时为空串）
   */
  private async maybeForceRetrieve(
    res: Response,
    ctx: {
      params: AiChatStreamParams;
      scope: VisibilityScope | undefined;
      plan: PlanResult;
      kbHit: { items: unknown[] };
      intentAllowsKb: boolean;
      sources: AiSourceDraft[];
      gate: ToolGate;
    },
  ): Promise<string> {
    const { params, scope, plan, kbHit, intentAllowsKb, sources, gate } = ctx;
    let forcedRetrieveText = '';
    const forceRetrieve = shouldForceRetrieve({
      enabled: process.env.FORCE_RETRIEVE_ON_EMPTY !== 'false',
      intentAllowsKb,
      needRetrieve: plan.needRetrieve,
      isChitchat: plan.isChitchat,
      kbItemCount: kbHit.items.length,
    });
    if (!forceRetrieve) return forcedRetrieveText;

    try {
      // 让前端和评测都看得见「这次检索是代码补的」—— 否则它只存在于日志里，
      // 评测会误判成「本轮没检索」（s03 的行为一致率就是这么掉下来的）
      this.emit(res, 'data-status', {
        stage: 'retrieve',
        text: '预检索为空，补充检索...',
        forced: true,
      });
      const forced = await retrieveKnowledge(
        { query: this.buildForceQuery(plan, params.content) },
        { question: params.content, scope },
        this.toolDeps(res, sources),
      );
      // 代调计入工具预算（与循环共用同一份计数，否则「还剩几次」会与实际不符）
      gate.budget.total += 1;
      forcedRetrieveText = forced.content;
      this.logger.log(
        `预检索为空 → 代调 retrieve_knowledge 一次 grade=${forced.grade} items=${forced.items?.length ?? 0}`,
      );
    } catch (err) {
      this.logger.warn(
        `代调 retrieve_knowledge 失败（不影响主链路）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return forcedRetrieveText;
  }

  /**
   * 收尾（工程债 5.2 从 `streamChatInner` 抽出）：引用过滤 → data-sources →
   * usage/finish → 落库 → 记忆管线 → 追问。
   *
   * 抽出的原因：这一段是「回答已经生成完之后的所有副作用」，与循环、检索都没有关系。
   * 主方法里它原本占 120 行，读起来像第二个函数体。
   *
   * ⚠️ 顺序即语义，不要重排：
   * - `data-sources` 必须在 `finish` 之前（前端靠它渲染引用块）
   * - 追问必须在**落库之后**（工单 31 P4：finish 先发，别让追问挡收尾）
   */
  private async finishTurn(
    res: Response,
    ctx: {
      userId: string;
      sessionId: string;
      params: AiChatStreamParams;
      trace: ChatTrace;
      messageId: string;
      answer: string;
      sources: AiSourceDraft[];
      surfaceToPersist: Surface | null;
      citeFilter: CitationStreamFilter;
      userEvicted: unknown[];
      aborted: boolean;
      messages: Array<SystemMessage | HumanMessage | AIMessage | ToolMessage>;
    },
  ): Promise<void> {
    const {
      userId,
      sessionId,
      params,
      trace,
      messageId,
      answer,
      sources,
      surfaceToPersist,
      citeFilter,
      userEvicted,
      aborted,
      messages,
    } = ctx;

    // 5. 引用过滤（11 号工单阶段6：只下发被 [n] 引用的来源；无标记回退全量）→ data-sources
    const finalSources = filterCitedSources(answer, sources);
    this.emit(res, 'data-sources', { sources: finalSources });
    // 工单 24 P0：越界引用编号（引了 [n] 但本轮没有第 n 条来源）—— 只报不改正文
    const invalidCitations = findInvalidCitations(answer, sources.length);
    if (invalidCitations.length > 0) {
      this.logger.warn(
        `答案含越界引用编号 [${invalidCitations.join('],[')}]，本轮来源共 ${sources.length} 条`,
      );
    }
    if (citeFilter.droppedCount > 0) {
      this.logger.warn(
        `流式过滤丢掉了 ${citeFilter.droppedCount} 个越界引用编号 [${citeFilter.droppedList.join(',')}]（本轮来源 ${sources.length} 条）`,
      );
    }

    /**
     * 6. 推荐追问**移出关键路径**（工单 31 P4）。
     *
     * 实测：正文 6.5s 结束，`finish` 却在 14.5s —— 中间 8 秒全在等追问生成，
     * 用户看着「答完了但没结束」的转圈。追问是锦上添花，没理由让它挡住收尾。
     * 现在 finish 先发（suggestions 为空数组），落库后单独发 `data-suggestions`。
     */
    // 工单 24 §s09：把本轮各环节 token 用量下发给客户端汇总。
    // 只在采集开关打开时下发 —— 关闭时事件序列与改动前逐字节一致（验收标准 #7）。
    // 注意：Mem0 事实抽取是 `void ingestMem0()` 在响应结束后异步跑的，不在这份账单里。
    if (this.tracing.usageEnabled) {
      this.emit(res, 'usage', { entries: this.tracing.usageSnapshot() });
    }
    // 工单 13：附带 traceId（tracing 未启用时为 undefined，JSON 序列化时自动省略），供评测/前端关联
    this.emit(res, 'finish', {
      messageId,
      // 追问稍后经 data-suggestions 单独下发，见上方注释
      suggestions: [] as string[],
      traceId: trace.traceId(),
      // 工单 24 P0：越界编号随 finish 下发，前端/评测可直接统计（无越界时为空数组，省略）
      ...(invalidCitations.length > 0 ? { invalidCitations } : {}),
      // 被流式过滤器丢掉的越界编号数 —— 这才是「模型想编造几次」的真实计数
      ...(citeFilter.droppedCount > 0 ? { droppedCitations: citeFilter.droppedCount } : {}),
    });

    // 7. 持久化 assistant 消息（断连时也落库已生成部分）+ 记忆管线收尾（图3 第5/6步）
    const finalAnswer = answer || '（本次回答未生成内容）';
    // 工单 13：登记 trace 最终输出（回答正文 + 引用条数）
    trace.finish({ answer: finalAnswer, sources: finalSources.length });
    await this.sessions.appendMessage(
      sessionId,
      userId,
      'assistant',
      finalAnswer,
      finalSources,
      surfaceToPersist,
    );
    const evicted = await this.memoryCache.writeBack(userId, sessionId, {
      role: 'assistant',
      content: finalAnswer,
    });
    // 异步任务不阻塞响应：溢出增量摘要 + Mem0 事实分类写入（内部全降级）
    void this.memoryCache.summarizeOverflow(userId, sessionId, [
      ...(userEvicted as never[]),
      ...evicted,
    ]);
    void this.ingestMem0(userId, sessionId, params.content, finalAnswer);
    this.logger.log(
      `AI 对话完成 userId=${userId} session=${sessionId} answerLen=${answer.length} sources=${finalSources.length}`,
    );

    /**
     * 追问在**落库之后**生成：此时用户已经收到 finish，等待发生在后台。
     * 断连（aborted）时跳过 —— 别为已经关掉的页面花一次模型调用。
     */
    if (!aborted) {
      // 工单 32 追加段：追问的用量晚于首份账单（上面 usage 帧已序列化发出），
      // 只补发新增条目，`partial: true` 让消费方区分「首份账单」与「补充账单」。
      // 不能把首份 usage 挪到这里 —— 那等于把账单推回关键路径。
      const billedBefore = this.tracing.usageSnapshot().length;
      const suggestions = await this.models.generateSuggestions(messages).catch(
        () => FALLBACK_SUGGESTIONS,
      );
      const billedAfter = this.tracing.usageSnapshot();
      if (this.tracing.usageEnabled && billedAfter.length > billedBefore) {
        this.emit(res, 'usage', {
          entries: billedAfter.slice(billedBefore),
          partial: true,
        });
      }
      this.emit(res, 'data-suggestions', { messageId, suggestions });
    }
  }

  /**
   * 阶段1 意图路由 Planner（11 号工单）——一次轻量 LLM 调用完成五类意图分类、
   * 指代改写与建议检索词提炼；结果经 data-plan 下发并决定本轮工具门控。
   * 降级：解析失败/超时 → knowledge + 原问题 + needRetrieve=true（默认挂知识库检索）。
   */
  private async planIntent(
    question: string,
    history: Array<{ role: string; content: string }>,
  ): Promise<PlanResult> {
    const fallback: PlanResult = {
      intent: 'knowledge',
      rewrittenQuery: question,
      suggestedTerms: [],
      needRetrieve: true,
      isChitchat: false,
    };
    try {
      const model = this.models.buildUtilityModel(300, this.models.planTimeoutMs());
      const recent =
        history
          .slice(-6)
          .map(
            (h) =>
              `${h.role === 'user' ? '用户' : '助手'}：${h.content.slice(0, 200)}`,
          )
          .join('\n') || '（无）';
      const resp = await model.invoke([
        new SystemMessage(`你是意图路由与查询理解模块。结合最近对话判断当前问题，只输出 JSON：
{"intent":"chitchat|preference|knowledge|web|knowledge_then_web","rewritten_query":"...","suggested_terms":["词1","词2"],"needRetrieve":true/false,"isChitchat":true/false}
五类意图：
- chitchat 闲聊：寒暄/问候/无任务意图（不挂检索）
- preference 个人偏好：询问或表达对回答风格、格式等个人偏好（不挂检索）
- knowledge 知识库：企业制度/文档/流程等内部知识（挂知识库）
- web 联网：明确的公网/时效性问题（挂联网）
- knowledge_then_web 知识库不足再联网：优先查知识库、不够时再联网（两套都挂）
规则：
- rewritten_query：问题含指代（如"那这个谁负责"）时结合最近对话改写为独立完整的检索查询；否则=原问题
- suggested_terms：从问题提炼 2-4 个检索关键词（如"加班 餐补 制度"），闲聊可为 []
- 寒暄/闲聊：intent=chitchat，needRetrieve=false，isChitchat=true
- 通用常识、无需查企业知识库的问题：needRetrieve=false
- 其余：needRetrieve=true。只输出 JSON，不要输出其他内容`),
        new HumanMessage(`最近对话：\n${recent}\n\n当前问题：${question}`),
      ]);
      this.models.recordInvokeUsage('plan', resp, this.models.utilityModelName());
      const raw = typeof resp.content === 'string' ? resp.content : '';
      const match = raw.match(/\{[\s\S]*\}/);
      if (!match) throw new Error('意图路由解析失败');
      const parsed = JSON.parse(match[0]) as {
        intent?: unknown;
        rewritten_query?: unknown;
        suggested_terms?: unknown;
        needRetrieve?: unknown;
        isChitchat?: unknown;
      };
      const rawIntent = typeof parsed.intent === 'string' ? parsed.intent : '';
      const intent = (
        VALID_INTENTS.has(rawIntent) ? rawIntent : 'knowledge'
      ) as AgentIntent;
      return {
        intent,
        rewrittenQuery:
          typeof parsed.rewritten_query === 'string' &&
          parsed.rewritten_query.trim()
            ? parsed.rewritten_query.trim()
            : question,
        suggestedTerms: Array.isArray(parsed.suggested_terms)
          ? parsed.suggested_terms
              .filter(
                (s): s is string =>
                  typeof s === 'string' && s.trim().length > 0,
              )
              .map((s) => s.trim())
              .slice(0, 6)
          : [],
        needRetrieve: parsed.needRetrieve !== false,
        isChitchat: parsed.isChitchat === true || intent === 'chitchat',
      };
    } catch (err) {
      this.logger.warn(
        `意图路由降级(按知识库检索): ${err instanceof Error ? err.message : err}`,
      );
      return fallback;
    }
  }

  /** 阶段1 工具门控（11 号工单；12 号：kb 类意图补挂 retrieve_graph）——按五类意图决定本轮可用工具集 */
  private toolsForIntent(intent: AgentIntent): string[] {    switch (intent) {
      case 'chitchat':
      case 'preference':
        return [];
      case 'knowledge':
        return ['retrieve_knowledge', 'retrieve_graph', 'rewrite_query'];
      case 'web':
        return ['web_search', 'rewrite_query'];
      case 'knowledge_then_web':
        return [
          'retrieve_knowledge',
          'retrieve_graph',
          'rewrite_query',
          'web_search',
        ];
    }
  }

  /**
   * 阶段3 切题评估 Grader（11 号工单）——逐条评估资料与问题是否同一主题（四态）。
   * 返回 null = 评估降级，调用方按全量可用处理（可用性优先）；off_topic 不进上下文与引用池。
   */
  private async gradeChunks(
    question: string,
    chunks: Array<{ title: string; content: string }>,
  ): Promise<ChunkGrade[] | null> {
    if (chunks.length === 0) return [];
    try {
      const model = this.models.buildUtilityModel(500, this.models.gradeTimeoutMs());
      /**
       * 工单 33 P3：评估看到的正文必须与**进上下文的长度一致**。
       *
       * 此前 judge 只看前 300 字，而进上下文的是 500 字（chunk 上限也是 500）——
       * 判「不切题」时依据比模型实际能用到的信息少 40%，off_topic 误杀即资料丢失。
       */
      const list = chunks
        .map((c, i) => `[${i}] ${c.title}\n${c.content.slice(0, KNOWLEDGE_CONTENT_SLICE)}`)
        .join('\n\n');
      const resp = await model.invoke([
        new SystemMessage(`你是切题评估模块。判断每条资料与问题是否同一主题，只输出 JSON：{"grades":[{"index":0,"grade":"on_topic"}]}
grade 取值：
- on_topic 切题：与问题同一主题，可作为回答依据
- partial 部分相关：沾边但信息可能不足
- off_topic 不切题：与问题无关，不能当制度依据
对每条资料的 index 都输出一个 grade。只输出 JSON，不要输出其他内容。`),
        new HumanMessage(`问题：${question}\n\n资料：\n${list}`),
      ]);
      this.models.recordInvokeUsage('grade', resp, this.models.utilityModelName());
      const raw = typeof resp.content === 'string' ? resp.content : '';
      const match = raw.match(/\{[\s\S]*\}/);
      if (!match) throw new Error('切题评估解析失败');
      const parsed = JSON.parse(match[0]) as {
        grades?: Array<{ index?: unknown; grade?: unknown }>;
      };
      const map = new Map<number, ChunkGrade>();
      for (const g of Array.isArray(parsed.grades) ? parsed.grades : []) {
        const idx = Number(g.index);
        const grade = typeof g.grade === 'string' ? g.grade : '';
        if (
          VALID_GRADES.has(grade) &&
          Number.isInteger(idx) &&
          idx >= 0 &&
          idx < chunks.length
        ) {
          map.set(idx, grade as ChunkGrade);
        }
      }
      // 未覆盖的条目按 partial（进上下文但视为信息可能不足）
      return chunks.map((_, i) => map.get(i) ?? 'partial');
    } catch (err) {
      this.logger.warn(
        `切题评估降级(全量可用): ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
  }

  /**
   * 前置管线 KB 检索（阶段2+3：混合检索 + 切题评估）：与 retrieve_knowledge 共用引用登记
   * （全局 [n] 编号），off_topic 剔除不进上下文；异常静默降级为空，评估失败全量可用。
   */
  private async pipelineKbSearch(
    res: Response,
    query: string,
    question: string,
    sources: AiSourceDraft[],
    scope?: VisibilityScope,
  ): Promise<{
    items: Array<{
      documentId: string;
      documentTitle: string;
      excerpt: string;
      /** 完整 chunk 正文（excerpt 仅 120 字供前端卡片显示；评测/详情需要全文） */
      content: string;
    }>;
    text: string;
  }> {
    try {
      const { items } = await this.ragSearch.search(query, 5, true, scope);
      if (items.length === 0) return { items: [], text: '' };
      this.emit(res, 'data-status', { stage: 'grade', text: '评估资料...' });
      const grades = await this.gradeChunks(
        question,
        items.map((it) => ({ title: it.doc_title, content: it.content })),
      );
      const kept = items.filter(
        (_, i) => grades === null || grades[i] !== 'off_topic',
      );
      const dropped = items.length - kept.length;
      this.emit(res, 'data-status', {
        stage: 'grade',
        text:
          grades === null
            ? '切题评估降级，资料全量可用'
            : dropped > 0
              ? `切题评估完成：可用 ${kept.length} 条 · 剔除不切题 ${dropped} 条`
              : `切题评估完成：${kept.length} 条均切题`,
      });
      /**
       * 切题评估结构化事件：`data-status` 只说「剔除 N 条」，看不到是哪些文档被判不切题。
       * 面板要能把「召回 5 篇 → 可用 1 篇」的过程摊开，所以单独下发一次。
       * 先于 `data-retrieve` 发：时间轴上评估在检索之前，且 retrieve 只带过滤后的结果。
       *
       * ⚠️ 必须在 `kept.length === 0` 的早退**之前**发：全量被判不切题正是最需要展示的
       * 场景（召回 5 篇 → 可用 0 篇），早退会把这张卡整个吞掉。
       */
      this.emit(res, 'data-grade', {
        total: items.length,
        kept: kept.length,
        dropped,
        degraded: grades === null,
        /** 逐条判定（过滤前的全量，按检索顺序）；grade=null 表示本轮降级未评 */
        grades: items.map((it, i) => ({
          index: i,
          title: it.doc_title,
          docId: it.doc_id,
          grade: grades === null ? null : grades[i],
        })),
      });
      if (kept.length === 0) return { items: [], text: '' };

      const outItems: Array<{
        documentId: string;
        documentTitle: string;
        excerpt: string;
        content: string;
      }> = [];
      const lines: string[] = [];
      for (const it of kept) {
        const n = createSourceRegistry(sources).register({
          kind: 'knowledge',
          title: it.doc_title,
          ref: it.doc_id,
          excerpt: it.content.slice(0, EXCERPT_LEN),
          heading: null,
        });
        outItems.push({
          documentId: it.doc_id,
          documentTitle: it.doc_title,
          excerpt: it.content.slice(0, EXCERPT_LEN),
          content: it.content,
        });
        // 送给模型的正文剥掉章节序号：`## 三、` 会被当成引用编号写成 `[3]`（见 context-text.ts）
        lines.push(
          `[${n}] ${it.doc_title}\n${stripHeadingOrdinals(it.content).slice(0, KNOWLEDGE_CONTENT_SLICE)}`,
        );
      }
      return { items: outItems, text: lines.join('\n\n') };
    } catch (err) {
      this.logger.warn(
        `前置 KB 检索降级: ${err instanceof Error ? err.message : err}`,
      );
      return { items: [], text: '' };
    }
  }

  /** 上下文组合（图3 第4步）：人设 → 记忆 → 摘要 → 检索资料，全部并入 system */
  private buildSystemContext(
    memHits: Mem0Hit[],
    summary: string,
    kbText: string,
    intent: AgentIntent,
  ): string {
    const sections: string[] = [SYSTEM_PROMPT, INTENT_DIRECTIVES[intent]];
    if (memHits.length > 0) {
      const userMem = memHits.filter((m) => m.layer === 'user');
      const sessionMem = memHits.filter((m) => m.layer === 'session');
      if (userMem.length > 0) {
        sections.push(
          `【用户长期记忆】\n${userMem.map((m) => `- ${m.text}`).join('\n')}`,
        );
      }
      if (sessionMem.length > 0) {
        sections.push(
          `【当前会话记忆】\n${sessionMem.map((m) => `- ${m.text}`).join('\n')}`,
        );
      }
    }
    if (summary) sections.push(`【早期对话摘要】\n${summary}`);
    if (kbText) sections.push(`【知识库检索资料】\n${kbText}`);
    return sections.join('\n\n');
  }

  /**
   * Mem0 事实分类写入（图3 第6步，异步不阻塞）：单次 LLM 调用分类+抽取一体，
   * 用户层事实（不带 run_id）与会话层事实（带 run_id）分组写入；失败仅记日志。
   */
  private async ingestMem0(
    userId: string,
    sessionId: string,
    question: string,
    answer: string,
  ): Promise<void> {
    if (!this.mem0.available) return;
    try {
      const model = this.models.buildUtilityModel(300, 10000);
      const resp = await model.invoke([
        new SystemMessage(`你是记忆抽取分类器。判断这轮问答是否包含值得记住的「用户事实」，只输出 JSON：{"facts":[{"text":"简体中文短句","layer":"user"或"session"}]}
- layer=user：跨会话有效的用户身份/岗位/团队/回答偏好/长期约束
- layer=session：仅本会话有效的任务/进度/待办
- 不写入：寒暄闲聊；文档、知识库或网络搜索中提到的知识（制度、负责人等，不能当用户画像）；无新事实时 facts=[]
- text 必须是简体中文短句（抽取的事实，不是聊天原文）`),
        new HumanMessage(`用户：${question}\n助手：${answer.slice(0, 1000)}`),
      ]);
      // 记忆抽取在响应结束后异步跑，不计入下发给客户端的 usage 事件，但服务端可见
      this.models.recordInvokeUsage('memory', resp, this.models.utilityModelName());
      const raw = typeof resp.content === 'string' ? resp.content : '';
      const match = raw.match(/\{[\s\S]*\}/);
      if (!match) return;
      const parsed = JSON.parse(match[0]) as {
        facts?: Array<{ text?: unknown; layer?: unknown }>;
      };
      const facts = (parsed.facts ?? []).filter(
        (f): f is { text: string; layer: string } =>
          typeof f.text === 'string' && f.text.trim().length > 0,
      );
      if (facts.length === 0) return;
      const toMsgs = (arr: typeof facts) =>
        arr.map((f) => ({ role: 'user', content: f.text.trim() }));
      const userFacts = toMsgs(facts.filter((f) => f.layer === 'user'));
      const sessionFacts = toMsgs(facts.filter((f) => f.layer !== 'user'));
      if (userFacts.length > 0) await this.mem0.add(userFacts, userId);
      if (sessionFacts.length > 0)
        await this.mem0.add(sessionFacts, userId, sessionId);
      this.logger.log(
        `Mem0 记忆写入 user=${userFacts.length} session=${sessionFacts.length}`,
      );
    } catch (err) {
      this.logger.warn(
        `Mem0 抽取/写入降级(本轮不写): ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /** 代调检索用的 query：优先模型给的建议检索词，其次改写句，最后原问题 */
  private buildForceQuery(plan: PlanResult, question: string): string {
    if (plan.suggestedTerms.length > 0) return plan.suggestedTerms.join(' ');
    return plan.rewrittenQuery || question;
  }

  /**
   * 装配工具依赖（工单 23）。
   *
   * 每次请求新建：`sources` 是本次请求的引用池，`res` 绑定本次 SSE 流。
   * 工具层因此没有请求级状态，可独立单测。
   */
  private toolDeps(res: Response, sources: AiSourceDraft[], scope?: VisibilityScope): ToolDeps {
    return {
      rag: this.ragSearch,
      kg: this.kg,
      scope,
      grader: (question, chunks) => this.gradeChunks(question, chunks),
      sources: createSourceRegistry(sources),
      events: {
        status: (stage, text) => this.emit(res, 'data-status', { stage, text }),
      },
      logger: this.logger,
      config: {
        excerptLen: EXCERPT_LEN,
        tavilyApiKey: this.config.get<string>('TAVILY_SEARCH'),
      },
    };
  }

  /**
   * 阶段2+3 捆绑工具 retrieve_knowledge（11 号工单，工单 23 起实现下沉到 tools/）：
   * 混合检索（仅可见文档）+ 自动切题评估，返回评估结论与切题资料（全局 [n] 编号，
   * 与 data-sources 序号一致）；09 号工单 scope 过滤保留。
   *
   * 本方法只保留 tool() 的模型可见契约（name / description / schema），**一字不改** ——
   * 契约散进 tools/ 会失去唯一注册表。
   */
  private makeRetrieveTool(
    res: Response,
    sources: AiSourceDraft[],
    question: string,
    scope?: VisibilityScope,
  ) {
    const deps = this.toolDeps(res, sources);
    return tool(
      (input: { query: string }) =>
        retrieveKnowledge(input, { question, scope }, deps),
      {
        name: 'retrieve_knowledge',
        description:
          '检索企业内部知识库并自动做切题评估（BM25+向量混合检索、仅当前用户可见文档），返回评估结论与按全局编号的切题资料；回答企业内部制度/文档/知识类问题时优先使用',
        schema: z.object({ query: z.string().describe('检索关键词或问题') }),
      },
    );
  }

  /**
   * 阶段4 环内改写工具 rewrite_query（11 号工单，工单 23 起实现下沉到 tools/）：
   * 依据不足原因与新检索词换一种问法再查；是否改写、用什么词由模型自主决定，
   * 全轮最多 1 次（预算在循环中强制）。
   */
  private makeRewriteTool(res: Response, sources: AiSourceDraft[]) {
    const deps = this.toolDeps(res, sources);
    return tool(
      (input: { reason: string; terms: string[] }) => rewriteQuery(input, deps),
      {
        name: 'rewrite_query',
        description:
          '对检索词进行改写后重新检索（评估不足/无结果时使用，每轮最多 1 次）。是否改写、用什么词由你自主决定',
        schema: z.object({
          reason: z
            .string()
            .describe('不足原因（如：上次检索词没命中、只找到部分信息）'),
          terms: z.array(z.string()).describe('新的检索关键词列表（2-4 个词）'),
        }),
      },
    );
  }

  /** Web 搜索工具（Tavily，v2：返回 results 含 title/url；未配 key/超时/异常降级）—— 工单 23 起实现下沉到 tools/ */
  private makeWebTool(res: Response, sources: AiSourceDraft[]) {
    const deps = this.toolDeps(res, sources);
    return tool((input: { query: string }) => webSearch(input, deps), {
      name: 'web_search',
      description: '搜索公网信息（时效性/外部知识），仅在知识库无法回答时使用',
      schema: z.object({ query: z.string().describe('搜索关键词') }),
    });
  }

  /**
   * 图谱检索工具 retrieve_graph（12 号工单，工单 23 起实现下沉到 tools/）：
   * 调 kgService.searchGraph 查实体关系子图，每条 RELATED_TO 三元组登记一条 kind='graph' 来源
   * （参与全局 [n] 编号），并返回 entities/relations 供循环 emit data-graph；
   * 不过 Grader（子串精确命中噪音低，topK 截断直进）；Neo4j 不可用/查询失败降级为提示文本，流不中断。
   */
  private makeGraphTool(res: Response, sources: AiSourceDraft[], scope?: VisibilityScope) {
    const deps = this.toolDeps(res, sources, scope);
    return tool((input: { query: string }) => retrieveGraph(input, deps), {
      name: 'retrieve_graph',
      description:
        '检索企业知识图谱中的实体关系子图（人/组织/技术/术语等实体及其关联），适合回答「实体之间的关系、谁审批、谁归属哪个流程」类问题；作为文档检索的补充',
      schema: z.object({ query: z.string().describe('实体名或关系关键词') }),
    });
  }

  private writeSseHeaders(res: Response): void {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
  }

  /** v2 单通道事件：`data: {"type":"...","data":{...}}\n\n`（对齐 AI SDK UIMessage Stream Protocol） */
  private emit(
    res: Response,
    type: AiStreamEvent,
    data: Record<string, unknown>,
  ): void {
    res.write(`data: ${JSON.stringify({ type, data })}\n\n`);
  }

  /**
   * 下发 surface（生成式 UI 的界面蓝图）。
   *
   * 校验不通过时**静默降级**：只记 warn，不阻塞对话，也不下发半个界面。
   * 前端在这种情况下退回旧 data-* 分支，用户看到的东西不会比改造前少。
   */
  private emitSurface(res: Response, surface: Surface): Surface | null {
    const result = validateSurface(surface, CATALOG);
    if (!result.ok || !result.surface) {
      this.logger.warn(
        `surface 校验失败，降级为旧事件渲染: ${result.dropped
          .map((d) => `${d.id}(${d.reason})`)
          .join('; ')}`,
      );
      return null;
    }
    if (result.dropped.length > 0) {
      // 局部丢弃：父级继续渲染，只少了坏掉的子树
      this.logger.warn(
        `surface 部分节点被丢弃: ${result.dropped
          .map((d) => `${d.id}(${d.reason})`)
          .join('; ')}`,
      );
    }
    this.emit(res, 'data-surface', { surface: result.surface });
    // 返回已校验的成品：调用方据此决定是否随消息落库（坏 surface 不写库）
    return result.surface;
  }
}
