import { Column, Entity, PrimaryColumn } from 'typeorm';
import { normalizeSnowflakeId } from '../../common/utils/snowflake-id.util';

/**
 * kh_announcement 表映射（21 号工单）。
 *
 * 时间列分两类（ADR 0007，工单 25 D1 的答案）：
 *
 * | 列 | 语义 | 类型 | 为什么 |
 * |---|---|---|---|
 * | `publish_time` / `expire_time` | **业务日期**（按天） | `date` | 「某天发布/过期」是日历概念，精确到秒没有意义；`date` 天然无时区歧义 |
 * | `created_at` / `updated_at` | **审计时刻**（绝对） | `timestamptz` | 排障要看到「几点几分创建」，丢了时刻就没法排序与对账 |
 *
 * 这里仍**不用** `@CreateDateColumn` / `@UpdateDateColumn`：公告的 `created_at` / `updated_at`
 * 由 DDL 默认值与 SQL `NOW()` 维护，用普通 `@Column` 且不传值才能让 `DEFAULT NOW()` 生效。
 */
@Entity('kh_announcement')
export class KhAnnouncement {
  /** 公告 ID（雪花，应用侧生成） */
  @PrimaryColumn({
    type: 'bigint',
    transformer: {
      to: (value: string | number) => normalizeSnowflakeId(value, 'id'),
      from: (value: string) => value,
    },
  })
  id: string;

  /** 公告标题 */
  @Column({ type: 'varchar', length: 200, nullable: false })
  title: string;

  /** 公告正文（TEXT：正文可能较长，且不在 MongoDB） */
  @Column({ type: 'text', nullable: false })
  content: string;

  /** 状态：0 停用 / 1 启用（前端 `enabled` 由它映射） */
  @Column({ type: 'smallint', nullable: false, default: 1 })
  status: number;

  /**
   * 发布**日期**（NULL = 未发布；前台只展示已到发布日期的）。
   *
   * ADR 0007 / 工单 25 D1：公告的发布与过期是**业务日期**，不是时刻 ——
   * 「某天发布」「某天过期」在人的脑子里是日历概念，没人会说「12 月 31 日下午
   * 3 点 27 分过期」。所以列类型是 `date`，取的是 **Asia/Shanghai 的日历日**。
   *
   * pg 驱动对 `date` 列返回字符串 `YYYY-MM-DD`（不是 Date 对象），
   * 这样不会在 JS 侧被当成 UTC 零点再本地化，避免多出 8 小时。
   */
  @Column({ type: 'date', nullable: true })
  publish_time: string | null;

  /**
   * 过期**日期**（NULL = 长期有效）。
   *
   * 语义是「**最后有效的那一天**」：`expire_time = 2026-12-31` 表示 12-31 当天
   * 仍然可见，1 月 1 日零点起消失。查询用 `expire_time >= 今天`（含等号）。
   */
  @Column({ type: 'date', nullable: true })
  expire_time: string | null;

  /** 排序（升序，数值小的靠前） */
  @Column({ type: 'int', nullable: false, default: 0 })
  sort: number;

  /** 创建时间（DB `DEFAULT NOW()`，绝对时刻） */
  @Column({ type: 'timestamptz', nullable: false })
  created_at: Date;

  /** 更新时间（DB `DEFAULT NOW()`；应用侧更新时显式 SET NOW()） */
  @Column({ type: 'timestamptz', nullable: false })
  updated_at: Date;

  /** 创建人 */
  @Column({ type: 'bigint', nullable: true })
  create_by: string | null;

  /** 最后修改人 */
  @Column({ type: 'bigint', nullable: true })
  update_by: string | null;

  /** 软删标记 */
  @Column({ type: 'boolean', nullable: false, default: false })
  deleted: boolean;
}
