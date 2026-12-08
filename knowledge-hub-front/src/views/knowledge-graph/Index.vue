<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import type { ECElementEvent } from 'echarts/core'
import GraphCanvas, { GRAPH_CATEGORIES } from '@/components/charts/GraphCanvas.vue'
import GraphSearchBar from './components/GraphSearchBar.vue'
import GraphStatsPanel from './components/GraphStatsPanel.vue'
import { useChartPalette } from '@/utils/chartTokens'
import { fetchGraphOverview, searchGraph, type GraphEdge, type GraphNode, type GraphOverview } from '@/api/graph'

/**
 * 知识图谱 · 全景图谱页（二期工单 07）：左 nav / 中 搜索区+力导图 / 右 统计区。
 * 进入拉 overview 全图；检索走 /kg/search 命中子图（实体+关联边+文档直连边）；
 * 画布边数为前端动态值；点击文档节点跳转文档预览。
 * 12 号工单：力导图 option 抽取为共享 GraphCanvas 组件（ai-qa 时间线图谱卡共用）。
 */
const router = useRouter()

/** 图例圆点配色：与画布节点同源（--kh-chart-*），暗色下一起变亮 */
const { palette } = useChartPalette()

// —— 状态 ——
const loading = ref(false)
const searching = ref(false)
const keyword = ref('')
const type = ref('')

const overview = ref<GraphOverview | null>(null)
const canvasNodes = ref<GraphNode[]>([])
const canvasEdges = ref<GraphEdge[]>([])
const canvasEdgeCount = computed(() => canvasEdges.value.length)

const chartRef = ref<InstanceType<typeof GraphCanvas>>()
const zoom = ref(1)

// —— 数据加载 ——
async function loadOverview(): Promise<void> {
  loading.value = true
  try {
    const data = await fetchGraphOverview()
    overview.value = data
    canvasNodes.value = data.nodes
    canvasEdges.value = data.edges
    if (data.truncated) ElMessage.warning(`节点数超出上限，已按提及数截断（当前 ${data.nodes.length} 个）`)
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '图谱加载失败')
  } finally {
    loading.value = false
  }
}

async function onSearch(): Promise<void> {
  const q = keyword.value.trim()
  if (!q) {
    ElMessage.warning('请输入检索关键词')
    return
  }
  searching.value = true
  try {
    const res = await searchGraph({ q, type: (type.value || undefined) as undefined, pageSize: 50 })
    const nodes: GraphNode[] = res.entities.map((e) => ({
      id: `entity:${e.type}:${e.name}`,
      kind: 'entity',
      name: e.name,
      entityType: e.type as GraphNode['entityType'],
      description: e.description,
    }))
    // type=document：图侧为空，用 ES 命中文档画孤立文档节点
    if (type.value === 'document') {
      for (const it of res.docs.items ?? []) {
        if (it.docId && !nodes.some((n) => n.id === `document:${it.docId}`)) {
          nodes.push({ id: `document:${it.docId}`, kind: 'document', name: it.title || it.docId, docId: it.docId })
        }
      }
    }
    const docIds = new Set<string>()
    for (const de of res.docEdges) {
      if (!docIds.has(de.docId)) {
        docIds.add(de.docId)
        nodes.push({ id: `document:${de.docId}`, kind: 'document', name: de.title, docId: de.docId })
      }
    }
    const edges: GraphEdge[] = res.edges.map((e) => ({
      source: `entity:${e.sourceType}:${e.sourceName}`,
      target: `entity:${e.targetType}:${e.targetName}`,
      kind: 'related',
      relation: e.relation,
    }))
    for (const de of res.docEdges) {
      edges.push({ source: `document:${de.docId}`, target: `entity:${de.entityType}:${de.entityName}`, kind: 'mentions' })
    }
    canvasNodes.value = nodes
    canvasEdges.value = edges
    zoom.value = 1
    if (!nodes.length) ElMessage.info('无匹配节点')
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '检索失败')
  } finally {
    searching.value = false
  }
}

function onReset(): void {
  keyword.value = ''
  type.value = ''
  void loadOverview()
}

function onExport(): void {
  if (!canvasNodes.value.length) {
    ElMessage.warning('当前画布为空，无可导出数据')
    return
  }
  const payload = {
    exportedAt: new Date().toISOString(),
    keyword: keyword.value.trim() || null,
    nodeCount: canvasNodes.value.length,
    edgeCount: canvasEdges.value.length,
    nodes: canvasNodes.value,
    edges: canvasEdges.value,
  }
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `kg-graph-${new Date().toISOString().slice(0, 10)}.json`
  a.click()
  URL.revokeObjectURL(url)
  ElMessage.success('图谱数据已导出')
}

// —— 缩放控件（实例级 merge setOption，不触发力布局重排） ——
function applyZoom(next: number): void {
  zoom.value = next
  chartRef.value?.getInstance()?.setOption({ series: [{ zoom: next }] })
}

function zoomIn(): void {
  applyZoom(Math.min(4, Math.round(zoom.value * 1.25 * 100) / 100))
}

function zoomOut(): void {
  applyZoom(Math.max(0.3, Math.round((zoom.value / 1.25) * 100) / 100))
}

function zoomReset(): void {
  applyZoom(1)
}

// —— 文档节点点击 → 文档预览 ——
let clickBound = false

function bindGraphEvents(): void {
  const chart = chartRef.value?.getInstance()
  if (!chart || clickBound) return
  clickBound = true
  chart.on('click', (params: ECElementEvent) => {
    const data = params.data as { kind?: string; docId?: string } | undefined
    if (params.dataType === 'node' && data?.kind === 'document' && data.docId) {
      void router.push(`/documents/${data.docId}/preview`)
    }
  })
}

onMounted(async () => {
  await loadOverview()
  await nextTick()
  bindGraphEvents()
})
</script>

<template>
  <div class="kg-page">
    <!-- 左：知识图谱 nav -->
    <aside class="kg-aside">
      <div class="aside-label">知识图谱</div>
      <el-menu default-active="overview" class="aside-menu">
        <el-menu-item index="overview">
          <el-icon>
            <Share />
          </el-icon>
          <span>全景图谱</span>
        </el-menu-item>
      </el-menu>
    </aside>

    <!-- 中：搜索区 + 力导图 -->
    <!-- 原来是 <main>：它嵌套在 MainLayout 的 <main> 里，页面上出现两个「主内容」地标，
         读屏器按地标跳转时会分不清。改成带名字的 <section>（区段地标），语义更准。 -->
    <section v-loading="loading" class="kg-main" aria-label="图谱画布与图例">
      <GraphSearchBar v-model:keyword="keyword" v-model:type="type" :searching="searching" @search="onSearch"
        @reset="onReset" @export="onExport" />

      <div class="canvas-wrap">
        <template v-if="canvasNodes.length">
          <GraphCanvas ref="chartRef" :nodes="canvasNodes" :edges="canvasEdges" :zoom="zoom"
            :aria-label="`知识图谱关系图，${canvasNodes.length} 个节点、${canvasEdges.length} 条关系`" />
          <!-- 缩放按钮只有「＋/－/图标」：读屏器会把 ＋ 念成「加号」，不解释它是在缩放图谱 -->
          <div class="zoom-ctl" role="group" aria-label="图谱缩放">
            <el-button size="small" aria-label="放大图谱" @click="zoomIn">＋</el-button>
            <el-button size="small" aria-label="缩小图谱" @click="zoomOut">－</el-button>
            <el-button size="small" title="复位" aria-label="缩放复位" @click="zoomReset">
              <el-icon aria-hidden="true">
                <Aim />
              </el-icon>
            </el-button>
          </div>
        </template>
        <el-empty v-else-if="!loading" description="无匹配节点" />
      </div>

      <div class="legend-bar">
        <span v-for="c in GRAPH_CATEGORIES" :key="c.name" class="legend-item">
          <span class="dot" :style="{ background: palette[c.chartKey] }" />{{ c.name }}
        </span>
        <span class="legend-item"><span class="line mentions" />提及</span>
        <span class="legend-item"><span class="line related" />关联</span>
        <span class="legend-item muted"><span class="line note" />标注（预留）</span>
        <span class="legend-tip">悬停节点显示名称；可拖拽，滚轮缩放；点击文档节点打开正文</span>
      </div>
    </section>

    <!-- 右：统计区（独立滚动） -->
    <aside class="kg-right">
      <GraphStatsPanel
        :stats="overview?.stats ?? { docNodes: 0, entities: 0, relatedEdges: 0, mentionEdges: 0, tags: 0 }"
        :canvas-edge-count="canvasEdgeCount" :type-dist="overview?.typeDist ?? []"
        :hot-top5="overview?.hotTop5 ?? []" />
    </aside>
  </div>
</template>

<style scoped>
.kg-page {
  display: flex;
  align-items: stretch;
  gap: 12px;
  height: calc(100vh - 56px - 16px);
  padding: 8px 12px 12px 0;
}

.kg-aside {
  width: 180px;
  flex-shrink: 0;
  background: var(--kh-bg-card);
  border: 1px solid var(--kh-border-light);
  border-radius: 8px;
  padding-top: 8px;
}

.aside-label {
  padding: 8px 20px 6px;
  font-size: 13px;
  color: var(--kh-text-secondary);
}

.aside-menu {
  border-right: none;
}

.kg-main {
  flex: 1;
  min-width: 520px;
  background: var(--kh-bg-card);
  border: 1px solid var(--kh-border-light);
  border-radius: 8px;
  padding: 16px;
  display: flex;
  flex-direction: column;
}

.canvas-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  margin-top: 12px;
}

.zoom-ctl {
  position: absolute;
  right: 16px;
  bottom: 48px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.zoom-ctl .el-button {
  margin: 0;
  width: 36px;
  padding: 0;
}

.legend-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 14px;
  padding: 8px 4px 0;
  font-size: 12px;
  color: var(--kh-text-regular);
}

.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.legend-item.muted {
  color: var(--kh-text-disabled);
}

.dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  display: inline-block;
}

.line {
  width: 20px;
  height: 0;
  display: inline-block;
}

.line.mentions {
  border-top: 2px solid var(--kh-chart-edge-mention);
}

.line.related {
  border-top: 2px dashed var(--kh-chart-edge-related);
}

.line.note {
  border-top: 2px dotted var(--kh-chart-tag);
}

.legend-tip {
  margin-left: auto;
  color: var(--kh-text-secondary);
}

.kg-right {
  width: 300px;
  flex-shrink: 0;
  overflow-y: auto;
}

/* ==========================================================================
   ≤1024px：三栏（180 nav + 画布 min-width:520 + 300 统计）横排放不下，
   改为「画布 + 统计」两栏并列不现实，故把统计面板换到下方整行，侧栏收窄。
   页面高度从「锁 100vh」改为自适应：内容变高后交给主内容区纵向滚动。
   ========================================================================== */
@media (max-width: 1024px) {
  .kg-page {
    flex-wrap: wrap;
    height: auto;
    min-height: calc(100vh - 56px);
    padding: 10px;
    gap: 10px;
  }

  .kg-aside {
    width: 156px;
  }

  .kg-main {
    flex: 1 1 0;
    min-width: 0;
  }

  /* 画布父级不再有确定高度，显式给一个高度，否则力导图容器塌成 0 */
  .canvas-wrap {
    flex: none;
    height: 56vh;
    min-height: 300px;
  }

  .kg-right {
    width: 100%;
    flex-shrink: 1;
    overflow-y: visible;
  }

  /* 统计面板横过来排，避免整页被 4 张卡纵向拉太长 */
  .kg-right :deep(.stats-panel) {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
    gap: 12px;
  }
}

/* ==========================================================================
   ≤768px：只留画布，左侧 nav 收掉（里面仅一条「全景图谱」，无导航作用），
   搜索栏的定宽输入控件改自适应宽度。
   ========================================================================== */
@media (max-width: 768px) {
  .kg-page {
    height: auto;
    min-height: calc(100vh - 56px - 8px);
    padding: 8px;
  }

  .kg-aside {
    display: none;
  }

  .kg-main {
    flex: 1 1 100%;
    padding: 12px;
  }

  .canvas-wrap {
    height: 50vh;
    min-height: 260px;
  }

  .kg-main :deep(.kw),
  .kg-main :deep(.date) {
    width: 100%;
  }

  .kg-main :deep(.row) {
    flex-wrap: wrap;
  }

  .legend-bar {
    gap: 10px;
    font-size: 11px;
  }

  .legend-tip {
    margin-left: 0;
    width: 100%;
  }
}
</style>
