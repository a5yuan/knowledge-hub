/**
 * 文档列表的「筛选参数组装」—— 真实通道请求参数的唯一生成点。
 *
 * 为什么值得测：这是前端与后端之间唯一的筛选契约。分区（zone）语义翻译错了，
 * 页面不会报错，只会安静地显示错误的行（比如「我的文档」里混进别人的文档，
 * 或归档区显示全部）。这类 bug 靠点页面很难发现，靠这条断言一眼就能看见。
 */
import { describe, expect, it } from 'vitest'
import { toBackendListQuery } from '@/api/adapters/document'

const ME = 'user-42'

describe('toBackendListQuery — 分页基线', () => {
  it('未传分页时回落到 page=1 / pageSize=10', () => {
    expect(toBackendListQuery({ zone: 'mine' }, ME)).toMatchObject({ page: 1, pageSize: 10 })
  })

  it('显式分页原样透传（不被默认值覆盖）', () => {
    expect(toBackendListQuery({ zone: 'mine', page: 3, pageSize: 50 }, ME)).toMatchObject({
      page: 3,
      pageSize: 50,
    })
  })
})

describe('toBackendListQuery — zone 语义翻译', () => {
  it('mine：按当前用户过滤，并要求后端排除归档', () => {
    expect(toBackendListQuery({ zone: 'mine' }, ME)).toMatchObject({
      author_id: ME,
      exclude_archived: 'true',
    })
  })

  it('public：只取公开且未归档', () => {
    expect(toBackendListQuery({ zone: 'public' }, ME)).toMatchObject({
      is_public: 'true',
      exclude_archived: 'true',
    })
  })

  it('archive：status=3，且不叠加排除归档（否则自己把自己排掉）', () => {
    const params = toBackendListQuery({ zone: 'archive' }, ME)
    expect(params.status).toBe(3)
    expect(params.exclude_archived).toBeUndefined()
  })

  it('department：交给后端按登录用户部门解析，前端不传 author_id', () => {
    const params = toBackendListQuery({ zone: 'department' }, ME)
    expect(params.zone).toBe('department')
    expect(params.author_id).toBeUndefined()
  })

  it('未知/缺省 zone：不产生任何分区参数', () => {
    const params = toBackendListQuery({}, ME)
    expect(params.author_id).toBeUndefined()
    expect(params.is_public).toBeUndefined()
    expect(params.status).toBeUndefined()
    expect(params.zone).toBeUndefined()
  })
})

describe('toBackendListQuery — 筛选条件', () => {
  it('folderId 非空才传（空串 = 左侧「全部文档」，不能传空串给后端）', () => {
    expect(toBackendListQuery({ zone: 'mine', folderId: 'f-9' }, ME).folder_id).toBe('f-9')
    expect(toBackendListQuery({ zone: 'mine', folderId: '' }, ME).folder_id).toBeUndefined()
  })

  it('雪花 ID 分类可以传', () => {
    expect(toBackendListQuery({ zone: 'mine', categoryId: '1234567890' }, ME).category_id).toBe(
      '1234567890',
    )
  })

  it('Mock 形态的分类 id（cat-1）不传 —— 后端 bigint 列无法表达，传了会被静默丢弃', () => {
    expect(
      toBackendListQuery({ zone: 'mine', categoryId: 'cat-1' }, ME).category_id,
    ).toBeUndefined()
  })

  it('keyword 去首尾空格后作为 title 传给后端', () => {
    expect(toBackendListQuery({ zone: 'mine', keyword: '  季度报告  ' }, ME).title).toBe('季度报告')
  })

  it('纯空白 keyword 不产生 title 参数', () => {
    expect(toBackendListQuery({ zone: 'mine', keyword: '   ' }, ME).title).toBeUndefined()
  })
})
