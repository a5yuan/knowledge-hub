/**
 * pg 驱动的类型解析覆盖（副作用模块，import 即生效）。
 *
 * ## 为什么需要
 *
 * `pg` 默认把 `date`（OID 1082）解析成 **JS Date**，取的是「本地零点」：
 *
 * ```
 * date 列值 2026-10-18  →  驱动返回 new Date('2026-10-18T00:00:00+08:00')
 *                       →  toISOString() = '2026-10-17T16:00:00.000Z'
 * ```
 *
 * 于是「哪一天」这件事被绑到了 **Node 进程的时区**上：同一份数据，进程跑在 UTC
 * 容器里就是 10-17，跑在北京的开发机上是 10-18。ADR 0007 把 `kh_announcement`
 * 的发布/过期定成「按天」的业务日期，绝不能因为部署环境的 TZ 变一天。
 *
 * ## 做法
 *
 * 把 `date` 原样返回为 `'YYYY-MM-DD'` 字符串 —— 没有时区、没有 Date、没有本地零点。
 * 上层要显示就显示，要比较就按字符串/日期比较，语义明确。
 *
 * ## 影响面
 *
 * 全库只有 `kh_announcement.publish_time` / `expire_time` 两列是 `date`（实测
 * `information_schema`），所以这个全局覆盖不会波及其他查询。
 *
 * ## 为什么放在这里而不是 `main.ts`
 *
 * `main.ts` 只在真实启动时执行，e2e 测试走的是 `AppModule`。放在被 `AppModule`
 * 顶层 import 的模块里，运行与测试共用同一条路径。
 */
import { types } from 'pg';

/** `date` 的 OID 固定为 1082（PostgreSQL 协议层常量） */
const DATE_OID = 1082;

types.setTypeParser(DATE_OID, (value: string) => value);

export {};
