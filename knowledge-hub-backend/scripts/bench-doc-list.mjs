// 列表接口 A/B 性能实验脚本（只用于实验，不改业务代码）
//
// 用法：
//   node --env-file=.env scripts/bench-doc-list.mjs --base-url=http://127.0.0.1:3701 --out=../docs/engineering/evidence/2026-12-09-doc-list-perf/before.json --label=before
//   加 --n1 会额外做「批量 vs 循环」Mongo 实验，并写 --n1-out 指定文件
//
// 说明：
// - 只用 fetch + performance.now()，不启额外进程
// - 3 次预热丢弃
// - 每种 pageSize 30 次采样
// - 输出 min / median / p95 / max / avg + 响应体大小

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

function arg(name, def = undefined) {
  const p = process.argv.find((a) => a.startsWith(`--${name}=`));
  return p ? p.slice(name.length + 3) : def;
}
const hasFlag = (name) => process.argv.includes(`--${name}`);

const BASE_URL = arg('base-url', 'http://127.0.0.1:3701');
const OUT = arg('out');
const LABEL = arg('label', 'run');
const USERNAME = arg('username', 'admin');
const PASSWORD = arg('password', '123456');
const WARMUP = Number(arg('warmup', '3'));
const N = Number(arg('n', '30'));
const PAGE_SIZES = (arg('pagesizes', '10,50,100')).split(',').map(Number);

function percentile(sorted, p) {
  // 线性插值（与 numpy 默认一致）
  if (sorted.length === 0) return NaN;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function summarize(samples) {
  const ds = samples.map((s) => s.ms).sort((a, b) => a - b);
  const sum = ds.reduce((a, b) => a + b, 0);
  const bytes = samples.map((s) => s.bytes).sort((a, b) => a - b);
  // 若响应带 _meta（after 版本会带 mongoQueryMs / userJoinMs），汇总其中位数
  const metaSummary = {};
  for (const key of ['mongoQueryMs', 'userJoinMs']) {
    const vs = samples
      .map((s) => (s.meta ? s.meta[key] : undefined))
      .filter((v) => typeof v === 'number')
      .sort((a, b) => a - b);
    if (vs.length) metaSummary[`${key}_median`] = round(percentile(vs, 0.5));
  }
  return {
    count: ds.length,
    min: round(ds[0]),
    median: round(percentile(ds, 0.5)),
    p95: round(percentile(ds, 0.95)),
    max: round(ds[ds.length - 1]),
    avg: round(sum / ds.length),
    body_bytes_median: bytes[Math.floor(bytes.length / 2)],
    items_median: samples.map((s) => s.itemCount).filter((v) => v != null)[0] ?? null,
    statuses: [...new Set(samples.map((s) => s.status))],
    ...metaSummary,
  };
}
const round = (x) => Math.round(x * 100) / 100;

async function login() {
  const res = await fetch(`${BASE_URL}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
  });
  if (!res.ok) {
    throw new Error(`login failed ${res.status}: ${await res.text()}`);
  }
  const json = await res.json();
  if (!json.accessToken) throw new Error('login response 无 accessToken');
  return json.accessToken;
}

async function once(token, pageSize) {
  const url = `${BASE_URL}/document?page=1&pageSize=${pageSize}`;
  const t0 = performance.now();
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  const text = await res.text();
  const t1 = performance.now();
  let meta = null;
  let itemCount = null;
  try {
    const json = JSON.parse(text);
    meta = json._meta ?? null;
    if (Array.isArray(json.items)) itemCount = json.items.length;
  } catch {
    /* 非 JSON 响应，忽略 */
  }
  return { ms: t1 - t0, status: res.status, bytes: Buffer.byteLength(text), meta, itemCount };
}

async function runLatency(token) {
  const result = { meta: {}, pageSizes: {} };
  // 预热
  for (let i = 0; i < WARMUP; i++) {
    await once(token, PAGE_SIZES[0]);
  }
  for (const ps of PAGE_SIZES) {
    const samples = [];
    for (let i = 0; i < N; i++) {
      samples.push(await once(token, ps));
    }
    result.pageSizes[ps] = { summary: summarize(samples), samples };
    const s = result.pageSizes[ps].summary;
    console.log(
      `pageSize=${ps}  n=${s.count}  min=${s.min} median=${s.median} p95=${s.p95} max=${s.max} avg=${s.avg}  bytes=${s.body_bytes_median} status=${s.statuses}`,
    );
  }
  return result;
}

async function runN1() {
  const { default: mongoose } = await import('mongoose');
  const pg = (await import('pg')).default;

  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!mongoUri) throw new Error('缺少 MONGO_URI / MONGODB_URI');

  // 从 PG kh_document 取真实 id
  const client = new pg.Client({
    host: process.env.POSTGRES_HOST || 'localhost',
    port: Number(process.env.POSTGRES_PORT || 5432),
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
    database: process.env.POSTGRES_DB,
  });
  await client.connect();
  const { rows } = await client.query(
    'SELECT id FROM kh_document ORDER BY created_at DESC NULLS LAST LIMIT 10',
  );
  await client.end();
  const ids = rows.map((r) => String(r.id));
  if (ids.length < 10) console.warn(`⚠ 只取到 ${ids.length} 条文档 id`);
  console.log(`拿到 ${ids.length} 个文档 id`);

  await mongoose.connect(mongoUri);
  const db = mongoose.connection.db;
  const col = db.collection('document_content');

  const batchRuns = [];
  const loopRuns = [];
  const ROUNDS = 10;
  for (let r = 0; r < ROUNDS; r++) {
    // A. 批量
    const t1 = performance.now();
    const batch = await col.find({ documentId: { $in: ids } }).toArray();
    const batchMs = performance.now() - t1;
    batchRuns.push({ ms: round(batchMs), count: batch.length });

    // B. 循环（N+1）
    const t2 = performance.now();
    const loop = [];
    for (const id of ids) loop.push(await col.findOne({ documentId: id }));
    const loopMs = performance.now() - t2;
    loopRuns.push({ ms: round(loopMs), found: loop.filter(Boolean).length });
  }
  await mongoose.disconnect();

  const bm = batchRuns.map((x) => x.ms).sort((a, b) => a - b);
  const lm = loopRuns.map((x) => x.ms).sort((a, b) => a - b);
  const bMed = percentile(bm, 0.5);
  const lMed = percentile(lm, 0.5);
  const out = {
    ids,
    rounds: ROUNDS,
    batch_median_ms: round(bMed),
    loop_median_ms: round(lMed),
    ratio: round(lMed / bMed),
    batch_runs: batchRuns,
    loop_runs: loopRuns,
    note: 'batch = find({documentId:{$in:ids}}); loop = 逐个 findOne；各 10 轮取中位数',
  };
  console.log(
    `N+1 实验: batch median=${out.batch_median_ms}ms  loop median=${out.loop_median_ms}ms  差 ${out.ratio}x`,
  );
  return out;
}

const token = await login();
console.log(`登录成功，开始压测 ${BASE_URL}`);
const lat = await runLatency(token);

const payload = {
  label: LABEL,
  base_url: BASE_URL,
  generated_at: new Date().toISOString(),
  params: { warmup: WARMUP, n: N, page_sizes: PAGE_SIZES, user: USERNAME },
  ...lat,
};

if (hasFlag('n1')) {
  payload.n1_vs_batch = await runN1();
}

const outPath = OUT ? path.resolve(OUT) : path.resolve(`bench-${LABEL}.json`);
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(payload, null, 2));
console.log(`\n写入 ${outPath}`);
