/**
 * 26 号工单 §A：按 docId 重建知识图谱（重放 KG 队列消息）。
 *
 * ## 为什么需要它
 *
 * KG 管线只在**文档发布时**由 MQ 触发（`src/kg/kg-pipeline.service.ts` 消费 `kg.queue`）。
 * 发布那一刻消费者若未就绪，消息丢失且**没有任何补偿机制** —— 该文档在图谱里永久缺失，
 * 而 Agent 侧的图谱检索对它是静默空转。
 *
 * 2026-11-01 实测：2026-10-20 同批发布 4 篇，间隔 3~4 秒，前三篇进了图谱，
 * 最后发布的《项目立项与审批流程》没进。手工重放一条消息后管线一次跑通，
 * 抽出 6 实体 / 2 关系。本脚本把那一次手工操作固化成工具。
 *
 * ## 用法（在 knowledge-hub-backend 目录下）
 *
 *   node scripts/rebuild-kg.mjs --all-missing --dry-run     # 只列差集，不发消息
 *   node scripts/rebuild-kg.mjs --all-missing               # 重放所有缺失文档
 *   node scripts/rebuild-kg.mjs --doc-id 7518263496174211072
 *
 * 判定基准：`kh_document` 中 `status=1 AND deleted=false` 为「应进图谱」，
 * Neo4j 里的 `:Document` 节点为「实际已进」。两者差集即待重建集合。
 *
 * ⚠️ `rebuildGraph` 是「先删后写」幂等：对已存在文档重放会先清空其旧数据。
 * 补缺失文档无风险；若对已有文档重放，确认其旧图谱数据可以丢弃。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import neo4j from 'neo4j-driver';
import amqp from 'amqplib';

const { Client: PgClient } = pg;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const EXCHANGE = 'document.events';
const ROUTING_KEY = 'kg';
/**
 * 落库轮询窗口。逐块串行抽取，单块约 8~10s（qwen-plus，一块 500 字），
 * 长文档（400+ 实体级）需要 2 分钟以上，窗口按最长文档取。
 */
const VERIFY_TIMEOUT_MS = 180_000;

/** 极简 .env 解析（与 backfill-chunk-visibility.mjs 保持一致，项目未引 dotenv） */
function loadEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || m[1].startsWith('#')) continue;
    out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

function parseArgs(argv) {
  const args = { allMissing: false, dryRun: false, docId: null, pruneOrphans: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--all-missing') args.allMissing = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--doc-id') args.docId = argv[++i];
    else if (a === '--prune-orphans') args.pruneOrphans = true;
  }
  return args;
}

/** PG 中应进图谱的文档（雪花 ID 必须转字符串，否则精度丢失） */
async function loadExpectedDocs(pgClient) {
  const { rows } = await pgClient.query(
    `SELECT id::text AS id, title, is_public, author_id::text AS author_id, team_id::text AS team_id
       FROM kh_document
      WHERE status = 1 AND deleted = false
      ORDER BY id`,
  );
  return rows;
}

/** Neo4j 中已建图的 docId 集合 */
async function loadGraphDocIds(driver) {
  const { records } = await driver.executeQuery('MATCH (d:Document) RETURN d.docId AS docId');
  return new Set(records.map((r) => String(r.get('docId'))));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.allMissing && !args.docId && !args.pruneOrphans) {
    console.error(
      '用法：node scripts/rebuild-kg.mjs --all-missing [--dry-run] | --doc-id <id> | --prune-orphans [--dry-run]',
    );
    process.exit(1);
  }

  const env = { ...loadEnv(path.join(ROOT, '.env')), ...process.env };
  const pgClient = new PgClient({
    host: env.POSTGRES_HOST || 'localhost',
    port: Number(env.POSTGRES_PORT || 5432),
    user: env.POSTGRES_USER,
    password: env.POSTGRES_PASSWORD,
    database: env.POSTGRES_DB,
  });
  const driver = neo4j.driver(
    env.NEO4J_URI || 'bolt://localhost:7687',
    neo4j.auth.basic(env.NEO4J_USER || 'neo4j', env.NEO4J_PASSWORD || ''),
  );

  let conn;
  try {
    await pgClient.connect();
    const expected = await loadExpectedDocs(pgClient);
    const inGraph = await loadGraphDocIds(driver);

    console.log(`[基准] 已发布文档 ${expected.length} 篇，图谱 document 节点 ${inGraph.size} 个`);

    // 差集：应进但没进
    const missing = expected.filter((d) => !inGraph.has(d.id));
    // 孤儿：图谱里有但 PG 已不存在（不自动删，仅报告 —— 工单 26 §C 需人工确认）
    const expectedIds = new Set(expected.map((d) => d.id));
    const orphans = [...inGraph].filter((id) => !expectedIds.has(id));

    console.log(`[缺失] ${missing.length} 篇`);
    for (const d of missing) console.log(`   - ${d.id}  ${d.title}`);
    if (orphans.length) {
      console.log(`[孤儿] ${orphans.length} 个（图谱有、PG 无；本脚本不删，需人工确认）`);
      for (const id of orphans) console.log(`   - ${id}`);
    }

    /**
     * §C 孤儿清理：图谱里有 `:Document`，但 `kh_document` 中已不存在（文档被删过）。
     *
     * 这类残留会让同名文档的 `related` 边被放大、`searchGraph` 命中幽灵实体。
     * **只在显式传 `--prune-orphans` 时执行**，默认只报告不动手；`--dry-run` 连删都不删。
     * 删除前请自行确认：PG 与 ES 里都不再有这篇文档（`--all-missing --dry-run` 已给出 PG 侧结论）。
     */
    if (args.pruneOrphans) {
      if (orphans.length === 0) {
        console.log('[完成] 无孤儿，无需清理');
        return;
      }
      if (args.dryRun) {
        console.log(
          `\n[dry-run] 将删除 ${orphans.length} 个孤儿文档（连带 Chunk/关系），并清理无引用实体`,
        );
        return;
      }
      for (const id of orphans) {
        await driver.executeQuery('MATCH (d:Document {docId: $docId}) DETACH DELETE d', {
          docId: id,
        });
        console.log(`[已删除] Document ${id}`);
      }
      const { records } = await driver.executeQuery(
        'MATCH (e:Entity) WHERE NOT EXISTS { ()-[:MENTIONS]->(e) } RETURN count(e) AS c',
      );
      const dangling = Number(records[0]?.get('c') ?? 0);
      await driver.executeQuery(
        'MATCH (e:Entity) WHERE NOT EXISTS { ()-[:MENTIONS]->(e) } DETACH DELETE e',
      );
      console.log(`[已清理] 无引用实体 ${dangling} 个`);
      return;
    }

    let targets;
    if (args.docId) {
      const hit = expected.find((d) => d.id === args.docId);
      if (!hit) {
        console.error(`✗ docId ${args.docId} 不在「已发布且未删除」集合内，拒绝重放`);
        process.exitCode = 1;
        return;
      }
      targets = [hit];
    } else {
      targets = missing;
    }

    if (targets.length === 0) {
      console.log('[完成] 无需重建，图谱与已发布文档一致');
      return;
    }

    if (args.dryRun) {
      console.log(`\n[dry-run] 将重放 ${targets.length} 条消息，未实际发送`);
      return;
    }

    conn = await amqp.connect(env.RABBITMQ_URL || 'amqp://guest:guest@localhost:5672');
    const ch = await conn.createConfirmChannel();

    for (const d of targets) {
      const payload = {
        docId: d.id,
        title: d.title,
        publishedAt: new Date().toISOString(),
        authorId: d.author_id,
        teamId: d.team_id,
        status: 1,
        isPublic: d.is_public === true,
      };
      ch.publish(EXCHANGE, ROUTING_KEY, Buffer.from(JSON.stringify(payload)), { persistent: true });
      console.log(`[已发送] ${d.id}  ${d.title}`);
    }
    await ch.waitForConfirms();
    await ch.close();

    /**
     * 轮询 Neo4j 确认落库。
     *
     * ⚠️ 只对「发送前不存在」的文档有效。重放**已存在**文档时记录本来就在，
     * 「查它是否存在」会立刻为真、误报完成 —— 2026-11-01 实测踩过一次
     * （20 块文档 5 秒就报完成）。这类文档只能靠后端日志确认。
     */
    const verifiable = targets.filter((d) => !inGraph.has(d.id)).map((d) => d.id);
    const unverifiable = targets.filter((d) => inGraph.has(d.id)).map((d) => d.id);

    if (verifiable.length > 0) {
      const deadline = Date.now() + VERIFY_TIMEOUT_MS;
      let pending = verifiable;
      while (pending.length > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2000));
        const now = await loadGraphDocIds(driver);
        pending = pending.filter((id) => !now.has(id));
      }
      if (pending.length === 0) {
        console.log(`\n[完成] ${verifiable.length} 篇新增文档已落库`);
      } else {
        console.warn(
          `\n[超时] ${pending.length} 篇在 ${VERIFY_TIMEOUT_MS / 1000}s 内未落库：${pending.join(', ')}`,
        );
        console.warn('查后端日志确认是「不可构建图谱」还是抽取异常：grep KgPipelineService');
        process.exitCode = 1;
      }
    }

    if (unverifiable.length > 0) {
      console.log(
        `\n[无法自动验证] ${unverifiable.length} 篇重放前已存在于图谱，` +
          `记录本来就存在，无法用「是否出现」判断完成：${unverifiable.join(', ')}`,
      );
      console.log('请查后端日志确认：grep "KG 实体关系抽取完成 docId="');
    }
  } finally {
    await pgClient.end().catch(() => {});
    await driver.close().catch(() => {});
    await conn?.close().catch(() => {});
  }
}

main().catch((e) => {
  console.error('重建失败：', e);
  process.exit(1);
});
