/**
 * 文档域字段映射（spec §4.2 权威定义）。
 * snake_case 红线（ADR-0005）：后端字段名只允许出现在 src/api/adapters/ 内。
 *
 * 已知有损映射（spec §4.4）：visibility=department 读侧永不产生（kh_document 无 visibility 列，
 * 只能由 is_public 反推 company/private —— 见 backend-todo §2.4b）。
 * 列表接口现已补 file_type / owner_name / parse_state（原先的「列表不可能项」已不成立）；
 * fileUrl / fileName 仍只由详情接口提供。
 *
 * ⚠️ `fileSize` 自 20 号工单起**可读**（`kh_document.file_size` 已补），但存量文档为 NULL
 * → 归一成 `undefined`，视图层按 `—` 展示。
 */
import type { DocStatus, DocumentItem, DocumentListQuery, FileType, ParseStatus } from '@/types/api'

/** 后端 kh_document 列表行（document.service.findAll 返回的原始实体） */
export interface BackendDocument {
  id: string
  title: string
  summary: string | null
  category_id: string | null
  folder_id: string | null
  team_id: string | null
  author_id: string | null
  create_by: string | null
  /** 标签（逗号分隔派生串；17 号工单 D 方案后禁止解析，仅供 ES/RAG 文本匹配与向后兼容） */
  tags: string | null
  /** 标签ID列表（17 号工单：由 kh_document_tag 关联表得出，是标签归属的唯一读取来源） */
  tag_ids?: string[]
  status: number
  is_public: boolean
  /** 文件体积（字节，pg bigint 出参为字符串）；20 号工单补字段，存量文档与在线文档为 NULL */
  file_size?: string | null
  /** 列表接口新增：文件扩展名（小写无点），无文件为 null */
  file_type?: string | null
  /** 列表接口新增：上传人显示名，作者不存在为 null */
  owner_name?: string | null
  /** 列表接口新增：解析状态（列表行来自 Mongo document_content） */
  parse_state?: 'pending' | 'processing' | 'running' | 'success' | 'failed' | null
  created_at: string
  updated_at: string
  [key: string]: unknown
}

/** 后端文档详情：额外带 Mongo 正文与解析状态（findOne） */
export interface BackendDocumentDetail extends BackendDocument {
  content: string | null
  parse_state: 'pending' | 'running' | 'success' | 'failed' | null
  parse_error: string | null
  source_file_name: string | null
  source_file_url: string | null
}

/** 后端审核待办行（pendingReviews getRawMany，含软删文档 title=null 的已知缺陷） */
export interface BackendPendingReview {
  id: string
  document_id: string
  title: string | null
  doc_status: number | string
  before_status: number | string
  created_at: string
}

/** 后端审核历史行（KhDocumentReview 实体） */
export interface BackendReviewRecord {
  id: string
  document_id: string
  reviewer_id: string | null
  reviewer_name: string | null
  review_result: number | null
  review_comment: string | null
  before_status: number
  reviewed_at: string | null
  created_at: string
}

/** parse_state → 前端 ParseStatus（running→processing、success→done，其余同名） */
function mapParseState(state: string | null | undefined): ParseStatus | undefined {
  if (!state) return undefined
  if (state === 'running') return 'processing'
  if (state === 'success') return 'done'
  return state as ParseStatus
}

/** 列表接口 file_type 的已知扩展名（后端已是小写无点扩展名，按此白名单防御未知值） */
const KNOWN_FILE_TYPES = new Set(['pdf', 'docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt', 'txt', 'md', 'markdown'])

/** source_file_name 扩展名 → FileType（未知扩展 / 无扩展名返回 undefined） */
export function fileTypeFromName(name: string | null | undefined): FileType | undefined {
  const ext = name?.trim().split('.').pop()?.toLowerCase()
  return ext && ['pdf', 'docx', 'xlsx', 'pptx', 'md', 'txt'].includes(ext) ? (ext as FileType) : undefined
}

export function mapDocument(raw: BackendDocument): DocumentItem {
  return {
    id: String(raw.id),
    title: raw.title,
    summary: raw.summary ?? '',
    categoryId: raw.category_id != null ? String(raw.category_id) : '',
    // 17 号工单：标签读侧只认关联表（后端 findAll/findOne 已按页批量补 tag_ids），绝不解析 tags 串
    tagIds: (raw.tag_ids ?? []).map(String),
    visibility: raw.is_public ? 'company' : 'private',
    // 有损（spec §4.4）：后端无部门维度，读侧永不产生 department
    zone: 'mine',
    // 16 号工单：后端 folder_id 可空（NULL = 未归属目录/根目录），原样透传
    folderId: raw.folder_id != null ? String(raw.folder_id) : null,
    ownerId: String(raw.author_id ?? raw.create_by ?? ''),
    // 列表接口已返回 parse_state（经 mapParseState 归一）；近期上传行仍用 mergeDetail 合并，
    // 作为上传当次的保真补丁（recentUploadIds 那套逻辑本轮不动）
    parseStatus: mapParseState(raw.parse_state),
    type: 'file',
    // file_type 已是扩展名（md/pdf），不是文件全名，故不能走 fileTypeFromName
    fileType: raw.file_type && KNOWN_FILE_TYPES.has(raw.file_type) ? (raw.file_type as FileType) : undefined,
    createdAt: new Date(raw.created_at).toISOString(),
    updatedAt: new Date(raw.updated_at).toISOString(),
    archivedAt: raw.status === 3 ? new Date(raw.updated_at).toISOString() : null,
    docStatus: raw.status as DocStatus,
    // 20 号工单：file_size 为 bigint 字符串（可能为 NULL），归一成 number | undefined
    fileSize: raw.file_size != null ? Number(raw.file_size) : undefined,
  }
}

/**
 * 详情字段合并：列表行 + GET /document/:id 详情（parse_state / 文件信息），轮询与预览复用。
 * 各字段都回落到 `doc` 已有值：同一行会被重复 merge（上传当次的本地推导 → 首次详情 → 轮询），
 * 后端字段缺失时不应把已知信息抹成 undefined。
 */
export function mergeDetail(doc: DocumentItem, detail: BackendDocumentDetail): DocumentItem {
  return {
    ...doc,
    parseStatus: mapParseState(detail.parse_state) ?? doc.parseStatus,
    parseError: detail.parse_error ?? doc.parseError,
    fileUrl: toStorageRelative(detail.source_file_url) ?? doc.fileUrl,
    fileType: fileTypeFromName(detail.source_file_name) ?? doc.fileType,
    fileName: detail.source_file_name ?? doc.fileName,
  }
}

/**
 * source_file_url 由后端 publicUrl 生成绝对地址（http://127.0.0.1:9000/<bucket>/<key>），
 * 归一为 /storage 相对路径经 Vite/nginx 代理取流（spec §6：source_file_url 经 /storage 取到 blob）。
 * 上传路径也要用（后端 upload 同样返回绝对地址），故导出。
 */
export function toStorageRelative(url: string | null): string | undefined {
  if (!url) return undefined
  try {
    const u = new URL(url)
    return `/storage${u.pathname}${u.search}`
  } catch {
    return url // 已是相对路径
  }
}

/** 详情响应整体映射（fetchDocument / Reviews 预览用） */
export function mapDocumentDetail(raw: BackendDocumentDetail): DocumentItem {
  return mergeDetail(mapDocument(raw), raw)
}

/** 列表行 + ownerName（列表接口已返回 owner_name；作者不存在时为 null → 空串） */
export function mapDocumentWithOwner(raw: BackendDocument): DocumentItem & { ownerName: string } {
  return { ...mapDocument(raw), ownerName: raw.owner_name ?? '' }
}

/** 前端审核待办行（视图层 camelCase 视图） */
export interface PendingReview {
  id: string
  documentId: string
  /** 软删文档 title=null（后端 LEFT JOIN 已知缺陷）：视图隐藏该行并扣减计数 */
  title: string | null
  docStatus: DocStatus
  beforeStatus: DocStatus
  createdAt: string
}

export function mapPendingReview(raw: BackendPendingReview): PendingReview {
  return {
    id: String(raw.id),
    documentId: String(raw.document_id),
    title: raw.title,
    docStatus: Number(raw.doc_status) as DocStatus,
    beforeStatus: Number(raw.before_status) as DocStatus,
    createdAt: new Date(raw.created_at).toISOString(),
  }
}

/** 前端审核历史行 */
export interface ReviewRecord {
  id: string
  reviewerName: string | null
  /** NULL=待审 1=通过 2=驳回 */
  reviewResult: number | null
  reviewComment: string | null
  reviewedAt: string | null
  createdAt: string
}

export function mapReviewRecord(raw: BackendReviewRecord): ReviewRecord {
  return {
    id: String(raw.id),
    reviewerName: raw.reviewer_name,
    reviewResult: raw.review_result,
    reviewComment: raw.review_comment,
    reviewedAt: raw.reviewed_at ? new Date(raw.reviewed_at).toISOString() : null,
    createdAt: new Date(raw.created_at).toISOString(),
  }
}

/**
 * zone → 后端 query 翻译（spec §4.2）：zone 是请求概念（看哪个桶），docStatus 是响应概念，二者不互推。
 * mine → author_id=<me> + exclude_archived=true；public → is_public=true + exclude_archived=true；
 * archive → status=3；
 * department → zone=department（18 号工单：由后端按「作者所属部门 = 当前用户所属部门」解析，
 * 前端**不得**自行拼 department_id —— 那会让用户越权查看其他部门的文档）。
 * `exclude_archived` 是 20 号工单验收补的（后端原无「不等于归档」的表达能力，导致 total 多算归档行）。
 * 禁止发送 is_public=false（后端 DTO 历史缺陷）。keyword 翻译为 title 模糊匹配；排序后端固定 created_at DESC。
 */
export function toBackendListQuery(
  query: DocumentListQuery,
  me: string,
): Record<string, string | number> {
  const params: Record<string, string | number> = {
    page: query.page ?? 1,
    pageSize: query.pageSize ?? 10,
  }
  switch (query.zone) {
    case 'mine':
      params.author_id = me
      // 20 号工单：让后端 total 排除归档，与 stats/mine.docCount 及实际展示行数三者一致。
      // 不加这个参数时后端无法表达「不等于归档」，total 会多算已归档行。
      params.exclude_archived = 'true'
      break
    case 'public':
      params.is_public = 'true'
      params.exclude_archived = 'true'
      break
    case 'archive':
      params.status = 3
      break
    // 18 号工单：部门分区交由后端解析（依赖当前登录用户的 department_id）
    case 'department':
      params.zone = 'department'
      break
    default:
      break
  }
  // 16 号工单：按目录筛选（空值/未选 = 不过滤，即左侧「全部文档」）
  if (query.folderId) params.folder_id = query.folderId
  // 17 号工单：按分类筛选（仅雪花ID可表达；Mock 分类 id 形如 cat-1，真实通道无法传）
  if (query.categoryId && /^\d+$/.test(query.categoryId)) params.category_id = query.categoryId
  const kw = query.keyword?.trim()
  if (kw) params.title = kw
  return params
}

// ---------- 近期上传 id 集合（解析状态轮询的保真方案，spec 工单 03） ----------
// 列表现已带 parse_state；本集合仍是上传当次的保真补丁：仅对这些 id 并发拉详情合并状态，
// 完成/失败即出集合，零待解析时零额外请求。本轮不删除（删除属另一改动，避免回归）。

const recentUploadIds = new Set<string>()

export function trackUploaded(id: string): void {
  recentUploadIds.add(String(id))
}

export function takePendingUploadIds(pageIds: string[]): string[] {
  return pageIds.filter((id) => recentUploadIds.has(id))
}

/** 解析终态（done/failed）后停止跟踪 */
export function untrackUploaded(id: string): void {
  recentUploadIds.delete(id)
}
