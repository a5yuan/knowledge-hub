import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { HealthController } from './health.controller';
import { DependencyProbesService } from './dependency-probes.service';
import { Neo4jService } from '../kg/neo4j.service';

/**
 * 健康检查模块。
 *
 * 依赖注入来源：
 * - DataSource / Connection(Mongo)：@nestjs/typeorm 与 @nestjs/mongoose 的 forRoot 是 @Global，
 *   因此这里无需 import 任何模块即可 @InjectDataSource / @InjectConnection
 * - EsService：EsModule 是 @Global
 * - MqService：MqModule 是 @Global
 * - Neo4jService：KgModule **没有** export 它（只 export KgService），
 *   所以这里显式把 Neo4jService 作为本模块 provider —— 它无状态、只持一个 driver，
 *   重复实例化只是多一个连接池，且与 KgModule 各自懒初始化，互不影响。
 */
@Module({
  imports: [TerminusModule],
  controllers: [HealthController],
  providers: [DependencyProbesService, Neo4jService],
})
export class HealthModule {}
