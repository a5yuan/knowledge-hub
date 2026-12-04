<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { ChatDotRound, Clock, Setting } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import AiSessionList from './components/AiSessionList.vue'
import AiChatPanel, { type AiTimelineItem } from './components/AiChatPanel.vue'
import {
  clearMessages,
  fetchMessages,
  fetchSessions,
  streamChat,
  type AiMessageView,
  type AiSessionView,
  type AiSource,
  type Surface,
} from '@/api/ai'

/**
 * AI 智能问答页（二期工单 08）：左 nav / 中 会话列表 / 右 对话区（流式）。
 * 左栏入口：新建对话（清空选中态，首条消息自动建会话）/ 历史会话 / 问答记录（占位）/ 模型配置（随请求携带不落库）。
 * 流式经 api/ai.streamChat（手写 SSE 解析），失败降级不报错。
 */
type NavView = 'history' | 'records' | 'model'

const navItems = [
  { key: 'history', label: '历史会话', icon: Clock },
  { key: 'records', label: '问答记录', icon: ChatDotRound, disabled: true },
  { key: 'model', label: '模型配置', icon: Setting },
] as const

const navActive = ref<NavView>('history')

/**
 * ≤768px 的会话列表抽屉开关（窄屏把中栏会话列表收进抽屉，只留对话区）。
 * 断点判断交给 CSS，JS 只持有抽屉状态；选会话/新建对话后自动关闭。
 */
const sessionDrawer = ref(false)

// —— 会话列表 ——
const sessions = ref<AiSessionView[]>([])
const sessionsLoading = ref(false)

async function refreshSessions(): Promise<void> {
  sessionsLoading.value = true
  try {
    const res = await fetchSessions()
    sessions.value = res.list
  } catch {
    ElMessage.warning('会话列表加载失败，请稍后刷新')
  } finally {
    sessionsLoading.value = false
  }
}

// —— 当前会话与消息 ——
const activeSessionId = ref<string | null>(null)
const activeTitle = computed(
  () => sessions.value.find((s) => s.id === activeSessionId.value)?.title ?? '新对话',
)
const messages = ref<AiMessageView[]>([])

async function onSelectSession(id: string): Promise<void> {
  if (streaming.value) return
  sessionDrawer.value = false
  activeSessionId.value = id
  navActive.value = 'history'
  try {
    const res = await fetchMessages(id)
    messages.value = res.messages
    suggestions.value = []
    timeline.value = []
    streamSurface.value = null
    statusText.value = ''
  } catch {
    ElMessage.warning('会话消息加载失败')
  }
}

function onCreate(): void {
  if (streaming.value) return
  sessionDrawer.value = false
  activeSessionId.value = null
  messages.value = []
  suggestions.value = []
  timeline.value = []
  statusText.value = ''
  navActive.value = 'history'
}

async function onClear(): Promise<void> {
  if (!activeSessionId.value) return
  try {
    await clearMessages(activeSessionId.value)
    messages.value = []
    suggestions.value = []
    timeline.value = []
    streamSurface.value = null
    statusText.value = ''
    ElMessage.success('对话已清空')
    void refreshSessions()
  } catch {
    ElMessage.warning('清空失败，请稍后重试')
  }
}

// —— 模型配置（localStorage，随请求携带不落库） ——
const MODEL_KEY = 'kh_ai_model_config'
const modelConfig = ref({ model: 'qwen-plus', temperature: 0.3, enableThinking: false })

onMounted(() => {
  try {
    const raw = localStorage.getItem(MODEL_KEY)
    if (raw) modelConfig.value = JSON.parse(raw) as typeof modelConfig.value
  } catch {
    /* 配置损坏按默认 */
  }
  void refreshSessions()
})

function saveModelConfig(): void {
  localStorage.setItem(MODEL_KEY, JSON.stringify(modelConfig.value))
  ElMessage.success('模型配置已保存（本次会话生效）')
}

// —— 流式对话（v2 事件编排：时间线多卡片过程区） ——
const streaming = ref(false)
const streamText = ref('')
const timeline = ref<AiTimelineItem[]>([])
const statusText = ref('')
const streamSources = ref<AiSource[]>([])
/** 生成式 UI：本轮对话的界面蓝图（与 timeline 双写期并存，surface 优先） */
const streamSurface = ref<Surface | null>(null)
const streamError = ref('')
const suggestions = ref<string[]>([])
/** 最近一次 finish 的 messageId：追问晚到，用它判断是否还属于本轮 */
const lastFinishedMessageId = ref('')
let abortController: AbortController | null = null
/** 当前 reasoning 段（reasoning-start 新建、delta 追加、end 收口），无 id 映射必要 */
let activeReasoning: Extract<AiTimelineItem, { kind: 'reasoning' }> | null = null

const chatPanelRef = ref<InstanceType<typeof AiChatPanel>>()

async function onSend(text: string): Promise<void> {
  if (streaming.value) return
  const controller = new AbortController()
  abortController = controller
  streaming.value = true
  streamText.value = ''
  timeline.value = []
  statusText.value = ''
  activeReasoning = null
  streamSources.value = []
  streamSurface.value = null
  streamError.value = ''
  // 乐观插入 user 消息
  messages.value.push({
    id: `local_user_${Date.now()}`,
    role: 'user',
    content: text,
    sources: null,
    surface: null,
    createdAt: new Date().toISOString(),
  })

  /** 提交助手消息 + 解除转圈；`finalized` 保证 finish 与 finally 都调时只生效一次 */
  let finalized = false
  function finalizeAnswer(): void {
    if (finalized) return
    finalized = true
    if (streamText.value || streamSources.value.length || streamError.value) {
      messages.value.push({
        id: `local_ai_${Date.now()}`,
        role: 'assistant',
        content: streamText.value || streamError.value,
        sources: streamSources.value.length ? streamSources.value : null,
        // 带上本轮蓝图：与后端落库值一致，避免「刚答完」与「重新拉取后」渲染路径不同
        surface: streamSurface.value,
        createdAt: new Date().toISOString(),
      })
    }
    streaming.value = false
    streamText.value = ''
    statusText.value = ''
    void nextTick(scrollBottom)
  }

  try {
    await streamChat(
      {
        content: text,
        sessionId: activeSessionId.value ?? undefined,
        model: modelConfig.value.model,
        temperature: modelConfig.value.temperature,
        enableThinking: modelConfig.value.enableThinking,
      },
      {
        onSession: (d) => {
          if (!activeSessionId.value) activeSessionId.value = d.sessionId
        },
        onStatus: (d) => {
          statusText.value = d.text
        },
        onPlan: (d) => {
          timeline.value.push({ kind: 'plan', intent: d.intent, suggestedTerms: d.suggestedTerms })
          void nextTick(scrollBottom)
        },
        onGrade: (d) => {
          timeline.value.push({
            kind: 'grade',
            total: d.total,
            kept: d.kept,
            dropped: d.dropped,
            degraded: d.degraded,
            grades: d.grades,
            done: true,
            collapsed: true,
          })
          void nextTick(scrollBottom)
        },
        onRetrieve: (d) => {
          timeline.value.push({
            kind: 'retrieve',
            query: d.query,
            items: d.items.map((it) => ({ title: it.documentTitle, excerpt: it.excerpt })),
            done: true,
            collapsed: true,
          })
          void nextTick(scrollBottom)
        },
        onWebSearch: (d) => {
          timeline.value.push({ kind: 'web', query: d.query, results: d.results, done: true, collapsed: true })
          void nextTick(scrollBottom)
        },
        onGraph: (d) => {
          timeline.value.push({
            kind: 'graph',
            query: d.query,
            entities: d.entities,
            relations: d.relations,
            done: true,
            collapsed: true,
          })
          void nextTick(scrollBottom)
        },
        onMemory: (d) => {
          if (d.memories.length === 0) return
          timeline.value.push({ kind: 'memory', memories: d.memories, done: true, collapsed: true })
          void nextTick(scrollBottom)
        },
        onReasoningStart: () => {
          activeReasoning = { kind: 'reasoning', text: '', done: false, collapsed: false }
          timeline.value.push(activeReasoning)
          void nextTick(scrollBottom)
        },
        onReasoningDelta: (d) => {
          if (activeReasoning) activeReasoning.text += d.delta
          void nextTick(scrollBottom)
        },
        onReasoningEnd: () => {
          if (activeReasoning) {
            activeReasoning.done = true
            activeReasoning.collapsed = true
            activeReasoning = null
          }
        },
        onTextDelta: (d) => {
          streamText.value += d.delta
          void nextTick(scrollBottom)
        },
        onSources: (d) => {
          streamSources.value = d.sources
        },
        onSurface: (d) => {
          // 覆盖式赋值：一轮对话只展示最后一份蓝图（检索可能发生多次，以最后一次为准）
          streamSurface.value = d.surface
          void nextTick(scrollBottom)
        },
        onFinish: (d) => {
          // 工单 31 P4：finish 不再携带追问（后端改为 finish 之后单独下发）
          lastFinishedMessageId.value = d.messageId
          suggestions.value = d.suggestions ?? []
          finalizeAnswer()
        },
        onSuggestions: (d) => {
          // 追问在 finish 之后才到（可能晚两秒），必须核对 messageId，
          // 否则用户已经开始下一轮时，上一轮的追问会覆盖掉本轮的
          if (d.suggestions.length === 0) return
          if (d.messageId && d.messageId !== lastFinishedMessageId.value) return
          suggestions.value = d.suggestions
        },
        onError: (d) => {
          streamError.value = d.message
        },
      },
      controller.signal,
    )
  } catch (err) {
    if ((err as Error).name !== 'AbortError') {
      streamError.value = err instanceof Error ? err.message : '网络异常，请稍后重试'
    }
  } finally {
    // 用户中断、传输失败时等不到 finish 事件，靠这里收尾；正常结束是幂等空转
    finalizeAnswer()
    // 过程时间线保留完成态（卡片可展开回看），下次发送或切换会话时重置
    if (abortController === controller) abortController = null
    void refreshSessions()
  }
}

function onStop(): void {
  abortController?.abort()
}

/** 后端流结束后把服务端持久化的权威消息同步为本地（可选：直接刷新） */
function scrollBottom(): void {
  const flow = chatPanelRef.value?.$el?.querySelector?.('.msg-flow') as HTMLElement | null
  if (flow) flow.scrollTop = flow.scrollHeight
}

function onSuggestion(text: string): void {
  void onSend(text)
}

onBeforeUnmount(() => {
  abortController?.abort()
})
</script>

<template>
  <div class="aiqa-page">
    <!-- 窄屏顶栏：≤1024px 用横向按钮条替代左栏 nav（三栏→两栏），
         ≤768px 再多一个「会话」按钮把中栏装进抽屉（两栏→单栏）。
         桌面态整条 display:none，不影响原三栏布局。 -->
    <div class="aiqa-topbar">
      <el-button class="topbar-btn topbar-sessions" size="small" :icon="ChatDotRound"
        @click="sessionDrawer = true">
        会话
      </el-button>
      <div class="topbar-nav">
        <button v-for="item in navItems" :key="item.key" type="button" class="topbar-nav-item"
          :class="{ active: navActive === item.key }" :disabled="'disabled' in item ? item.disabled : false"
          @click="item.key !== 'records' && (navActive = item.key)">
          <el-icon>
            <component :is="item.icon" />
          </el-icon>
          <span>{{ item.label }}</span>
        </button>
      </div>
    </div>

    <!-- 左：AI问答 nav -->
    <aside class="aiqa-nav">
      <div class="nav-label">AI问答</div>
      <button class="nav-item create" @click="onCreate">
        <el-icon>
          <ChatDotRound />
        </el-icon>
        <span>新建对话</span>
      </button>
      <button v-for="item in navItems" :key="item.key" class="nav-item" :class="{ active: navActive === item.key }"
        :disabled="'disabled' in item ? item.disabled : false"
        @click="item.key !== 'records' && (navActive = item.key)">
        <el-icon>
          <component :is="item.icon" />
        </el-icon>
        <span>{{ item.label }}</span>
        <el-tag v-if="'disabled' in item && item.disabled" size="small" type="info" effect="plain">二期</el-tag>
      </button>
    </aside>

    <!-- 中：会话列表 -->
    <section class="aiqa-sessions">
      <AiSessionList :sessions="sessions" :active-id="activeSessionId" :loading="sessionsLoading"
        @select="onSelectSession" @create="onCreate" />
    </section>

    <!-- 右：对话区 / 问答记录占位 / 模型配置 -->
    <section class="aiqa-chat">
      <template v-if="navActive === 'history'">
        <AiChatPanel ref="chatPanelRef" :session-title="activeTitle" :messages="messages" :streaming="streaming"
          :timeline="timeline" :status-text="statusText" :stream-text="streamText" :stream-sources="streamSources"
          :stream-surface="streamSurface" :stream-error="streamError" :suggestions="suggestions" @send="onSend"
          @clear="onClear" @suggestion="onSuggestion" @stop="onStop" />
      </template>

      <template v-else-if="navActive === 'records'">
        <div class="panel-card">
          <div class="panel-head">
            <span class="head-title">问答记录</span>
          </div>
          <el-empty description="跨会话问答记录检索建设中，可在历史会话中查看各会话内容" />
        </div>
      </template>

      <template v-else>
        <div class="panel-card">
          <div class="panel-head">
            <span class="head-title">模型配置</span>
          </div>
          <div class="model-form">
            <!-- 这里的「标签」是普通 div，不是 el-form-item，没有 for/aria-labelledby 可依，
                 控件必须自己带 aria-label，否则读屏器只会念「组合框 / 滑块 / 开关」 -->
            <div class="form-item">
              <div class="form-label">对话模型</div>
              <el-select v-model="modelConfig.model" class="full" aria-label="选择对话模型">
                <el-option value="qwen-plus" label="qwen-plus（均衡）" />
                <el-option value="qwen-max" label="qwen-max（能力最强）" />
                <el-option value="qwen-turbo" label="qwen-turbo（最快）" />
              </el-select>
            </div>
            <div class="form-item">
              <div class="form-label">随机性 temperature：{{ modelConfig.temperature.toFixed(1) }}</div>
              <el-slider v-model="modelConfig.temperature" :min="0" :max="1" :step="0.1"
                aria-label="回答随机性 temperature" />
            </div>
            <div class="form-item">
              <div class="form-label">深度思考（thinking）</div>
              <el-switch v-model="modelConfig.enableThinking" aria-label="深度思考开关"
                active-text="开启后模型逐字输出思考过程" />
            </div>
            <el-button type="primary" @click="saveModelConfig">保存配置</el-button>
            <p class="form-tip">配置保存在本机浏览器，随每次提问请求携带；多轮上下文窗口固定最近 10 轮。</p>
          </div>
        </div>
      </template>
    </section>

    <!-- ≤768px 会话列表抽屉：抽屉内容 v-if 惰性渲染，桌面态完全不产生额外 DOM -->
    <el-drawer v-model="sessionDrawer" direction="ltr" size="min(84%, 320px)" title="会话列表"
      class="aiqa-drawer">
      <AiSessionList v-if="sessionDrawer" :sessions="sessions" :active-id="activeSessionId"
        :loading="sessionsLoading" @select="onSelectSession" @create="onCreate" />
    </el-drawer>
  </div>
</template>

<style scoped>
.aiqa-page {
  display: flex;
  align-items: stretch;
  gap: 12px;
  height: calc(100vh - 56px - 16px);
  padding: 8px 12px 12px 0;
}

.aiqa-nav {
  width: 180px;
  flex-shrink: 0;
  background: var(--kh-bg-card);
  border: 1px solid var(--kh-border-light);
  border-radius: 8px;
  padding: 12px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.nav-label {
  padding: 0 10px 8px;
  font-size: 15px;
  font-weight: 600;
  color: var(--kh-text-primary);
}

.nav-item {
  display: flex;
  align-items: center;
  gap: 8px;
  border: none;
  background: transparent;
  border-radius: 8px;
  padding: 10px 12px;
  font-size: 14px;
  color: var(--kh-text-primary);
  cursor: pointer;
  text-align: left;
}

.nav-item:hover:not(:disabled) {
  background: var(--kh-bg-muted);
}

.nav-item.active {
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary);
}

.nav-item:disabled {
  color: var(--kh-text-disabled);
  cursor: not-allowed;
}

.aiqa-sessions {
  width: 300px;
  flex-shrink: 0;
  background: var(--kh-bg-card);
  border: 1px solid var(--kh-border-light);
  border-radius: 8px;
  padding: 14px;
}

.aiqa-chat {
  flex: 1;
  min-width: 520px;
  background: var(--kh-bg-card);
  border: 1px solid var(--kh-border-light);
  border-radius: 8px;
  padding: 14px 16px;
}

.panel-card {
  height: 100%;
  display: flex;
  flex-direction: column;
}

.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--kh-border-subtle);
}

.head-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--kh-text-primary);
}

.model-form {
  padding: 16px 4px;
  max-width: 460px;
}

.form-item {
  margin-bottom: 20px;
}

.form-label {
  font-size: 13px;
  color: var(--kh-text-regular);
  margin-bottom: 8px;
}

.full {
  width: 100%;
}

.form-tip {
  font-size: 12px;
  color: var(--kh-text-secondary);
  margin-top: 12px;
}

/* 窄屏顶栏：桌面态整体不渲染（display:none），只在 ≤1024px 参与布局 */
.aiqa-topbar {
  display: none;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.topbar-btn {
  flex-shrink: 0;
}

.topbar-sessions {
  display: none;
}

.topbar-nav {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}

.topbar-nav::-webkit-scrollbar {
  display: none;
}

.topbar-nav-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  padding: 7px 12px;
  border: 1px solid var(--kh-border-light);
  border-radius: 999px;
  background: var(--kh-bg-card);
  font-size: 13px;
  color: var(--kh-text-primary);
  cursor: pointer;
  white-space: nowrap;
}

.topbar-nav-item.active {
  border-color: var(--el-color-primary-light-5);
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary);
}

.topbar-nav-item:disabled {
  color: var(--kh-text-disabled);
  cursor: not-allowed;
}

/* 抽屉里的会话列表撑满抽屉高度（组件本身是 height:100% 的 flex 列） */
.aiqa-drawer :deep(.el-drawer__body) {
  padding-top: 8px;
}

/* ==========================================================================
   ≤1024px：三栏 → 两栏。
   原布局是 180(nav) + 300(sessions) + chat(min-width:520)，合计 >1000px，
   窄桌面直接溢出。这里把左栏 nav 提到顶部横条（不占列宽），剩 sessions + chat 两栏。
   用 grid 而不是改 DOM 顺序：桌面 >1024px 仍是原 flex 三栏，零回归。
   ========================================================================== */
@media (max-width: 1024px) {
  .aiqa-page {
    display: grid;
    grid-template-columns: 240px minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
    grid-template-areas:
      'bar bar'
      'sessions chat';
    gap: 10px;
    padding: 8px 10px 12px;
  }

  .aiqa-topbar {
    display: flex;
    grid-area: bar;
  }

  /* 左栏 nav 已由顶部横条替代 */
  .aiqa-nav {
    display: none;
  }

  .aiqa-sessions {
    grid-area: sessions;
    width: auto;
    min-width: 0;
  }

  .aiqa-chat {
    grid-area: chat;
    min-width: 0;
    padding: 12px;
  }
}

/* ==========================================================================
   ≤768px：两栏 → 单栏堆叠。
   会话列表移到抽屉（顶部「会话」按钮），对话区吃满整宽；
   手机上没有并排空间，硬挤只会把对话区压到 0 宽。
   ========================================================================== */
@media (max-width: 768px) {
  .aiqa-page {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
    grid-template-areas:
      'bar'
      'chat';
    padding: 8px;
    height: calc(100vh - 56px - 8px);
  }

  .topbar-sessions {
    display: inline-flex;
  }

  .aiqa-sessions {
    display: none;
  }

  .aiqa-chat {
    padding: 10px;
  }

  /* 模型配置表单在手机上不再限宽，避免右侧空白 */
  .model-form {
    padding: 12px 0;
    max-width: none;
  }
}
</style>
