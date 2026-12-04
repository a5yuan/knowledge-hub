import { onBeforeUnmount, onMounted, ref } from 'vue'

/**
 * 图表色板读取器。
 *
 * 为什么需要它：ECharts / 画布的配置对象里颜色必须是字面量字符串，
 * 不能写 `color: 'var(--kh-chart-doc)'`（canvas 不解析 CSS 变量）。
 * 但直接写死 hex 又会让图表在暗色下保持亮色 —— 深底上的深蓝节点基本看不见。
 *
 * 做法：把色板集中定义在 tokens.css 的 --kh-chart-* 变量里，
 * 运行时用 getComputedStyle 读回来喂给 ECharts。主题一变就重读、重绘。
 *
 * 返回一个响应式的色板对象 + 一个 revision 计数器，
 * 图表组件把 revision 放进 computed 依赖里，主题切换时自动重算 option。
 */

/** 所有图表用到的颜色键（与 tokens.css 的 --kh-chart-* 一一对应） */
export interface ChartPalette {
  doc: string
  entity: string
  person: string
  org: string
  tag: string
  location: string
  term: string
  other: string
  fallback: string
  web: string
  gap: string
  label: string
  edgeRelated: string
  edgeMention: string
  c1: string
  c2: string
  c3: string
  c4: string
  c5: string
}

/** CSS 变量名 → 色板字段 */
const VAR_MAP: Record<keyof ChartPalette, string> = {
  doc: '--kh-chart-doc',
  entity: '--kh-chart-entity',
  person: '--kh-chart-person',
  org: '--kh-chart-org',
  tag: '--kh-chart-tag',
  location: '--kh-chart-location',
  term: '--kh-chart-term',
  other: '--kh-chart-other',
  fallback: '--kh-chart-fallback',
  web: '--kh-chart-web',
  gap: '--kh-chart-gap',
  label: '--kh-chart-label',
  edgeRelated: '--kh-chart-edge-related',
  edgeMention: '--kh-chart-edge-mention',
  c1: '--kh-chart-c1',
  c2: '--kh-chart-c2',
  c3: '--kh-chart-c3',
  c4: '--kh-chart-c4',
  c5: '--kh-chart-c5',
}

/**
 * 无 DOM 环境（SSR / 单元测试）的兜底值。
 * 与 tokens.css 的亮色值保持一致 —— 不一致的话测试和真实渲染会分叉。
 */
const FALLBACK: ChartPalette = {
  doc: '#3b82f6',
  entity: '#22c55e',
  person: '#f59e0b',
  org: '#14b8a6',
  tag: '#8b5cf6',
  location: '#16a34a',
  term: '#4ade80',
  other: '#86efac',
  fallback: '#94a3b8',
  web: '#6366f1',
  gap: '#fff',
  label: '#606266',
  edgeRelated: '#9ca3af',
  edgeMention: '#3b82f6',
  c1: '#1a66ff',
  c2: '#52c41a',
  c3: '#fa8c16',
  c4: '#722ed1',
  c5: '#13c2c2',
}

/** 直接读一次（非响应式）：给不在组件生命周期里的场景用 */
export function readChartPalette(): ChartPalette {
  if (typeof window === 'undefined' || typeof getComputedStyle === 'undefined') {
    return { ...FALLBACK }
  }
  const styles = getComputedStyle(document.documentElement)
  const out = {} as ChartPalette
  for (const key of Object.keys(VAR_MAP) as (keyof ChartPalette)[]) {
    const raw = styles.getPropertyValue(VAR_MAP[key]).trim()
    // 变量未定义（例如 CSS 还没加载）时用兜底值，避免把空串塞进 ECharts 导致报错
    out[key] = raw || FALLBACK[key]
  }
  return out
}

/**
 * 组件内使用：返回响应式色板 + revision。
 *
 * revision 是给 computed 用的「变更信号」——
 * palette 是普通对象，主题切换时整体替换，revision 自增触发依赖它的 computed 重算。
 */
export function useChartPalette() {
  const palette = ref<ChartPalette>(readChartPalette())
  const revision = ref(0)

  let observer: MutationObserver | null = null

  function refresh(): void {
    palette.value = readChartPalette()
    revision.value += 1
  }

  onMounted(() => {
    // 主题切换只改 <html> 的 data-theme / class，所以监听属性变化即可，
    // 不必轮询也不依赖 useTheme 的模块状态（组件可能先于主题模块挂载）。
    observer = new MutationObserver(refresh)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    })
    // 首帧补读：mounted 之前 CSS 可能刚注入，初值不一定准
    refresh()
  })

  onBeforeUnmount(() => {
    observer?.disconnect()
    observer = null
  })

  return { palette, revision }
}
