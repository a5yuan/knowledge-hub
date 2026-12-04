import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Not, Repository } from 'typeorm';
import { KhDocument } from '../document/entities/document.entity';
import { KhUser } from '../auth/entities/kh-user.entity';
import { KhOperationLog } from '../operation/entities/kh-operation-log.entity';
import { STATUS_ARCHIVED } from '../document/document.service';
import type { AuthUser } from '../auth/interfaces/auth-user.interface';
import type { QueryStatsDto, TrendRange } from './dto/query-stats.dto';

/** 趋势图的桶：起始时间 + 展示标签（标签在 JS 侧生成，不依赖数据库时区） */
interface TrendBucket {
  label: string;
  start: Date;
}

/**
 * 大盘聚合服务（20 号工单）。
 *
 * **聚合层不建表**：每个指标都直接读别的域的表，所以这里直接注入
 * `KhDocument` / `KhUser` / `KhOperationLog` 仓库，而不导入 DocumentModule / UserModule /
 * OperationModule —— 跨域只读是聚合层的本分，绕开模块依赖能彻底避免循环依赖。
 *
 * **时区**：25 号工单已把全部时间列统一为 `timestamptz`，列里存的是**真实绝对时刻**，
 * 与写入方（DB `DEFAULT now()` 还是应用 `new Date()`）无关。因此本模块**无需任何特殊处理**：
 * 边界直接传 `Date` 对象，node-postgres 会带上偏移序列化，PostgreSQL 按绝对时刻比较。
 *
 * 唯一仍需守住的约定：所有边界都在 JS 侧按**用户本地日历**算好再传参，SQL 里绝不出现
 * `NOW()` / `date_trunc('day', NOW())` —— 否则「今日」会在 UTC 0 点（本地早 8 点）换日。
 */
@Injectable()
export class StatsService {
  private readonly logger = new Logger(StatsService.name);

  constructor(
    @InjectRepository(KhDocument)
    private readonly docRepo: Repository<KhDocument>,
    @InjectRepository(KhUser)
    private readonly userRepo: Repository<KhUser>,
    @InjectRepository(KhOperationLog)
    private readonly operationRepo: Repository<KhOperationLog>,
  ) {}

  /**
   * 首页大盘：4 个总数 + 趋势 + 分类分布。
   *
   * 口径与前端 Mock（`mocks/handlers/stats.ts`）逐项对齐 —— 切通道后数字不该突变：
   * - `docTotal` = 未删除 + 未归档
   * - `todayNew` = 今日 00:00（本地）之后创建、未删除（**不排除归档**，与 Mock 的 `todayNewCount` 一致）
   * - `activeUsers` = `last_login_at >= 今日 00:00`（18 号工单已在登录成功路径写入）
   * - `searchCount` = 今日 `action='search'` 的审计条数（20 号工单补的埋点）
   */
  async dashboard(query: QueryStatsDto) {
    const range = query.range ?? '7d';
    const todayStart = startOfToday();

    const [docTotal, todayNew, activeUsers, searchCount, trend, categoryRatio] =
      await Promise.all([
        this.docRepo.count({
          where: { deleted: false, status: Not(STATUS_ARCHIVED) },
        }),
        // 列已是 timestamptz，直接传 Date 即可 —— 驱动带偏移序列化，PG 按绝对时刻比较
        this.docRepo
          .createQueryBuilder('d')
          .where('d.deleted = false')
          .andWhere('d.created_at >= :bound', { bound: todayStart })
          .getCount(),
        this.userRepo
          .createQueryBuilder('u')
          .where('u.deleted = false')
          .andWhere('u.last_login_at >= :bound', { bound: todayStart })
          .getCount(),
        this.operationRepo
          .createQueryBuilder('o')
          .where('o.action = :action', { action: 'search' })
          .andWhere('o.created_at >= :bound', { bound: todayStart })
          .getCount(),
        this.buildTrend(range),
        this.buildCategoryRatio(),
      ]);

    return {
      totals: { docTotal, todayNew, searchCount, activeUsers },
      trend,
      categoryRatio,
    };
  }

  /**
   * 个人中心「我的上传统计」。
   *
   * 口径 = 本人作者 + 未删除 + 未归档，与「我的文档」列表同源 ——
   * 验收要求 `docCount` 与列表 `total` 完全一致，否则用户会以为掉数据了。
   * `file_size` 对存量文档为 NULL，故 `COALESCE` 兜 0。
   */
  async mine(user: AuthUser) {
    const row = await this.docRepo
      .createQueryBuilder('d')
      .select('COUNT(d.id)', 'docCount')
      .addSelect('COALESCE(SUM(d.file_size), 0)', 'totalSize')
      .where('d.deleted = false')
      .andWhere('d.status != :archived', { archived: STATUS_ARCHIVED })
      .andWhere('d.author_id = :uid', { uid: user.userId })
      .getRawOne<{ docCount: string; totalSize: string }>();

    return {
      docCount: Number(row?.docCount ?? 0),
      totalSize: Number(row?.totalSize ?? 0),
    };
  }

  /**
   * 趋势：按 range 分桶统计**新增文档数**。
   *
   * `generate_series` 生成完整时间轴再 LEFT JOIN —— 朴素写法
   * `GROUP BY date_trunc(...)` 会让「零新增」的日期整个消失，折线图把空白期跳过去，
   * 视觉上呈现虚假的连续增长。这是本模块必须守住的一个正确性点。
   *
   * 边界用 JS 算（`buildAxis`），SQL 只负责按给定步长铺轴 —— 见类注释的时区说明。
   */
  private async buildTrend(range: TrendRange) {
    const axis = buildAxis(range);
    const step = range === 'today' ? '1 hour' : '1 day';

    // 轴用 `timestamptz`：`created_at` 也是 timestamptz，两边都是绝对时刻才能正确落桶。
    // 轴起点是 JS 按本地日历算出的 Date，驱动带偏移序列化 —— 所以「本地 16 时」的桶
    // 覆盖的绝对区间正是本地 16:00–17:00，标签与数据从此严格对齐。
    const rows = await this.docRepo.query<
      { value: string }[]
    >(
      `WITH axis AS (
         SELECT generate_series($1::timestamptz, $2::timestamptz, $3::interval) AS bucket_start
       )
       SELECT COUNT(d.id) AS value
       FROM axis
       LEFT JOIN kh_document d
         ON d.created_at >= axis.bucket_start
        AND d.created_at < axis.bucket_start + $3::interval
        AND d.deleted = false
       GROUP BY axis.bucket_start
       ORDER BY axis.bucket_start`,
      [axis[0].start, axis[axis.length - 1].start, step],
    );

    return {
      range,
      // 行序与 axis 一一对应（同一 generate_series 步长），标签直接用 JS 生成的值
      points: axis.map((bucket, i) => ({
        label: bucket.label,
        value: Number(rows[i]?.value ?? 0),
      })),
    };
  }

  /**
   * 分类分布：未归档文档按 `category_id` 分组。
   *
   * `LEFT JOIN` 保证**没有文档的分类也出现**（count = 0）—— 否则环形图会少几块，
   * 用户看不到「哪个分类是空的」。
   */
  private async buildCategoryRatio() {
    const rows = await this.docRepo.query<
      { key: string | null; name: string; count: string }[]
    >(
      `SELECT c.category_code AS key, c.category_name AS name, COUNT(d.id) AS count
       FROM kh_category c
       LEFT JOIN kh_document d
         ON d.category_id = c.id AND d.deleted = false AND d.status != $1
       WHERE c.deleted = false AND c.status = 1
       GROUP BY c.id, c.category_code, c.category_name, c.sort
       ORDER BY c.sort, c.id`,
      [STATUS_ARCHIVED],
    );

    return rows.map((r) => ({
      // key 缺失时回落 name：前端只用 key 做展示幂等，不参与业务判断
      key: r.key ?? r.name,
      name: r.name,
      count: Number(r.count),
    }));
  }
}

/** 本地时区「今日 00:00」 */
function startOfToday(): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

/** 按 range 生成桶（起始时间 + 标签），全部基于本地时区 */
function buildAxis(range: TrendRange): TrendBucket[] {
  const base = startOfToday();
  const buckets: TrendBucket[] = [];

  if (range === 'today') {
    for (let h = 0; h < 24; h++) {
      const start = new Date(base);
      start.setHours(h);
      buckets.push({ label: `${String(h).padStart(2, '0')}时`, start });
    }
    return buckets;
  }

  const days = range === '7d' ? 7 : 30;
  for (let i = days - 1; i >= 0; i--) {
    const start = new Date(base);
    start.setDate(start.getDate() - i);
    buckets.push({
      label: `${start.getMonth() + 1}/${start.getDate()}`,
      start,
    });
  }
  return buckets;
}
