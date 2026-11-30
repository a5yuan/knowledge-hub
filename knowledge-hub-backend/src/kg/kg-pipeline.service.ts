import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import {
  DocumentContent,
  DocumentContentDocument,
} from '../document/schemas/document-content.schema';
import { DocumentPublishPayload, MqService, QUEUE_KG } from '../mq/mq.service';
import { chunkMarkdown } from '../pipeline/chunker';
import { ExtractionService } from './extraction.service';
import type { Extraction } from './extraction.service';
import { KgService } from './kg.service';

/**
 * KG 管线消费者（对应架构图"KG 管道（知识图谱）"：监听 RabbitMQ kg 队列）
 * 文档快照 → 分块 → 抽取实体/关系 → 构建图谱 → 存入 Neo4j
 */
@Injectable()
export class KgPipelineService implements OnModuleInit {
  private readonly logger = new Logger(KgPipelineService.name);

  constructor(
    @InjectModel(DocumentContent.name)
    private readonly contentModel: Model<DocumentContentDocument>,
    private readonly mq: MqService,
    private readonly kg: KgService,
    private readonly extraction: ExtractionService,
    private readonly config: ConfigService,
  ) { }

  /** 监听 kg 队列（mq 模块负责重连与 ack） */
  onModuleInit(): void {
    void this.mq.consume(QUEUE_KG, async (payload) => {
      await this.process(payload as DocumentPublishPayload);
    });
  }

  /** 单条发布消息的完整管线，任一步抛错由 mq 模块记日志并 ack */
  private async process(payload: DocumentPublishPayload): Promise<void> {
    const docId = payload?.docId;
    if (!docId) {
      this.logger.warn('kg 消息缺少 docId，跳过');
      return;
    }

    // 1. 文档快照：查 Mongo 正文
    const content = await this.contentModel.findOne({ documentId: docId, deleted: false });
    if (!content || content.parse_state !== 'success' || !content.content) {
      this.logger.warn(
        `文档不可构建图谱，跳过 docId=${docId} parse_state=${content?.parse_state ?? 'not_found'}`,
      );
      return;
    }

    // 2. 分块（复用 RAG chunkMarkdown，与向量块一一对应）
    const maxChars = Number(this.config.get<number>('RAG_CHUNK_MAX_CHARS', 500));
    const chunks = await chunkMarkdown(content.content, maxChars);
    if (!chunks.length) {
      this.logger.warn(`正文分块为空，跳过 docId=${docId}`);
      return;
    }
    this.logger.log(`KG 分块完成 docId=${docId} 块数=${chunks.length} maxChars=${maxChars}`);

    /**
     * 3. 逐块抽取实体与关系（串行，prefetch=1 天然限流）
     *
     * 工单 30/31：单块失败**不拖垮整篇**。此前一个分块硬超时会让整篇文档重建失败，
     * 结果是该文档在图谱里既没有新数据、也看不到失败（消息被 ack）。现在降级为空抽取，
     * 文档照常进图，日志里逐块标明耗时与失败位置。
     */
    const extractions: Extraction[] = [];
    let failedChunks = 0;
    for (const chunk of chunks) {
      const startedAt = Date.now();
      try {
        const ex = await this.extraction.extract(chunk.content);
        this.logger.log(
          `KG 抽取 chunk docId=${docId} index=${chunk.index} 耗时=${Date.now() - startedAt}ms 实体=${ex.entities.length} 关系=${ex.relations.length}`,
        );
        extractions.push(ex);
      } catch (err) {
        failedChunks += 1;
        this.logger.warn(
          `KG 抽取失败 docId=${docId} index=${chunk.index} 耗时=${Date.now() - startedAt}ms 字数=${chunk.content.length} 降级为空: ${(err as Error).message}`,
        );
        extractions.push({ entities: [], relations: [] });
      }
    }
    if (failedChunks > 0) {
      this.logger.warn(
        `KG 抽取部分失败 docId=${docId} 失败块=${failedChunks}/${chunks.length} —— 该文档图谱不完整，重建可重试`,
      );
    }
    const entityCount = extractions.reduce((s, e) => s + e.entities.length, 0);
    const relationCount = extractions.reduce((s, e) => s + e.relations.length, 0);
    this.logger.log(
      `KG 实体关系抽取完成 docId=${docId} 块数=${chunks.length} 实体=${entityCount} 关系=${relationCount}`,
    );
    /**
     * 工单 26 §A：零产出必须是 WARN 而不是静默。
     *
     * 管线此前只有成功路径打 LOG —— 文档抽不出实体会「正常完成」且无痕迹，
     * 图谱检索对该文档永久无效，却没人能从日志里看出来。
     */
    if (entityCount === 0) {
      this.logger.warn(
        `KG 抽取零产出 docId=${docId} 块数=${chunks.length} —— 文档已写入图谱但无任何实体，图谱检索对该文档无效`,
      );
    }

    // 4. 构建图谱并写入 Neo4j（先删后写幂等）
    /**
     * 工单 29：归属与可见性随消息负载带进来（`dispatchPublish` / `reindex-doc.mjs`
     * 都投这四个字段）。落到 Document 节点上，查询侧才有判据可用。
     */
    await this.kg.rebuildGraph({
      docId,
      title: payload.title ?? '',
      chunks,
      extractions,
      visibility: {
        authorId: payload.authorId ?? null,
        teamId: payload.teamId ?? null,
        status: payload.status ?? 1,
        isPublic: payload.isPublic ?? false,
      },
    });
    this.logger.log(`KG 管线完成 docId=${docId}`);
  }
}
