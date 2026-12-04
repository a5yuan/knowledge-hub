<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { useUserStore } from '@/stores/user'

/**
 * 系统管理布局（权限模型控制工单）：左侧子菜单 + 右侧内容区，复刻角色权限页原型图。
 * 子菜单按当前用户权限码过滤（system:user / system:role / system:team / system:dept）。
 */
const route = useRoute()
const userStore = useUserStore()

interface AdminMenuItem {
  path: string
  title: string
  icon: string
  permission: string
}

const menuItems: AdminMenuItem[] = [
  { path: '/admin/users', title: '用户管理', icon: 'User', permission: 'system:user' },
  { path: '/admin/roles', title: '角色权限', icon: 'Lock', permission: 'system:role' },
  { path: '/admin/teams', title: '团队管理', icon: 'UserFilled', permission: 'system:team' },
  // 18 号工单：组织架构（部门树维护）
  { path: '/admin/departments', title: '组织架构', icon: 'OfficeBuilding', permission: 'system:dept' },
  // 21 号工单：公告管理（权限码 4000000000000000087，21 号工单新建）
  { path: '/admin/announcements', title: '公告管理', icon: 'Bell', permission: 'system:announcement' },
]

const visibleMenuItems = computed(() =>
  menuItems.filter((item) => userStore.hasPermission(item.permission)),
)

const activePath = computed(() => route.path)
</script>

<template>
  <div class="admin-layout">
    <!-- 侧栏是「系统管理」这一组子页面的导航：包 <nav> 让读屏器把它识别成导航地标 -->
    <nav class="admin-aside" aria-label="系统管理导航">
      <div class="aside-label">系统管理</div>
      <el-menu :default-active="activePath" router class="aside-menu">
        <el-menu-item v-for="item in visibleMenuItems" :key="item.path" :index="item.path">
          <el-icon aria-hidden="true">
            <component :is="item.icon" />
          </el-icon>
          <span>{{ item.title }}</span>
        </el-menu-item>
      </el-menu>
    </nav>
    <!-- 原来是 <main>，但外层 MainLayout 已经有 <main> 地标：两个主内容地标等于没有定位。
         这里降级为 <section>，主地标只保留布局层那一个。 -->
    <section class="admin-main">
      <router-view />
    </section>
  </div>
</template>

<style scoped>
.admin-layout {
  display: flex;
  align-items: stretch;
  height: 100%;
}

.admin-aside {
  width: 200px;
  flex-shrink: 0;
  margin: 16px 0 16px 16px;
  background: var(--kh-bg-card);
  border-radius: 8px;
  border: 1px solid var(--kh-border-light);
}

.aside-label {
  padding: 16px 20px 8px;
  font-size: 13px;
  color: var(--kh-text-secondary);
}

.aside-menu {
  border-right: none;
}

.admin-main {
  flex: 1;
  min-width: 0;
  height: 100%;
  overflow: auto;
}

/* ==========================================================================
   ≤1024px：侧栏收窄，把宽度让给内容区（子页面的表格内部横滚，需要尽可能宽的容器）
   ========================================================================== */
@media (max-width: 1024px) {
  .admin-aside {
    width: 156px;
    margin: 10px 0 10px 10px;
  }

  .aside-label {
    padding: 12px 16px 6px;
  }
}

/* ==========================================================================
   ≤768px：侧栏 156px 在 375 宽下要吃掉 40% 屏幕，改为顶部横向标签条。
   用 flex 把 vertical el-menu 拍平成一行 + 横向滚动，省掉一半纵向空间。
   ========================================================================== */
@media (max-width: 768px) {
  .admin-layout {
    flex-direction: column;
    height: auto;
  }

  .admin-aside {
    width: auto;
    margin: 10px 10px 0;
  }

  .aside-label {
    display: none;
  }

  .aside-menu {
    display: flex;
    overflow-x: auto;
    scrollbar-width: none;
  }

  .aside-menu::-webkit-scrollbar {
    display: none;
  }

  .aside-menu :deep(.el-menu-item) {
    flex: 0 0 auto;
    height: 42px;
    line-height: 42px;
    padding: 0 12px;
    border-bottom: 2px solid transparent;
  }

  .aside-menu :deep(.el-menu-item.is-active) {
    border-bottom-color: var(--el-color-primary);
  }

  /* 内容区改为自然高度，交给页面纵向滚动（height:100% 会让内部再套一层滚动） */
  .admin-main {
    height: auto;
    overflow: visible;
  }
}
</style>
