/**
 * 索引对账（工单 30）：真相源（PG `kh_document`）与三套索引的差集，可修复。
 *
 * ## 为什么需要它
 *
 * 索引只在发布那一刻由 MQ 触发，之后没有常态校验：
 * - 发布时消费者没起来 → 消息丢失，文档永久不进索引（26 号工单真出过一次）
 * - 归档时清理失败 → 文档「已归档」但仍被召回（30 号工单刚让它不再静默）
 * - 属性变更漏发 → 索引里的团队/标题停留在旧值
 *
 * `rebuild-kg.mjs`（只修图谱）与 `backfill-chunk-visibility.mjs`（只回填可见性）
 * 都是「一次性脚本」，本脚本把它们统一成一个可重复执行的入口。
 *
 * ## 五类差集
 *
 * | 类 | 判据 | --fix 动作 |
 * |---|---|---|
 * | missing_in_chunks | status=1 且未删，但 kh_chunk 无分块 | 重投 rag 队列 |
 * | missing_in_es_doc | 同上，但 kh_document 无快照 | **只报告**（快照要正文，脚本不重建） |
 * | missing_in_graph | 同上，但 Neo4j 无 Document 节点 | 重投 kg 队列 |
 * | residual | 非发布态或已删，但索引里仍有残留 | 删三套索引 |
 * | stale_fields | 已发布且索引存在，但 team_id/is_public/status/标题与 PG 不一致 | 字段级更新 |
 *
 * ## 用法（knowledge-hub-backend 目录下）
 *
 *   node --env-file=.env scripts/reconcile-index.mjs                 # dry-run，只报告
 *   node --env-file=.env scripts/reconcile-index.mjs --fix           # 修复
 *   node --env-file=.env scripts/reconcile-index.mjs --json out.json # 另存 JSON
 *
 * ⚠️ `--fix` 的 missing_* 会重跑管线（embedding / LLM 抽取），有真实成本。
 */
import { writeFileSync } from 'node:fs';
import pg from 'pg';
import neo4j from 'neo4j-driver';
import amqp from 'amqplib';

const { Client: PgClient } = pg;
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const value = (n, d = '') => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? (argv[i + 1] ?? d) : d;
};

/** localhost 在本机会先解析 ::1，而容器只监听 IPv4 —— 连不上会静默挂住 */
const ipv4 = (h) => (h === 'localhost' ? '127.0.0.1' : h);
const ES = ipv4(process.env.ES_NODE || 'http://localhost:9200').replace(/\/$/, '');
const EXCHANGE = 'document.events';

async function es(path, init = {}) {
  const res = await fetch(`${ES}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`ES ${path} → ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.status === 204 ? null : res.json();
}

const countIn = (index, docId) =>
  es(`/${index}/_count`, { method: 'POST', body: JSON.stringify({ query: { term: { doc_id: docId } } }) }).then(
    (j) => Number(j.count ?? 0),
  );

async function firstChunk(docId) {
  const j = await es(`/kh_chunk/_search`, {
    method: 'POST',
    body: JSON.stringify({
      query: { term: { doc_id: docId } },
      size: 1,
      _source: ['team_id', 'is_public', 'status', 'doc_title'],
    }),
  });
  return j.hits?.hits?.[0]?._source ?? null;
}

const same = (a, b) => (a ?? null) === (b ?? null) || String(a ?? '') === String(b ?? '');

async function main() {
  const db = new PgClient({
    host: ipv4(process.env.POSTGRES_HOST || 'localhost'),
    port: Number(process.env.POSTGRES_PORT || 5432),
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
    database: process.env.POSTGRES_DB,
    connectionTimeoutMillis: 5000,
  });
  await db.connect();
  const { rows: docs } = await db.query(
    `SELECT id::text AS id, title, status, is_public, author_id::text AS author_id,
            team_id::text AS team_id, deleted
       FROM kh_document ORDER BY id`,
  );
  await db.end();

  const driver = neo4j.driver(
    process.env.NEO4J_URI || 'bolt://127.0.0.1:7687',
    neo4j.auth.basic(process.env.NEO4J_USER || 'neo4j', process.env.NEO4J_PASSWORD || ''),
  );
  const session = driver.session();
  const graphIds = new Set(
    (await session.run('MATCH (d:Document) RETURN toString(d.docId) AS id')).records.map((r) =>
      r.get('id'),
    ),
  );

  const findings = [];
  for (const doc of docs) {
    const published = Number(doc.status) === 1 && doc.deleted !== true;
    const chunks = await countIn('kh_chunk', doc.id);
    const inEsDoc = (await countIn('kh_document', doc.id)) > 0;
    const inGraph = graphIds.has(doc.id);

    if (published) {
      if (chunks === 0) findings.push({ type: 'missing_in_chunks', docId: doc.id, title: doc.title });
      if (!inEsDoc) findings.push({ type: 'missing_in_es_doc', docId: doc.id, title: doc.title });
      if (!inGraph) findings.push({ type: 'missing_in_graph', docId: doc.id, title: doc.title });
      if (chunks > 0) {
        const src = await firstChunk(doc.id);
        const stale = [];
        if (!same(src?.team_id, doc.team_id)) stale.push('team_id');
        if (!same(src?.is_public, doc.is_public)) stale.push('is_public');
        if (!same(src?.status, doc.status)) stale.push('status');
        if (!same(src?.doc_title, doc.title)) stale.push('doc_title');
        if (stale.length) {
          findings.push({ type: 'stale_fields', docId: doc.id, title: doc.title, fields: stale });
        }
      }
    } else if (chunks > 0 || inEsDoc || inGraph) {
      findings.push({ type: 'residual', docId: doc.id, title: doc.title, status: doc.status, deleted: doc.deleted });
    }
  }
  await session.close();
  await driver.close();

  const summary = findings.reduce((acc, f) => ({ ...acc, [f.type]: (acc[f.type] ?? 0) + 1 }), {});
  console.log(`对账完成：文档 ${docs.length} 篇，差集 ${findings.length} 条`);
  for (const [type, n] of Object.entries(summary)) console.log(`  ${type}: ${n}`);
  for (const f of findings) {
    const extra = f.fields ? ` fields=${f.fields.join(',')}` : '';
    console.log(`  - [${f.type}] ${f.docId} ${f.title}${extra}`);
  }

  const jsonPath = value('json');
  if (jsonPath) {
    writeFileSync(jsonPath, JSON.stringify({ at: new Date().toISOString(), docs: docs.length, findings }, null, 2));
    console.log(`JSON 已写入 ${jsonPath}`);
  }

  if (!flag('fix') || findings.length === 0) {
    if (!flag('fix')) console.log('（dry-run：加 --fix 才执行修复）');
    return;
  }

  // ---- 修复 ----
  const needPublish = findings.filter(
    (f) => f.type === 'missing_in_chunks' || f.type === 'missing_in_graph',
  );
  if (needPublish.length > 0) {
    const conn = await amqp.connect(
      (process.env.RABBITMQ_URL || 'amqp://guest:guest@localhost:5672').replace('//localhost:', '//127.0.0.1:'),
      { timeout: 5000 },
    );
    const ch = await conn.createChannel();
    await ch.assertExchange(EXCHANGE, 'direct', { durable: true });
    for (const f of needPublish) {
      const doc = docs.find((d) => d.id === f.docId);
      const payload = {
        docId: doc.id,
        title: doc.title,
        publishedAt: new Date().toISOString(),
        authorId: doc.author_id,
        teamId: doc.team_id,
        status: doc.status,
        isPublic: doc.is_public,
      };
      const key = f.type === 'missing_in_chunks' ? 'rag' : 'kg';
      ch.publish(EXCHANGE, key, Buffer.from(JSON.stringify(payload)), { persistent: true });
      console.log(`修复 ${f.type} docId=${doc.id} → 重投 ${key}`);
    }
    await ch.close();
    await conn.close();
  }

  for (const f of findings.filter((x) => x.type === 'residual')) {
    await es(`/kh_chunk/_delete_by_query?refresh=true`, { method: 'POST', body: JSON.stringify({ query: { term: { doc_id: f.docId } } }) });
    await es(`/kh_document/_delete_by_query?refresh=true`, { method: 'POST', body: JSON.stringify({ query: { term: { doc_id: f.docId } } }) });
    const d = neo4j.driver(
      process.env.NEO4J_URI || 'bolt://127.0.0.1:7687',
      neo4j.auth.basic(process.env.NEO4J_USER || 'neo4j', process.env.NEO4J_PASSWORD || ''),
    );
    const s = d.session();
    await s.run('MATCH (d:Document {docId: $docId}) OPTIONAL MATCH (d)-[:HAS_CHUNK]->(c) DETACH DELETE d, c', { docId: f.docId });
    await s.close();
    await d.close();
    console.log(`修复 residual docId=${f.docId} → 已从三套索引删除`);
  }

  for (const f of findings.filter((x) => x.type === 'stale_fields')) {
    const doc = docs.find((d) => d.id === f.docId);
    const chunkFields = {};
    if (f.fields.includes('team_id')) chunkFields.team_id = doc.team_id;
    if (f.fields.includes('is_public')) chunkFields.is_public = doc.is_public;
    if (f.fields.includes('status')) chunkFields.status = doc.status;
    if (f.fields.includes('doc_title')) chunkFields.doc_title = doc.title;
    if (Object.keys(chunkFields).length) {
      await es('/kh_chunk/_update_by_query?refresh=true&conflicts=proceed', {
        method: 'POST',
        body: JSON.stringify({
          query: { term: { doc_id: f.docId } },
          script: { lang: 'painless', source: 'ctx._source.putAll(params.f)', params: { f: chunkFields } },
        }),
      });
    }
    console.log(`修复 stale_fields docId=${f.docId} fields=${f.fields.join(',')}`);
  }

  for (const f of findings.filter((x) => x.type === 'missing_in_es_doc')) {
    console.log(`⚠️  missing_in_es_doc docId=${f.docId} 需要正文快照，脚本不重建 —— 请在后台重新发布该文档`);
  }
}

await main();
