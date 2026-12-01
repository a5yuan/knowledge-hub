import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ChatOpenAI } from '@langchain/openai';
import { SystemMessage, HumanMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import { Runnable } from '@langchain/core/runnables';
import { z } from 'zod';
import { isNoisyEntityName } from './entity-filter';

/** 实体类型枚举（去重键的一部分） */
export const ENTITY_TYPES = ['person', 'org', 'tech', 'location', 'term', 'other'] as const;

/** 实体/关系抽取结果 schema（structured output 约束返回 JSON 格式） */
export const ExtractionSchema = z.object({
  entities: z.array(
    z.object({
      name: z.string().describe('实体名称，如：张三、阿里巴巴、Vue'),
      type: z.enum(ENTITY_TYPES).describe('实体类型'),
      /**
       * 工单 34：**必须不是 optional**。
       *
       * `withStructuredOutput` 走 function calling，zod 的 `.optional()` 会让该字段
       * 从 tool 的 `required` 列表里消失，模型就不会填 —— 实测同一段文本、同一个 prompt：
       *   optional  → 9 个实体，0 个带 description
       *   必填      → 13 个实体，13 个带 description
       * 只改 prompt 不够，schema 必须一起改。允许空字符串表示"本片段没有描述"。
       */
      description: z.string().describe('用本片段原文对该实体的一句话描述（≤40 字）；确实没有则填空字符串'),
    }),
  ),
  relations: z.array(
    z.object({
      source: z.object({ name: z.string(), type: z.enum(ENTITY_TYPES) }),
      target: z.object({ name: z.string(), type: z.enum(ENTITY_TYPES) }),
      relation: z.string().describe('动词短语，如：隶属/参与/使用/研发'),
    }),
  ),
});

export type EntityRef = z.infer<typeof ExtractionSchema>['entities'][number];
export type Extraction = z.infer<typeof ExtractionSchema>;

const SYSTEM_PROMPT = `你是企业知识库的知识图谱构建助手。从给定的文档片段中抽取实体和实体间关系。

要求：
1. 实体类型限定为：person(人物)、org(组织)、tech(技术)、location(地点)、term(术语)、other(其他)
2. 只抽取文本中明确出现的实体，不要编造；实体名保持原文写法
3. 关系的 source 和 target 必须出自本次抽取的 entities 列表
4. relation 用简短动词短语（如：隶属、参与、使用、研发、任职）
5. **每个实体都必须填 description**：用本片段里对该实体的描述，一句话（不超过 40 字），
   取自原文而非编造；片段里确实没有任何描述时留空字符串，不要填"未知"之类的占位词
6. 没有可抽取的内容时返回空数组`;

/**
 * 实体/关系抽取服务（对应架构图"抽取实体""抽取关系"）
 * ChatOpenAI(qwen-plus) + withStructuredOutput，经 OpenAI 兼容端点调用（dashscope compatible-mode）
 */
@Injectable()
export class ExtractionService {
  private readonly logger = new Logger(ExtractionService.name);
  private chain?: Runnable<BaseMessage[], Extraction>;

  constructor(private readonly config: ConfigService) { }

  /** 懒初始化抽取链（首次调用时读取配置） */
  private getChain() {
    if (this.chain) return this.chain;
    const baseUrl = this.config.get<string>('EMBEDDING_BASE_URL');
    const model = this.config.get<string>('LLM_MODEL', 'qwen-plus');
    const apiKey = this.config.get<string>('OPENAI_API_KEY');
    if (!baseUrl || !apiKey) {
      throw new Error('抽取配置缺失，需设置 EMBEDDING_BASE_URL / OPENAI_API_KEY（复用向量化端点）');
    }
    /**
     * 必须给超时，否则一次卡住的抽取会**停摆整个 kg.queue**。
     *
     * 实测（2026-11-30）：重建 6 篇文档，第一篇 20 个分块跑完后，第二块的调用
     * 5 分钟零输出 —— 消费是串行的，后面的消息全部排队不动，没有任何错误日志。
     * 与 `ai-agent` 的轻量模型同一处理：显式 timeout + 不重试（失败要让 MQ 层
     * 看见并走重试/对账，而不是静默挂着）。
     */
    const timeoutMs = Number(this.config.get('KG_EXTRACT_TIMEOUT_MS', 45_000));
    const chat = new ChatOpenAI({
      openAIApiKey: apiKey,
      modelName: model,
      temperature: 0,
      maxRetries: 0,
      configuration: { baseURL: baseUrl, timeout: timeoutMs },
    });
    this.chain = chat.withStructuredOutput(ExtractionSchema) as unknown as Runnable<BaseMessage[], Extraction>;
    return this.chain;
  }

  /**
   * 抽取单个文本块的实体与关系，含脏数据过滤与去重。
   *
   * **硬超时**：`configuration.timeout` 实测拦不住卡死的请求（设 90s 仍然 12 分钟无返回），
   * 而 kg.queue 是串行消费 —— 一条卡住就等于后面所有文档的图谱永久排队。
   * 这里用 `Promise.race` 在外面兜一层，不依赖 SDK 的超时语义。
   * 被放弃的请求仍在后台跑完（无法真正中断），但队列不会再被它堵住。
   */
  async extract(text: string): Promise<Extraction> {
    const chain = this.getChain();
    const timeoutMs = Number(this.config.get('KG_EXTRACT_TIMEOUT_MS', 45_000));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`抽取硬超时 ${timeoutMs}ms（文本 ${text.length} 字）`)),
        timeoutMs,
      );
    });
    try {
      const raw = await Promise.race([
        chain.invoke([new SystemMessage(SYSTEM_PROMPT), new HumanMessage(text)]),
        timeout,
      ]);
      return this.postProcess(raw);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 代码侧兜底：实体名质量过滤 → 按 name+type 去重 → 关系两端必须存在于**保留后**的实体列表、去重、去掉自环 */
  private postProcess(raw: Extraction): Extraction {
    const entities: EntityRef[] = [];
    const seen = new Set<string>();
    let noisy = 0;
    for (const e of raw.entities) {
      // 工单 26 §B：数量短语/裸年份不当实体（`1 家`/`30 个以上`/`2026 年`）
      if (isNoisyEntityName(e.name)) {
        noisy += 1;
        continue;
      }
      const key = `${e.type}|${e.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entities.push(e);
    }
    if (noisy > 0) {
      this.logger.log(`抽取结果过滤噪声实体 ${noisy} 个（数量短语/裸年份）`);
    }
    /**
     * ⚠️ 去重键必须从**过滤后**的 entities 重建：
     * 若沿用过滤前的名单，指向被丢弃实体的关系会通过校验，最终在 Neo4j 里悬空。
     */
    const entityKeys = new Set(entities.map((e) => `${e.type}|${e.name}`));
    const relations = raw.relations.filter((r) => {
      if (!entityKeys.has(`${r.source.type}|${r.source.name}`)) return false;
      if (!entityKeys.has(`${r.target.type}|${r.target.name}`)) return false;
      if (r.source.name === r.target.name && r.source.type === r.target.type) return false;
      return true;
    });
    return { entities, relations };
  }
}
