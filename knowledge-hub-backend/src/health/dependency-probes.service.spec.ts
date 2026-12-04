import { ConfigService } from '@nestjs/config';
import { HealthIndicatorService } from '@nestjs/terminus';
import { DependencyProbesService } from './dependency-probes.service';

/**
 * ioredis 必须 mock：`probeRedis()` 是真的 `new Redis(...)` 去连 `REDIS_HOST:REDIS_PORT`。
 *
 * 其余五个探针都能从构造函数注进来，测试里换成 stub 就行；Redis 探针故意不复用业务
 * 长连接（见 service 里的注释），所以客户端是在探针内部 new 的，测试无法从外部替换。
 *
 * 不 mock 的后果实测过：本机 Docker 里 Redis 活着 → 本地全绿；CI runner 上 6379 没人监听
 * → `CONNECT_FAILED` → 「全部依赖健康」这条断言拿到 `down`，整条 CI 红。
 * 也就是说这条单测偷偷依赖了真实中间件，属于测试自身的问题，不是被测代码的问题。
 */
jest.mock('ioredis', () => {
  const instances: Array<{
    connect: jest.Mock;
    ping: jest.Mock;
    disconnect: jest.Mock;
    on: jest.Mock;
  }> = [];
  const FakeRedis = jest.fn().mockImplementation(() => {
    const client = {
      on: jest.fn(),
      connect: jest.fn().mockResolvedValue(undefined),
      ping: jest.fn().mockResolvedValue('PONG'),
      disconnect: jest.fn(),
    };
    instances.push(client);
    return client;
  });
  Object.assign(FakeRedis, { __instances: instances });
  return { __esModule: true, default: FakeRedis };
});

/** 取 mock 出来的构造器（断言「探针确实走了假客户端」用） */
function redisMock(): jest.Mock & { __instances: Array<{ ping: jest.Mock; connect: jest.Mock }> } {
  return jest.requireMock<{
    default: jest.Mock & { __instances: Array<{ ping: jest.Mock; connect: jest.Mock }> };
  }>('ioredis').default;
}

/**
 * 健康检查探针语义测试：为什么重要 ——
 *
 * 健康检查最容易写成的样子是「永远返回 200」。那样 livenessProbe 与 readinessProbe
 * 形同虚设：依赖全挂，编排仍然把流量打进来；反过来，若探针自己会抛错，/health 变成
 * 500，运维就看不到「到底是哪个依赖挂了」。
 *
 * 本组用例固化四条约定：
 * 1) 探针失败 → status=down（不抛错），durationMs 照常给出；
 * 2) 探针挂住 → 超时后 down，reason=timeout，且不会把整个检查拖死；
 * 3) 失败原因不泄露连接信息（只给错误码/类型）；
 * 4) 探针并行执行，总耗时 ≈ 最慢的那个，而不是逐个相加。
 */

/** 构造被测服务：外部依赖全部用最小 stub 顶替，不连任何真实中间件 */
function makeService(
  overrides: {
    postgres?: () => Promise<unknown>;
    esPing?: () => Promise<boolean>;
    neo4j?: () => Promise<unknown>;
    mongoPing?: () => Promise<unknown>;
    redisPort?: number;
    mqConnected?: boolean;
    config?: Record<string, string>;
  } = {},
) {
  const dataSource = {
    isInitialized: true,
    query:
      overrides.postgres ?? (async () => Promise.resolve([{ '?column?': 1 }])),
  };
  const mongo = {
    db: {
      admin: () => ({
        command:
          overrides.mongoPing ?? (async () => Promise.resolve({ ok: 1 })),
      }),
    },
  };
  const es = {
    getClient: () => ({
      ping: overrides.esPing ?? (async () => Promise.resolve(true)),
    }),
  };
  const neo4j = {
    runRead: overrides.neo4j ?? (async () => Promise.resolve([{ ok: 1 }])),
  };
  const mq = { isConnected: () => overrides.mqConnected ?? true };
  const configValues: Record<string, string> = {
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: String(overrides.redisPort ?? 6379),
    ...overrides.config,
  };
  const config = {
    get: (key: string, def?: string) => configValues[key] ?? def,
  };

  const service = new DependencyProbesService(
    dataSource as never,
    mongo as never,
    es as never,
    neo4j as never,
    mq as never,
    config as unknown as ConfigService,
    new HealthIndicatorService(),
  );
  return service;
}

describe('DependencyProbesService', () => {
  it('探针失败时返回 down 而不是抛错（否则 /health 变 500）', async () => {
    const service = makeService({
      postgres: () =>
        Promise.reject(
          Object.assign(new Error('connect ECONNREFUSED 10.1.2.3:5432'), {
            code: 'ECONNREFUSED',
          }),
        ),
    });
    const probe = service.probes.find((p) => p.name === 'postgres')!;

    const result = await service.runProbe(probe);

    expect(result.postgres.status).toBe('down');
    expect(typeof result.postgres.durationMs).toBe('number');
  });

  it('失败原因只给错误码，不泄露主机名/连接串', async () => {
    const service = makeService({
      esPing: () =>
        Promise.reject(
          Object.assign(new Error('connect ECONNREFUSED 10.1.2.3:9200'), {
            code: 'ECONNREFUSED',
          }),
        ),
    });
    const probe = service.probes.find((p) => p.name === 'elasticsearch')!;

    const result = await service.runProbe(probe);
    const serialized = JSON.stringify(result);

    expect(result.elasticsearch.status).toBe('down');
    expect(result.elasticsearch.reason).toBe('ECONNREFUSED');
    expect(serialized).not.toContain('10.1.2.3');
    expect(serialized).not.toContain('9200');
  });

  it('探针挂住时按超时判 down，且不会无限等待', async () => {
    jest.useFakeTimers();
    const service = makeService({
      // 永不 resolve
      neo4j: () => new Promise(() => undefined),
    });
    const probe = service.probes.find((p) => p.name === 'neo4j')!;

    const pending = service.runProbe(probe);
    // 推进到超过超时预算（默认 2.5s）
    await jest.advanceTimersByTimeAsync(3000);
    const result = await pending;
    jest.useRealTimers();

    expect(result.neo4j.status).toBe('down');
    expect(result.neo4j.reason).toBe('timeout');
  });

  it('全部依赖健康时每一项都是 up', async () => {
    const service = makeService();
    const before = redisMock().__instances.length;
    const results = await Promise.all(
      service.probes.map((p) => service.runProbe(p)),
    );

    for (const result of results) {
      for (const value of Object.values(result)) {
        expect(value.status).toBe('up');
      }
    }

    /**
     * 断言 Redis 探针走的是假客户端：这条用例曾经因为「本机恰好有 Redis」而绿、
     * CI 上红。加上这层断言后，一旦哪天 mock 失效（比如 import 方式变了），
     * 会直接失败在「没新建假客户端」上，而不是靠环境差异才暴露。
     */
    const created = redisMock().__instances.slice(before);
    expect(created).toHaveLength(1);
    expect(created[0].connect).toHaveBeenCalledTimes(1);
    expect(created[0].ping).toHaveBeenCalledTimes(1);
  });

  it('RabbitMQ 只看连接状态：未连接即 down', async () => {
    const service = makeService({ mqConnected: false });
    const probe = service.probes.find((p) => p.name === 'rabbitmq')!;

    const result = await service.runProbe(probe);

    expect(result.rabbitmq.status).toBe('down');
    expect(result.rabbitmq.reason).toBe('NOT_CONNECTED');
  });

  it('六个依赖全部纳入探针集合，且都被标为关键依赖', () => {
    const service = makeService();
    const names = service.probes.map((p) => p.name).sort();

    expect(names).toEqual(
      [
        'elasticsearch',
        'mongodb',
        'neo4j',
        'postgres',
        'rabbitmq',
        'redis',
      ].sort(),
    );
    expect(service.probes.every((p) => p.critical)).toBe(true);
  });
});
