<script lang="ts">
import type { GraphNode } from '@/api/graph'

/**
 * 原型图例色板（与 knowledge-graph 全景页共用，12 号工单抽取为共享组件）。
 *
 * 这里只保留「分类名 + 取色键」，实际色值在运行时从 tokens.css 的
 * --kh-chart-* 读（见 useChartPalette）。原先写死 hex 的后果：
 * 暗色主题下这五个色值不变，深底上深蓝/深绿节点几乎看不见。
 * 图例组件也用 chartKey 取色，保证「图例颜色 === 画布节点颜色」。
 */
export type GraphCategoryKey = 'doc' | 'entity' | 'person' | 'org' | 'tag'

export const GRAPH_CATEGORIES: { name: string; chartKey: GraphCategoryKey }[] = [
  { name: '文档', chartKey: 'doc' },
  { name: '知识点', chartKey: 'entity' },
  { name: '人物', chartKey: 'person' },
  { name: '组织', chartKey: 'org' },
  { name: '标签', chartKey: 'tag' },
]

export function graphCategoryIndex(n: Pick<GraphNode, 'kind' | 'entityType'>): number {
  if (n.kind === 'document') return 0
  if (n.entityType === 'person') return 2
  if (n.entityType === 'org') return 3
  return 1
}

export default {}
</script>

<script setup lang="ts">
import { computed, ref } from 'vue'
import type { EChartsCoreOption } from 'echarts/core'
import VChart from './VChart.vue'
import { useChartPalette } from '@/utils/chartTokens'
// GraphNode 已在上方 <script lang="ts"> 导入（双块共享模块作用域，勿重复导入）
import type { GraphEdge } from '@/api/graph'

const props = withDefaults(
  defineProps<{
    nodes: GraphNode[]
    edges: GraphEdge[]
    /** 固定高度（px）；缺省撑满父容器（全景页 flex 布局） */
    height?: number
    /** 初始缩放（全景页缩放控件用；mini 卡片用默认 1） */
    zoom?: number
    /** mini 模式：精简边样式/字号，适配时间线卡片内嵌 */
    mini?: boolean
    /** 力导图无障碍名称（canvas 内容读屏器不可见，容器必须自带说明） */
    ariaLabel?: string
  }>(),
  { zoom: 1, mini: false, ariaLabel: '知识图谱关系图' },
)

const chartRef = ref<InstanceType<typeof VChart>>()

/** 画布配色跟随主题（暗色下节点/连线/标签色整体提亮） */
const { palette } = useChartPalette()

/**
 * 「大图」判据：节点数 > 150。
 *
 * 全景页当前 251 实体 + 7 文档 = 258 节点，属大图；AI 回答里的图谱卡通常是几十个，属小图。
 * 大图关掉箭头与过渡动画，小图两者都保留（视觉更好，成本可忽略）。
 *
 * 阈值取 150 而不是更高：150 个节点时 300+ 条边的箭头已经糊成一片，
 * 再多的箭头只有成本没有信息。
 */
const largeGraph = computed(() => !props.mini && props.nodes.length > 150)

const graphOption = computed<EChartsCoreOption>(() => ({
  /**
   * 大图关掉过渡动画。
   *
   * 每个元素在动画期间都要维护插值状态（起始值、缓动、当前值），250 个节点 +
   * 400 条边同时开始入场，等于瞬间多出上千个临时对象与逐帧重绘。
   * 关掉之后图形直接落到终态 —— 在大图上观感反而更干脆（不会看到一片点乱飞后归位）。
   */
  animation: !largeGraph.value,
  tooltip: {
    formatter: (p: { dataType?: string; data?: { id?: string; name?: string; kind?: string; entityType?: string; relation?: string } }) => {
      const d = p.data
      if (!d) return ''
      if (p.dataType === 'edge') return d.relation ? `关联：${d.relation}` : '提及'
      const kind = d.kind === 'document' ? '文档' : (d.entityType === 'person' ? '人物' : d.entityType === 'org' ? '组织' : '知识点')
      return `${kind}：${d.name}`
    },
  },
  series: [
    {
      type: 'graph',
      layout: 'force',
      roam: true,
      draggable: true,
      zoom: props.zoom,
      scaleLimit: { min: 0.3, max: 4 },
      /**
       * 大图让力导向**算完直接出结果**，不要边算边动。
       *
       * `layoutAnimation: true` 时布局每一轮迭代都要把节点位置插值一帧再画，
       * 250 个节点的球状扩散过程会持续一两秒、每秒几十帧全量重绘。
       * 关掉后布局仍在后台收敛，只是不再逐帧呈现中间态。
       */
      force: props.mini
        ? { repulsion: 220, edgeLength: [40, 90], gravity: 0.08 }
        : {
            repulsion: 150,
            edgeLength: [40, 110],
            gravity: 0.06,
            layoutAnimation: !largeGraph.value,
          },
      categories: GRAPH_CATEGORIES.map((c) => ({ name: c.name, itemStyle: { color: palette.value[c.chartKey] } })),
      /**
       * 文档节点常显名称，实体节点只在悬停时显示（见下方 label.show）。
       *
       * 文档节点只有个位数（当前 7 个），它们是「这张图在说什么」的锚点，
       * 关掉之后画布就只剩一堆没有语义的点，观感反而更差。实体有 250+，
       * 常显标签会互相压成一团 —— 本来也读不出来。
       */
      data: props.nodes.map((n) => ({
        id: n.id,
        name: n.name,
        category: graphCategoryIndex(n),
        kind: n.kind,
        entityType: n.entityType,
        symbolSize: n.kind === 'document' ? 30 : props.mini ? 12 : 16,
        ...(n.kind === 'document' ? { label: { show: true } } : {}),
      })),
      links: props.edges.map((e) => ({
        source: e.source,
        target: e.target,
        kind: e.kind,
        relation: e.relation,
        lineStyle: e.kind === 'related'
          ? { type: 'dashed', color: palette.value.edgeRelated, width: 1.2 }
          : { color: palette.value.edgeMention, width: 1.6 },
      })),
      /**
       * 大图不画箭头。
       *
       * `['none','arrow']` 会给**每一条边**生成一个箭头符号 —— 当前 414 条边 =
       * 414 个额外绘制元素，而它们在这个密度的图里根本分辨不出来（箭头比线宽还小）。
       * 方向信息由图例区分（实线=提及、虚线=关联）已经够用，小图仍保留箭头。
       *
       * 注意：这不是「关掉一堆看不见的装饰」的借口 —— 每个元素都要建对象、走渲染管线，
       * 数量和内存是线性关系，实测见 evidence/2026-12-08-kg-tier2/。
       */
      edgeSymbol: largeGraph.value ? ['none', 'none'] : ['none', 'arrow'],
      edgeSymbolSize: 7,
      /**
       * 标签默认**不显示**。
       *
       * 为什么：250+ 个实体每个挂一个文本元素，要测量、排版、绘制 —— 这是本页
       * 最大的开销之一；而这些标签在 1600px 的画布上本来就重叠得读不出来，
       * 「全显示」等于「全看不清」。改成悬停才显示，信息没少，成本掉一个量级。
       *
       * 文档节点例外，在 data 里单独开了 `label.show`（见上方注释）。
       * 小图模式（props.mini，AI 回答里的图谱卡）节点少，保持常显。
       */
      label: {
        show: props.mini,
        position: 'right',
        fontSize: props.mini ? 10 : 11,
        color: palette.value.label,
      },
      emphasis: {
        focus: 'adjacency',
        // 悬停：高亮相邻节点 + 把这一条的名称显示出来
        label: { show: true, fontWeight: 600 },
        lineStyle: { width: 3 },
      },
      left: 10,
      right: 10,
      top: props.mini ? 10 : 20,
      bottom: props.mini ? 10 : 50,
    },
  ],
}))

/** 暴露 ECharts 实例：全景页文档节点点击事件绑定与缩放控件依赖 */
defineExpose({ getInstance: () => chartRef.value?.getInstance() })
</script>

<template>
  <!-- aria-label 一路透传给 VChart（它负责 role="img"），mini 卡片与全景页共用同一套语义 -->
  <VChart ref="chartRef" :option="graphOption" :aria-label="ariaLabel"
    :style="height ? { height: `${height}px` } : undefined" />
</template>
