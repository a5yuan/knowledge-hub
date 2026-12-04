<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import {
  fetchDocument,
  saveDocumentContent,
  updateDocument,
  type DocumentWithOwner,
} from '@/api/documents'
import { isRealResource, rawCall } from '@/api/endpoint'
import { EMPTY_DOC, type EditorJSON } from '@/components/editor/json'
import RichEditor from '@/components/editor/RichEditor.vue'
import type { Visibility } from '@/types/api'

/**
 * 在线文档编辑页（工单 06 / 工单 03 / 工单 35）：
 * - Mock 模式：仅 type=online 可编辑，标题/内容防抖自动保存（1.5s），beforeunload keepalive 兜底
 * - 真实模式：标题走 PATCH，正文走 **PUT /document/:id/content**（工单 35 新增）。
 *   该接口会把 Mongo 的 `parse_state` 置为 `success` —— 索引管线的准入前提，
 *   也是「在线创作 → 提审 → 审核 → 可检索」这条链路能走通的关键一环。
 *   此前没有这个接口，真实模式只能只读（正文写了也存不进去）。
 */
const route = useRoute()
const router = useRouter()

const realMode = computed(() => isRealResource('documents'))

const doc = ref<DocumentWithOwner | null>(null)
const title = ref('')
const content = ref<EditorJSON>(EMPTY_DOC)
/** 真实模式正文（Mongo markdown 纯文本，非 TipTap JSON） */
const contentText = ref('')

const SAVE_DEBOUNCE_MS = 1500
type SaveState = 'saved' | 'dirty' | 'saving'
const saveState = ref<SaveState>('saved')

/** 真实模式的正文基线（markdown 纯文本），用于脏判定与丢写保护 */
let baselineText = ''
let baseline = { title: '', json: '' }
let saveTimer: ReturnType<typeof setTimeout> | undefined
let saving = false
let notifyFailure = true

function currentJson(): string {
  return JSON.stringify(content.value)
}

function isDirty(): boolean {
  // 真实模式：标题 + 正文都参与脏判定（工单 35 起正文可写）
  if (realMode.value) return title.value !== baseline.title || contentText.value !== baselineText
  return title.value !== baseline.title || currentJson() !== baseline.json
}

function scheduleSave(): void {
  saveState.value = 'dirty'
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => void flushSave(), SAVE_DEBOUNCE_MS)
}

function onTitleInput(): void {
  if (!doc.value) return
  scheduleSave()
}

function onContentChange(json: EditorJSON): void {
  if (!doc.value || realMode.value) return
  content.value = json
  scheduleSave()
}

/** 真实模式正文输入（markdown 纯文本，工单 35） */
function onContentTextInput(): void {
  if (!doc.value) return
  scheduleSave()
}

async function flushSave(): Promise<void> {
  if (!doc.value) return
  if (saving) {
    scheduleSave()
    return
  }
  if (!isDirty()) {
    saveState.value = 'saved'
    return
  }
  saving = true
  saveState.value = 'saving'
  try {
    /**
     * 工单 35：真实模式**分两条路**——
     * 标题走 PATCH（`UpdateDocumentDto` 没有正文字段），
     * 正文走 `PUT /document/:id/content`（置 parse_state=success 并重建索引）。
     *
     * 之前这里只有 PATCH title，正文写了也存不进去，所以整个页面被迫只读。
     */
    let updated: DocumentWithOwner
    if (realMode.value) {
      const titleChanged = title.value !== baseline.title
      const contentChanged = contentText.value !== baselineText

      if (titleChanged) {
        updated = await updateDocument(doc.value.id, { title: title.value })
        baseline.title = updated.title
      } else {
        updated = doc.value
      }
      if (contentChanged) {
        await saveDocumentContent(doc.value.id, contentText.value)
        baselineText = contentText.value
      }
    } else {
      updated = await updateDocument(doc.value.id, {
        title: title.value,
        contentJson: content.value as Record<string, unknown>,
      })
      baseline = {
        title: updated.title,
        json: JSON.stringify(updated.contentJson ?? content.value),
      }
    }
    doc.value = updated
    notifyFailure = true
    // 保存期间可能又有输入：仍脏则继续调度，否则落定为已保存
    if (isDirty()) scheduleSave()
    else saveState.value = 'saved'
  } catch {
    saveState.value = 'dirty'
    if (notifyFailure) {
      ElMessage.error('自动保存失败，将自动重试')
      notifyFailure = false
    }
    scheduleSave()
  } finally {
    saving = false
  }
}

/** 兜底：页面关闭/刷新时用 keepalive fetch 尽力保存，并让浏览器弹出离开确认。
 * rawCall 复用通道路径与鉴权决策；真实模式仅标题体 */
function flushKeepalive(): void {
  if (!doc.value) return
  const headers = (authHeader?: string | null): Record<string, string> => ({
    'Content-Type': 'application/json',
    ...(authHeader ? { Authorization: authHeader } : {}),
  })

  if (realMode.value) {
    // 标题
    if (title.value !== baseline.title) {
      const call = rawCall('documents', `/${doc.value.id}`)
      void fetch(call.url, {
        method: 'PATCH',
        keepalive: true,
        headers: headers(call.authHeader),
        body: JSON.stringify({ title: title.value }),
      })
    }
    // 正文（工单 35）：关页时同样尽力保住，别让窗口关闭吞掉整篇内容
    if (contentText.value !== baselineText) {
      const call = rawCall('documents', `/${doc.value.id}/content`)
      void fetch(call.url, {
        method: 'PUT',
        keepalive: true,
        headers: headers(call.authHeader),
        body: JSON.stringify({ content: contentText.value, format: 'markdown' }),
      })
    }
    return
  }

  const call = rawCall('documents', `/${doc.value.id}`)
  void fetch(call.url, {
    method: 'PATCH',
    keepalive: true,
    headers: headers(call.authHeader),
    body: JSON.stringify({ title: title.value, contentJson: content.value }),
  })
}

function onBeforeUnload(event: BeforeUnloadEvent): void {
  if (!doc.value || !isDirty()) return
  flushKeepalive()
  event.preventDefault()
  event.returnValue = ''
}

// 站内路由离开：等待在途保存落盘（SPA 不卸载页面，PATCH 会正常完成）
onBeforeRouteLeave(async () => {
  if (!isDirty()) return true
  clearTimeout(saveTimer)
  await flushSave()
  return true
})

const SAVE_STATE_META: Record<SaveState, { label: string; cls: string }> = {
  saved: { label: '已保存', cls: 'saved' },
  saving: { label: '保存中…', cls: 'saving' },
  dirty: { label: '待自动保存', cls: 'dirty' },
}

const VISIBILITY_LABEL: Record<Visibility, string> = {
  company: '公司可见',
  department: '部门可见',
  private: '仅本人可见',
}

function formatDateTime(iso: string): string {
  const d = new Date(iso)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

onMounted(async () => {
  window.addEventListener('beforeunload', onBeforeUnload)
  try {
    const loaded = await fetchDocument(route.params.id as string)
    if (realMode.value) {
      // 真实模式：正文是 Mongo 里的 markdown 纯文本，可编辑（工单 35 起可写回）
      doc.value = loaded
      title.value = loaded.title
      const body = (loaded as DocumentWithOwner & { content?: string | null }).content ?? ''
      contentText.value = body
      baselineText = body
      baseline = { title: loaded.title, json: '' }
      return
    }
    if (loaded.type !== 'online') {
      ElMessage.warning('上传文件仅支持预览与下载，不支持在线编辑')
      void router.replace('/documents')
      return
    }
    doc.value = loaded
    title.value = loaded.title
    content.value = (loaded.contentJson as EditorJSON | undefined) ?? EMPTY_DOC
    baseline = { title: loaded.title, json: currentJson() }
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '文档加载失败')
    void router.replace('/documents')
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', onBeforeUnload)
  clearTimeout(saveTimer)
})
</script>

<template>
  <div class="editor-page">
    <div class="editor-head">
      <div class="head-main">
        <!-- 标题框只有 placeholder，没有 label：补 aria-label，读屏器才知道这里编辑的是标题 -->
        <el-input v-model="title" class="title-input" maxlength="80" aria-label="文档标题"
          placeholder="请输入文档标题" @input="onTitleInput" />
        <div class="meta-line">
          <span>{{ doc?.ownerName || '—' }}</span>
          <span>最近更新：{{ doc ? formatDateTime(doc.updatedAt) : '—' }}</span>
          <el-tag size="small" effect="plain">{{ doc ? VISIBILITY_LABEL[doc.visibility] : '—' }}</el-tag>
        </div>
      </div>
      <div v-if="doc" class="save-state" :class="SAVE_STATE_META[saveState].cls">
        <span class="state-dot" />
        {{ SAVE_STATE_META[saveState].label }}
      </div>
    </div>
    <RichEditor v-if="doc && !realMode" :model-value="content" @update:model-value="onContentChange" />
    <!--
      真实模式：markdown 原文可编辑（工单 35）。
      保存后后端会把 parse_state 置为 success —— 索引管线才会处理这篇文档。
    -->
    <el-input v-else-if="doc" v-model="contentText" type="textarea" class="content-editor" aria-label="文档正文（Markdown）"
      :autosize="{ minRows: 16, maxRows: 40 }" resize="vertical"
      placeholder="在此用 Markdown 书写正文，保存后即可提审发布" @input="onContentTextInput" />
  </div>
</template>

<style scoped>
/* 真实模式正文编辑框（markdown 原文，工单 35） */
.content-editor {
  font-family: var(--font-mono, 'JetBrains Mono', Consolas, monospace);
  font-size: 13px;
  line-height: 1.7;
}

.content-editor :deep(.el-textarea__inner) {
  min-height: 360px;
  padding: 16px;
  background: var(--kh-bg-subtle);
  border-radius: 4px;
}

.editor-page {
  background: var(--kh-bg-card);
  border-radius: 6px;
  padding: 16px 20px;
  min-height: calc(100vh - 120px);
  max-width: 980px;
  margin: 0 auto;
}

.editor-head {
  display: flex;
  align-items: flex-start;
  gap: 16px;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--kh-border-faint);
  margin-bottom: 16px;
}

.head-main {
  flex: 1;
  min-width: 0;
}

.title-input :deep(.el-input__wrapper) {
  box-shadow: none;
  padding-left: 0;
}

.title-input :deep(.el-input__inner) {
  font-size: 20px;
  font-weight: 600;
  color: var(--kh-text-primary);
}

.meta-line {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 4px;
  font-size: 12px;
  color: var(--kh-text-secondary);
}

.save-state {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  flex-shrink: 0;
  padding-top: 8px;
}

.save-state.saved {
  color: var(--el-color-success);
}

.save-state.saving {
  color: var(--el-color-primary);
}

.save-state.dirty {
  color: var(--kh-text-secondary);
}

.state-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}
</style>
