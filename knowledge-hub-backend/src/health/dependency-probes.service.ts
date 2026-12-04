import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { InjectConnection } from '@nestjs/mongoose';
import {
  HealthIndicatorResult,
  HealthIndicatorService,
} from '@nestjs/terminus';
import { DataSource } from 'typeorm';
import { Connection } from 'mongoose';
import Redis from 'ioredis';
import { EsService } from '../es/es.service';
import { Neo4jService } from '../kg/neo4j.service';
import { MqService } from '../mq/mq.service';

/** 单个依赖探测的超时预算（毫秒）。任一依赖挂住都不能把整个健康检查拖死。 */
export const PROBE_TIMEOUT_MS = Number(
  process.env.HEALTH_PROBE_TIMEOUT_MS ?? 2500,
);

/** 一个依赖探测：名字即响应里的 key，与日志/告警口径保持一致 */
export interface DependencyProbe {
  /** 响应体里的 key，如 'postgres' */
  readonly name: string;
  /** 是否纳入就绪判定（/health/ready 只看这些） */
  readonly critical: boolean;
  /** 轻量探针本体；抛错/超时即视为 down */
  readonly run: () => Promise<void>;
}

/** 探测结果：单个依赖的状态 + 耗时 */
export interface ProbeOutcome {
  status: 'up' | 'down';
  durationMs: number;
  /** 失败原因码（仅错误码/类型，不含 message，避免泄露主机名与连接串） */
  reason?: string;
}

/**
 * 依赖探针集合：PostgreSQL / Elasticsearch / Neo4j / MongoDB / Redis / RabbitMQ。
 *
 * 设计要点：
 * 1) **轻量**：PG `SELECT 1`、ES `HEAD /`、Neo4j `RETURN 1`、Mongo `ping`、Redis `PING`、
 *    RabbitMQ 读连接状态。不跑聚合、不扫表 —— 健康检查被探针高频调用，重查询会拖垮依赖。
 * 2) **独立超时**：每个探针由 `runProbe` 包一层 `Promise.race`，默认 2.5s。超时即 down，
 *    原始 promise 会被挂上 catch，避免迟到的 reject 变成 unhandledRejection 打崩进程。
 * 3) **绝不抛错**：探针失败一律转成 `status: 'down'` 的结果对象。terminus 的执行器
 *    对非 HealthCheckError 的异常会向上抛，导致 /health 变成 500 而不是「某依赖 down」。
 * 4) **不泄密**：失败只回错误码/错误类型（`ECONNREFUSED` / `TimeoutError`），不回
 *    message —— ioredis/ES/mongo 的 message 里带 host:port。需要排查时用
 *    `HEALTH_DEBUG=true` 临时打开 message。
 */
@Injectable()
export class DependencyProbesService {
  private readonly logger = new Logger(DependencyProbesService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectConnection() private readonly mongo: Connection,
    private readonly es: EsService,
    private readonly neo4j: Neo4jService,
    private readonly mq: MqService,
    private readonly config: ConfigService,
    private readonly indicator: HealthIndicatorService,
  ) {}

  /** 全部探针（顺序即 /health 响应里的顺序） */
  get probes(): DependencyProbe[] {
    return [
      { name: 'postgres', critical: true, run: () => this.probePostgres() },
      {
        name: 'elasticsearch',
        critical: true,
        run: () => this.probeElasticsearch(),
      },
      { name: 'neo4j', critical: true, run: () => this.probeNeo4j() },
      { name: 'mongodb', critical: true, run: () => this.probeMongo() },
      { name: 'redis', critical: true, run: () => this.probeRedis() },
      { name: 'rabbitmq', critical: true, run: () => this.probeRabbitmq() },
    ];
  }

  /**
   * 执行单个探针，永不 reject。返回值可直接交给 terminus 的 HealthCheckService。
   */
  async runProbe(probe: DependencyProbe): Promise<HealthIndicatorResult> {
    const outcome = await this.measure(probe);
    const data: Record<string, unknown> = { durationMs: outcome.durationMs };
    if (outcome.reason) data.reason = outcome.reason;

    const session = this.indicator.check(probe.name);
    if (outcome.status === 'up') {
      return session.up(data);
    }
    this.logger.warn(
      `健康检查失败 dependency=${probe.name} durationMs=${outcome.durationMs} reason=${outcome.reason}`,
    );
    return session.down(data);
  }

  /** 计时 + 超时 + 异常归一，永不抛错 */
  private async measure(probe: DependencyProbe): Promise<ProbeOutcome> {
    const startedAt = Date.now();
    const work = probe.run();
    // 超时后原 promise 仍会落地，必须挂 catch，否则变成 unhandledRejection
    work.catch(() => undefined);

    try {
      await withTimeout(work, PROBE_TIMEOUT_MS);
      return { status: 'up', durationMs: Date.now() - startedAt };
    } catch (err) {
      return {
        status: 'down',
        durationMs: Date.now() - startedAt,
        reason: this.describeError(err),
      };
    }
  }

  /**
   * 把异常压成不含敏感信息的短原因码。
   * 默认只取错误码 / 错误类型；HEALTH_DEBUG=true 时才附带 message。
   */
  private describeError(err: unknown): string {
    if (err instanceof TimeoutError) return 'timeout';
    const e = err as { code?: unknown; name?: unknown; message?: unknown };
    const code =
      typeof e?.code === 'string' && e.code.length <= 40 ? e.code : undefined;
    const name = typeof e?.name === 'string' ? e.name : 'Error';
    const base = code ?? name;
    if (
      this.config.get('HEALTH_DEBUG') === 'true' &&
      typeof e?.message === 'string'
    ) {
      return `${base}: ${e.message}`;
    }
    return base;
  }

  /** PostgreSQL：`SELECT 1` */
  private async probePostgres(): Promise<void> {
    if (!this.dataSource?.isInitialized) {
      throw Object.assign(new Error('DataSource 未初始化'), {
        code: 'NOT_INITIALIZED',
      });
    }
    await this.dataSource.query('SELECT 1');
  }

  /** Elasticsearch：`HEAD /`（ping），不跑 _search 与聚合 */
  private async probeElasticsearch(): Promise<void> {
    const client = this.es?.getClient();
    if (!client) {
      throw Object.assign(new Error('ES 客户端未初始化'), {
        code: 'NOT_INITIALIZED',
      });
    }
    const ok = await client.ping();
    if (!ok) {
      throw Object.assign(new Error('ES ping 返回 false'), {
        code: 'PING_FAILED',
      });
    }
  }

  /** Neo4j：`RETURN 1`（只读事务，不触碰图数据） */
  private async probeNeo4j(): Promise<void> {
    await this.neo4j.runRead('RETURN 1 AS ok');
  }

  /** MongoDB：admin `ping` 命令 */
  private async probeMongo(): Promise<void> {
    const db = this.mongo?.db;
    if (!db) {
      throw Object.assign(new Error('Mongo 连接未就绪'), {
        code: 'NOT_INITIALIZED',
      });
    }
    await db.admin().command({ ping: 1 });
  }

  /**
   * Redis：临时连接 + `PING`。
   *
   * 为什么不复用 AuthModule 的 RedisService：那个客户端是长连接且没有 ping 暴露，
   * 而健康检查需要一个「能被超时掐断、失败不污染业务连接」的独立探针。
   * 连接按需建立、探测完立即断开，成本是一次 TCP 握手。
   */
  private async probeRedis(): Promise<void> {
    const client = new Redis({
      host: this.config.get<string>('REDIS_HOST', 'localhost'),
      port: Number(this.config.get('REDIS_PORT', 6379)),
      password: this.config.get<string>('REDIS_PASSWORD') || undefined,
      db: Number(this.config.get('REDIS_DB', 0)),
      lazyConnect: true,
      connectTimeout: PROBE_TIMEOUT_MS,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      // 不重连：健康检查每次都是新连接，重试只会把探针拖到超时
      retryStrategy: () => null,
    });
    // 必须挂 error 监听：ioredis 的 error 事件无监听会直接抛出
    client.on('error', () => undefined);
    try {
      // ioredis 的连接错误 message 常为空、也不带 code，这里补一个可读原因码，
      // 否则 /health 里只能看到 reason="Error"，运维无从判断是连不上还是认证失败
      await client.connect().catch(() => {
        throw Object.assign(new Error('Redis 连接失败'), {
          code: 'CONNECT_FAILED',
        });
      });
      const pong = await client.ping().catch(() => {
        throw Object.assign(new Error('Redis PING 失败'), {
          code: 'PING_FAILED',
        });
      });
      if (pong !== 'PONG') {
        throw Object.assign(new Error('Redis PING 非 PONG'), {
          code: 'PING_FAILED',
        });
      }
    } finally {
      client.disconnect();
    }
  }

  /**
   * RabbitMQ：读连接状态（amqp-connection-manager 的 isConnected）。
   * 连接由 MqService 自动重连，这里只看「此刻是否连上」，不发 AMQP 请求。
   */
  private async probeRabbitmq(): Promise<void> {
    if (!this.mq?.isConnected()) {
      throw Object.assign(new Error('RabbitMQ 未连接'), {
        code: 'NOT_CONNECTED',
      });
    }
    // 显式 await：保持所有探针签名一致（都是 Promise），也避免 require-await 告警
    await Promise.resolve();
  }
}

/** 超时错误类型：与普通异常区分，便于 describeError 归一 */
class TimeoutError extends Error {
  constructor() {
    super('probe timeout');
    this.name = 'TimeoutError';
  }
}

/** Promise 超时竞速；超时即 reject 一个 TimeoutError */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        // 这里只是把原 promise 的失败原因原样转交，不是自己新造一个 rejection，
        // 因此不能用 prefer-promise-reject-errors 要求的 Error 包装（会丢失原始错误类型）
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        reject(err);
      },
    );
  });
}
