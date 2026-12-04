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

const graphOption = computed<EChartsCoreOption>(() => ({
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
      force: props.mini
        ? { repulsion: 220, edgeLength: [40, 90], gravity: 0.08 }
        : { repulsion: 150, edgeLength: [40, 110], gravity: 0.06 },
      categories: GRAPH_CATEGORIES.map((c) => ({ name: c.name, itemStyle: { color: palette.value[c.chartKey] } })),
      data: props.nodes.map((n) => ({
        id: n.id,
        name: n.name,
        category: graphCategoryIndex(n),
        kind: n.kind,
        entityType: n.entityType,
        symbolSize: n.kind === 'document' ? 30 : props.mini ? 12 : 16,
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
      edgeSymbol: ['none', 'arrow'],
      edgeSymbolSize: 7,
      label: { show: true, position: 'right', fontSize: props.mini ? 10 : 11, color: palette.value.label },
      emphasis: { focus: 'adjacency', lineStyle: { width: 3 } },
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
