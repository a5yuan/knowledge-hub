/**
 * 模型构建（工程债 5.2 从 `ai-agent.service.ts` 抽出）。
 *
 * 抽出的原因：主模型 / 轻量模型 / 追问模型的构造参数一共有 7 个环境变量和一堆
 * 「为什么这么传」的历史注释，它们与编排流程没有关系。收在一个类里之后：
 * - service 只剩 `this.models.buildModel(params)` 这样的调用
 * - 「改超时/换供应商」的 diff 不会再混进 RAG 链路里
 *
 * 行为零变化：方法体逐行搬运，只把 `this.config` / `this.tracing` 换成构造入参。
 */
import { ConfigService } from '@nestjs/config';
import { ChatOpenAI } from '@langchain/openai';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import type { AIMessage, ToolMessage } from '@langchain/core/messages';
import type { TracingService } from '../observability/tracing.service';
import type { AiChatStreamParams } from './ai-agent.service';

/** 追问生成用的消息数组（与 service 的 messages 同形） */
type SuggestionMessages = Array<
  SystemMessage | HumanMessage | AIMessage | ToolMessage
>;

/**
 * 模型构建器。一次请求一个实例（无状态，纯装配）。
 */
export class AgentModelFactory {
  constructor(
    private readonly config: ConfigService,
    private readonly tracing: TracingService,
  ) {}

  /** 按请求参数构建模型（enableThinking → qwen-plus-latest + enable_thinking 透传） */
  buildModel(params: AiChatStreamParams): ChatOpenAI {
    const thinking = params.enableThinking === true;
    const base = {
      /**
       * `apiKey` 才是 @langchain/openai v1 真正读取的字段；`openAIApiKey` 在该版本被忽略，
       * 之前一直能用是因为 process.env.OPENAI_API_KEY 恰好与配置同值。
       * 一旦给轻量模型配独立供应商（键不同），只传 openAIApiKey 会静默回落到 env 的旧 key → 401。
       */
      apiKey: this.config.get<string>('OPENAI_API_KEY'),
      openAIApiKey: this.config.get<string>('OPENAI_API_KEY'),
      temperature: thinking ? undefined : (params.temperature ?? 0.3),
      /**
       * 工单 31 P4：主回答模型显式给超时。
       *
       * 此前只有轻量模型配了 timeout —— 主模型上游卡住时，SSE 连接和额度一起挂住，
       * 客户端只能等到自己超时。120s 是「长回答 + 工具循环」的上界，超过就没有意义了。
       */
      configuration: {
        baseURL: this.config.get<string>('EMBEDDING_BASE_URL'),
        timeout: Number(this.config.get('LLM_TIMEOUT_MS', 120_000)),
      },
      // 工单 13：构造器级回调，本轮所有模型调用（含多步 Agent 循环）自动进同一 trace
      callbacks: this.tracing.current(),
      // 工单 24 §s09：显式要求最后一帧带 usage。@langchain/openai 的 streamUsage 默认已开，
      // 这里写出来是为了「不依赖默认值」—— 只在开关打开时传，关闭时请求体与改动前逐字节一致。
      ...(this.tracing.usageEnabled
        ? { streamOptions: { include_usage: true } }
        : {}),
    };
    const modelName = this.resolveChatModelName(params);
    // dashscope compatible-mode：thinking 经 modelKwargs 合入请求体顶层 enable_thinking（LangChain 无 extraBody 字段；thinking 模式下 temperature 不生效，不传）
    const ctorArgs = thinking
      ? { ...base, modelName, modelKwargs: { enable_thinking: true } }
      : { ...base, modelName };
    return new ChatOpenAI(ctorArgs as never);
  }

  /** 主模型名（buildModel 与用量上报共用一处，避免两处漂移） */
  resolveChatModelName(params: AiChatStreamParams): string {
    return params.enableThinking === true
      ? 'qwen-plus-latest'
      : (params.model ?? this.config.get<string>('LLM_MODEL', 'qwen-plus'));
  }

  /**
   * 从一次非流式 `invoke()` 的返回值里取 token 用量并上报（工单 24 §s09）。
   * 取不到 usage 就静默跳过，不影响业务。
   */
  recordInvokeUsage(stage: string, resp: unknown, model: string): void {
    if (!this.tracing.usageEnabled) return;
    const um = (
      resp as {
        usage_metadata?: { input_tokens?: number; output_tokens?: number };
      }
    )?.usage_metadata;
    if (!um) return;
    this.tracing.recordUsage(stage, {
      model,
      input: um.input_tokens,
      output: um.output_tokens,
    });
  }

  /** 轻量模型名（工单 24 §s09：用量上报也要带同一个名字，避免与构建处漂移） */
  utilityModelName(): string {
    return this.config.get<string>('MEMORY_LLM_MODEL', 'qwen-turbo');
  }

  /**
   * 意图路由 / 切题评估的超时（毫秒）。
   *
   * 为什么要可配：这两个环节原来写死 5s，而 `MEMORY_LLM_MODEL`（qwen3.8-flash）
   * 频繁超过 5s。一旦超时，`planIntent` 直接 fallback 成 `knowledge`、
   * `gradeChunks` 直接放行全量资料 —— **约四分之一的轮次根本没做真正的判断**，
   * 且过程中不会报错，只在日志里留一行 WARN。
   *
   * 2026-10-21 实测：50 条 × 2 轮共 100 次请求，意图路由降级 27 次。
   * 放宽到 15s 后由 `PLAN_TIMEOUT_MS` 控制，默认 15s（代价是最慢轮次首字延迟变长）。
   */
  planTimeoutMs(): number {
    return Number(this.config.get('PLAN_TIMEOUT_MS', 15000));
  }

  /** 切题评估超时；默认保持原值 5s，可用 `GRADE_TIMEOUT_MS` 覆盖 */
  gradeTimeoutMs(): number {
    return Number(this.config.get('GRADE_TIMEOUT_MS', 5000));
  }

  /** 轻量工具模型（改写判断/摘要/记忆抽取共用）：MEMORY_LLM_MODEL 默认 qwen-turbo，快速失败 */
  buildUtilityModel(maxTokens: number, timeoutMs: number): ChatOpenAI {
    /**
     * 轻量模型可以走**独立端点**（`UTILITY_API_KEY` / `UTILITY_BASE_URL`），
     * 不填则回落到主端点（原行为）。用于「意图路由打算换更快的供应商」这类实验：
     * 只改这一段，主回答与向量化不受影响 —— 向量化必须留在 DashScope。
     */
    const utilityKey = this.config.get<string>('UTILITY_API_KEY');
    const utilityBase = this.config.get<string>('UTILITY_BASE_URL');
    return new ChatOpenAI({
      apiKey: utilityKey || this.config.get<string>('OPENAI_API_KEY'),
      openAIApiKey: utilityKey || this.config.get<string>('OPENAI_API_KEY'),
      modelName: this.utilityModelName(),
      /**
       * 默认 0.1。评测要可复现时设 `UTILITY_TEMPERATURE=0` ——
       * 意图路由/切题评估都是「输出 JSON 分类」任务，0.1 的采样会带来同题不同判，
       * 而这两个环节一旦判错，下游检索、引用、工具选择全链路都跟着变。
       */
      temperature: Number(this.config.get('UTILITY_TEMPERATURE', 0.1)),
      /**
       * qwen3.x 系列默认开启思考模式（返回 reasoning_content）。
       *
       * planner / grade 都是「输出结构化 JSON」的实时环节，思考链会把单次调用从 ~0.9s
       * 拖到 ~9s：grade 的 `GRADE_TIMEOUT_MS` 默认 5s 必然触发，等于降级了个寂寞。
       * 显式关闭。非 qwen3 端点（如 DeepSeek）不传，避免未知参数。
       *
       * 必须走 `modelKwargs`：实测顶层 `extra_body` 包裹无效（仍会思考 9s），
       * 而 `thinking_budget: 0` 会被上游判为非法参数（要求正整数）。
       */
      ...(this.utilityModelName().startsWith('qwen3')
        ? { modelKwargs: { enable_thinking: false } }
        : {}),
      maxTokens,
      maxRetries: 0,
      configuration: {
        baseURL: utilityBase || this.config.get<string>('EMBEDDING_BASE_URL'),
        timeout: timeoutMs,
      },
      // 工单 13：意图路由 / 切题评估 / 记忆抽取共用轻量模型，同样进本轮 trace
      callbacks: this.tracing.current(),
    } as never);
  }

  /** 基于最终 messages 生成 6 条推荐追问（非流式，失败由调用方兜底固定池） */
  async generateSuggestions(messages: SuggestionMessages): Promise<string[]> {
    /**
     * 工单 31 P4：推荐追问改用轻量模型 + 超时 + 不重试。
     *
     * 它此前用主模型（qwen-plus）、卡在 `finish` 之前，实测占单轮 token 的 14%，
     * 且用户要多等一次完整往返才收到结束事件。追问是「锦上添花」，没有理由用主模型的价。
     */
    /**
     * 默认用主模型：实测 `qwen3.7-flash` 生成 6 条追问要 16s（`qwen-plus` 是 2s），
     * 而 `qwen-turbo` 在本账号被限流（429）。追问已在关键路径之外，但 16s 会让它
     * 落到下一轮对话里，反而更糟 —— 宁可用 plus 换确定性。
     */
    const suggestionModelName = this.config.get<string>(
      'SUGGEST_LLM_MODEL',
      this.config.get<string>('LLM_MODEL', 'qwen-plus'),
    );
    const suggestionModel = new ChatOpenAI({
      apiKey: this.config.get<string>('OPENAI_API_KEY'),
      openAIApiKey: this.config.get<string>('OPENAI_API_KEY'),
      modelName: suggestionModelName,
      temperature: 0.8,
      maxTokens: 300,
      maxRetries: 0,
      configuration: {
        baseURL: this.config.get<string>('EMBEDDING_BASE_URL'),
        timeout: Number(this.config.get('SUGGEST_TIMEOUT_MS', 8_000)),
      },
      // 工单 13：推荐追问生成同样进本轮 trace
      callbacks: this.tracing.current(),
    });
    const resp = await suggestionModel.invoke([
      new SystemMessage(
        '根据对话内容，生成用户最可能继续追问的 6 个问题。只输出 JSON 数组，每项一个短句（15 字内），不要输出其他内容。',
      ),
      ...messages.slice(-4),
      new HumanMessage('请生成 6 条推荐追问。'),
    ]);
    this.recordInvokeUsage('suggestions', resp, suggestionModelName);
    const raw = typeof resp.content === 'string' ? resp.content : '';
    const match = raw.match(/\[[\s\S]*\]/);
    if (!match) throw new Error('suggestions 解析失败');
    const parsed = JSON.parse(match[0]) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0)
      throw new Error('suggestions 为空');
    return parsed.filter((s): s is string => typeof s === 'string').slice(0, 6);
  }
}
