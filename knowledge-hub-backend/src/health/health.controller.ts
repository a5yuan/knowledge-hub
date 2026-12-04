import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { HealthCheck, HealthCheckService } from '@nestjs/terminus';
import {
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator';
import { APP_VERSION } from './app-version';
import {
  DependencyProbesService,
  ProbeOutcome,
} from './dependency-probes.service';

/** 单依赖详情：status + 耗时（+ 失败原因码，不含连接串/主机名） */
export interface DependencyDetail extends ProbeOutcome {
  /** 是否纳入就绪判定 */
  critical: boolean;
}

/** GET /health 响应体（汇总详情，永远 200） */
export interface HealthDetailResponse {
  status: 'ok' | 'error';
  version: string;
  /** 进程运行时长（秒） */
  uptime: number;
  timestamp: string;
  dependencies: Record<string, DependencyDetail>;
  summary: { total: number; up: number; down: number };
}

/** GET /health/live 响应体 */
export interface HealthLiveResponse {
  status: 'ok';
  version: string;
  uptime: number;
  timestamp: string;
}

/**
 * GET /health/ready 响应体：terminus 的 HealthCheckResult + 应用元信息。
 * 200 与 503 的形状一致，只有 status 是 'ok' 还是 'error'。
 */
export interface HealthReadyResponse {
  status: 'ok' | 'error' | 'shutting_down';
  version: string;
  uptime: number;
  timestamp: string;
  info?: Record<string, unknown>;
  error?: Record<string, unknown>;
  details: Record<string, unknown>;
}

/**
 * 健康检查三端点。区分「存活」与「就绪」是本模块的核心：
 *
 * | 端点            | 语义                                     | 查依赖 | 不健康时 |
 * | --------------- | ---------------------------------------- | ------ | -------- |
 * | /health/live    | 进程活着 → 200（livenessProbe）          | 否     | —        |
 * | /health/ready   | 关键依赖全可用 → 200（readinessProbe/LB）| 是     | 503      |
 * | /health         | 汇总详情，给人看/给监控抓                | 是     | 200      |
 *
 * 为什么 liveness 不查依赖：容器编排里 livenessProbe 失败会**重启进程**。PG 挂了重启
 * 应用进程毫无帮助，反而让整个服务在依赖恢复前一直处于重启循环。依赖健康属于
 * readiness 的职责 —— 失败只从负载均衡摘掉流量，不重启。
 *
 * 为什么 /health 不健康也返回 200：它是给人看的详情页。返回 503 会让「探针」与
 * 「详情」两个用途混在一起，且 k8s 的探针只要看到非 2xx 就不再展示 body，
 * 排查时反而看不到哪个依赖挂了。要机器判定的语义请用 /health/ready。
 *
 * 三个端点均 @Public：探针不带 token，且鉴权依赖 Redis/PG —— 依赖挂了时
 * 若健康检查自己也要鉴权，就永远探不出「依赖挂了」。
 */
@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly probes: DependencyProbesService,
  ) {}

  /**
   * 存活探针：只证明 Node 事件循环还能响应 HTTP，不触碰任何外部依赖。
   * 对应容器 HEALTHCHECK / k8s livenessProbe。
   */
  @Public()
  @Get('live')
  @ApiOperation({
    summary: '存活探针',
    description:
      '进程存活即 200，不检查任何外部依赖。用于容器 livenessProbe —— 依赖故障不应导致进程重启。',
  })
  @ApiOkResponse({ description: '进程存活' })
  live(): HealthLiveResponse {
    return {
      status: 'ok',
      version: APP_VERSION,
      uptime: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * 就绪探针：所有关键依赖可用才 200，任一 down 则 503（terminus 抛
   * ServiceUnavailableException，body 即 HealthCheckResult）。
   * 对应 k8s readinessProbe / 负载均衡健康检查。
   */
  @Public()
  @Get('ready')
  @HealthCheck()
  @ApiOperation({
    summary: '就绪探针',
    description:
      'PostgreSQL / Elasticsearch / Neo4j / MongoDB / Redis / RabbitMQ 全部可用才 200；任一不可用返回 503（body 含每个依赖的 status 与耗时）。',
  })
  @ApiOkResponse({ description: '全部关键依赖可用' })
  @ApiServiceUnavailableResponse({ description: '至少一个关键依赖不可用' })
  async ready(): Promise<HealthReadyResponse> {
    const indicators = this.probes.probes.map(
      (probe) => () => this.probes.runProbe(probe),
    );
    const meta = {
      version: APP_VERSION,
      uptime: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    };

    try {
      // 交给 terminus：ok → 原样返回；error → 抛 503，body 即 HealthCheckResult
      const result = await this.health.check(indicators);
      return { ...result, ...meta };
    } catch (err) {
      if (!(err instanceof ServiceUnavailableException)) throw err;
      // 补上 version/uptime 再抛，保证 200 与 503 的响应体形状一致
      throw new ServiceUnavailableException({
        ...(err.getResponse() as Record<string, unknown>),
        ...meta,
      });
    }
  }

  /**
   * 汇总详情：每个依赖单独给 status + 耗时，另带 version 与 uptime。
   * 无论依赖是否健康都返回 200 —— 见类注释。
   *
   * 探针并行执行（Promise.allSettled），总耗时 ≈ 最慢的那个依赖，而不是六个相加。
   */
  @Public()
  @Get()
  @ApiOperation({
    summary: '健康检查汇总详情',
    description:
      '并行探测全部依赖，逐项返回 status 与 durationMs。始终返回 200；需要机器判定的 200/503 语义请用 /health/ready。',
  })
  @ApiOkResponse({ description: '汇总详情（依赖可能为 down）' })
  async detail(): Promise<HealthDetailResponse> {
    const probes = this.probes.probes;
    const settled = await Promise.allSettled(
      probes.map((probe) => this.probes.runProbe(probe)),
    );

    const dependencies: Record<string, DependencyDetail> = {};
    probes.forEach((probe, index) => {
      const outcome = settled[index];
      // runProbe 承诺不抛错；这里仍兜一层，保证详情页永远能出
      const detail: DependencyDetail =
        outcome.status === 'fulfilled'
          ? {
              ...(outcome.value[probe.name] as ProbeOutcome),
              critical: probe.critical,
            }
          : {
              status: 'down',
              durationMs: 0,
              reason: 'probe_failed',
              critical: probe.critical,
            };
      dependencies[probe.name] = detail;
    });

    const entries = Object.values(dependencies);
    const down = entries.filter((d) => d.status === 'down').length;

    return {
      status: down === 0 ? 'ok' : 'error',
      version: APP_VERSION,
      uptime: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      dependencies,
      summary: { total: entries.length, up: entries.length - down, down },
    };
  }
}
