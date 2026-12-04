# 可见性收口：四个「未验证面」的实测证据（2026-12-04）

对应工单 `backend-integration/issues/31-visibility-acceptance.md` §风险 列出的未覆盖面。
全部结论由真实请求得到（后端 `dist/main.js` 监听 3000，演示账号 `admin`/`user`/`reviewer`），
测试数据现场创建、跑完清理（见文末）。

## 结论一览

| 面 | 结论 |
|---|---|
| 1 单文档下载 / 导出 | **读侧无漏洞**（详情 404 正确）；**写侧有越权，已修**（见面 2）；`source_file_url` 是无鉴权的公共直链 —— 详情接口是唯一闸门，需知悉 |
| 2 批量操作（归档 / 删除 / 移动） | **有漏洞，已修**：普通用户对他人文档 archive 201 / DELETE 200 / PATCH 200 |
| 3 统计接口口径 | **无问题**：`/stats/dashboard` 只有聚合数字 + 分类字典名，无标题、无姓名 |
| 4 公告页泄露标题 | **不成立**：`kh_announcement` 不引用 `kh_document`，公告标题是管理员自己写的正文标题 |
| C4 权限 fail-closed | **PASS（浏览器实测复验）**，见 `g1-c4-menu-fail-closed.png` |

## 面 1：单文档详情 / 文件直链

| 角色 | 请求 | 状态码 | 关键响应 |
|---|---|---|---|
| admin | `GET /document/7534164498702143488`（admin 私有，无团队） | 200 | `title=熔炼车间除尘改造验收记录` |
| user | 同上 | 404 | `文档 … 不存在` |
| reviewer | 同上 | 404 | `文档 … 不存在` |
| admin | `GET /document/<新建私有文档>` | 200 | 带 `source_file_url` |
| user | 同上 | 404 | `文档 … 不存在` |
| reviewer | 同上 | 404 | `文档 … 不存在` |
| 匿名（无任何 header） | `GET <source_file_url>` | **200** | 98 bytes，正文可读 |
| user（带 Bearer） | `GET <source_file_url>` | 400 | RustFS：`invalid header: authorization` |

要点：

1. **详情接口的 `scope` 判定是完整闸门**：`GET /document/:id`、`GET /document` 两个读入口都传了
   `resolveVisibilityScope(user)`，不可见与不存在同为 404，不暴露存在性。
2. **`source_file_url` 是无鉴权公共直链**（RustFS bucket 公共读），且 RustFS 会**拒绝任何 `authorization` 头**
   —— 也就是说任何人都能用浏览器直接打开它，而带着 token 反而 400。前端 `onDownload` 正是
   裸 `fetch(url)`，所以这条路径只受「知不知道 URL」保护，不受登录态保护。
   结论：**URL 就是令牌**（含雪花 doc_id + 文件名，不可枚举但可转发）。这是当前存储层的既有设计，
   本轮不改；若要收口需换成预签名 URL + 私有 bucket（前端 `/storage` 代理同步改造），属独立工单。

## 面 2：批量归档 / 批量删除 / 批量移动

前端「批量」在真实模式没有后端批量接口：删除扇出 N 次 `DELETE /document/:id`，
移动扇出 N 次 `PATCH /document/:id { folder_id }`（`src/api/documents.ts:281`）。
所以**逐个校验**等价于单文档接口的授权校验 —— 修单文档即修批量。

### 修前（同一批探针文档，作者均为 admin，`is_public=false`、无团队）

| 角色 | 请求 | 状态码 | 关键响应 | 判定 |
|---|---|---|---|---|
| user | `POST /document/:id/archive` | **201** | `{"id":"…","status":3}` | 越权（不可逆终态） |
| admin | `GET /document/:id`（复核） | 200 | `status=3` | 确认已被改 |
| user | `PATCH /document/:id {title}` | **200** | `title=[G1] 被 user 改过标题` | 越权 |
| user | `DELETE /document/:id` | **200** | `{"success":true}` | 越权（他人文档被软删） |
| admin | `GET /document/:id`（复核） | 404 | `文档 … 不存在` | 确认已删 |
| user | `POST /document/:id/save-draft` | **201** | `{"status":0}` | 越权（把别人的已发布文档下架） |
| user | `GET /document/:id/reviews` | **200** | `rows=1` | 泄露审核意见/审核人 |
| user | `GET /document/reviews/pending` | **200** | `rows=5`，含 `title` | 泄露待审文档标题（工单里「有 ROLE_REVIEWER 守卫」的记录与代码不符） |

### 修后（同构造，新文档）

| 角色 | 请求 | 状态码 | 关键响应 |
|---|---|---|---|
| user | `POST /document/:id/archive`（不可见） | **404** | `文档 … 不存在` |
| user | `PATCH /document/:id {title}`（不可见） | **404** | `文档 … 不存在` |
| user | `DELETE /document/:id`（不可见） | **404** | `文档 … 不存在` |
| user | `POST /document/:id/save-draft`（不可见） | **404** | `文档 … 不存在` |
| user | `GET /document/:id/reviews`（不可见） | **404** | `文档 … 不存在` |
| user | `GET /document/reviews/pending` | **403** | `无权限访问，需要角色之一：ROLE_REVIEWER / ROLE_ADMIN` |
| user | `DELETE /document/7514316162591625216`（**可见但非作者**，公开文档） | **403** | `仅文档作者或管理员可执行该操作` |
| user | `PATCH` 同上 | **403** | 同上 |
| user | `POST /archive` 同上 | **403** | 同上 |
| user | `POST /save-draft` 同上 | **403** | 同上 |
| user | `GET /document/7514316162591625216` | 200 | `title=钢铁行业数字化转型实施指南`（可见即可读） |
| user | `GET /document/7514316162591625216/reviews` | 200 | `rows=23`（可见即可读历史） |
| user | `POST /archive` 紫晶（本队可见、非作者） | **403** | `仅文档作者或管理员可执行该操作` |
| reviewer | `GET` / `POST /archive` 紫晶（不在该队） | **404** / **404** | `文档 … 不存在` |
| user | `POST /publish` → admin `POST /approve` → user `POST /archive`（**自己的**文档） | 201 / 201 / **201** | `status=3` 归档成功（不误伤作者） |
| user | `DELETE` 自己的文档 | 200 | `{"success":true}` |
| admin | `PATCH` / `DELETE` 任意文档 | 200 / 200 | 管理员免过滤不变 |

拒绝口径的取舍：**对这篇不可见 → 404**（与 `GET /document/:id` 同一口径，不暴露存在性）；
**可见但不可写 → 403**（列表里明明看得到，回「不存在」才是误导）。

## 面 3：统计接口

| 角色 | 请求 | 状态码 | 响应字段 |
|---|---|---|---|
| user | `GET /stats/dashboard` | 200 | `totals={docTotal:14, todayNew:0, searchCount:2, activeUsers:3}`、`trend.points[]`、`categoryRatio[5]{key,name,count}` |
| reviewer | 同上 | 200 | 与 user 完全一致（全平台口径） |
| admin | 同上 | 200 | 与 user 完全一致 |
| user / reviewer | `GET /stats/mine` | 200 | `{"docCount":0,"totalSize":0}` |
| admin | `GET /stats/mine` | 200 | `{"docCount":9,"totalSize":353}` |

`categoryRatio` 的 `name` 来自 `kh_category` 分类字典（技术文档/产品文档/管理制度/会议纪要/其他），
不是文档标题；响应里没有任何标题、上传人姓名、文档 id。**只有聚合数字，无明细** —— 与 spec
「大盘对全员可见」的产品决定一致，不改。

## 面 4：公告页

- `src/announcement/entities/kh-announcement.entity.ts` 字段：`id,title,content,status,publish_time,expire_time,sort,created_at,updated_at,create_by,update_by,deleted` —— **没有任何字段引用 `kh_document`**。
- `grep -rn "kh_document|KhDocument" src/announcement/` **零命中**；`announcement.service.ts` 只读写本表。
- 实测 `GET /announcement?enabled=true`：user 与 admin 返回同一批 2 条，字段同上表。
- 结论：**「公告页泄露文档标题」不成立** —— 公告是管理员自己写的系统通知，标题就是通知标题本身，与被隐藏文档无关。本面未改任何代码。

## C4：权限接口 fail-closed（浏览器实测复验）

`user` 登录（token 写入 `kh_token`）→ 正常态菜单 6 项：首页大盘 / 文档管理 / 智能搜索 / AI智能问答 / 知识图谱 / 个人中心。
用 `page.setRequestInterception` 把 `/real/auth/permissions` 一律改写为 **403** 后刷新：

| 项 | 结果 |
|---|---|
| 菜单 | 只剩 **AI智能问答、知识图谱** 两项（未挂权限码的公共路由） |
| 提示条 | 出现：`权限信息加载失败，已按「无权限」处理，部分菜单暂时隐藏。[重试]` |
| 请求 | `/real/auth/permissions` 被拦截 3 次（首拉 + 重试 1 次 + 恢复会话再拉），全部 403 |

截图：`g1-c4-menu-baseline.png`（拦前）、`g1-c4-menu-fail-closed.png`（拦后）。**C4 复验 PASS**。

## 清理

探针共创建 14 篇文档（`g1-*`），全部清理：

| 存储 | 动作 | 结果 |
|---|---|---|
| PG `kh_document` | `UPDATE … SET deleted = true` | 14 行；复核未删数 = 0 |
| PG `kh_document_review` | `DELETE … WHERE document_id IN` | 14 行（第二轮 0，已清） |
| Mongo `document_content` | `deleteMany({documentId:{$in}})` | 删 14，复核剩余 0 |
| ES `kh_document` | `_delete_by_query` on `doc_id` | 删 10，复核剩余 0 |
| ES `kh_chunk` | 同上 | 删 11，复核剩余 0 |
| Neo4j `Document` | `DETACH DELETE` on `doc_id` | 匹配 0 个节点（探针文档未落图或被归档清理） |

**残留**：RustFS bucket 里 7 个探针上传的小文件（`documents/<id>/g1-*.md`，各 ~100–200 字节）。
容器内无 `aws`/`mc` CLI、应用侧无删除接口，未清；不影响数据一致性（PG/Mongo/ES/Neo4j 均已干净，
这些对象已无任何引用）。
预存在的 `[E2E] *` 文档未触碰。

---

# 本目录其余文件索引

| 文件 | 内容 |
| :--- | :--- |
| `g1-c4-menu-baseline.png` | C4 权限 fail-closed 复验：admin 登录的菜单基线（审核工作台 / 系统管理可见） |
| `g1-c4-menu-fail-closed.png` | 同上，user 登录 —— 两个菜单项均不出现，fail-closed 成立 |
| `g2-kg-before.png` | 抽取召回缺口修复前：知识图谱页「加班」检索 0 条 |
| `g2-kg-after.png` | 修复后：同一次检索 4 条（考勤制度补抽出 8 个实体后） |
| `g2-kg-recall.md` | 抽取召回缺口的完整证据：根因（prompt 空数组逃生出口）、3 次重放实证、改前改后四篇文档实体数、全库三项计数 |
| `g3-eval-gaps.md` | 评测体系 5 个「有套件但没真正验证」缺口 —— **本轮主报告**，含成本表、5 个降级注入点逐条对照、预算触顶实测、引用自更正、rerank A/B、配置恢复核对 |
| `g3-1-cost-table.txt` | 4.4.1 成本表（3 轮 18 次调用，7 阶段 token 与折算金额，标注哪些是估算） |
| `g3-1-usage-frames-raw.txt` | 4.4.1 原始 `usage` 帧 dump（证明 7 个阶段全在帧里） |
| `g3-2-degrade-result.json` | 4.4.2 s10 降级套件完整结果（5 个注入点逐轮答案、事件类型计数、日志命中行） |
| `g3-2-degrade-summary.txt` | 4.4.2 套件终端摘要（人读版对照表） |
| `g3-3-budget-denial.txt` | 4.4.3 预算=0 的原始 SSE（含 `data-tool-denial` 帧与 77 字收束答案） |
| `g3-3-budget-baseline.txt` | 4.4.3 预算=4 的对照组 SSE（0 条 denial、真实 `data-web-search`、450 字答案） |
| `g3-3-budget-suite.json` | 4.4.3 s11 套件在正常预算下的结果（说明为何「未触顶」） |
| `g3-4-citation-after.txt` | 4.4.4 引用自更正改后实测（越界 `[1,9]` → 只剩 `[1]`、`droppedCitations=1`） |
| `g3-5-rerank-ab-raw.md` | 4.4.5 rerank A/B 原始结果（10 用例、K=5、逐用例首条命中对比） |
| `g4-rejected-turn.md` | 4.6 被拒轮次旁白缺口的完整证据（复现手法、改前改后、单测、配置恢复） |
| `g4-raw/` | 4.6 原始 SSE：`g4_before_web{1,2,3}.sse`（改前 3 次复现）、`g4_after_web{1,2,3}.sse`（改后）、`g4_normal_web.sse`（正常轮回归） |

## 六个缺口的最终状态

| # | 缺口 | 状态 | 提交 |
| :-: | :--- | :--- | :--- |
| ① | 可见性收口（写路径 / 审核队列） | ✅ 修复，实测 404/403 | `2a308be` |
| ② | 抽取召回（制度类文档 0 实体） | ✅ 修复，考勤 0 → 8 | `ae4bcee` |
| ③ | 评测五条（成本 / 降级 / 预算 / 引用 / rerank） | ✅ 全部实测 | `4e9357a`、`1361bfd` |
| ④ | 被拒轮次旁白并入 answer | ✅ 修复，落库 4 次无旁白 | `531eb8a` |
| ⑤ | C4 权限 fail-closed | ✅ PASS（浏览器实测） | 前序 `5f982ff` |
| ⑥ | 统计 / 操作日志 / 公告页泄露 | ✅ 统计无问题、日志早已修（`91435d8`）、公告不成立 | — |
