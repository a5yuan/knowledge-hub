/**
 * 按 docId 重放索引管线（工单 28/30 的工具）。
 *
 * ## 为什么需要它
 *
 * 三套索引只在**发布那一刻**由 MQ 触发，之后没有任何重放入口：
 * - 发布时消费者没起来 → 消息丢失，文档永久不进索引（26 号工单真出过一次）
 * - 换了 embedding 模型 → 存量向量与新查询不在同一空间，必须重跑分块
 * - 对账发现差集后要能修复（30 号工单）
 *
 * `scripts/rebuild-kg.mjs` 只覆盖图谱。本脚本把 rag（分块+向量）与 kg 一起重放。
 *
 * ⚠️ 换 embedding 模型时必须带 `--purge`：消费侧按 `docId:chunkIndex` 幂等 upsert，
 * 不清旧数据的话，分块数一旦变少会留下旧模型空间的孤儿向量（检索时混进不同空间的结果）。
 * `--purge` 只在 `--queues` 含 rag 时生效 —— kg 管线不写 `kh_chunk`，清了不会重建。
 *
 * ## 用法（在 knowledge-hub-backend 目录下）
 *
 *   node scripts/reindex-doc.mjs --doc-id 7532992098002276352
 *   node scripts/reindex-doc.mjs --all --dry-run
 *   node scripts/reindex-doc.mjs --all --queues rag
 *   node scripts/reindex-doc.mjs --all --queues rag --purge   # 换 embedding 模型时
 *
 * ## 前提
 *
 * - 环境变量通过 `node --env-file=.env` 或 shell 提供（POSTGRES_ 系列与 RABBITMQ_URL）
 * - 只重放 `status=1 AND deleted=false` 的文档；其余状态不进索引（与发布语义一致）
 */
import pg from 'pg'
import amqp from 'amqplib'

const { Client: PgClient } = pg

const EXCHANGE = 'document.events'
const ROUTING_KEYS = ['rag', 'kg']

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const value = (name, fallback = '') => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? (argv[i + 1] ?? fallback) : fallback
}

const docIds = []
if (value('doc-id')) docIds.push(value('doc-id'))
const queues = (value('queues') || ROUTING_KEYS.join(',')).split(',').map((s) => s.trim())
const dryRun = flag('dry-run')
const all = flag('all')

if (!all && docIds.length === 0) {
  console.error('用法：node scripts/reindex-doc.mjs --doc-id <id> | --all [--dry-run] [--queues rag,kg]')
  process.exit(2)
}

/**
 * `localhost` 在本机会被优先解析到 `::1`，而容器只监听 IPv4 —— 连接会**静默挂死**
 * （与前端 Vite 代理用 127.0.0.1 的原因同源）。这里统一换回 IPv4，并给连接超时兜底。
 */
const ipv4 = (host) => (host === 'localhost' ? '127.0.0.1' : host)
const pgHost = ipv4(process.env.POSTGRES_HOST || 'localhost')
const esNode = ipv4(process.env.ES_NODE || 'http://localhost:9200').replace(/\/$/, '')

const db = new PgClient({
  host: pgHost,
  port: Number(process.env.POSTGRES_PORT || 5432),
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
  database: process.env.POSTGRES_DB,
  connectionTimeoutMillis: 5000,
})
await db.connect()

const where = all ? `status = 1 AND deleted = false` : `id = ANY($1::bigint[])`
const params = all ? [] : [docIds]
const { rows } = await db.query(
  `SELECT id::text AS id, title, author_id, team_id, status, is_public
     FROM kh_document WHERE ${where} ORDER BY id`,
  params,
)
console.log(`待重放 ${rows.length} 篇：${rows.map((r) => r.id).join(', ') || '（无）'}`)

/**
 * `--purge` 只在 `--queues` 含 rag 时执行。
 *
 * `kh_chunk` 只有 rag 管线写（`VectorIndexService.bulkIndexChunks`）；kg 管线零 ES 写入，
 * 只写 Neo4j。所以 `--queues kg --purge` 是纯删除、没有重建：kNN 语义检索会一直返回空，
 * 直到有人再重放一次 rag。换 embedding 模型时就是这么用的（当时恰好带了 rag）。
 *
 * 判定放在 dry-run 之前打印，这样 dry-run 也能看到「会清 / 会跳过」，而不必真跑。
 */
const purgeRequested = flag('purge')
const willPurge = purgeRequested && queues.includes('rag')
if (purgeRequested && !willPurge) {
  console.log('--purge 已跳过：--queues 不含 rag，清掉 kh_chunk 不会重建')
} else if (willPurge && rows.length > 0) {
  console.log(`${dryRun ? '[dry-run] 将' : '将'}清理 kh_chunk：docIds=${rows.map((r) => r.id).join(',')}`)
}

if (rows.length === 0 || dryRun) {
  await db.end()
  process.exit(0)
}

/** 清掉某些文档的旧分块（换模型 / 对账修复时用）；ES 不可用则中止，不带着旧向量继续 */
async function purgeChunks(ids) {
  const res = await fetch(`${esNode}/kh_chunk/_delete_by_query?refresh=true`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: { terms: { doc_id: ids } } }),
  })
  if (!res.ok) throw new Error(`清理 kh_chunk 失败：${res.status} ${await res.text()}`)
  const json = await res.json()
  console.log(`已清理 kh_chunk：deleted=${json.deleted ?? 0}（docIds=${ids.join(',')}）`)
}

if (willPurge) {
  await purgeChunks(rows.map((r) => r.id))
}

const conn = await amqp.connect(
  (process.env.RABBITMQ_URL || 'amqp://guest:guest@localhost:5672').replace('//localhost:', '//127.0.0.1:'),
  { timeout: 5000 },
)
const ch = await conn.createChannel()
await ch.assertExchange(EXCHANGE, 'direct', { durable: true })

for (const row of rows) {
  const payload = {
    docId: row.id,
    title: row.title,
    publishedAt: new Date().toISOString(),
    authorId: row.author_id,
    teamId: row.team_id,
    status: row.status,
    isPublic: row.is_public,
  }
  for (const key of queues) {
    ch.publish(EXCHANGE, key, Buffer.from(JSON.stringify(payload)), { persistent: true })
    console.log(`→ ${key} docId=${row.id} team=${row.team_id ?? '-'} public=${row.is_public}`)
  }
}

await ch.close()
await conn.close()
await db.end()
console.log('投递完成（消费是异步的，用后端日志确认每个 docId 的管线结果）')
