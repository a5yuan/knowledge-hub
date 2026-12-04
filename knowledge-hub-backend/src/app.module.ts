// 副作用 import，必须排在最前：在任何 pg 连接池创建之前覆盖 date 的解析方式。
// 详见 ./common/pg-types.ts（date 返回 'YYYY-MM-DD' 字符串，而不是本地零点的 Date）。
import './common/pg-types';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { MongooseModule } from '@nestjs/mongoose';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { DocumentModule } from './document/document.module';
import { MqModule } from './mq/mq.module';
import { EsModule } from './es/es.module';
import { PipelineModule } from './pipeline/pipeline.module';
import { SearchModule } from './search/search.module';
import { KgModule } from './kg/kg.module';
import { AuthModule } from './auth/auth.module';
import { TeamModule } from './team/team.module';
import { FolderModule } from './folder/folder.module';
import { DocMetaModule } from './doc-meta/doc-meta.module';
import { DepartmentModule } from './department/department.module';
import { UserModule } from './user/user.module';
import { OperationModule } from './operation/operation.module';
import { StatsModule } from './stats/stats.module';
import { AnnouncementModule } from './announcement/announcement.module';
import { RagModule } from './rag/rag.module';
import { AiModule } from './ai/ai.module';
import { ObservabilityModule } from './observability/observability.module';
import { HealthModule } from './health/health.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ObservabilityModule,
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        type: 'postgres',
        host: config.get('POSTGRES_HOST', 'localhost'),
        port: Number(config.get('POSTGRES_PORT', 5432)),
        username: config.get('POSTGRES_USER'),
        password: config.get('POSTGRES_PASSWORD'),
        database: config.get('POSTGRES_DB'),
        autoLoadEntities: true,
        // 表结构由 init-scripts/postgresql/init.sql 管理，不启用同步
        synchronize: false,
      }),
    }),
    MongooseModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        uri: config.get('MONGO_URI'),
      }),
    }),
    DocumentModule,
    AuthModule,
    TeamModule,
    FolderModule,
    DocMetaModule,
    // 18 号工单：用户与部门域
    DepartmentModule,
    UserModule,
    // 19 号工单：操作日志（审计只读接口，写入由各域显式埋点）
    OperationModule,
    // 20 号工单：大盘聚合（跨域只读，无表）
    StatsModule,
    // 21 号工单：系统公告（CRUD + 审计埋点）
    AnnouncementModule,
    MqModule,
    EsModule,
    PipelineModule,
    SearchModule,
    KgModule,
    RagModule,
    AiModule,
    // 健康检查：/health、/health/live、/health/ready（探针用，@Public）
    HealthModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
