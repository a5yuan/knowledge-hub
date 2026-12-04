<script setup lang="ts">
import { computed } from 'vue'
import { Moon, Sunny, Monitor } from '@element-plus/icons-vue'
import { useTheme, setTheme, type ThemeMode } from '@/composables/useTheme'

/**
 * 主题切换（亮 / 暗 / 跟随系统）。
 *
 * 为什么是三档下拉而不是一个「太阳/月亮」按钮：需求明确「系统偏好是默认」，
 * 用户点过切换之后必须还能回到「跟随系统」。二态按钮做不到这件事，
 * 用户只能靠清缓存回到默认，等于默认态不可达。
 */
const { mode, resolved } = useTheme()

const ICONS = { system: Monitor, light: Sunny, dark: Moon } as const

const currentIcon = computed(() => ICONS[mode.value])

const currentLabel = computed(() => {
  if (mode.value === 'system') return `跟随系统（当前${resolved.value === 'dark' ? '暗色' : '亮色'}）`
  return mode.value === 'dark' ? '暗色' : '亮色'
})

function onCommand(cmd: string | number | object): void {
  setTheme(String(cmd) as ThemeMode)
}
</script>

<template>
  <el-dropdown trigger="click" @command="onCommand">
    <button class="theme-toggle" type="button" :aria-label="`切换主题：${currentLabel}`">
      <el-icon :size="18" aria-hidden="true">
        <component :is="currentIcon" />
      </el-icon>
    </button>
    <template #dropdown>
      <el-dropdown-menu>
        <el-dropdown-item command="system" :class="{ 'is-active': mode === 'system' }">
          <el-icon><Monitor /></el-icon>跟随系统
        </el-dropdown-item>
        <el-dropdown-item command="light" :class="{ 'is-active': mode === 'light' }">
          <el-icon><Sunny /></el-icon>亮色
        </el-dropdown-item>
        <el-dropdown-item command="dark" :class="{ 'is-active': mode === 'dark' }">
          <el-icon><Moon /></el-icon>暗色
        </el-dropdown-item>
      </el-dropdown-menu>
    </template>
  </el-dropdown>
</template>

<style scoped>
.theme-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--kh-text-regular);
  cursor: pointer;
}

.theme-toggle:hover {
  background: var(--kh-bg-hover);
}

.theme-toggle:focus-visible {
  outline: 2px solid var(--kh-color-primary);
  outline-offset: 2px;
}

/* 下拉里当前项加重，用户一眼看出「现在选的是哪个」 */
.is-active {
  color: var(--kh-color-primary);
  font-weight: 600;
}
</style>
