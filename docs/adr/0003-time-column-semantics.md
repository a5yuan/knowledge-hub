# 时间列分「业务日期」与「审计时刻」两类，不统一成一种类型

同一张表里的时间列，语义并不相同。把它们统一成 `timestamptz`（或统一成 `date`）都会错：前者让「按天」的业务概念背上时区包袱，后者让排障丢掉时刻。

工单 25 的 D1 就是这个问题的原始形态 —— 它问「`publish_time` / `expire_time` 是『日期』还是『时刻』」，答案是：**看是哪一列，不是看哪张表**。

**Status**: accepted（2026-12-04）

## 两类语义

| 类 | 语义 | 类型 | 判据 | 例 |
|---|---|---|---|---|
| **A 业务日期** | 「哪一天」这件事本身 | `date` | 人会说「某天发布/过期」，不会说「某天下午 3 点 27 分过期」 | `kh_announcement.publish_time` / `expire_time` |
| **B 审计时刻** | 「那一刻发生了什么」 | `timestamptz` | 排障要看到几点几分，排序与对账依赖精确值 | `created_at` / `updated_at` / `kh_document.publish_time` |

`kh_document.publish_time` 属 B 类：界面上显示 `2026-12-03 15:59:54`，是「这篇文档在那一刻被发布」，不是「计划在某天发布」。它与公告的 `publish_time` **同名但不同义**，不能一起改。

## A 类的两个硬约束

### 1. 日期必须按业务时区取，不能依赖 DB session 时区

数据库 session 时区是 `Etc/UTC`（实测 `SHOW timezone`）。`CURRENT_DATE` 取的是 **UTC 的今天**：

| 真实时刻（北京） | UTC 日期 | 上海日期 | 用 `CURRENT_DATE` 的后果 |
|---|---|---|---|
| 2027-01-01 01:00 | 2026-12-31 | **2027-01-01** | 已过期的公告多挂 8 小时 |
| 2026-12-31 07:00 | 2026-12-30 | **2026-12-31** | 今天的公告晚 8 小时才出现 |

所以一律用 `BUSINESS_TODAY_SQL`（`(NOW() AT TIME ZONE 'Asia/Shanghai')::date`），集中在 `src/common/utils/business-date.ts`。

### 2. `date` 必须读成字符串，不能读成 Date

`pg` 默认把 `date`（OID 1082）解析成**本地零点**的 JS `Date`：

```
date 列值 2026-10-18 → new Date('2026-10-18T00:00:00+08:00') → toISOString() = '2026-10-17T16:00:00.000Z'
```

于是「哪一天」绑到了 **Node 进程的时区**上：同一份数据，跑在 UTC 容器里是 10-17，跑在北京开发机上是 10-18。已在 `src/common/pg-types.ts` 全局覆盖为返回 `'YYYY-MM-DD'` 字符串（全库只有这 2 个 `date` 列，影响面可控）。

前端同理：**纯日期串不能交给 `new Date()`**。`new Date('2026-12-31')` 是 UTC 零点，在 UTC+8 之外的时区会退到前一天。

## 过期语义：「最后有效的那一天」

`expire_time = 2026-12-31` 表示 **12-31 当天仍然可见**，1 月 1 日零点起消失。

判据是 `expire_time >= 今天`（**含等号**）。原实现是 `expire_time > NOW()`，在时刻语义下正确；改按天后若照抄成 `> 今天`，「最后有效日 = 今天」的公告当天就会消失。

同理 `publish_time <= 今天`（当天即可见）。

## Considered Options

- **全部用 `timestamptz`**：业务日期背上时区包袱。要么在应用层到处做「取日期」的转换（漏一处就是 8 小时偏差），要么让 DBA 手工维护 SQL 时必须记得写 `AT TIME ZONE`。而且「过期」天然是按天的，混进秒级精度带来的是无意义的边界问题。
- **全部用 `date`**：审计列丢时刻。`created_at` 只到天，排障时无法判断「这条记录是 09:00 还是 23:00 写的」，也无法稳定排序。
- **把 DB session 时区设成 `Asia/Shanghai`**：只解决「裸字面量怎么解释」，不解决「`CURRENT_DATE` 是不是业务今天」在跨时区部署下的问题；且这是一个隐式全局状态，新来的连接、新的工具、CI 里的 psql 都可能不是这个设置。显式表达式比隐式配置可靠。

## Consequences

- 新增时间列时必须先答一个问题：**这是 A 类还是 B 类？** 答不出来说明还没想清楚这个字段的业务含义。
- A 类列的读写都要走 `business-date.ts` 的工具函数，不能直接 `NOW()` / `CURRENT_DATE`。
- 手工跑 SQL 维护 A 类列时，写 `'2026-12-31'` 就是 12-31（`date` 无时区，不会歧义）；这是选 `date` 的一个额外好处 —— 原来那个「裸字面量在 UTC session 下偏 8 小时」的坑直接消失。
- 回归保护：`src/announcement/announcement.date-semantics.spec.ts` 用源码断言钉死「不许出现 `CURRENT_DATE` / 裸 `NOW()` 比较 / `expire_time > 今天`」。
