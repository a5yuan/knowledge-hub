// 交替配对 A/B：在同一循环里交替请求 before(3701) 与 after(3702)，
// 消除机器漂移 / 轮内顺序伪影，直接得到每次请求的配对差值。
// 用法: node --env-file=.env scripts/bench-interleave.mjs --page-size=10 --pairs=60 --out=.../raw/interleaved-ps10.json
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const get = (n, d) => {
  const p = process.argv.find((a) => a.startsWith(`--${n}=`));
  return p ? p.slice(n.length + 3) : d;
};
const BEFORE = get('before', 'http://127.0.0.1:3701');
const AFTER = get('after', 'http://127.0.0.1:3702');
const PS = Number(get('page-size', '10'));
const PAIRS = Number(get('pairs', '60'));
const OUT = get('out');

async function login(base) {
  const r = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: '123456' }),
  });
  return (await r.json()).accessToken;
}
async function once(base, tok) {
  const t0 = performance.now();
  const r = await fetch(`${base}/document?page=1&pageSize=${PS}`, {
    headers: { authorization: `Bearer ${tok}` },
  });
  await r.text();
  return performance.now() - t0;
}
const pct = (arr, p) => {
  const s = [...arr].sort((a, b) => a - b);
  const i = (s.length - 1) * p;
  const lo = Math.floor(i), hi = Math.ceil(i);
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (i - lo);
};
const r2 = (x) => Math.round(x * 100) / 100;

const [tb, ta] = [await login(BEFORE), await login(AFTER)];
for (let i = 0; i < 3; i++) { await once(BEFORE, tb); await once(AFTER, ta); } // 预热

const b = [], a = [], diffs = [];
for (let i = 0; i < PAIRS; i++) {
  // 交替先后，避免固定顺序偏置
  let mb, ma;
  if (i % 2 === 0) { mb = await once(BEFORE, tb); ma = await once(AFTER, ta); }
  else { ma = await once(AFTER, ta); mb = await once(BEFORE, tb); }
  b.push(mb); a.push(ma); diffs.push(ma - mb);
}
const out = {
  pageSize: PS,
  pairs: PAIRS,
  before: { median: r2(pct(b, 0.5)), p95: r2(pct(b, 0.95)), avg: r2(b.reduce((x, y) => x + y, 0) / b.length) },
  after: { median: r2(pct(a, 0.5)), p95: r2(pct(a, 0.95)), avg: r2(a.reduce((x, y) => x + y, 0) / a.length) },
  paired_diff_median: r2(pct(diffs, 0.5)),
  paired_diff_p95: r2(pct(diffs, 0.95)),
  paired_diff_avg: r2(diffs.reduce((x, y) => x + y, 0) / diffs.length),
  samples: { before: b.map(r2), after: a.map(r2) },
};
console.log(`ps=${PS} pairs=${PAIRS}: before median=${out.before.median} after median=${out.after.median} | 配对Δ中位=${out.paired_diff_median}ms p95Δ=${out.paired_diff_p95}ms avgΔ=${out.paired_diff_avg}ms`);
if (OUT) {
  const o = path.resolve(OUT);
  fs.mkdirSync(path.dirname(o), { recursive: true });
  fs.writeFileSync(o, JSON.stringify(out, null, 2));
  console.log(`写入 ${o}`);
}
