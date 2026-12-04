import { computed, ref } from 'vue'

/**
 * 主题状态（亮色 / 暗色 / 跟随系统）。
 *
 * 为什么不是简单的 boolean：需求要求「系统偏好是默认」+「手动切换也要支持」，
 * 这是三态而不是两态。'system' 必须能被用户显式选回去，否则一旦点过切换按钮，
 * 用户就再也回不到「跟随系统」了（只能清 localStorage）。
 *
 * 单一事实来源是 <html> 上的两个标记：
 *   - data-theme="dark" / "light"  → 驱动 src/styles/tokens.css 里的 --kh-* 令牌
 *   - .dark class                  → 驱动 Element Plus 官方暗色包（它只认 class）
 * 两者由 apply() 同时写入，永远同步。选择持久化到 localStorage。
 */

export type ThemeMode = 'system' | 'light' | 'dark'
export type ResolvedTheme = 'light' | 'dark'

const STORAGE_KEY = 'kh_theme'

/** 当前用户选择（'system' 表示跟随操作系统） */
const mode = ref<ThemeMode>(readStoredMode())
/** 系统是否偏好暗色（仅 mode === 'system' 时影响最终结果） */
const systemPrefersDark = ref(prefersDark())

/** 最终生效的主题 */
const resolved = computed<ResolvedTheme>(() => {
  if (mode.value === 'system') return systemPrefersDark.value ? 'dark' : 'light'
  return mode.value
})

function prefersDark(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

function readStoredMode(): ThemeMode {
  if (typeof localStorage === 'undefined') return 'system'
  const raw = localStorage.getItem(STORAGE_KEY)
  return raw === 'light' || raw === 'dark' ? raw : 'system'
}

/** 把最终主题写到 DOM。index.html 的预渲染脚本已经做过一次（防闪白），这里是运行时同步。 */
function apply(theme: ResolvedTheme): void {
  const root = document.documentElement
  root.dataset.theme = theme
  // Element Plus 官方暗色包的选择器是 html.dark，只认 class 不认 data 属性
  root.classList.toggle('dark', theme === 'dark')
}

let mediaQuery: MediaQueryList | null = null

function onSystemChange(e: MediaQueryListEvent): void {
  systemPrefersDark.value = e.matches
  // 只有「跟随系统」模式才需要响应系统变化；用户手选了亮/暗就不该被打断
  if (mode.value === 'system') apply(resolved.value)
}

/** 应用初始化：挂系统监听 + 落地当前主题。main.ts 里调用一次。 */
export function initTheme(): void {
  if (typeof window === 'undefined') return
  if (!mediaQuery && window.matchMedia) {
    mediaQuery = window.matchMedia('(prefers-color-scheme: dark)')
    mediaQuery.addEventListener('change', onSystemChange)
  }
  apply(resolved.value)
}

/** 设置主题并持久化。'system' 会清掉存储，回到跟随操作系统。 */
export function setTheme(next: ThemeMode): void {
  mode.value = next
  if (next === 'system') localStorage.removeItem(STORAGE_KEY)
  else localStorage.setItem(STORAGE_KEY, next)
  apply(resolved.value)
}

/** 在「亮」和「暗」之间切换（从 system 出发时，以当前实际生效值为基准反向切） */
export function toggleTheme(): void {
  setTheme(resolved.value === 'dark' ? 'light' : 'dark')
}

export function useTheme() {
  return { mode, resolved, systemPrefersDark, setTheme, toggleTheme }
}
