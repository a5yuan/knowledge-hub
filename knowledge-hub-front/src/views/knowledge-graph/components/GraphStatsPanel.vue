<script setup lang="ts">
import { computed } from 'vue'
import VChart from '@/components/charts/VChart.vue'
import { useChartPalette } from '@/utils/chartTokens'
import type { EChartsCoreOption } from 'echarts/core'
import type { GraphStats, HotEntity, TypeDistItem } from '@/api/graph'

/**
 * 全景图谱右侧统计区（二期工单 07）：图谱数据统计 6 卡片 + 知识点类型分布环形图 + 热点 TOP5。
 * 画布边数为前端动态值（当前渲染子图边数），其余来自后端 stats。
 */
/** 图表色板（暗色下自动切换；pieOption 依赖它，主题变了 option 会重算） */
const { palette } = useChartPalette()

const props = defineProps<{
  stats: GraphStats
  canvasEdgeCount: number
  typeDist: TypeDistItem[]
  hotTop5: HotEntity[]
}>()

/** 类型 → 展示名（与节点分类口径一致） */
const TYPE_NAME: Record<string, string> = {
  person: '人物',
  org: '组织',
  tech: '技术',
  location: '地点',
  term: '术语',
  other: '其他',
}

/**
 * 类型 → 环形图色（person/org 与节点分类色一致，knowledge 类绿系分档）。
 * 色值来自 tokens.css 的 --kh-chart-*，暗色下自动提亮 ——
 * 原来写死 hex 时，暗色下这圈绿在深底上几乎不可辨。
 */
function typeName(type: string): string {
  return TYPE_NAME[type] ?? type
}

function typeColor(type: string): string {
  const p = palette.value
  const map: Record<string, string> = {
    person: p.person,
    org: p.org,
    tech: p.entity,
    location: p.location,
    term: p.term,
    other: p.other,
  }
  return map[type] ?? p.fallback
}

const cards = computed(() => [
  { label: '文档节点', value: props.stats.docNodes },
  { label: '知识点', value: props.stats.entities },
  { label: '实体关系', value: props.stats.relatedEdges },
  { label: '文档提及', value: props.stats.mentionEdges },
  { label: '当前标签', value: props.stats.tags },
  { label: '画布边数', value: props.canvasEdgeCount },
])

const pieOption = computed<EChartsCoreOption>(() => ({
  tooltip: { trigger: 'item', formatter: '{b}：{c}（{d}%）' },
  series: [
    {
      type: 'pie',
      radius: ['45%', '72%'],
      center: ['50%', '50%'],
      avoidLabelOverlap: true,
      // 扇区间隙色必须等于容器底色：暗色下写死 #fff 会露出一圈白边
      itemStyle: { borderColor: palette.value.gap, borderWidth: 2 },
      label: { show: true, fontSize: 11, color: palette.value.label, formatter: '{b}' },
      data: props.typeDist.map((t) => ({
        name: typeName(t.type),
        value: t.count,
        itemStyle: { color: typeColor(t.type) },
      })),
    },
  ],
}))
</script>

<template>
  <div class="stats-panel">
    <el-card shadow="never" class="block">
      <h3 class="block-title">图谱数据统计</h3>
      <div class="stat-grid">
        <div v-for="c in cards" :key="c.label" class="stat-card">
          <div class="stat-value">{{ c.value }}</div>
          <div class="stat-label">{{ c.label }}</div>
        </div>
      </div>
    </el-card>

    <el-card shadow="never" class="block">
      <h3 class="block-title">知识点类型分布</h3>
      <div class="pie-wrap">
        <!-- 图例旁已有「知识点类型分布」标题，但 canvas 内容读屏器不可见，容器要自带名称 -->
        <VChart v-if="typeDist.length" :option="pieOption" aria-label="知识点类型分布饼图" />
        <el-empty v-else description="暂无数据" :image-size="60" />
      </div>
    </el-card>

    <el-card shadow="never" class="block">
      <h3 class="block-title">热点 TOP5</h3>
      <ol v-if="hotTop5.length" class="hot-list">
        <li v-for="(h, i) in hotTop5" :key="h.name" class="hot-item">
          <span class="hot-rank" :class="`rank-${i + 1}`">{{ i + 1 }}</span>
          <span class="hot-name" :title="h.name">{{ h.name }}</span>
          <el-tag size="small" effect="plain">{{ typeName(h.entityType) }}</el-tag>
          <span class="hot-count">{{ h.mentionCount }} 次提及</span>
        </li>
      </ol>
      <el-empty v-else description="暂无数据" :image-size="60" />
    </el-card>
  </div>
</template>

<style scoped>
.stats-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.block-title {
  margin: 0 0 12px;
  font-size: 14px;
  font-weight: 600;
  color: var(--kh-text-primary);
}

.stat-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}

.stat-card {
  background: var(--kh-bg-muted);
  border-radius: 8px;
  padding: 12px 8px;
  text-align: center;
}

.stat-value {
  font-size: 22px;
  font-weight: 700;
  color: var(--el-color-primary);
  line-height: 1.2;
}

.stat-label {
  margin-top: 4px;
  font-size: 12px;
  color: var(--kh-text-secondary);
}

.pie-wrap {
  height: 220px;
}

.hot-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.hot-item {
  display: flex;
  align-items: center;
  gap: 8px;
}

.hot-rank {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: var(--kh-bg-muted);
  color: var(--kh-text-secondary);
  font-size: 12px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.rank-1 {
  background: var(--el-color-warning-light-7);
  color: var(--el-color-warning-dark-2);
}

.rank-2 {
  background: var(--el-fill-color);
  color: var(--kh-text-regular);
}

.rank-3 {
  background: var(--el-color-warning-light-5);
  color: var(--el-color-warning-dark-2);
}

.hot-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  color: var(--kh-text-primary);
}

.hot-count {
  font-size: 12px;
  color: var(--kh-text-secondary);
  flex-shrink: 0;
}
</style>
