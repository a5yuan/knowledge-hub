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
 * | missing_in_chunks | status=1 且未删、**Mongo 正文非空且 parse_state=success**，但 kh_chunk 无分块 | 重投 rag 队列 |
 * | missing_in_es_doc | status=1 且未删，但 kh_document 无快照（正文可为空） | **只报告**（快照要正文，脚本不重建） |
 * | missing_in_graph | 同 missing_in_chunks 的正文判据，但 Neo4j 无 Document 节点 | 重投 kg 队列 |
 * | residual | 非发布态或已删，但索引里仍有残留 | 删三套索引 |
 * | stale_fields (layer=chunk) | 分块冗余的 team_id/is_public/status/doc_title 与 PG 不一致 | 字段级更新 |
 * | stale_fields (layer=doc) | kh_document 的 title/team_id/is_public/status/author_id 与 PG 不一致 | 部分更新（不碰正文） |
 * | stale_fields (layer=graph) | Neo4j Document 节点同名字段与 PG 不一致 | SET 字段 |
 * | orphan_chunks | Neo4j 里有 Chunk 没有 HAS_CHUNK 父文档 | 删该 Chunk 及其 MENTIONS 边 |
 * | orphan_entities | Neo4j 里有 Entity 一条 MENTIONS 边都不挂 | 删该实体及其 RELATED_TO 边 |
 *
 * `orphan_chunks` 的由来（工单 34）：45 个 Chunk 里曾有 20 个没有父文档，
 * 它们的 MENTIONS 边仍然算进图谱（388 条），是膨胀与潜在串味的来源。
 * 成因是 `removeDocGraph` 先 `DETACH DELETE d, c` —— 若那次删除时 Chunk 已经和
 * Document 断链（或文档被物理删除前已不在图里），Chunk 就留了下来。
 * 注意它**不属于** `residual`：`residual` 按 PG 里的文档判定，而孤儿 Chunk 的 docId
 * 在 PG 里可能根本不存在，遍历文档时永远碰不到它。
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
import mongoose from 'mongoose';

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

/** kh_document 快照（_id = docId）；不存在返回 null */
async function esDocSource(docId) {
  try {
    const j = await es(`/kh_document/_doc/${encodeURIComponent(docId)}`);
    return j?._source ?? null;
  } catch (err) {
    if (String(err.message).includes('→ 404')) return null;
    throw err;
  }
}

/** Neo4j Document 节点的属性副本（同名四字段 + title）；节点不存在返回空对象 */
async function graphDocProps(session, docId) {
  const r = await session.run(
    `MATCH (d:Document {docId: $docId})
     RETURN d.title AS title, d.team_id AS team_id, d.is_public AS is_public,
            d.status AS status, d.author_id AS author_id`,
    { docId },
  );
  return r.records[0]?.toObject() ?? {};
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

  /**
   * 工单 35：missing_in_chunks / missing_in_graph 的判据必须与管线一致。
   *
   * `pipeline.service.ts:48` / `kg-pipeline.service.ts:49` 只在
   * 「Mongo 正文非空且 parse_state=success」时分块 / 构图。空正文的已发布文档
   * （元数据型 E2E 夹具）永远不会有分块和图谱节点，按旧判据会永久误报，
   * 而 --fix 重投 rag/kg 也只是被管线再次跳过。
   */
  const indexableDocIds = new Set();
  let bodyChecked = false;
  if (process.env.MONGO_URI) {
    await mongoose.connect(process.env.MONGO_URI);
    const bodyRows = await mongoose.connection.db
      .collection('document_content')
      .find({ deleted: { $ne: true } })
      .project({ documentId: 1, content: 1, parse_state: 1 })
      .toArray();
    for (const row of bodyRows) {
      if (row.parse_state === 'success' && typeof row.content === 'string' && row.content.trim()) {
        indexableDocIds.add(String(row.documentId));
      }
    }
    await mongoose.disconnect();
    bodyChecked = true;
  } else {
    console.warn('⚠️  未配置 MONGO_URI，无法识别空正文文档，missing_* 退回旧判据');
  }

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
    const esDoc = await esDocSource(doc.id);
    const inEsDoc = esDoc !== null;
    const inGraph = graphIds.has(doc.id);
    // 工单 35：无正文的文档本来就不该有分块/图谱节点，不算 missing（与管线判据一致）
    const hasBody = !bodyChecked || indexableDocIds.has(doc.id);

    if (published) {
      if (hasBody && chunks === 0) {
        findings.push({ type: 'missing_in_chunks', docId: doc.id, title: doc.title });
      }
      // 快照只需要元数据 + 正文（正文可为空），空正文文档仍应有 kh_document 快照
      if (!inEsDoc) findings.push({ type: 'missing_in_es_doc', docId: doc.id, title: doc.title });
      if (hasBody && !inGraph) {
        findings.push({ type: 'missing_in_graph', docId: doc.id, title: doc.title });
      }
      // 三层各查各的：chunk 冗余四字段 + doc_title，kh_document 与 Neo4j Document 各有一份属性副本
      if (chunks > 0) {
        const src = await firstChunk(doc.id);
        const stale = [];
        if (!same(src?.team_id, doc.team_id)) stale.push('team_id');
        if (!same(src?.is_public, doc.is_public)) stale.push('is_public');
        if (!same(src?.status, doc.status)) stale.push('status');
        if (!same(src?.doc_title, doc.title)) stale.push('doc_title');
        if (stale.length) {
          findings.push({ type: 'stale_fields', layer: 'chunk', docId: doc.id, title: doc.title, fields: stale });
        }
      }
      if (esDoc) {
        const stale = [];
        if (!same(esDoc.title, doc.title)) stale.push('title');
        if (!same(esDoc.team_id, doc.team_id)) stale.push('team_id');
        if (!same(esDoc.is_public, doc.is_public)) stale.push('is_public');
        if (!same(esDoc.status, doc.status)) stale.push('status');
        if (!same(esDoc.author_id, doc.author_id)) stale.push('author_id');
        if (stale.length) {
          findings.push({ type: 'stale_fields', layer: 'doc', docId: doc.id, title: doc.title, fields: stale });
        }
      }
      if (inGraph) {
        const props = await graphDocProps(session, doc.id);
        const stale = [];
        if (!same(props.title, doc.title)) stale.push('title');
        if (!same(props.team_id, doc.team_id)) stale.push('team_id');
        if (!same(props.is_public, doc.is_public)) stale.push('is_public');
        if (!same(props.status, doc.status)) stale.push('status');
        if (!same(props.author_id, doc.author_id)) stale.push('author_id');
        if (stale.length) {
          findings.push({ type: 'stale_fields', layer: 'graph', docId: doc.id, title: doc.title, fields: stale });
        }
      }
    } else if (chunks > 0 || inEsDoc || inGraph) {
      findings.push({ type: 'residual', docId: doc.id, title: doc.title, status: doc.status, deleted: doc.deleted });
    }
  }
  /**
   * 孤儿 Chunk（工单 34）：有 Chunk 没有 HAS_CHUNK 父文档。
   *
   * 不能并进上面的文档循环 —— 那些 Chunk 的 docId 在 PG 里可能根本不存在
   * （实测那 20 个孤儿全部指向一个已消失的 docId），遍历文档永远碰不到它们。
   * 所以这里独立扫一次全图。
   */
  const orphanRows = (
    await session.run(
      `MATCH (c:Chunk)
       WHERE NOT EXISTS { (:Document)-[:HAS_CHUNK]->(c) }
       OPTIONAL MATCH (c)-[m:MENTIONS]->()
       RETURN toString(c.docId) AS docId, count(DISTINCT c) AS chunks, count(m) AS mentions`,
    )
  ).records.map((r) => ({
    docId: r.get('docId'),
    chunks: Number(r.get('chunks')),
    mentions: Number(r.get('mentions')),
  }));
  for (const o of orphanRows) {
    findings.push({
      type: 'orphan_chunks',
      docId: o.docId,
      title: `（PG 中无此文档）${o.chunks} 个孤儿 Chunk / ${o.mentions} 条 MENTIONS 边`,
      chunks: o.chunks,
      mentions: o.mentions,
    });
  }

  /**
   * 孤儿实体：一个 MENTIONS 边都不挂的 Entity 节点。
   *
   * `buildGraph` 只在写 MENTIONS 的同时 MERGE 实体，`removeDocGraph` 也会清掉
   * 「不再被任何 Chunk 提及」的实体 —— 所以**没有 MENTIONS 边的实体本不该存在**。
   * 出现就说明走过绕过这两条路径的清理（历史 E2E 直删 PG/Neo4j），实测 36 个。
   *
   * 危害不是「占内存」：`/kg/overview` 与 `/kg/nodes` 会把这些节点列出来，
   * 描述、提及数全是空，用户看到一堆没有出处的孤立点。
   */
  const orphanEntityRows = (
    await session.run(
      `MATCH (e:Entity)
       WHERE NOT EXISTS { ()-[:MENTIONS]->(e) }
       OPTIONAL MATCH (e)-[r:RELATED_TO]-()
       RETURN count(DISTINCT e) AS entities, count(r) AS rels`,
    )
  ).records[0];
  const orphanEntityCount = Number(orphanEntityRows?.get('entities') ?? 0);
  const orphanEntityRels = Number(orphanEntityRows?.get('rels') ?? 0);
  if (orphanEntityCount > 0) {
    findings.push({
      type: 'orphan_entities',
      docId: '-',
      title: `${orphanEntityCount} 个实体无任何 MENTIONS 边（其中 ${orphanEntityRels} 条 RELATED_TO 边挂在它们身上）`,
      entities: orphanEntityCount,
      rels: orphanEntityRels,
    });
  }

  await session.close();
  await driver.close();

  const summary = findings.reduce((acc, f) => ({ ...acc, [f.type]: (acc[f.type] ?? 0) + 1 }), {});
  /**
   * 结尾文案必须说清覆盖范围：此前的「对账完成：文档 N 篇，差集 0 条」
   * 在 doc 层与 graph 层根本没查的情况下也会打印，M=0 被读成「三套索引全一致」。
   */
  const staleByLayer = ['chunk', 'doc', 'graph'].map((layer) => {
    const n = findings.filter((f) => f.type === 'stale_fields' && f.layer === layer).length;
    return `${layer}=${n}`;
  });
  const orphanTotal = findings
    .filter((f) => f.type === 'orphan_chunks')
    .reduce((n, f) => n + (f.chunks ?? 0), 0);
  const emptyBodyPublished = bodyChecked
    ? docs.filter(
        (d) => Number(d.status) === 1 && d.deleted !== true && !indexableDocIds.has(d.id),
      ).length
    : 0;
  console.log(
    `对账完成：文档 ${docs.length} 篇，差集 ${findings.length} 条` +
      `（stale 分层 ${staleByLayer.join(' ')}；孤儿 Chunk ${orphanTotal} 个；` +
      `孤儿实体 ${orphanEntityCount} 个` +
      `${bodyChecked ? `；空正文已发布 ${emptyBodyPublished} 篇（不计 missing_*）` : ''}）`,
  );
  for (const [type, n] of Object.entries(summary)) console.log(`  ${type}: ${n}`);
  for (const f of findings) {
    const layer = f.layer ? ` layer=${f.layer}` : '';
    const extra = f.fields ? ` fields=${f.fields.join(',')}` : '';
    console.log(`  - [${f.type}]${layer} ${f.docId} ${f.title}${extra}`);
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
    if (f.layer === 'chunk') {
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
      console.log(`修复 stale_fields layer=chunk docId=${f.docId} fields=${f.fields.join(',')}`);
      continue;
    }
    if (f.layer === 'doc') {
      /**
       * doc 层用部分更新：只改有差异的字段，**不重投整篇快照**。
       * 快照需要正文，脚本拿不到（正文在 Mongo）；重投一个没有 content 的文档，
       * 检索里会出现一个点进去是空的命中项。与 missing_in_es_doc「只报告」同一理由。
       */
      const docFields = {};
      if (f.fields.includes('title')) docFields.title = doc.title;
      if (f.fields.includes('team_id')) docFields.team_id = doc.team_id;
      if (f.fields.includes('is_public')) docFields.is_public = doc.is_public;
      if (f.fields.includes('status')) docFields.status = doc.status;
      if (f.fields.includes('author_id')) docFields.author_id = doc.author_id;
      await es(`/kh_document/_update/${encodeURIComponent(f.docId)}?refresh=true`, {
        method: 'POST',
        body: JSON.stringify({ doc: docFields }),
      });
      console.log(`修复 stale_fields layer=doc docId=${f.docId} fields=${f.fields.join(',')}`);
      continue;
    }
    if (f.layer === 'graph') {
      const props = {};
      if (f.fields.includes('title')) props.title = doc.title;
      if (f.fields.includes('team_id')) props.team_id = doc.team_id;
      if (f.fields.includes('is_public')) props.is_public = doc.is_public;
      if (f.fields.includes('status')) props.status = doc.status;
      if (f.fields.includes('author_id')) props.author_id = doc.author_id;
      const d = neo4j.driver(
        process.env.NEO4J_URI || 'bolt://127.0.0.1:7687',
        neo4j.auth.basic(process.env.NEO4J_USER || 'neo4j', process.env.NEO4J_PASSWORD || ''),
      );
      const s = d.session();
      await s.run('MATCH (d:Document {docId: $docId}) SET d += $props', { docId: f.docId, props });
      await s.close();
      await d.close();
      console.log(`修复 stale_fields layer=graph docId=${f.docId} fields=${f.fields.join(',')}`);
      continue;
    }
    // 没有 layer 的旧条目（或未来新增层）明确报告，不假装修过
    console.log(`⚠️  stale_fields layer=${f.layer ?? '未知'} docId=${f.docId} 仅报告不修复`);
  }

  /**
   * 孤儿 Chunk 修复：删掉 Chunk 节点及其出边（MENTIONS）。
   *
   * 用 DETACH DELETE 而不是只删边 —— 这个 Chunk 已经没有父文档，
   * 留着它就是永久垃圾（检索走 HAS_CHUNK，永远碰不到它）。
   * 实体节点不在这里删：其他文档可能还提及同一个实体，
   * 清孤儿实体是 `removeDocGraph` 的职责，且这里删可能误伤。
   */
  for (const f of findings.filter((x) => x.type === 'orphan_chunks')) {
    const d = neo4j.driver(
      process.env.NEO4J_URI || 'bolt://127.0.0.1:7687',
      neo4j.auth.basic(process.env.NEO4J_USER || 'neo4j', process.env.NEO4J_PASSWORD || ''),
    );
    const s = d.session();
    const r = await s.run(
      `MATCH (c:Chunk)
       WHERE toString(c.docId) = $docId AND NOT EXISTS { (:Document)-[:HAS_CHUNK]->(c) }
       DETACH DELETE c
       RETURN count(*) AS deleted`,
      { docId: f.docId },
    );
    const deleted = Number(r.records[0]?.get('deleted') ?? 0);
    await s.close();
    await d.close();
    console.log(`修复 orphan_chunks docId=${f.docId} → 已删除 ${deleted} 个孤儿 Chunk`);
  }

  /**
   * 孤儿实体修复：删掉「一个 MENTIONS 边都不挂」的 Entity 节点。
   *
   * 判据在删除语句里重新判一次（不是照着刚才的计数删），
   * 这样即使扫描到修复之间有人发布了文档，也不会误删刚挂上边的实体。
   * DETACH DELETE 会连带删掉它们身上的 RELATED_TO —— 那些边同样没有出处
   * （ADR 0001 要求边记 provenance，这些边本来对非超管就不可见）。
   */
  for (const f of findings.filter((x) => x.type === 'orphan_entities')) {
    const d = neo4j.driver(
      process.env.NEO4J_URI || 'bolt://127.0.0.1:7687',
      neo4j.auth.basic(process.env.NEO4J_USER || 'neo4j', process.env.NEO4J_PASSWORD || ''),
    );
    const s = d.session();
    const r = await s.run(
      `MATCH (e:Entity)
       WHERE NOT EXISTS { ()-[:MENTIONS]->(e) }
       DETACH DELETE e
       RETURN count(*) AS deleted`,
    );
    const deleted = Number(r.records[0]?.get('deleted') ?? 0);
    await s.close();
    await d.close();
    console.log(`修复 orphan_entities → 已删除 ${deleted} 个无提及边的实体`);
  }

  for (const f of findings.filter((x) => x.type === 'missing_in_es_doc')) {
    console.log(`⚠️  missing_in_es_doc docId=${f.docId} 需要正文快照，脚本不重建 —— 请在后台重新发布该文档`);
  }
}

await main();
