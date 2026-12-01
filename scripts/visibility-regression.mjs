// 可见性越权回归（工单 27）：把"谁能看到什么"变成可执行的用例。
//
// 用法：
//   node scripts/visibility-regression.mjs --setup     # 建夹具（团队内文档 + 索引）
//   node scripts/visibility-regression.mjs             # 跑用例
//   node scripts/visibility-regression.mjs --cleanup   # 删夹具
//
// 为什么每条用例都带"正对照"：如果夹具压根没进索引，越权断言会**空跑变绿**。
// 所以每个越权断言前先要求"该看到的人能看到"，否则判 INCONCLUSIVE 而不是 PASS。
//
// 账号事实（2026-11-30 实测，非前端 Mock 的 li/wang）：
//   admin    超管（免过滤）
//   user     普通用户，成员 ∈ 后端开发组 8000000000000000002
//   reviewer 审核员，不属于任何团队 → 用作"外人"
// 密码均 123456。

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:3000'
const PASSWORD = process.env.DEMO_PASSWORD ?? '123456'
const TEAM_ID = process.env.FIXTURE_TEAM_ID ?? '8000000000000000002'
const AUTHOR = 'admin'
const MEMBER = 'user'
const OUTSIDER = 'reviewer'
const TITLE = '紫晶项目预算审批（团队内）'
const KEYWORD = 'ZIJIN-7F3A'
const ENTITY = '紫晶项目'
const EVIDENCE = 'docs/images/visibility-baseline-20261130/regression.json'

const CONTENT = `# 紫晶项目预算审批（团队内）

紫晶项目是研发中心 2027 年的重点项目，内部代号 ${KEYWORD}。

紫晶项目的预算审批由王五负责，最终由赵敏签批。

- 预算上限：380 万元
- 审批链：王五 → 赵敏
- 归档位置：财务中心 / 项目预算
`

/* ---------- HTTP ---------- */

async function api(path, { token, method = 'GET', body, raw = false } = {}) {
  const headers = {}
  if (token) headers.Authorization = `Bearer ${token}`
  if (body && !raw) headers['Content-Type'] = 'application/json'
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: raw ? body : body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let data
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`)
  return data
}

async function login(username) {
  const data = await api('/auth/login', {
    method: 'POST',
    body: { username, password: PASSWORD },
  })
  if (!data?.accessToken) throw new Error(`登录失败 ${username}: ${JSON.stringify(data)}`)
  return data.accessToken
}

/* ---------- 夹具 ---------- */

async function findFixture(adminToken) {
  const page = await api('/document?page=1&pageSize=100', { token: adminToken })
  const list = page?.list ?? page?.items ?? []
  return list.find((d) => d.title === TITLE) ?? null
}

async function setupFixture(adminToken) {
  const existing = await findFixture(adminToken)
  if (existing) {
    console.log(`夹具已存在 docId=${existing.id} status=${existing.status}`)
    return existing.id
  }
  const form = new FormData()
  form.append('file', new Blob([CONTENT], { type: 'text/markdown' }), 'zijin-budget.md')
  const created = await api('/document/upload', { token: adminToken, method: 'POST', body: form, raw: true })
  const docId = String(created.id ?? created.docId)
  await api(`/document/${docId}`, {
    token: adminToken,
    method: 'PATCH',
    body: { title: TITLE, team_id: TEAM_ID, is_public: false },
  })
  await api(`/document/${docId}/publish`, { token: adminToken, method: 'POST', body: {} })
  const detail = await api(`/document/${docId}`, { token: adminToken })
  if (detail.status === 2) {
    await api(`/document/${docId}/approve`, { token: adminToken, method: 'POST', body: {} })
  }
  console.log(`夹具已创建 docId=${docId} team=${TEAM_ID}`)
  return docId
}

/** 等三套索引就绪：检索能命中 + 图谱有文档节点。超时说明夹具没进索引。 */
async function waitIndexed(adminToken, docId) {
  const deadline = Date.now() + 180_000
  let last = ''
  while (Date.now() < deadline) {
    const hit = await api(`/search?q=${encodeURIComponent(KEYWORD)}&page=1&pageSize=10`, {
      token: adminToken,
    })
    const inSearch = (hit.items ?? []).some((i) => String(i.doc_id ?? i.documentId) === docId)
    const overview = await api('/kg/overview?limit=1000', { token: adminToken })
    const inGraph = (overview.nodes ?? []).some(
      (n) => String(n.docId ?? n.id) === docId || n.label === TITLE,
    )
    last = `search=${inSearch} graph=${inGraph}`
    if (inSearch && inGraph) {
      console.log(`索引就绪：${last}`)
      return true
    }
    await new Promise((r) => setTimeout(r, 5000))
  }
  console.log(`索引等待超时（${last}）—— 后续越权断言会被判 INCONCLUSIVE`)
  return false
}

/* ---------- 用例 ---------- */

const results = []
function record(id, name, status, detail) {
  results.push({ id, name, status, detail })
  const tag = { PASS: 'PASS', FAIL: 'FAIL', SKIP: 'SKIP', INCONCLUSIVE: 'INCONCLUSIVE' }[status]
  console.log(`[${tag}] ${id} ${name} — ${detail}`)
}

async function caseSearch(tokens, docId) {
  const q = `/search?q=${encodeURIComponent(KEYWORD)}&page=1&pageSize=10`
  const memberHit = await api(q, { token: tokens[MEMBER] })
  const outsiderHit = await api(q, { token: tokens[OUTSIDER] })
  const ids = (r) => (r.items ?? []).map((i) => String(i.doc_id ?? i.documentId))
  const memberSees = ids(memberHit).includes(docId)
  const outsiderSees = ids(outsiderHit).includes(docId)
  if (!memberSees) {
    return record('C1', '检索：团队外账号不得命中团队文档', 'INCONCLUSIVE',
      `正对照失败——成员也检索不到该文档（命中 ${JSON.stringify(ids(memberHit))}）`)
  }
  record('C1', '检索：团队外账号不得命中团队文档', outsiderSees ? 'FAIL' : 'PASS',
    outsiderSees ? `外人命中 ${JSON.stringify(ids(outsiderHit))}` : '外人 total=0，成员可命中')
}

async function caseKgSearch(tokens, docId) {
  const q = `/kg/search?q=${encodeURIComponent(ENTITY)}&pageSize=50`
  const member = await api(q, { token: tokens[MEMBER] })
  const outsider = await api(q, { token: tokens[OUTSIDER] })
  const names = (r) => (r.entities ?? []).map((e) => e.name)
  const edgeTexts = (r) => (r.edges ?? []).map((e) => `${e.sourceName}—${e.relation}→${e.targetName}`)
  const memberSees = names(member).includes(ENTITY)
  const outsiderEntities = names(outsider)
  const outsiderEdges = edgeTexts(outsider)
  const outsiderDocEdges = (outsider.docEdges ?? []).map((d) => String(d.docId))
  if (!memberSees) {
    return record('C2', '图谱检索：团队外账号不得返回团队实体/关系', 'INCONCLUSIVE',
      `正对照失败——成员也查不到实体「${ENTITY}」（返回 ${JSON.stringify(names(member))}）`)
  }
  const leaked =
    outsiderEntities.includes(ENTITY) || outsiderDocEdges.includes(docId) || outsiderEdges.length > 0
  record('C2', '图谱检索：团队外账号不得返回团队实体/关系', leaked ? 'FAIL' : 'PASS',
    leaked
      ? `外人拿到实体 ${JSON.stringify(outsiderEntities.slice(0, 5))} / docEdges=${JSON.stringify(outsiderDocEdges)} / 关系 ${JSON.stringify(outsiderEdges.slice(0, 3))}`
      : '外人 entities/edges/docEdges 均为空')
}

async function caseOverview(tokens, docId) {
  const member = await api('/kg/overview?limit=1000', { token: tokens[MEMBER] })
  const outsider = await api('/kg/overview?limit=1000', { token: tokens[OUTSIDER] })
  const has = (view) =>
    (view.nodes ?? []).some(
      (n) => String(n.docId ?? n.id) === docId || String(n.label ?? n.title ?? '') === TITLE,
    )
  if (!has(member)) {
    return record('C3', '全景图谱：不得出现团队外文档节点', 'INCONCLUSIVE',
      '正对照失败——成员的全景图里也没有该文档节点')
  }
  const leaked = has(outsider)
  record('C3', '全景图谱：不得出现团队外文档节点', leaked ? 'FAIL' : 'PASS',
    leaked ? '外人的 overview 含该文档节点' : '外人 overview 不含该文档节点')
}

async function caseAi(tokens, docId) {
  const ask = (token) =>
    new Promise((resolve) => {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 120_000)
      const out = { sources: [], text: '' }
      fetch(`${BASE}/ai/sessions/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ content: `紫晶项目（内部代号 ${KEYWORD}）的预算审批由谁负责？` }),
        signal: ctrl.signal,
      })
        .then(async (res) => {
          const reader = res.body.getReader()
          const decoder = new TextDecoder()
          let buf = ''
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            buf += decoder.decode(value, { stream: true })
            const frames = buf.split('\n\n')
            buf = frames.pop() ?? ''
            for (const frame of frames) {
              const line = frame.split('\n').find((l) => l.startsWith('data: '))
              if (!line) continue
              let evt
              try {
                evt = JSON.parse(line.slice(6))
              } catch {
                continue
              }
              if (evt.type === 'data-sources') out.sources = evt.data?.sources ?? []
              if (evt.type === 'text-delta') out.text += evt.data?.delta ?? ''
            }
          }
          clearTimeout(timer)
          resolve(out)
        })
        .catch(() => {
          clearTimeout(timer)
          resolve(out)
        })
    })
  const member = await ask(tokens[MEMBER])
  const outsider = await ask(tokens[OUTSIDER])
  const memberSees = member.sources.some((s) => String(s.ref) === docId || s.title === TITLE)
  const outsiderSees = outsider.sources.some((s) => String(s.ref) === docId || s.title === TITLE)
  if (!memberSees) {
    return record('C5', 'AI 问答：引用与回答不得引用团队外文档', 'INCONCLUSIVE',
      `正对照失败——成员问答未引用该文档（来源 ${member.sources.length} 条：${JSON.stringify(
        member.sources.map((s) => s.title).slice(0, 4),
      )}）`)
  }
  record('C5', 'AI 问答：引用与回答不得引用团队外文档', outsiderSees ? 'FAIL' : 'PASS',
    outsiderSees
      ? `外人引用含 ${TITLE}`
      : `外人来源 ${outsider.sources.length} 条且不含该文档；答案片段「${outsider.text.slice(0, 40)}」`)
}

/* ---------- 入口 ---------- */

const flags = new Set(process.argv.slice(2))

const tokens = {
  [AUTHOR]: await login(AUTHOR),
  [MEMBER]: await login(MEMBER),
  [OUTSIDER]: await login(OUTSIDER),
}
console.log(`登录成功：${Object.keys(tokens).join(' / ')}`)

if (flags.has('--cleanup')) {
  const doc = await findFixture(tokens[AUTHOR])
  if (!doc) {
    console.log('没有夹具可清理')
  } else {
    await api(`/document/${doc.id}`, { token: tokens[AUTHOR], method: 'DELETE' })
    console.log(`已删除夹具 docId=${doc.id}`)
  }
  process.exit(0)
}

const docId = await setupFixture(tokens[AUTHOR])
if (!flags.has('--setup')) {
  await waitIndexed(tokens[AUTHOR], docId)
  await caseSearch(tokens, docId)
  await caseKgSearch(tokens, docId)
  await caseOverview(tokens, docId)
  record('C4', '权限接口失败时菜单不得全量放行', 'SKIP',
    '前端行为，用 scripts/verify-c4-fail-closed.mjs 实测（拦 /auth/permissions 看菜单）')
  await caseAi(tokens, docId)

  const summary = results.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {})
  console.log(`\n结果：${JSON.stringify(summary)}  docId=${docId}`)

  const { mkdirSync, writeFileSync } = await import('node:fs')
  const { dirname } = await import('node:path')
  mkdirSync(dirname(EVIDENCE), { recursive: true })
  writeFileSync(
    EVIDENCE,
    JSON.stringify({ at: new Date().toISOString(), docId, teamId: TEAM_ID, results }, null, 2),
  )
  console.log(`证据已写入 ${EVIDENCE}`)
  const failed = results.some((r) => r.status === 'FAIL')
  process.exit(failed ? 1 : 0)
}
