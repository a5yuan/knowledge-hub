// RAG 全流程截图 v2：元素级取景
//
// 截图落的是原始 PNG，一次全流程约 4 MB。入库前跑一遍压缩：
//     python scripts/compress-images.py docs/images/rag-run-20261101
// （256 色调色板量化，实测 4.3 MB → 1.7 MB，PSNR ≥ 41 dB）
import { createRequire } from 'node:module';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = 'http://localhost:5173';
const OUT = path.resolve('docs/images/rag-run-20261101');
const QUESTION = '项目立项的预算审批流程是什么？超过 50 万需要谁审批？';

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const shot = (page, name) => page.screenshot({ path: path.join(OUT, name) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  defaultViewport: { width: 1680, height: 1320, deviceScaleFactor: 1.25 },
});

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 160)); });

  // 1 登录页
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForSelector('input[placeholder="用户名"]', { timeout: 30000 });
  await sleep(700);
  await shot(page, '01-login.png');

  // 2 登录
  await page.type('input[placeholder="用户名"]', 'admin');
  await page.type('input[placeholder="密码"]', '123456');
  await page.click('.el-button--primary');
  await page.waitForFunction(() => location.pathname !== '/login', { timeout: 30000 });
  await sleep(2500);
  await shot(page, '02-dashboard.png');

  // 3 AI 问答页
  await page.goto(`${BASE}/ai-qa`, { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForSelector('textarea', { timeout: 30000 });
  await sleep(1500);
  await shot(page, '03-aiqa-idle.png');

  // 4 提问
  await page.click('textarea');
  await page.type('textarea', QUESTION, { delay: 15 });
  await page.click('.send-btn');
  console.log('[ok] 已发送');

  // 5 检索阶段
  const t0 = Date.now();
  let shot5 = false;
  while (Date.now() - t0 < 70000) {
    const st = await page.evaluate(() => ({
      heads: [...document.querySelectorAll('.tl-card .head-text')].map((e) => e.textContent || ''),
      done: !!document.querySelector('.suggest-bar'),
    }));
    if (!shot5 && st.heads.some((h) => h.includes('已检索知识库文档'))) {
      await sleep(1200);
      await shot(page, '04-retrieval-inflight.png');
      shot5 = true;
      console.log('[ok] 检索阶段');
    }
    if (st.done) break;
    await sleep(300);
  }

  await page.waitForSelector('.suggest-bar', { timeout: 90000 });
  await sleep(1800);
  console.log('[ok] 流式结束，', Math.round((Date.now() - t0) / 1000), 's');

  // 6 完整问答卡片（元素级长图：意图 → 检索 → 图谱 → 记忆 → 答案 → 引用）
  const bubbles = await page.$$('.ai-bubble');
  const lastBubble = bubbles[bubbles.length - 1];
  if (lastBubble) {
    await lastBubble.screenshot({ path: path.join(OUT, '05-answer-card-full.png') });
    console.log('[ok] 完整问答卡片');
  }

  // 7 视口全景：滚到消息流顶部
  await page.evaluate(() => { const f = document.querySelector('.msg-flow'); if (f) f.scrollTop = 0; });
  await sleep(700);
  await shot(page, '06-viewport-top.png');

  // 8 答案正文 + 引用
  await page.evaluate(() => {
    const b = document.querySelector('.source-box');
    if (b) b.scrollIntoView({ block: 'end' });
  });
  await sleep(700);
  await shot(page, '07-answer-and-sources.png');

  // 9 引用来源特写
  const srcBox = await page.$('.source-box');
  if (srcBox) {
    await srcBox.screenshot({ path: path.join(OUT, '08-sources-closeup.png') });
    console.log('[ok] 引用来源特写');
  }

  // 10 切题评估卡（data-grade）：展开后单独截元素
  const expandedGrade = await page.evaluate(() => {
    const card = [...document.querySelectorAll('.tl-card')].find((c) => (c.textContent || '').includes('已召回'));
    const head = card?.querySelector('.card-head.toggle');
    if (head) { head.click(); return true; }
    return false;
  });
  await sleep(600);
  const gradeHandle = await page.evaluateHandle(() => {
    const card = [...document.querySelectorAll('.tl-card')].find((c) => (c.textContent || '').includes('已召回'));
    return card || null;
  });
  const gradeEl = gradeHandle.asElement();
  if (gradeEl) {
    await gradeEl.screenshot({ path: path.join(OUT, '09-grade-card.png') });
    console.log('[ok] 切题评估卡，展开 =', expandedGrade);
  }
  await shot(page, '10-grade-in-context.png');

  // 11 知识图谱页（RAG 图谱召回的落地视图）
  await page.goto(`${BASE}/knowledge-graph`, { waitUntil: 'networkidle2', timeout: 60000 });
  await sleep(4000);
  await shot(page, '11-knowledge-graph.png');

  if (errors.length) console.log('[console errors]', errors.slice(0, 4));
  console.log('[done]', OUT);
} finally {
  await browser.close();
}
