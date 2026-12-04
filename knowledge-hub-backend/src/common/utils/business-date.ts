/**
 * 业务日期（按天）的统一 SQL 表达式 —— ADR 0007 的落点。
 *
 * ## 为什么不能直接用 `CURRENT_DATE` / `NOW()`
 *
 * 数据库 session 时区是 `Etc/UTC`（实测 `SHOW timezone`）。`CURRENT_DATE` 取的是
 * **UTC 的今天**，与业务所在的 Asia/Shanghai 差 8 小时：
 *
 * | 真实时刻（北京） | UTC 日期 | 上海日期 | 用 CURRENT_DATE 的后果 |
 * |---|---|---|---|
 * | 2027-01-01 01:00 | 2026-12-31 | **2027-01-01** | 已过期的公告仍然挂着 8 小时 |
 * | 2026-12-31 07:00 | 2026-12-30 | **2026-12-31** | 今天的公告还没出现 |
 *
 * 所以「今天」必须显式换算到业务时区，不能依赖 session 时区。
 *
 * ## 为什么用 `NOW() AT TIME ZONE 'Asia/Shanghai'`
 *
 * `NOW()` 是 `timestamptz`（绝对时刻）。`AT TIME ZONE 'Asia/Shanghai'` 把它转成
 * **该时区的墙上时间**（`timestamp`，无时区），再 `::date` 取日期部分。这是
 * 「这个绝对时刻在上海是几号」的标准写法，且不依赖 session 时区设置。
 */

/** 业务时区。改这里等于改「哪一天算今天」，全项目只有这一处。 */
export const BUSINESS_TIMEZONE = 'Asia/Shanghai';

/**
 * 「业务时区里的今天」SQL 表达式（不带括号，可直接嵌入 WHERE）。
 *
 * 生成：`(NOW() AT TIME ZONE 'Asia/Shanghai')::date`
 */
export const BUSINESS_TODAY_SQL = `(NOW() AT TIME ZONE '${BUSINESS_TIMEZONE}')::date`;

/**
 * 把「某个绝对时刻」换算成「业务时区里的日期」的 SQL 表达式。
 *
 * 用于迁移已有数据：`timestamptz` → `date` 时，取的是**上海日历上的那一天**，
 * 而不是 UTC 那一天。
 *
 * @param column 列名或表达式，如 `publish_time`
 */
export function businessDateOf(column: string): string {
  return `(${column} AT TIME ZONE '${BUSINESS_TIMEZONE}')::date`;
}

/**
 * 判断某个 JS 日期字符串是否已经是「纯日期」形态（`YYYY-MM-DD`）。
 *
 * 后端 `date` 列经 pg 驱动返回的就是这个形态。前端适配层据此决定
 * 是否要走 `new Date()` —— 对纯日期串做 `new Date()` 会被当成 UTC 零点，
 * 再按本地时区格式化就会多出 `08:00`。
 */
export function isDateOnly(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}
