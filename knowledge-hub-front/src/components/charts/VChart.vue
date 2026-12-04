<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import * as echarts from 'echarts/core'
import { GraphChart, LineChart, PieChart } from 'echarts/charts'
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import type { EChartsCoreOption } from 'echarts/core'

/** 工单 09：ECharts 按需注册（折线/环形 + 二期工单 07 力导图），tree-shaking 控制包体积 */
echarts.use([GraphChart, LineChart, PieChart, GridComponent, TooltipComponent, LegendComponent, CanvasRenderer])

const props = defineProps<{
    option: EChartsCoreOption
    /**
     * 图表的无障碍名称。ECharts 画在 canvas 上，读屏器读不到里面的数据，
     * 容器必须自己声明「这是一张什么图」。role="img" + aria-label 是最小可用方案
     * （做表格化的等价数据远超本期范围，但至少用户知道这里有图、图是关于什么的）。
     */
    ariaLabel?: string
}>()

const el = ref<HTMLDivElement>()
let chart: echarts.EChartsType | null = null
let observer: ResizeObserver | null = null

onMounted(() => {
    if (!el.value) return
    chart = echarts.init(el.value)
    chart.setOption(props.option, true)
    observer = new ResizeObserver(() => chart?.resize())
    observer.observe(el.value)
})

watch(
    () => props.option,
    (opt) => chart?.setOption(opt, true), // notMerge：范围切换时点数变化，避免旧数据残留
)

onBeforeUnmount(() => {
    observer?.disconnect()
    observer = null
    chart?.dispose()
    chart = null
})

/** 暴露实例：力导图缩放控件（dispatchAction/setOption）与节点点击事件依赖（二期工单 07） */
defineExpose({ getInstance: () => chart })
</script>

<template>
    <!-- canvas 图表本身对读屏器是一块空白：容器声明 role="img" 并提供名称，
         用户至少能听到「访问趋势图」这类描述，而不是一个无声的空 div -->
    <div ref="el" class="v-chart" role="img" :aria-label="ariaLabel" />
</template>

<style scoped>
.v-chart {
    width: 100%;
    height: 100%;
    min-height: 280px;
}
</style>
