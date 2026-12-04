import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import type { PublicUser } from '@/types/api'
import {
  fetchMe,
  fetchMyPermissions,
  login as loginApi,
  logout as logoutApi,
} from '@/api/auth'
import { getToken, setToken } from '@/api/http'
import { clearSession, getRefreshToken } from '@/api/session'

/**
 * 登录用户态：token 存 localStorage（见 api/http），用户信息存本 store。
 * 刷新页面后 store 为空，由路由守卫调用 restoreSession() 经 /auth/me 恢复（工单 03）。
 */
export const useUserStore = defineStore('user', () => {
  const user = ref<PublicUser | null>(null)
  /** 当前用户权限码集合（/auth/permissions，登录/恢复会话后拉取） */
  const permissionCodes = ref<string[]>([])

  const isLoggedIn = computed(() => user.value !== null)
  const isAdmin = computed(() => user.value?.role === 'admin')
  const roleLabel = computed(() => (user.value?.role === 'admin' ? '管理员' : '成员'))
  /**
   * 审核权限（工单 02）：真实会话按后端角色编码判定（ROLE_REVIEWER 或 ROLE_ADMIN）；
   * Mock 会话无 roles 字段，按压平的 role 兜底，保证 Mock 演示下管理员可见审核入口（工单 03 菜单依赖）。
   */
  const canReview = computed(() => {
    const roles = user.value?.roles
    return roles ? roles.includes('ROLE_REVIEWER') || roles.includes('ROLE_ADMIN') : user.value?.role === 'admin'
  })

  /**
   * 权限码加载状态（工单 27 §E：由 fail-open 改为 fail-closed）。
   *
   * 此前实现是「拉取失败保留空集，hasPermission 兜底放行」——接口抖一下等于全量放行，
   * 普通账号能看见系统管理菜单。这是演示里唯一能当场复现的越权。
   * 现在：失败重试一次，仍失败则标记 failed，判定一律不通过，并由布局层给出提示。
   */
  const permissionStatus = ref<'idle' | 'ok' | 'failed'>('idle')

  /** 拉取当前用户权限码（/auth/permissions）；失败重试一次，仍失败标记 failed（fail-closed） */
  async function loadPermissions(): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const overview = await fetchMyPermissions()
        permissionCodes.value = overview.codes
        permissionStatus.value = 'ok'
        return
      } catch {
        if (attempt === 1) {
          permissionCodes.value = []
          permissionStatus.value = 'failed'
        }
      }
    }
  }

  /** 供布局层的「重试」按钮调用：重新拉一次，成功即恢复菜单 */
  async function retryPermissions(): Promise<void> {
    permissionStatus.value = 'idle'
    await loadPermissions()
  }

  /**
   * 按钮级/页面级渲染判定：admin 短路放行；
   * 其余一律要求权限码已成功加载且包含该码（fail-closed，见 permissionStatus 注释）。
   */
  function hasPermission(code: string): boolean {
    if (isAdmin.value) return true
    if (permissionStatus.value !== 'ok') return false
    return permissionCodes.value.includes(code)
  }

  async function login(username: string, password: string): Promise<void> {
    const result = await loginApi(username, password)
    setToken(result.token)
    user.value = result.user
    await loadPermissions()
    // 会话桥（spec §3.3）：登录后镜像进 Mock 内存库，使 /api 端点组在真实登录态下可用
    const { bridgeSession } = await import('@/mocks/identity')
    bridgeSession(result.user)
  }

  /** 用本地 token 恢复会话；失败（token 无效/过期）清凭证。单飞避免并发守卫重复请求 */
  let restoring: Promise<void> | null = null
  function restoreSession(): Promise<void> {
    restoring ??= (async () => {
      if (!getToken()) return
      try {
        user.value = await fetchMe()
        await loadPermissions()
        // 会话桥：页面刷新后 Mock 内存库重建，必须重新镜像（spec §3.3）
        const { bridgeSession } = await import('@/mocks/identity')
        bridgeSession(user.value)
      } catch {
        user.value = null
        permissionCodes.value = []
        permissionStatus.value = 'idle'
        clearSession()
      }
    })().finally(() => {
      restoring = null
    })
    return restoring
  }

  /**
   * 登出：先让服务端吊销 refresh token（工单 36），再清本地会话与用户态。
   *
   * 顺序不能反 —— 清了本地就拿不到 refreshToken 去吊销了。
   * 服务端调用失败**不阻断登出**：接口挂了不能把用户卡在登录态，所以放 finally 里清本地。
   * 页面跳转仍由调用方处理（保持原有契约）。
   */
  async function logout(): Promise<void> {
    const refreshToken = getRefreshToken()
    try {
      await logoutApi(refreshToken)
    } catch {
      // 网络失败 / token 已失效都无所谓：本地照样要清干净
    } finally {
      clearSession()
      user.value = null
      permissionCodes.value = []
      permissionStatus.value = 'idle'
    }
  }

  /** 个人资料更新后同步本地用户态（顶栏显示跟随刷新） */
  function setUser(u: PublicUser): void {
    user.value = u
  }

  return {
    user,
    permissionCodes,
    permissionStatus,
    isLoggedIn,
    isAdmin,
    roleLabel,
    canReview,
    hasPermission,
    retryPermissions,
    login,
    restoreSession,
    logout,
    setUser,
  }
})
