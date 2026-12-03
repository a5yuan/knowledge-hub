import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DocumentIndexPayload,
  MqService,
  QUEUE_DOC_SEARCH,
} from '../mq/mq.service';
import { DocIndexService } from '../es/doc-index.service';
import { KhDocument } from '../document/entities/document.entity';
import { STATUS_PUBLISHED } from '../document/document.service';

/**
 * Search 消费者（对应架构图"Search 消费者 监听 kh.document.search.queue"）
 * 处理 INDEX 消息（整篇元数据 + 正文）→ 创建/更新 ES 文档索引 kh_document
 * 消息体已含整篇快照，无需回查数据库（与 RAG 消费者查库模式不同）
 */
@Injectable()
export class SearchIndexService implements OnModuleInit {
  private readonly logger = new Logger(SearchIndexService.name);

  constructor(
    private readonly mq: MqService,
    private readonly docIndex: DocIndexService,
    /**
     * 工单 35：消息可能早于归档/下架发出，到达时文档已离开发布态。
     * PG 是真相源，写入前必须按当前 status/deleted 判定，不能信消息里的旧快照。
     */
    @InjectRepository(KhDocument)
    private readonly documentRepo: Repository<KhDocument>,
  ) { }

  /** 监听 kh.document.search.queue（mq 模块负责重连与 ack） */
  onModuleInit(): void {
    void this.mq.consume(QUEUE_DOC_SEARCH, async (payload) => {
      await this.process(payload as DocumentIndexPayload);
    });
  }

  /** 单条快照消息的索引流程，任一步抛错由 mq 模块记日志并 ack */
  private async process(payload: DocumentIndexPayload): Promise<void> {
    const docId = payload?.docId;
    if (!docId) {
      this.logger.warn('search 快照消息缺少 docId，跳过');
      return;
    }
    /**
     * 工单 35：fail-closed。
     *
     * 竞态复现：approve 投递快照 → archive 同步 clearThreeIndexes（此时快照还不存在，
     * 删除是 no-op）→ 快照消息随后到达，把 status=1 的快照又写回去。
     * 每次写入前回查 PG：非「已发布且未删除」就丢弃，并把可能存在的旧快照删掉。
     */
    const doc = await this.documentRepo.findOne({
      where: { id: docId, deleted: false },
      select: { id: true, status: true },
    });
    if (!doc || doc.status !== STATUS_PUBLISHED) {
      this.logger.warn(
        `文档非已发布态，丢弃快照写入 docId=${docId} status=${doc?.status ?? 'not_found'}`,
      );
      await this.docIndex.removeDoc(docId);
      return;
    }
    await this.docIndex.indexDocument(payload);
    this.logger.log(`Search 管线完成 docId=${docId} title=${payload.title ?? ''}`);
  }
}
