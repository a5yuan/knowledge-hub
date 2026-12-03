import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  DocumentContent,
  DocumentContentSchema,
} from '../document/schemas/document-content.schema';
import { KhDocument } from '../document/entities/document.entity';
import { PipelineService } from './pipeline.service';
import { EmbeddingService } from './embedding.service';
import { SearchIndexService } from './search-index.service';

/** 流水线模块：RAG 消费者 + Search 消费者；MqService/DocIndexService 由全局模块提供 */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: DocumentContent.name, schema: DocumentContentSchema },
    ]),
    // 工单 35：Search 消费者写入前回查 PG 当前 status/deleted（fail-closed）
    TypeOrmModule.forFeature([KhDocument]),
  ],
  providers: [PipelineService, EmbeddingService, SearchIndexService],
})
export class PipelineModule { }
