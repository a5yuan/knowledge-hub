// 汇总多轮压测样本：读取 before.json / after.json + raw/*.json，按 pageSize 合并统计。
// 只读数据、只写 evidence 目录，不涉及业务代码。
import fs from 'node:fs';
import path from 'node:path';

const DIR = path.resolve(
  process.argv[2] || '../docs/engineering/evidence/2026-12-09-doc-list-perf',
);

function load(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function percentile(sorted, p) {
  if (!sorted.length) return NaN;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}
const round = (x) => Math.round(x * 100) / 100;

function collect(prefix) {
  const files = [];
  const primary = path.join(DIR, `${prefix}.json`);
  if (fs.existsSync(primary)) files.push(primary);
  const rawDir = path.join(DIR, 'raw');
  if (fs.existsSync(rawDir)) {
    for (const f of fs.readdirSync(rawDir)) {
      if (f.startsWith(prefix) && f.endsWith('.json')) files.push(path.join(rawDir, f));
    }
  }
  const perPage = {};
  const perRound = {};
  for (const f of files) {
    const d = load(f);
    for (const [ps, v] of Object.entries(d.pageSizes)) {
      (perPage[ps] ||= []);
      perPage[ps].push(...v.samples.map((s) => s.ms));
      (perRound[f] ||= {})[ps] = v.summary.median;
    }
  }
  return { files, perPage, perRound };
}

function stat(ms) {
  const ds = [...ms].sort((a, b) => a - b);
  const sum = ds.reduce((a, b) => a + b, 0);
  return {
    n: ds.length,
    min: round(ds[0]),
    median: round(percentile(ds, 0.5)),
    p95: round(percentile(ds, 0.95)),
    max: round(ds[ds.length - 1]),
    avg: round(sum / ds.length),
  };
}

const before = collect('before');
const after = collect('after');
const out = { before_files: before.files, after_files: after.files, pageSizes: {} };

for (const ps of ['10', '50', '100']) {
  const b = stat(before.perPage[ps]);
  const a = stat(after.perPage[ps]);
  out.pageSizes[ps] = {
    before: b,
    after: a,
    delta_median: round(a.median - b.median),
    delta_p95: round(a.p95 - b.p95),
    pct_median: round(((a.median - b.median) / b.median) * 100),
    pct_p95: round(((a.p95 - b.p95) / b.p95) * 100),
    before_round_medians: before.perRound,
    after_round_medians: after.perRound,
  };
  console.log(
    `pageSize=${ps}: before median=${b.median} p95=${b.p95} (n=${b.n}) | after median=${a.median} p95=${a.p95} (n=${a.n}) | Δmedian=${out.pageSizes[ps].delta_median}ms (${out.pageSizes[ps].pct_median}%) Δp95=${out.pageSizes[ps].delta_p95}ms (${out.pageSizes[ps].pct_p95}%)`,
  );
}

// N+1 汇总（各轮 after 文件里的 n1_vs_batch）
const n1 = [];
for (const f of after.files) {
  const d = load(f);
  if (d.n1_vs_batch) n1.push(d.n1_vs_batch);
}
if (n1.length) {
  const bm = n1.map((x) => x.batch_median_ms).sort((a, b) => a - b);
  const lm = n1.map((x) => x.loop_median_ms).sort((a, b) => a - b);
  const rt = n1.map((x) => x.ratio).sort((a, b) => a - b);
  out.n1 = {
    rounds: n1.length,
    batch_median_ms: round(percentile(bm, 0.5)),
    loop_median_ms: round(percentile(lm, 0.5)),
    ratio_median: round(percentile(rt, 0.5)),
    ratio_min: round(rt[0]),
    ratio_max: round(rt[rt.length - 1]),
    per_round: n1.map((x) => ({
      ids: x.ids.length,
      batch_median_ms: x.batch_median_ms,
      loop_median_ms: x.loop_median_ms,
      ratio: x.ratio,
    })),
  };
  console.log(
    `N+1: batch=${out.n1.batch_median_ms}ms loop=${out.n1.loop_median_ms}ms ratio=${out.n1.ratio_median}x (range ${out.n1.ratio_min}~${out.n1.ratio_max}x, ${n1.length} 轮)`,
  );
}

fs.writeFileSync(path.join(DIR, 'aggregate.json'), JSON.stringify(out, null, 2));
console.log(`\n写入 ${path.join(DIR, 'aggregate.json')}`);
