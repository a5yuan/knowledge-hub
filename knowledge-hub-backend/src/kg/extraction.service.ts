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

/**
 * 抽取 prompt。
 *
 * ## 为什么必须给制度类文本单独一条（工单 26 §遗留，2026-12-04 复核）
 *
 * 旧版第 5 条是「没有可抽取的内容时返回空数组」—— 这句话对制度文本是个**逃生出口**：
 * 制度文档以流程、职责、阈值为主，没有密集的专有名词，模型扫一眼就判定「无内容」。
 * 实测（同一份正文、同一模型、同一 schema，各跑 3 次）：
 *
 * | 文档 | 旧 prompt | 加制度指引 |
 * |---|---|---|
 * | 考勤与加班餐补制度 | **0 / 0 / 0**（每次 ~0.6s 就空返回） | 10 实体 |
 * | 数据安全与权限管理规范 | 3 / **0** / 3 | 6 实体 |
 * | 项目立项与审批流程 | 5 / 5 / 5 | 8 实体 |
 *
 * 考勤文档图谱里的 Document + Chunk 都在、`MENTIONS` 边为 0，正是「抽取稳定返回空数组」
 * 落库后的样子 —— 不是消息丢了（H1 排除），也不是写入失败（H3 排除）。
 *
 * ## 两条硬约束
 *
 * 1. **只描述类别，绝不举例**。第一版曾写成「岗位与角色：报销人、部门经理、财务审核员」，
 *    结果模型把 prompt 里的示例当成文档内容抽出来（数据安全规范里凭空冒出
 *    `财务部`/`报销单`/`费用台账`），典型的示例污染。
 * 2. **类别必须映射到实体类型**。只给类别不给类型时，模型把 `CTO`/`立项申请单`
 *    统统丢进 `other`（实测），而 `/kg` 按 person/org 精确匹配过滤 ——
 *    类型漂移会让这些实体在按类型检索时反而消失。
 */
const SYSTEM_PROMPT = `你是企业知识库的知识图谱构建助手。从给定的文档片段中抽取实体和实体间关系。

要求：
1. 实体类型限定为：person(人物)、org(组织)、tech(技术)、location(地点)、term(术语)、other(其他)
2. 只抽取文本中明确出现的实体，不要编造；实体名保持原文写法
3. 关系的 source 和 target 必须出自本次抽取的 entities 列表
4. relation 用简短动词短语（如：隶属、参与、使用、研发、任职）
5. **每个实体都必须填 description**：用本片段里对该实体的描述，一句话（不超过 40 字），
   取自原文而非编造；片段里确实没有任何描述时留空字符串，不要填"未知"之类的占位词
6. 企业制度、流程、规范类文本，下列类别**都算有效实体，不要因为"不是专有名词"就跳过**，
   文中出现几个就抽几个（同时按括号里的类型归类）：
   - 岗位与角色：承担某项职责的主体（person）
   - 组织与部门（org）
   - 单据、表单与台账（term）
   - 制度概念与分类：等级、类型、额度这类抽象制度名词（term）
7. 制度文本的实体密度高于叙述文本，同一段落常含多个角色与单据，逐一提炼
8. 只有整段确实不含任何名词性内容时才返回空数组；有具体规定、职责或阈值的段落不算空`;

/**
 * 零产出补抽时要追加的指令（见 `extract()`）。
 *
 * 只在**第一次抽取返回 0 个实体**时追加，正常路径不受影响。
 * 实测同一 prompt、同一 temperature=0 重跑仍可能给出不同结果（数据安全规范 3/0/3），
 * 所以空返回不等于「这段文本真的没有实体」，值得带更强的指令再要一次。
 */
const EMPTY_YIELD_RETRY_HINT = `

补充说明：上一次对这段文本的抽取结果是 0 个实体。请重新逐句通读：
制度、流程、规范类文本通常包含岗位角色、组织部门、单据台账与制度名词，
把它们明确出现的全部列出；并检查是否漏掉了关系（谁审批谁、谁归档什么）。`;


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
   *
   * **零产出补抽一次**（工单 26）：制度类文本会被模型判成「无可抽取内容」整篇空返回
   * （实测考勤制度 3 次全空）。空返回既可能是文本真的没有名词性内容，也可能是模型漏了 ——
   * 两者从结果上看不出区别，所以带更强指令再要一次。补抽只在第一次为 0 时发生，
   * 正常路径的调用次数与耗时不变。
   */
  async extract(text: string): Promise<Extraction> {
    const first = this.postProcess(await this.invoke(SYSTEM_PROMPT, text));
    if (first.entities.length > 0) return first;

    try {
      const retried = this.postProcess(
        await this.invoke(SYSTEM_PROMPT + EMPTY_YIELD_RETRY_HINT, text),
      );
      if (retried.entities.length > 0) {
        this.logger.log(
          `抽取零产出已补抽命中：实体=${retried.entities.length} 关系=${retried.relations.length} 字数=${text.length}`,
        );
        return retried;
      }
      this.logger.warn(`抽取零产出且补抽仍为空 字数=${text.length}`);
    } catch (err) {
      this.logger.warn(`抽取零产出，补抽失败：${(err as Error).message}`);
    }
    return first;
  }

  /** 单次模型调用 + 硬超时 */
  private async invoke(systemPrompt: string, text: string): Promise<Extraction> {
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
      return await Promise.race([
        chain.invoke([new SystemMessage(systemPrompt), new HumanMessage(text)]),
        timeout,
      ]);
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
