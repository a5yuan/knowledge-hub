<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useUserStore } from '@/stores/user'
import { fetchPendingReviewCount } from '@/api/documents'
import { isRealResource } from '@/api/endpoint'
import ThemeToggle from '@/components/ThemeToggle.vue'

const route = useRoute()
const router = useRouter()
const userStore = useUserStore()

interface MenuItem {
  path: string
  title: string
  icon: string
  adminOnly?: boolean
  reviewerOnly?: boolean
  /** 页面权限码（权限模型控制工单）：配置后按当前用户权限过滤显隐 */
  permission?: string
}

const menuItems: MenuItem[] = [
  { path: '/dashboard', title: '首页大盘', icon: 'Odometer', permission: 'dashboard' },
  { path: '/documents', title: '文档管理', icon: 'FolderOpened', permission: 'document' },
  { path: '/documents/reviews', title: '审核工作台', icon: 'Finished', reviewerOnly: true },
  { path: '/search', title: '智能搜索', icon: 'Search', permission: 'search' },
  { path: '/ai-qa', title: 'AI智能问答', icon: 'ChatDotRound' },
  { path: '/knowledge-graph', title: '知识图谱', icon: 'Share' },
  { path: '/profile', title: '个人中心', icon: 'User', permission: 'profile' },
  { path: '/admin', title: '系统管理', icon: 'Setting', adminOnly: true },
]

const visibleMenuItems = computed(() =>
  menuItems.filter((item) => {
    if (item.adminOnly && !userStore.isAdmin) return false
    if (item.reviewerOnly && !userStore.canReview) return false
    if (item.permission && !userStore.hasPermission(item.permission)) return false
    return true
  }),
)

const activePath = computed(() => route.path)

/**
 * ≤768px 的导航抽屉开关。
 * 断点本身交给 CSS（媒体查询决定汉堡按钮/顶部菜单谁显示），JS 只负责抽屉状态：
 * 这样桌面态不需要 matchMedia 监听，也不会因为 resize 时机不同步把菜单弄丢。
 */
const navDrawer = ref(false)

// ---------- 待审角标（工单 03）：真实模式轮询待审数，30s 间隔且页签隐藏时暂停 ----------
// 初值必须是 0（工单 27 §E）：此前写死 3，真实模式下首帧先显示一个假数字，
// 且无审核权的账号也会看到「3 篇待审」。宁可先空着，也不要显示假的。
const pendingCount = ref(0)
const realDocuments = computed(() => isRealResource('documents'))
let badgeTimer: ReturnType<typeof setInterval> | undefined
const BADGE_INTERVAL_MS = 30000

async function refreshBadge(): Promise<void> {
  if (document.hidden) return
  try {
    pendingCount.value = await fetchPendingReviewCount()
  } catch {
    // 角标拉取失败不打扰用户，保留上次值
  }
}

function startBadgePolling(): void {
  if (!realDocuments.value || !userStore.canReview) return
  void refreshBadge()
  badgeTimer ??= setInterval(() => void refreshBadge(), BADGE_INTERVAL_MS)
}

/** 审核动作后角标立即失效（Reviews.vue 发出），不依赖 30s 轮询 */
function onReviewChanged(): void {
  void refreshBadge()
}

onMounted(() => {
  startBadgePolling()
  window.addEventListener('kh:pending-review-changed', onReviewChanged)
})

onUnmounted(() => {
  if (badgeTimer !== undefined) clearInterval(badgeTimer)
  window.removeEventListener('kh:pending-review-changed', onReviewChanged)
})

async function onUserCommand(command: string | number | object) {
  const cmd = String(command)
  if (cmd === 'profile') {
    router.push('/profile')
  } else if (cmd === 'logout') {
    // 先等服务端吊销 refresh（工单 36），再跳转。logout() 内部已保证失败也清本地，不会卡住。
    await userStore.logout()
    router.push('/login')
  }
}
</script>

<template>
  <el-container class="layout">
    <!-- 跳转链接：整站第一个 Tab 落点。键盘/读屏用户不必先 Tab 过 8 个导航项才能到内容区。
         href 指向下面 el-main 的 id，styles/index.css 里的 .skip-link 负责「默认移出视口、聚焦滑入」。 -->
    <a class="skip-link" href="#main-content">跳到主内容</a>

    <!-- el-header 渲染出来的就是 <header>，不必再套一层 div 做地标 -->
    <el-header class="layout-header" height="56px">
      <div class="header-left">
        <!-- 汉堡按钮：只在 ≤768px 显示（CSS 控制），顶部菜单此时收进抽屉。
             aria-expanded / aria-controls 让读屏器知道「这个按钮控制一块区域，现在是开还是关」；
             状态跟着 navDrawer 双向同步（点遮罩关闭、点菜单项自动关闭也会更新）。 -->
        <button
          class="nav-toggle"
          type="button"
          :aria-label="navDrawer ? '关闭导航菜单' : '打开导航菜单'"
          :aria-expanded="navDrawer"
          aria-controls="nav-drawer"
          @click="navDrawer = true"
        >
          <el-icon :size="20" aria-hidden="true">
            <Expand />
          </el-icon>
        </button>
        <div class="logo">
          <el-icon class="logo-icon" :size="22" aria-hidden="true">
            <Collection />
          </el-icon>
          <span class="logo-text">企业智能知识库系统</span>
        </div>
        <!-- 顶部菜单是站点主地标之一：包 <nav> 让读屏器能按「地标列表」直接跳到这里 -->
        <nav class="top-nav" aria-label="主导航">
          <el-menu class="top-menu" mode="horizontal" :default-active="activePath" :ellipsis="false" router>
            <el-menu-item v-for="item in visibleMenuItems" :key="item.path" :index="item.path">
              <el-icon aria-hidden="true">
                <component :is="item.icon" />
              </el-icon>
              <span>{{ item.title }}</span>
            </el-menu-item>
          </el-menu>
        </nav>
      </div>

      <div class="header-right">
        <!-- 主题切换：亮 / 暗 / 跟随系统三档。放在铃铛左边，属于「全局设置」而非「内容操作」 -->
        <ThemeToggle />
        <el-tooltip
          v-if="userStore.canReview"
          :content="`待审文档 ${pendingCount} 篇`"
          placement="bottom"
        >
          <!-- 铃铛只有图标、本身不可点击（角标只是提示数量）。
               role="status" 隐含 aria-live=polite：待审数从 3 变 4 时读屏器会播报，
               而不用用户自己去表格里数。可见文字都在 .sr-only 里，视觉零变化。 -->
          <span class="notice-entry" role="status" aria-live="polite">
            <span class="sr-only">待审文档 {{ pendingCount }} 篇</span>
            <el-badge :value="pendingCount" :hidden="pendingCount === 0" class="notice-badge">
              <el-icon :size="18" class="notice-icon" aria-hidden="true">
                <Bell />
              </el-icon>
            </el-badge>
          </span>
        </el-tooltip>
        <!-- 头像下拉：触发器是 span（Element Plus 会给它加 tabindex），
             纯图标的头像 + 箭头读屏器念不出「这是用户菜单」，用 aria-label 明示身份，
             aria-haspopup 告诉读屏器「回车会弹出菜单」。 -->
        <el-dropdown trigger="click" @command="onUserCommand">
          <span
            class="user-entry"
            :aria-label="`用户菜单：${userStore.user?.displayName ?? '当前用户'}`"
            aria-haspopup="true"
          >
            <el-avatar :size="28" class="user-avatar" :alt="`${userStore.user?.displayName ?? '用户'}的头像`">
              <el-icon aria-hidden="true">
                <UserFilled />
              </el-icon>
            </el-avatar>
            <span class="user-name">{{ userStore.user?.displayName }}</span>
            <el-icon class="user-arrow" aria-hidden="true">
              <ArrowDown />
            </el-icon>
          </span>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item command="noop" disabled>
                {{ userStore.user?.displayName }}（{{ userStore.roleLabel }}）
              </el-dropdown-item>
              <el-dropdown-item command="profile">个人中心</el-dropdown-item>
              <el-dropdown-item command="logout" :divided="true">
                退出登录
              </el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
      </div>
    </el-header>

    <!-- 工单 27 §E：权限码加载失败 → fail-closed（菜单按无权限处理）+ 明示原因，而不是静默半空 -->
    <el-alert
      v-if="userStore.permissionStatus === 'failed'"
      class="perm-alert"
      type="warning"
      :closable="false"
      show-icon
    >
      <template #title>
        权限信息加载失败，已按「无权限」处理，部分菜单暂时隐藏。
        <el-button link type="primary" @click="userStore.retryPermissions()">重试</el-button>
      </template>
    </el-alert>

    <!-- el-main 渲染出来就是 <main>（唯一主地标）。
         id="main-content" 是 skip link 的落点；tabindex="-1" 让它能被脚本/锚点聚焦，
         但不会进入 Tab 序列（用户按 Tab 时不会莫名停在整块内容区上）。 -->
    <el-main id="main-content" class="layout-main" tabindex="-1">
      <router-view />
    </el-main>

    <!-- ≤768px 的导航抽屉：与顶部菜单共用 visibleMenuItems，权限过滤只有一份逻辑。
         抽屉关闭时被 el-overlay 隐藏，不占布局空间，桌面态零影响。
         aria-label：抽屉 with-header=false 时 Element Plus 只能回落到无名的 "dialog"，
         读屏器只会念「对话框」，补一个名字说明这是导航。
         id 对应汉堡按钮的 aria-controls，让两者在无障碍树里明确配对。 -->
    <el-drawer
      id="nav-drawer"
      v-model="navDrawer"
      direction="ltr"
      size="248px"
      :with-header="false"
      class="nav-drawer"
      aria-label="主导航菜单"
    >
      <div class="nav-drawer-head">
        <el-icon class="logo-icon" :size="20">
          <Collection />
        </el-icon>
        <span class="nav-drawer-title">企业智能知识库系统</span>
      </div>
      <el-menu :default-active="activePath" class="nav-drawer-menu" router @select="navDrawer = false">
        <el-menu-item v-for="item in visibleMenuItems" :key="item.path" :index="item.path">
          <el-icon>
            <component :is="item.icon" />
          </el-icon>
          <span>{{ item.title }}</span>
        </el-menu-item>
      </el-menu>
    </el-drawer>
  </el-container>
</template>

<style scoped>
.layout {
  height: 100%;
}

.layout-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 24px;
  background: var(--kh-bg-card);
  border-bottom: 1px solid var(--kh-border-light);
}

.header-left {
  display: flex;
  align-items: center;
  gap: 24px;
  min-width: 0;
  flex: 1;
}

.logo {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.logo-icon {
  color: var(--el-color-primary);
}

.logo-text {
  font-size: 16px;
  font-weight: 600;
  color: var(--kh-text-primary);
  white-space: nowrap;
}

.top-menu {
  flex: 1;
  min-width: 0;
  border-bottom: none;
}

/* 导航地标包住横向菜单：nav 承担原来的 flex 增长角色（菜单本体仍是内部滚动条） */
.top-nav {
  display: flex;
  flex: 1;
  min-width: 0;
}

.top-menu .el-menu-item {
  height: 56px;
  line-height: 56px;
}

.header-right {
  display: flex;
  align-items: center;
  gap: 20px;
  flex-shrink: 0;
}

/* 铃铛外层包裹：只为承载 role="status" + 视觉居中，不改变原有尺寸 */
.notice-entry {
  display: inline-flex;
  align-items: center;
}

.notice-badge {
  display: flex;
  align-items: center;
}

.notice-icon {
  color: var(--kh-text-regular);
  cursor: pointer;
}

.user-entry {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  /* 原先是 outline: none —— 键盘 Tab 到头像下拉时完全看不出焦点。
     去掉后由全局 :focus-visible 接管：鼠标点不闪、键盘 Tab 有环。 */
  border-radius: 6px;
}

.user-avatar {
  background-color: var(--el-color-primary);
}

.user-name {
  font-size: 14px;
  color: var(--kh-text-primary);
}

.user-arrow {
  font-size: 12px;
  color: var(--kh-text-secondary);
}

.layout-main {
  padding: 0;
  background-color: var(--kh-bg-muted);
  overflow: auto;
}

/* skip link 跳到主内容后浏览器会聚焦 <main>（tabindex=-1）。
   整块内容区如果画一圈外框描边，看起来像布局错乱；改用 inset 内描边：
   焦点范围仍可见（用户知道「跳成功了」），但不破坏页面外观。
   这是唯一一处刻意弱化焦点环的位置，因为它标记的是容器而非可操作控件。 */
.layout-main:focus-visible {
  outline: 2px solid var(--el-color-primary-light-5);
  outline-offset: -2px;
}

/* 权限加载失败提示条：贴在内容区顶部，不遮挡菜单 */
.perm-alert {
  border-radius: 0;
  border-left: none;
  border-right: none;
}

/* 汉堡按钮：桌面态不存在（display:none），≤768px 才出现 */
.nav-toggle {
  display: none;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--kh-text-primary);
  cursor: pointer;
  flex-shrink: 0;
}

.nav-toggle:hover {
  background: var(--kh-bg-muted);
}

/* 抽屉导航样式（抽屉体在 body 上，但 scoped 属性仍跟随根元素，样式照样命中） */
.nav-drawer-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 4px 16px;
}

.nav-drawer-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--kh-text-primary);
}

.nav-drawer-menu {
  border-right: none;
}

/* ==========================================================================
   ≤1024px：顶部空间不够，菜单改为「横向滚动」而不是继续撑宽整页。
   根因：el-menu :ellipsis="false" 时菜单项不收缩，而 .layout-header 是
   justify-content:space-between 的定宽 flex，菜单合计 ~1250px 会把 header
   （进而 documentElement）顶到 1250px，全站页面都在 375/768 下横向溢出。
   这里让菜单自己成为一个可横向滚动的窄条，宽度由父容器（flex:1 min-width:0）决定。
   ========================================================================== */
@media (max-width: 1024px) {
  .layout-header {
    padding: 0 12px;
  }

  .header-left {
    gap: 12px;
  }

  .top-menu {
    overflow-x: auto;
    overflow-y: hidden;
    /* 56px 的头部里露出滚动条太占视觉，隐藏但保留滚动能力 */
    scrollbar-width: none;
  }

  .top-menu::-webkit-scrollbar {
    display: none;
  }

  .top-menu .el-menu-item {
    padding: 0 12px;
  }

  .header-right {
    gap: 12px;
  }
}

/* ==========================================================================
   ≤768px：手机 —— 顶部菜单整条收进抽屉，只留汉堡 + logo + 头像。
   留出内容区的整宽（375 - 24 padding），避免「菜单吃掉半屏」。
   ========================================================================== */
@media (max-width: 768px) {
  .nav-toggle {
    display: inline-flex;
  }

  .top-menu {
    display: none;
  }

  .header-left {
    gap: 8px;
  }

  .logo-text {
    font-size: 14px;
  }

  /* 用户名/箭头在窄屏纯占宽，收进下拉菜单里一样能看到 */
  .user-name,
  .user-arrow {
    display: none;
  }

  .header-right {
    gap: 10px;
  }
}
</style>
