<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox, type TableInstance } from 'element-plus'
import {
  Refresh,
  Search,
  Upload,
  FolderAdd,
  List,
  Grid,
  View,
  Download,
  MoreFilled,
  SuccessFilled,
  Loading,
  CircleCloseFilled,
  Clock,
  EditPen,
  InfoFilled,
} from '@element-plus/icons-vue'
import {
  archiveDocument,
  batchDocuments,
  deleteDocument,
  fetchDocument,
  fetchDocuments,
  publishDocument,
  saveDraftDocument,
  type DocumentWithOwner,
} from '@/api/documents'
import { createFolder, fetchFolders } from '@/api/folders'
import { isRealResource } from '@/api/endpoint'
import { useUserStore } from '@/stores/user'
import type { DocStatus, DocZone, FileType, Folder, ParseStatus, Visibility } from '@/types/api'
import { DOC_STATUS_META, PARSE_STATUS_META } from './meta'
import UploadDialog from './components/UploadDialog.vue'
import MetaDialog from './components/MetaDialog.vue'
import MoveDialog from './components/MoveDialog.vue'

const router = useRouter()
const userStore = useUserStore()

/** 真实模式（documents 切真实通道；kh_api_mode 逃生舱可回退） */
const realMode = computed(() => isRealResource('documents'))

/** spec §9 管理权：本人或 admin（UI 隐藏按钮 + mock handler 双重校验） */
function canManage(ownerId: string): boolean {
  return userStore.isAdmin || userStore.user?.id === ownerId
}

// ---------- 四分区（spec §5.2） ----------
interface ZoneMeta {
  key: DocZone
  label: string
  icon: string
}

/**
 * 18 号工单：四个分区在真实模式下**全部可见** —— 撤销工单 05 对「部门文档」的隐藏。
 * zone=department 由后端按「文档作者所属部门 = 当前用户所属部门」解析（决策 10d），
 * 前端不拼 department_id，避免越权查看其他部门文档。
 */
const ZONES: ZoneMeta[] = [
  { key: 'mine', label: '我的文档', icon: 'Document' },
  { key: 'public', label: '公共文档', icon: 'Files' },
  { key: 'department', label: '部门文档', icon: 'OfficeBuilding' },
  { key: 'archive', label: '文档归档', icon: 'FolderOpened' },
]

const zone = ref<DocZone>('mine')
const folderId = ref<string>()

// ---------- 文件夹树（当前分区；新建动作在工单 05） ----------
interface FolderNode extends Folder {
  children: FolderNode[]
}

const folderTree = ref<FolderNode[]>([])
const treeData = computed<FolderNode[]>(() => [
  {
    id: '',
    name: '全部文档',
    parentId: null,
    zone: zone.value,
    ownerId: null,
    departmentId: null,
    children: folderTree.value,
  },
])

function buildFolderTree(folders: Folder[]): FolderNode[] {
  const nodes = folders.map((f) => ({ ...f, children: [] as FolderNode[] }))
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const roots: FolderNode[] = []
  for (const node of nodes) {
    const parent = node.parentId ? byId.get(node.parentId) : undefined
    if (parent) parent.children.push(node)
    else roots.push(node)
  }
  return roots
}

async function loadFolders(): Promise<void> {
  // 16 号工单撤销工单 05 的降级：folders 已接真实后端，两种通道都常态拉取。
  // archive 不是目录分区 —— fetchFolders 在真实通道下直接返回空数组，不发起请求。
  try {
    folderTree.value = buildFolderTree(await fetchFolders({ zone: zone.value }))
  } catch {
    folderTree.value = []
  }
}

function onFolderClick(data: FolderNode): void {
  folderId.value = data.id || undefined
}

async function onCreateFolder(): Promise<void> {
  // archive 是文档状态而非目录分区：不提供建目录能力（按钮已由模板 v-if 隐藏，此处兜底收窄类型）
  const currentZone = zone.value
  if (currentZone === 'archive') return
  const { value } = await ElMessageBox.prompt('文件夹名称', '新建文件夹', {
    inputPattern: /\S+/,
    inputErrorMessage: '名称不能为空',
  }).catch(() => ({ value: '' }))
  if (!value?.trim()) return
  try {
    await createFolder({ name: value.trim(), zone: currentZone, parentId: folderId.value ?? null })
    ElMessage.success('文件夹已创建')
    loadFolders()
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '创建文件夹失败')
  }
}

// ---------- 筛选与查询 ----------
const keyword = ref('')
const fileType = ref<FileType>()
const parseStatus = ref<ParseStatus>()
const visibility = ref<Visibility>()
const viewMode = ref<'list' | 'card'>('list')
const loading = ref(false)
const list = ref<DocumentWithOwner[]>([])
const total = ref(0)
const page = ref(1)
const pageSize = ref(10)
const sortField = ref<'createdAt' | 'updatedAt'>('createdAt')
const order = ref<'asc' | 'desc'>('desc')

const FILE_TYPE_OPTIONS: { value: FileType; label: string }[] = [
  { value: 'pdf', label: 'PDF' },
  { value: 'docx', label: 'DOCX' },
  { value: 'xlsx', label: 'XLSX' },
  { value: 'pptx', label: 'PPTX' },
  { value: 'md', label: 'MD' },
  { value: 'txt', label: 'TXT' },
]

const PARSE_STATUS_OPTIONS: { value: ParseStatus; label: string }[] = [
  { value: 'done', label: '解析完成' },
  { value: 'processing', label: '解析中' },
  { value: 'failed', label: '解析失败' },
  { value: 'pending', label: '待解析' },
]

const VISIBILITY_OPTIONS: { value: Visibility; label: string }[] = [
  { value: 'company', label: '公司可见' },
  { value: 'department', label: '部门可见' },
  { value: 'private', label: '仅本人可见' },
]

const removedArchived = ref(0)

/**
 * 请求序号：列表请求之间互斥的「最新者胜」标记。
 * 慢响应会晚于后发的请求返回（例如翻页前那次），若直接写回就会把新列表盖成旧数据；
 * 每次请求自增取号，落地前比对序号，过期的响应整份丢弃。
 */
let reqSeq = 0

async function fetchList(opts: { silent?: boolean } = {}): Promise<void> {
  // silent 只用于解析状态轮询这类后台刷新：用户此刻可能在勾选准备批量操作，不能清掉他的勾选。
  // 用户主动改条件（分区/筛选/翻页/每页条数/刷新/排序）都走非 silent，仍然清空勾选。
  const silent = opts.silent === true
  const seq = ++reqSeq
  if (!silent) loading.value = true
  try {
    const result = await fetchDocuments(
      {
        zone: zone.value,
        folderId: folderId.value,
        keyword: keyword.value.trim() || undefined,
        fileType: fileType.value,
        parseStatus: parseStatus.value,
        visibility: visibility.value,
        sort: sortField.value,
        order: order.value,
        page: page.value,
        pageSize: pageSize.value,
      },
      userStore.user?.id ?? '',
    )
    // 过期响应：已有更新的请求发出，本次结果整份丢弃（不写列表、不碰 loading、不动勾选）
    if (seq !== reqSeq) return
    // 勾选要在换掉 list 之前抓快照：表格 setData 会先清空内部选中态并回吐空 selection-change
    const keptIds = silent ? new Set(selected.value.map((d) => d.id)) : undefined
    list.value = result.list
    total.value = result.total
    removedArchived.value = result.removedArchived ?? 0
    if (keptIds) void restoreSelection(keptIds, seq)
    else clearSelection()
    syncParsePolling()
  } catch (error) {
    // 过期请求的错误不弹窗：用户看到的应是新请求的结果，旧请求的失败是噪音
    if (seq !== reqSeq) return
    ElMessage.error(error instanceof Error ? error.message : '加载文档列表失败')
  } finally {
    // 只有最新请求有资格收尾 loading，否则旧响应会提前摘掉新请求的加载态
    if (seq === reqSeq) {
      loading.value = false
      // 列表换过 data 后表头可能重建，aria-sort 跟着重新标注
      void syncSortAria()
    }
  }
}

/** 从第一页重新查询：页码已是 1 时直接请求，否则改页码由 page watch 触发，避免双重请求 */
function searchFromFirstPage(): void {
  if (page.value === 1) fetchList()
  else page.value = 1
}

let keywordTimer: ReturnType<typeof setTimeout> | undefined
watch(keyword, () => {
  clearTimeout(keywordTimer)
  keywordTimer = setTimeout(searchFromFirstPage, 300)
})
watch([fileType, parseStatus, visibility], searchFromFirstPage)
watch(folderId, searchFromFirstPage)
watch(page, () => fetchList())
watch(pageSize, searchFromFirstPage)
// 列表/卡片视图切换会整块重建 DOM（表格 ref 换了），排序标注要重新打一遍
watch(viewMode, () => void syncSortAria())

async function switchZone(next: DocZone): Promise<void> {
  if (zone.value === next) return
  zone.value = next
  folderId.value = undefined
  page.value = 1
  loadFolders()
  fetchList()
}

function refreshAll(): void {
  loadFolders()
  fetchList()
}

function onSortChange(info: { prop: string | null; order: string | null }): void {
  const prop = info.prop
  if (prop !== 'createdAt' && prop !== 'updatedAt') return
  sortField.value = prop
  order.value = info.order === 'ascending' ? 'asc' : 'desc'
  fetchList()
}

// ---------- 解析状态轮询（mock 流转：pending → processing → done/failed，见 mocks/parse.ts） ----------
let pollTimer: ReturnType<typeof setInterval> | undefined

function syncParsePolling(): void {
  const transiting = list.value.some((d) => d.parseStatus === 'pending' || d.parseStatus === 'processing')
  if (transiting && pollTimer === undefined) {
    pollTimer = setInterval(() => fetchList({ silent: true }), 2000)
  } else if (!transiting && pollTimer !== undefined) {
    clearInterval(pollTimer)
    pollTimer = undefined
  }
}

onUnmounted(() => {
  if (pollTimer !== undefined) clearInterval(pollTimer)
})

onMounted(() => {
  loadFolders()
  fetchList()
})

// ---------- 行内与批量操作 ----------
const tableRef = ref<TableInstance>()
const selected = ref<DocumentWithOwner[]>([])

/**
 * 列表状态播报文案（配合模板里的 .sr-only + aria-live）。
 * 只在这一句话变化时才播报：加载中 / 加载完 N 篇 / 空态。
 * 不直接把 aria-live 挂在表格或卡片容器上，是因为一次刷新会替换几十个节点，
 * 读屏器会把整块内容重念一遍 —— 那对用户是噪音，不是帮助。
 */
const listAnnouncement = computed(() => {
  if (loading.value) return '正在加载文档列表'
  if (list.value.length === 0) return '暂无文档'
  return `已加载 ${list.value.length} 篇文档，共 ${total.value} 篇，第 ${page.value} 页`
})

/**
 * 表格排序状态的无障碍标注（aria-sort）。
 *
 * 为什么需要手工补：Element Plus 只在列 sortable 时才自己写 aria-sort
 * （table-header 里 `ariaSort: column.sortable ? column.order : void 0`）。
 * 真实模式下这一列是 :sortable="false"（后端固定 created_at DESC），
 * 于是「表里现在是倒序」这个事实完全没有进入无障碍树，读屏器用户只能听到一串时间。
 * 而顺序确实存在，所以按实际情况补：真实模式固定 descending，mock 模式跟用户点击的 order 走。
 *
 * 为什么只能碰内部 DOM：el-table-column 没有「给 th 附加任意属性」的钩子
 * （只有 label-class-name 这类类名钩子），模板层表达不出来。
 */
async function syncSortAria(): Promise<void> {
  await nextTick()
  const root = tableRef.value?.$el as HTMLElement | undefined
  const th = root?.querySelector<HTMLElement>('th.col-created-at')
  if (!th) return
  let state: 'ascending' | 'descending' | 'none'
  if (th.classList.contains('ascending')) state = 'ascending'
  else if (th.classList.contains('descending')) state = 'descending'
  else state = realMode.value ? 'descending' : 'none'
  th.setAttribute('aria-sort', state)
}

function onSelectionChange(rows: DocumentWithOwner[]): void {
  selected.value = rows
}

function clearSelection(): void {
  tableRef.value?.clearSelection()
  selected.value = []
}

/**
 * 静默刷新后把勾选「续」回来（配合 el-table 的 row-key="id"）。
 *
 * 为什么要重挂而不是留空：el-table 每次拿到新的 data 数组都会走 setData → clearSelection，
 * 内部选中态和 selected 一起被冲掉。这里按 id 把仍然存在于新列表里的行重新勾上，
 * 已被筛掉/删掉的行自然落选（不报错、不残留幽灵勾选）。
 */
async function restoreSelection(keepIds: Set<string>, seq: number): Promise<void> {
  if (keepIds.size === 0) return
  // 等表格吃下新 data 并吐完清空事件，再按 id 认回新列表里的行对象
  await nextTick()
  // 等待期间可能又发了新请求：本次响应已过期，勾选交给最新那次响应决定
  if (seq !== reqSeq) return
  const rows = list.value.filter((d) => keepIds.has(d.id))
  const table = tableRef.value
  if (!table) {
    // 卡片视图没有勾选列，保持 selected 与列表一致即可
    selected.value = rows
    return
  }
  table.clearSelection()
  // toggleRowSelection 会连续回吐 selection-change，同步执行完最终态即全部保留行
  rows.forEach((row) => table.toggleRowSelection(row, true))
}

async function onDownload(doc: DocumentWithOwner): Promise<void> {
  try {
    // 真实列表行无 fileUrl：先拉详情取 source_file_url（spec 工单 05 预览下载降级的前置实现）
    const url = doc.fileUrl ?? (realMode.value ? (await fetchDocument(doc.id)).fileUrl : undefined)
    if (!url) {
      ElMessage.warning('该文档没有可下载的原始文件')
      return
    }
    const blob = await fetch(url).then((r) => r.blob())
    const objectUrl = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = objectUrl
    a.download = doc.title
    a.click()
    URL.revokeObjectURL(objectUrl)
  } catch {
    ElMessage.error('下载失败')
  }
}

function onOpenEditor(doc: DocumentWithOwner): void {
  router.push({ name: 'document-editor', params: { id: doc.id } })
}

// ---------- 弹窗接线 ----------
const uploadVisible = ref(false)
const metaVisible = ref(false)
const metaMode = ref<'create' | 'edit'>('create')
const editingDoc = ref<DocumentWithOwner | null>(null)
const moveVisible = ref(false)
const moveIds = ref<string[]>([])

function onCreateOnline(): void {
  metaMode.value = 'create'
  editingDoc.value = null
  metaVisible.value = true
}

function onEditMeta(doc: DocumentWithOwner): void {
  metaMode.value = 'edit'
  editingDoc.value = doc
  metaVisible.value = true
}

function onCreated(doc: DocumentWithOwner): void {
  router.push({ name: 'document-editor', params: { id: doc.id } })
}

function onBatchMove(): void {
  moveIds.value = selected.value.map((d) => d.id)
  moveVisible.value = true
}

/** 单行操作统一入口（下拉 command 与归档区按钮共用） */
function onRowCommand(command: string, doc: DocumentWithOwner): void {
  switch (command) {
    case 'meta':
      onEditMeta(doc)
      break
    case 'publish':
      void onStatusAction(doc, 'publish')
      break
    case 'unpublish':
      void onStatusAction(doc, 'unpublish')
      break
    case 'archive':
      if (realMode.value) void onStatusAction(doc, 'archive')
      else void runBatch('archive', [doc])
      break
    case 'restore':
      void runBatch('restore', [doc])
      break
    case 'delete':
      void onDelete(doc)
      break
  }
}

/** 真实模式状态流转（spec 工单 03）：提交审核 / 下架 / 归档，成功后重拉列表 */
async function onStatusAction(doc: DocumentWithOwner, action: 'publish' | 'unpublish' | 'archive'): Promise<void> {
  const labels = { publish: '提交审核', unpublish: '下架编辑', archive: '归档' } as const
  try {
    if (action === 'publish') await publishDocument(doc.id)
    else if (action === 'unpublish') await saveDraftDocument(doc.id)
    else await archiveDocument(doc.id)
    ElMessage.success(`已${labels[action]}「${doc.title}」`)
    fetchList()
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : `${labels[action]}失败`)
  }
}

async function onDelete(doc: DocumentWithOwner): Promise<void> {
  const confirmed = await ElMessageBox.confirm(
    `确定删除「${doc.title}」？删除后不可恢复`,
    '删除文档',
    { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
  ).catch(() => false)
  if (!confirmed) return
  try {
    await deleteDocument(doc.id)
    ElMessage.success('已删除')
    // 当前页仅剩此一条时回退一页，避免停在空页
    if (list.value.length === 1 && page.value > 1) page.value -= 1
    else fetchList()
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '删除失败')
  }
}

const BATCH_LABEL: Record<'delete' | 'archive' | 'restore', string> = {
  delete: '删除',
  archive: '归档',
  restore: '恢复',
}

async function runBatch(action: 'delete' | 'archive' | 'restore', targets: DocumentWithOwner[]): Promise<void> {
  if (realMode.value && action !== 'delete') {
    ElMessage.warning('真实模式不支持批量归档/恢复（后端无批量接口，且归档为终态）')
    return
  }
  if (action === 'delete') {
    const confirmed = await ElMessageBox.confirm(
      `确定删除选中的 ${targets.length} 个文档？删除后不可恢复`,
      '批量删除',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
    ).catch(() => false)
    if (!confirmed) return
  }
  try {
    const { affected } = await batchDocuments({ action, ids: targets.map((d) => d.id) })
    ElMessage.success(`已${BATCH_LABEL[action]} ${affected} 个文档`)
    fetchList()
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '操作失败')
  }
}

function onBatch(action: 'delete' | 'archive' | 'restore'): void {
  void runBatch(action, selected.value)
}

// ---------- 展示辅助 ----------
/**
 * 文件类型徽标底色。这些是「彩色实底 + 白字」的饱和色，暗色下不反转
 * （反转会让白字压在浅底上不可读），因此固定在 tokens.css 里一份，
 * 不随主题切换。txt 的灰色偏中性，单独走 --kh-file-txt 以便暗色下压深。
 */
const FILE_BADGE_BG: Partial<Record<FileType, string>> = {
  pdf: 'var(--kh-file-pdf)',
  docx: 'var(--kh-file-docx)',
  xlsx: 'var(--kh-file-xlsx)',
  pptx: 'var(--kh-file-pptx)',
  md: 'var(--kh-file-md)',
  txt: 'var(--kh-file-txt)',
}

/** 解析状态：文案与配色取自 meta.ts（与预览页同源），图标是列表私有物 */
const STATUS_META: Record<ParseStatus, { label: string; tag: 'success' | 'warning' | 'danger' | 'info'; icon: unknown }> = {
  done: { ...PARSE_STATUS_META.done, icon: SuccessFilled },
  processing: { ...PARSE_STATUS_META.processing, icon: Loading },
  failed: { ...PARSE_STATUS_META.failed, icon: CircleCloseFilled },
  pending: { ...PARSE_STATUS_META.pending, icon: Clock },
}

const VISIBILITY_META: Record<Visibility, { label: string; tag: 'info' | 'primary' | 'success' }> = {
  private: { label: '仅本人可见', tag: 'info' },
  department: { label: '部门可见', tag: 'primary' },
  company: { label: '公司可见', tag: 'success' },
}

function fileTypeText(doc: DocumentWithOwner): string {
  return doc.type === 'online' ? '在线' : (doc.fileType?.toUpperCase() ?? '文件')
}

function formatDateTime(iso: string): string {
  const d = new Date(iso)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** 决议 #3：pdf 原生内嵌预览、在线文档只读查看；office/md/txt 一期仅下载（入口置灰）。
 * 真实模式列表无 fileType，交由详情页按 source_file_name 实际类型处理，入口保持可用 */
function canPreview(doc: DocumentWithOwner): boolean {
  if (realMode.value) return true
  return doc.type === 'online' || doc.fileType === 'pdf'
}

function previewTip(doc: DocumentWithOwner): string {
  return canPreview(doc) ? '预览' : '该格式暂不支持在线预览，请下载查看'
}

function onPreview(doc: DocumentWithOwner): void {
  router.push({ name: 'document-preview', params: { id: doc.id } })
}
</script>

<template>
  <div class="documents-page">
    <!-- 左侧：四分区 + 文件夹树 -->
    <el-aside class="doc-aside" width="200px" aria-label="文档分区与文件夹">
      <div class="aside-title">文档管理</div>
      <!-- 分区切换从 div 换成 <button>：原来只有 @click，键盘按不到、读屏器也只当它是普通文字。
           aria-pressed 表达「当前选中哪个分区」，比文字变色更明确。 -->
      <button v-for="z in ZONES" :key="z.key" type="button" class="zone-item" :class="{ active: zone === z.key }"
        :aria-pressed="zone === z.key" @click="switchZone(z.key)">
        <el-icon aria-hidden="true">
          <component :is="z.icon" />
        </el-icon>
        <span>{{ z.label }}</span>
      </button>

      <div class="folder-head">
        文件夹
        <el-tooltip v-if="!realMode" content="当前为 Mock 通道，目录树为演示数据" placement="top">
          <el-icon class="folder-hint" aria-hidden="true">
            <InfoFilled />
          </el-icon>
        </el-tooltip>
      </div>
      <el-tree class="folder-tree" aria-label="文件夹目录树" :data="treeData" node-key="id" :props="{ label: 'name' }"
        default-expand-all highlight-current :current-node-key="''" @current-change="onFolderClick" />
    </el-aside>

    <!-- 右侧：工具栏 + 列表 -->
    <div class="doc-main">
      <div class="toolbar">
        <!-- 搜索框只有 placeholder，没有可见 label：焦点一进入输入框 placeholder 还会消失，
             读屏器就只剩「编辑框」。直接给控件补 aria-label 是 Element Plus 下最稳的绑定方式。 -->
        <el-input v-model="keyword" class="search-input" aria-label="搜索文档名称、内容、上传人"
          placeholder="搜索文档名称、内容、上传人等" :prefix-icon="Search" clearable />
        <template v-if="zone !== 'archive'">
          <el-button v-permission="'document:create'" :icon="Upload" @click="uploadVisible = true">批量上传</el-button>
          <el-button v-if="!realMode" v-permission="'document:create'" :icon="EditPen"
            @click="onCreateOnline">新建在线文档</el-button>
          <el-button :icon="FolderAdd" @click="onCreateFolder">新建文件夹</el-button>
        </template>
        <div class="toolbar-spacer" />
        <!-- el-select 有独立的 ariaLabel prop（会传给内部 input），比塞 aria-label 更可靠 -->
        <el-select v-model="fileType" class="filter-select" aria-label="按文件类型筛选" placeholder="文件类型" clearable>
          <el-option v-for="opt in FILE_TYPE_OPTIONS" :key="opt.value" :label="opt.label" :value="opt.value" />
        </el-select>
        <!-- 真实列表无解析/权限数据，筛选会变成无声空转（后端仅支持 title/状态/公开过滤），隐藏 -->
        <el-select v-if="!realMode" v-model="parseStatus" class="filter-select" aria-label="按解析状态筛选"
          placeholder="解析状态" clearable>
          <el-option v-for="opt in PARSE_STATUS_OPTIONS" :key="opt.value" :label="opt.label" :value="opt.value" />
        </el-select>
        <el-select v-if="!realMode" v-model="visibility" class="filter-select" aria-label="按权限范围筛选"
          placeholder="权限范围" clearable>
          <el-option v-for="opt in VISIBILITY_OPTIONS" :key="opt.value" :label="opt.label" :value="opt.value" />
        </el-select>
        <!-- 圆形图标按钮：title 只在鼠标悬停时出现，读屏器不读，必须给 aria-label -->
        <el-button circle :icon="Refresh" title="刷新" aria-label="刷新文档列表" @click="refreshAll" />
        <!-- 视图切换只有图标：读屏器需要知道「这是列表视图/卡片视图」而不是「单选按钮」 -->
        <el-radio-group v-model="viewMode" size="small" aria-label="切换视图模式">
          <el-radio-button value="list" aria-label="列表视图">
            <el-icon aria-hidden="true">
              <List />
            </el-icon>
          </el-radio-button>
          <el-radio-button value="card" aria-label="卡片视图">
            <el-icon aria-hidden="true">
              <Grid />
            </el-icon>
          </el-radio-button>
        </el-radio-group>
      </div>

      <!-- 列表状态播报区：只播报一句摘要。
           不把 aria-live 挂到整张表格上的原因：表格每次刷新会替换几十个单元格，
           读屏器会把整表内容重念一遍，等于噪音。这里 p 的内容变化才播报一次。 -->
      <p class="sr-only" aria-live="polite">{{ listAnnouncement }}</p>

      <!-- 已归档行过滤提示（后端无法表达「非归档」，mine/public 混入 status=3 属已知偏差，工单 03） -->
      <el-alert v-if="realMode && removedArchived > 0" :title="`已隐藏 ${removedArchived} 条已归档文档（当前分区不含归档）`" type="info"
        :closable="false" class="archived-hint" />

      <!-- 批量操作条（列表视图多选时出现） -->
      <div v-if="selected.length > 0 && viewMode === 'list'" class="batch-bar">
        <span class="batch-count">已选 {{ selected.length }} 项</span>
        <el-button size="small" @click="onBatchMove">移动到…</el-button>
        <el-button v-if="zone !== 'archive'" size="small" @click="onBatch('archive')">批量归档</el-button>
        <el-button v-else size="small" @click="onBatch('restore')">批量恢复</el-button>
        <el-button v-permission="'document:delete'" size="small" type="danger" plain
          @click="onBatch('delete')">批量删除</el-button>
        <el-button size="small" link @click="clearSelection">取消选择</el-button>
      </div>

      <!-- 列表视图 -->
      <el-table v-if="viewMode === 'list'" ref="tableRef" v-loading="loading" :data="list" class="doc-table"
        aria-label="文档列表" row-key="id" empty-text="暂无文档"
        :default-sort="{ prop: 'createdAt', order: 'descending' }" @sort-change="onSortChange"
        @selection-change="onSelectionChange">
        <el-table-column type="selection" width="42" />
        <el-table-column label="文档名称" min-width="260">
          <template #default="{ row }">
            <div class="doc-name">
              <span v-if="row.type === 'online'" class="file-badge online" title="在线文档">
                <el-icon :size="14">
                  <EditPen />
                </el-icon>
              </span>
              <span v-else class="file-badge"
                :style="{ background: FILE_BADGE_BG[row.fileType as FileType] ?? 'var(--kh-file-txt)' }">
                {{ row.fileType?.toUpperCase() ?? '文件' }}
              </span>
              <span class="doc-title" :title="row.title">{{ row.title }}</span>
            </div>
          </template>
        </el-table-column>
        <el-table-column label="文件类型" width="90">
          <template #default="{ row }">{{ fileTypeText(row as DocumentWithOwner) }}</template>
        </el-table-column>
        <!-- 后端固定 created_at DESC，真实模式关闭排序（避免点击无反应的静默失败）。
             label-class-name 只是给这个表头打一个可定位的类名，供 syncSortAria() 补 aria-sort 用。 -->
        <el-table-column prop="createdAt" label="上传时间" width="180" label-class-name="col-created-at"
          :sortable="realMode ? false : 'custom'">
          <template #default="{ row }">{{ formatDateTime(row.createdAt) }}</template>
        </el-table-column>
        <el-table-column prop="ownerName" label="上传人" width="110">
          <template #default="{ row }">{{ (row as DocumentWithOwner).ownerName || '—' }}</template>
        </el-table-column>
        <el-table-column label="状态" width="92">
          <template #default="{ row }">
            <el-tag v-if="(row as DocumentWithOwner).docStatus !== undefined"
              :type="DOC_STATUS_META[(row as DocumentWithOwner).docStatus as DocStatus].tag" size="small">
              {{ DOC_STATUS_META[(row as DocumentWithOwner).docStatus as DocStatus].label }}
            </el-tag>
            <span v-else>—</span>
          </template>
        </el-table-column>
        <el-table-column label="解析状态" width="120">
          <template #default="{ row }">
            <!-- 可选链兜底：真实列表行无 parse_state（仅近期上传行有），防 TypeError 白屏（工单 03） -->
            <el-tag v-if="row.parseStatus" :type="STATUS_META[row.parseStatus as ParseStatus]?.tag ?? 'info'"
              size="small" effect="light">
              <el-icon class="status-icon">
                <component :is="STATUS_META[row.parseStatus as ParseStatus]?.icon" />
              </el-icon>
              {{ STATUS_META[row.parseStatus as ParseStatus]?.label ?? '—' }}
            </el-tag>
            <span v-else>—</span>
          </template>
        </el-table-column>
        <el-table-column label="权限范围" width="120">
          <template #default="{ row }">
            <!-- 可选链兜底：真实行 visibility 由 is_public 反推（仅 private/company）——kh_document 无 visibility 列，见 backend-todo §2.4b -->
            <el-tag :type="VISIBILITY_META[row.visibility as Visibility]?.tag ?? 'info'" size="small" effect="plain">
              {{ VISIBILITY_META[row.visibility as Visibility]?.label ?? '—' }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="170" fixed="right">
          <template #default="{ row }">
            <template v-if="zone !== 'archive'">
              <!-- 行操作全是纯图标按钮：视觉上靠 tooltip 说明，读屏器拿不到 tooltip 文案。
                   aria-label 里带上文档标题，否则一屏 10 行都是「下载」按钮，听不出点的是哪一篇。 -->
              <el-tooltip :content="previewTip(row as DocumentWithOwner)" placement="top">
                <span class="preview-btn-wrap">
                  <el-button link type="primary" :icon="View" :disabled="!canPreview(row as DocumentWithOwner)"
                    :aria-label="`预览文档「${(row as DocumentWithOwner).title}」`"
                    @click="onPreview(row as DocumentWithOwner)" />
                </span>
              </el-tooltip>
              <el-tooltip v-if="realMode || (row as DocumentWithOwner).type === 'file'" content="下载">
                <el-button link type="primary" :icon="Download"
                  :aria-label="`下载文档「${(row as DocumentWithOwner).title}」`"
                  @click="onDownload(row as DocumentWithOwner)" />
              </el-tooltip>
              <el-tooltip v-else v-permission="'document:edit'" content="编辑内容">
                <el-button link type="primary" :icon="EditPen"
                  :aria-label="`编辑文档「${(row as DocumentWithOwner).title}」`"
                  @click="onOpenEditor(row as DocumentWithOwner)" />
              </el-tooltip>
              <el-dropdown v-if="realMode" trigger="click"
                @command="(cmd: string) => onRowCommand(cmd, row as DocumentWithOwner)">
                <el-button link type="primary" :icon="MoreFilled"
                  :aria-label="`「${(row as DocumentWithOwner).title}」的更多操作`" />
                <template #dropdown>
                  <!-- 真实模式按 docStatus 分支（spec 工单 03）：0 提审 / 1 下架+归档 / 2 等待 / 3 终态 -->
                  <el-dropdown-menu v-if="row.docStatus === 0">
                    <el-dropdown-item command="publish">提交审核</el-dropdown-item>
                    <el-dropdown-item command="meta">编辑信息</el-dropdown-item>
                    <el-dropdown-item command="delete" divided>删除</el-dropdown-item>
                  </el-dropdown-menu>
                  <el-dropdown-menu v-else-if="row.docStatus === 1">
                    <el-dropdown-item command="unpublish">下架编辑</el-dropdown-item>
                    <el-dropdown-item command="archive">归档</el-dropdown-item>
                    <el-dropdown-item command="meta" divided>编辑信息</el-dropdown-item>
                    <el-dropdown-item command="delete" divided>删除</el-dropdown-item>
                  </el-dropdown-menu>
                  <el-dropdown-menu v-else-if="row.docStatus === 2">
                    <el-dropdown-item command="noop" disabled>等待审核</el-dropdown-item>
                  </el-dropdown-menu>
                  <el-dropdown-menu v-else>
                    <el-dropdown-item command="noop" disabled>已归档（终态）</el-dropdown-item>
                  </el-dropdown-menu>
                </template>
              </el-dropdown>
              <el-dropdown v-else-if="canManage((row as DocumentWithOwner).ownerId)" trigger="click"
                @command="(cmd: string) => onRowCommand(cmd, row as DocumentWithOwner)">
                <el-button link type="primary" :icon="MoreFilled"
                  :aria-label="`「${(row as DocumentWithOwner).title}」的更多操作`" />
                <template #dropdown>
                  <el-dropdown-menu>
                    <el-dropdown-item command="meta">编辑信息</el-dropdown-item>
                    <el-dropdown-item command="archive">归档</el-dropdown-item>
                    <el-dropdown-item command="delete" divided>删除</el-dropdown-item>
                  </el-dropdown-menu>
                </template>
              </el-dropdown>
            </template>
            <template v-else>
              <!-- 后端归档是终态无恢复接口：真实模式禁用「恢复」并说明（工单 03） -->
              <el-tooltip v-if="realMode" content="后端归档为终态，暂不支持取消归档">
                <span class="preview-btn-wrap">
                  <el-button link type="primary" disabled>恢复</el-button>
                </span>
              </el-tooltip>
              <el-button v-else link type="primary"
                @click="onRowCommand('restore', row as DocumentWithOwner)">恢复</el-button>
              <el-button v-if="canManage((row as DocumentWithOwner).ownerId)" v-permission="'document:delete'" link
                type="danger" @click="onRowCommand('delete', row as DocumentWithOwner)">删除</el-button>
            </template>
          </template>
        </el-table-column>
        <template #empty>暂无文档</template>
      </el-table>

      <!-- 卡片视图 -->
      <div v-else v-loading="loading" class="card-grid">
        <div v-for="doc in list" :key="doc.id" class="doc-card">
          <div class="card-head">
            <span v-if="doc.type === 'online'" class="file-badge online">
              <el-icon :size="14">
                <EditPen />
              </el-icon>
            </span>
            <span v-else class="file-badge"
              :style="{ background: FILE_BADGE_BG[doc.fileType as FileType] ?? 'var(--kh-file-txt)' }">
              {{ doc.fileType?.toUpperCase() }}
            </span>
            <span class="card-title" :title="doc.title">{{ doc.title }}</span>
          </div>
          <div class="card-tags">
            <el-tag v-if="doc.parseStatus" :type="STATUS_META[doc.parseStatus]?.tag ?? 'info'" size="small">
              {{ STATUS_META[doc.parseStatus]?.label ?? '—' }}
            </el-tag>
            <el-tag v-if="doc.docStatus !== undefined" :type="DOC_STATUS_META[doc.docStatus].tag" size="small">
              {{ DOC_STATUS_META[doc.docStatus].label }}
            </el-tag>
            <el-tag :type="VISIBILITY_META[doc.visibility]?.tag ?? 'info'" size="small" effect="plain">
              {{ VISIBILITY_META[doc.visibility]?.label ?? '—' }}
            </el-tag>
          </div>
          <div class="card-meta">
            <span>{{ doc.ownerName || '—' }}</span>
            <span>{{ formatDateTime(doc.createdAt) }}</span>
          </div>
        </div>
        <el-empty v-if="list.length === 0" description="暂无文档" class="card-empty" />
      </div>

      <div class="list-footer">
        <span class="total-text">共 {{ total }} 篇</span>
        <el-pagination v-model:current-page="page" v-model:page-size="pageSize" :total="total"
          :page-sizes="[10, 20, 50]" layout="sizes, prev, pager, next, jumper" background />
      </div>
    </div>

    <!-- 弹窗：批量上传 / 新建在线文档·编辑信息 / 批量移动 -->
    <UploadDialog v-model:visible="uploadVisible" :zone="zone" :folder-id="folderId" @uploaded="searchFromFirstPage" />
    <MetaDialog v-model:visible="metaVisible" :mode="metaMode" :doc="editingDoc" :zone="zone" @created="onCreated"
      @saved="fetchList()" />
    <MoveDialog v-model:visible="moveVisible" :ids="moveIds" @moved="fetchList()" />
  </div>
</template>

<style scoped>
.preview-btn-wrap {
  display: inline-flex;
}

.preview-btn-wrap :deep(.el-button.is-disabled) {
  color: var(--kh-text-disabled);
}

.documents-page {
  display: flex;
  gap: 12px;
  padding: 16px;
  align-items: flex-start;
}

.doc-aside {
  background: var(--kh-bg-card);
  border-radius: 6px;
  padding: 16px 10px;
  flex-shrink: 0;
}

.aside-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--kh-text-primary);
  padding: 0 10px 12px;
}

/* 分区项现在是真的 <button>（键盘可达）：把浏览器默认按钮样式（边框/背景/居中）
   清掉，让它看起来仍是原来的列表项 */
.zone-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 9px 10px;
  border: none;
  border-radius: 4px;
  background: transparent;
  font-family: inherit;
  font-size: 14px;
  color: var(--kh-text-primary);
  text-align: left;
  cursor: pointer;
  margin-bottom: 2px;
}

.zone-item:hover {
  background: var(--kh-bg-muted);
}

.zone-item.active {
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary);
  font-weight: 500;
}

.folder-head {
  font-size: 12px;
  color: var(--kh-text-secondary);
  padding: 14px 10px 6px;
  border-top: 1px solid var(--kh-border-faint);
  margin-top: 10px;
  display: flex;
  align-items: center;
  gap: 4px;
}

.folder-hint {
  cursor: help;
  font-size: 12px;
}

.folder-tree {
  --el-tree-node-content-height: 30px;
  background: transparent;
}

.folder-tree :deep(.el-tree-node__content) {
  border-radius: 4px;
}

.doc-main {
  flex: 1;
  min-width: 0;
  background: var(--kh-bg-card);
  border-radius: 6px;
  padding: 16px;
}

.toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}

.search-input {
  width: 260px;
}

.toolbar-spacer {
  flex: 1;
}

.filter-select {
  width: 110px;
}

.batch-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  margin-bottom: 12px;
  background: var(--el-color-primary-light-9);
  border-radius: 4px;
}

.batch-count {
  font-size: 13px;
  color: var(--el-color-primary);
  font-weight: 500;
}

.doc-table {
  width: 100%;
}

.doc-name {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.doc-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 38px;
  height: 22px;
  padding: 0 5px;
  border-radius: 4px;
  color: var(--kh-text-on-color);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.5px;
  flex-shrink: 0;
}

.file-badge.online {
  background: var(--el-color-primary-light-7);
  color: var(--el-color-primary);
}

.status-icon {
  margin-right: 2px;
}

.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 12px;
  min-height: 200px;
}

.doc-card {
  border: 1px solid var(--kh-border-light);
  border-radius: 6px;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  transition: box-shadow 0.2s;
}

.doc-card:hover {
  box-shadow: 0 4px 12px rgb(0 0 0 / 8%);
}

.card-head {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.card-title {
  font-size: 14px;
  color: var(--kh-text-primary);
  font-weight: 500;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.card-tags {
  display: flex;
  gap: 6px;
}

.card-meta {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: var(--kh-text-secondary);
}

.card-empty {
  grid-column: 1 / -1;
}

.list-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 14px;
}

.total-text {
  font-size: 13px;
  color: var(--kh-text-regular);
}

/* ==========================================================================
   ≤1024px：侧栏收窄，宽度让给表格。
   原侧栏写死 200px（el-aside width="200px" → --el-aside-width 内联变量），
   表格列合计 ~1184px，窄桌面下表格几乎没有可视宽度。这里用 CSS 变量覆盖，
   模板的 width 属性保持不动。
   ========================================================================== */
@media (max-width: 1024px) {
  .documents-page {
    padding: 12px;
    gap: 8px;
  }

  .doc-aside {
    --el-aside-width: 168px;
    width: 168px;
    padding: 12px 8px;
  }

  .search-input {
    width: 200px;
  }
}

/* ==========================================================================
   ≤768px：侧栏整行堆到表格上方（模板不动，只切 flex 方向）。
   375 宽下「168 侧栏 + 260 搜索框 + 一排按钮」无论如何都放不下，
   纵向堆叠比把内容挤成 0 宽 / 横向裁掉按钮更可用。
   表格列不动，靠 el-table 自带的容器内横滚（body-wrapper overflow-x:auto）兜住。
   ========================================================================== */
@media (max-width: 768px) {
  .documents-page {
    flex-direction: column;
    align-items: stretch;
    padding: 10px;
    gap: 10px;
  }

  .doc-aside {
    --el-aside-width: 100%;
    width: 100%;
    padding: 10px;
  }

  /* 分区 + 文件夹树在手机上很高，折叠成两列紧凑排布 */
  .aside-title {
    padding-bottom: 8px;
  }

  .folder-head {
    margin-top: 8px;
    padding-top: 10px;
  }

  .doc-main {
    width: 100%;
    min-width: 0;
    padding: 12px 10px;
  }

  .search-input {
    width: 100%;
  }

  .filter-select {
    width: calc(50% - 5px);
    min-width: 120px;
  }

  .batch-bar {
    flex-wrap: wrap;
    gap: 8px;
  }

  /* 表格：容器横向可滚，窄屏仍能看全所有列（不藏列，不减信息） */
  .doc-table {
    width: 100%;
  }

  /* 分页：手机上优先保住「页码 + 上一页/下一页」这些必点项
     （每页条数/跳页由全局 index.css 在 ≤768px 统一隐藏），这里只让整行能换行 */
  .list-footer {
    flex-wrap: wrap;
    gap: 8px;
  }

  .card-meta {
    flex-direction: column;
    gap: 2px;
  }
}
</style>
