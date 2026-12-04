/**
 * 权限判定 —— 越权的最后一道闸。
 *
 * 为什么值得测：store 里的 hasPermission 有两条容易写错、又不易在页面上暴露的规则：
 * 1. admin 短路放行（否则管理员会因为权限码表里没列全而看不到自己的功能）
 * 2. fail-closed（权限码拉取失败时一律不通过）。第二条曾经是 fail-open ——
 *    接口抖一下就等于全量放行，普通账号能看见系统管理菜单。这是能当场复现的越权，
 *    所以这里把它钉死成断言。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useUserStore } from '@/stores/user'
import { setRefreshToken } from '@/api/session'
import type { PublicUser } from '@/types/api'

// store 顶层 import 了 api/auth 与 api/http，二者会连带 axios 与 localStorage。
// 权限判定本身是纯内存计算，不需要真实网络，这里只把「拉权限码」这一个入口换成桩。
vi.mock('@/api/auth', () => ({
  fetchMe: vi.fn(),
  fetchMyPermissions: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
}))

const { fetchMyPermissions, logout: logoutApi } = await import('@/api/auth')
const mockFetchPermissions = vi.mocked(fetchMyPermissions)
const mockLogoutApi = vi.mocked(logoutApi)

/** 造一个字段完整的 PublicUser（缺字段会被 TS 拦下，所以按 User 的实际形状补齐） */
function makeUser(over: Partial<PublicUser>): PublicUser {
  return {
    id: '1',
    username: 'someone',
    displayName: '某人',
    role: 'member',
    departmentId: null,
    status: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...over,
  } as PublicUser
}

const admin = makeUser({ id: '1', username: 'admin', displayName: '管理员', role: 'admin' })
const member = makeUser({ id: '2', username: 'amy', displayName: '艾米', role: 'member' })

/** fetchMyPermissions 的返回形状（menus/buttons 本测试不消费，给空数组即可） */
function permissions(codes: string[]) {
  return { codes, menus: [], buttons: codes }
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
})

describe('hasPermission — admin 短路', () => {
  it('admin 对任意权限码放行，无需先加载权限表', () => {
    const store = useUserStore()
    store.user = admin
    expect(store.hasPermission('system:user')).toBe(true)
    expect(store.hasPermission('任意不存在的码')).toBe(true)
  })
})

describe('hasPermission — 普通用户 fail-closed', () => {
  it('权限码尚未加载（idle）时不放行', () => {
    const store = useUserStore()
    store.user = member
    expect(store.permissionStatus).toBe('idle')
    expect(store.hasPermission('document:create')).toBe(false)
  })

  it('权限码加载成功后，只放行集合内的码', async () => {
    mockFetchPermissions.mockResolvedValue(permissions(['document:create', 'search']))
    const store = useUserStore()
    store.user = member
    // loadPermissions 是 store 内部的实现细节，对外只暴露 retryPermissions（布局层重试按钮的入口）
    await store.retryPermissions()

    expect(store.permissionStatus).toBe('ok')
    expect(store.hasPermission('document:create')).toBe(true)
    expect(store.hasPermission('system:user')).toBe(false)
  })

  it('拉取失败（重试一次仍失败）时一律拒绝 —— 这是曾经 fail-open 的那个漏洞', async () => {
    mockFetchPermissions.mockRejectedValue(new Error('503'))
    const store = useUserStore()
    store.user = member
    await store.retryPermissions()

    expect(store.permissionStatus).toBe('failed')
    expect(mockFetchPermissions).toHaveBeenCalledTimes(2) // 失败重试一次
    expect(store.hasPermission('document:create')).toBe(false)
  })

  it('首次失败、重试成功则恢复正常放行', async () => {
    mockFetchPermissions
      .mockRejectedValueOnce(new Error('抖动'))
      .mockResolvedValueOnce(permissions(['search']))
    const store = useUserStore()
    store.user = member
    await store.retryPermissions()

    expect(store.permissionStatus).toBe('ok')
    expect(store.hasPermission('search')).toBe(true)
  })
})

describe('canReview — 审核入口可见性', () => {
  it('真实会话按角色编码判定（ROLE_REVIEWER）', () => {
    const store = useUserStore()
    store.user = { ...member, roles: ['ROLE_REVIEWER'] } as PublicUser
    expect(store.canReview).toBe(true)
  })

  it('ROLE_ADMIN 也可审核', () => {
    const store = useUserStore()
    store.user = { ...member, roles: ['ROLE_ADMIN'] } as PublicUser
    expect(store.canReview).toBe(true)
  })

  it('无 roles 字段（Mock 会话）时按压平的 role 兜底', () => {
    const store = useUserStore()
    store.user = admin
    expect(store.canReview).toBe(true)
  })

  it('普通成员不可审核', () => {
    const store = useUserStore()
    store.user = { ...member, roles: ['ROLE_USER'] } as PublicUser
    expect(store.canReview).toBe(false)
  })
})

describe('logout — 状态清空 + 服务端吊销', () => {
  it('登出后用户态与权限表都回到初始，不留残余权限', async () => {
    const store = useUserStore()
    store.user = admin
    store.permissionCodes = ['system:user']
    store.permissionStatus = 'ok'

    await store.logout()

    expect(store.user).toBeNull()
    expect(store.permissionCodes).toEqual([])
    expect(store.permissionStatus).toBe('idle')
    expect(store.hasPermission('system:user')).toBe(false)
  })

  /**
   * 工单 36：登出必须调服务端吊销。
   *
   * 只清 localStorage 是不够的 —— 服务端那行 refresh 仍有效，被复制走的 token
   * 还能续期到 7 天。所以这里钉两件事：①确实调了 ②调用顺序在清本地之前
   * （反了就取不到 refreshToken 去吊销）。
   */
  it('登出会调用服务端吊销接口，且带着当前 refreshToken', async () => {
    setRefreshToken('rt-abc-123')
    const store = useUserStore()
    store.user = admin

    await store.logout()

    expect(mockLogoutApi).toHaveBeenCalledTimes(1)
    // 必须带的是当前 refreshToken —— 带 null 服务端什么也吊销不了，等于没修
    expect(mockLogoutApi).toHaveBeenCalledWith('rt-abc-123')
  })

  it('服务端吊销失败也必须清干净本地，不能把用户卡在登录态', async () => {
    mockLogoutApi.mockRejectedValueOnce(new Error('network down'))
    const store = useUserStore()
    store.user = admin
    store.permissionCodes = ['system:user']
    store.permissionStatus = 'ok'

    // 不 reject：登出接口挂了不能阻断登出
    await expect(store.logout()).resolves.toBeUndefined()

    expect(store.user).toBeNull()
    expect(store.permissionCodes).toEqual([])
    expect(store.permissionStatus).toBe('idle')
  })
})
