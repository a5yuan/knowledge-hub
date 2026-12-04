/**
 * 公告域字段映射（21 号工单）。
 * snake_case 红线（ADR-0005）：后端字段名只允许出现在 src/api/adapters/ 内。
 */
import type { Announcement } from '@/types/api'

/** 后端 kh_announcement 行（announcement.service 返回的原始实体） */
export interface BackendAnnouncement {
  id: string
  title: string
  content: string
  /** → enabled（0 停用 / 1 启用，与 kh_category.status 同约定） */
  status: number
  /** → publishTime（null = 未发布） */
  publish_time: string | null
  /** → expireTime（null = 长期有效） */
  expire_time: string | null
  sort: number
  /** → createdAt */
  created_at: string
  updated_at: string
}

/** 后端 GET /announcement 的分页外壳 */
export interface BackendAnnouncementPage {
  items: BackendAnnouncement[]
  total: number
  page: number
  pageSize: number
}

/**
 * 行 → 视图对象。
 *
 * ## `created_at` 仍走 `new Date(x).toISOString()`
 *
 * 它是**审计时刻**（ADR 0007 的 B 类），保持与其余 adapter 一致。全站
 * `created_at` 的展示存在「早 8 小时」的既有偏差，本模块不单独修 —— 只修一处会让
 * 公告时间与文档/操作日志的时间对不上，反而更困惑。
 *
 * ## `publish_time` / `expire_time` **不转 Date**
 *
 * 它们是**业务日期**（ADR 0007 的 A 类），后端返回 `'YYYY-MM-DD'` 字符串。
 * 若在这里走 `new Date('2026-12-31').toISOString()`，会被当成 **UTC 零点**，
 * 再按北京时间格式化就变成 `2026-12-31 08:00` —— 凭空多出 8 小时，
 * 而且「过期日」的语义会被悄悄挪走。所以原样透传，由展示层按日期格式化。
 */
export function mapAnnouncement(b: BackendAnnouncement): Announcement {
  return {
    id: b.id,
    title: b.title,
    content: b.content,
    enabled: b.status === 1,
    createdAt: new Date(b.created_at).toISOString(),
    publishTime: b.publish_time ?? undefined,
    expireTime: b.expire_time ?? undefined,
    sort: b.sort,
  }
}
