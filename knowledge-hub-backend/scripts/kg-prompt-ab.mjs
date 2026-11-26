/**
 * 图谱抽取 A/B：制度类文档为什么抽不出实体？（工单 26 §遗留）
 *
 * ## 为什么测 prompt 而不是分块
 *
 * 原本设想测分块粒度（500 / 1000 / 全文），但实测各制度文档字数：
 * 立项 201 / 数据安全 220 / 考勤 288 / 入职 313 —— **全部 < 500，本来就单块**，
 * 三档分块得到的是同一份输入。分块假设对制度文档不成立，改测 prompt。
 *
 * ## 两组唯一变量
 *
 * A = 生产环境现有 prompt（逐字复制 src/kg/extraction.service.ts）
 * B = A + 两条制度文本抽取指引
 *
 * B 的示例**刻意用财务报销领域**，不用待测文档里的词，避免把答案泄给模型。
 * 两组共用同一个 schema、同一个 chain 构造、同一套 postProcess（噪声过滤 + 去重 + 关系校验）。
 *
 * 用法（在 knowledge-hub-backend 目录下）：
 *   node scripts/kg-prompt-ab.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const { ChatOpenAI } = require('@langchain/openai');
const { SystemMessage, HumanMessage } = require('@langchain/core/messages');
// 项目只装了 mongoose（pnpm 严格结构下没有独立 mongodb 包），走它的原生 collection
const mongoose = require('mongoose');
const { ExtractionSchema } = require(path.join(ROOT, '.run-build/src/kg/extraction.service.js'));
const { isNoisyEntityName } = require(path.join(ROOT, '.run-build/src/kg/entity-filter.js'));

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

/** A 组：生产环境现状（逐字复制） */
const PROMPT_A = `你是企业知识库的知识图谱构建助手。从给定的文档片段中抽取实体和实体间关系。

要求：
1. 实体类型限定为：person(人物)、org(组织)、tech(技术)、location(地点)、term(术语)、other(其他)
2. 只抽取文本中明确出现的实体，不要编造；实体名保持原文写法
3. 关系的 source 和 target 必须出自本次抽取的 entities 列表
4. relation 用简短动词短语（如：隶属、参与、使用、研发、任职）
5. 没有可抽取的内容时返回空数组`;

/**
 * B 组：A + 制度文本指引。
 *
 * ⚠️ **不列举任何具体名词**。第一版曾写成「岗位与角色：报销人、部门经理、财务审核员」
 * 「单据与台账：报销单、发票、费用台账」，结果模型把这些**示例当成文档内容抽取出来**
 * （数据安全规范里凭空冒出 `财务部`/`报销单`/`费用台账`）—— 典型的示例污染。
 * 这一版只给类别，不给词。
 */
const PROMPT_B = `${PROMPT_A}

6. 企业制度/流程类文本，下列类别都算有效实体，不要因为「不是专有名词」就跳过：
   - 岗位与角色：承担某项职责的主体
   - 组织与部门
   - 单据、表单与台账
   - 制度概念与分类：等级、类型、额度这类抽象制度名词
7. 制度文本的实体密度高于叙述文本，同一段落常含多个角色与单据，逐一提炼；只提炼文中出现的，不要编造`;

const DOCS = [
  { id: '7518263451064471552', name: '考勤与加班餐补制度', chars: 288 },
  { id: '7518263481234100224', name: '数据安全与权限管理规范', chars: 220 },
  { id: '7518263496174211072', name: '项目立项与审批流程', chars: 201 },
];

/** 与 production postProcess 等价：噪声过滤 → 去重 → 关系两端必须在保留集合内 */
function postProcess(raw) {
  const entities = [];
  const seen = new Set();
  let noisy = 0;
  for (const e of raw.entities ?? []) {
    if (isNoisyEntityName(e.name)) {
      noisy += 1;
      continue;
    }
    const key = `${e.type}|${e.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entities.push(e);
  }
  const keys = new Set(entities.map((e) => `${e.type}|${e.name}`));
  const relations = (raw.relations ?? []).filter(
    (r) =>
      keys.has(`${r.source.type}|${r.source.name}`) &&
      keys.has(`${r.target.type}|${r.target.name}`) &&
      !(r.source.name === r.target.name && r.source.type === r.target.type),
  );
  return { entities, relations, noisy };
}

async function main() {
  const env = { ...loadEnv(path.join(ROOT, '.env')), ...process.env };

  const chat = new ChatOpenAI({
    apiKey: env.OPENAI_API_KEY,
    openAIApiKey: env.OPENAI_API_KEY,
    modelName: env.LLM_MODEL || 'qwen-plus',
    temperature: 0,
    maxRetries: 0,
    configuration: { baseURL: env.EMBEDDING_BASE_URL },
  });
  const chain = chat.withStructuredOutput(ExtractionSchema);

  await mongoose.connect(env.MONGO_URI);
  const col = mongoose.connection.db.collection('document_content');

  const results = [];
  for (const doc of DOCS) {
    const row = await col.findOne({ documentId: doc.id, deleted: false });
    if (!row?.content) {
      console.log(`⚠️ ${doc.name} 无正文，跳过`);
      continue;
    }
    console.log(`\n${'='.repeat(70)}\n${doc.name}（正文 ${row.content.length} 字）`);

    for (const [label, prompt] of [
      ['A 现状', PROMPT_A],
      ['B 加制度指引', PROMPT_B],
    ]) {
      const t0 = Date.now();
      const raw = await chain.invoke([new SystemMessage(prompt), new HumanMessage(row.content)]);
      const { entities, relations } = postProcess(raw);
      const ms = Date.now() - t0;
      results.push({ doc: doc.name, label, n: entities.length, r: relations.length, ms });

      console.log(`\n  [${label}] 实体 ${entities.length} · 关系 ${relations.length} · ${ms}ms`);
      console.log(
        '    ' +
          entities
            .map((e) => `${e.name}(${e.type})`)
            .join('  ') || '    （空）',
      );
      // 防回归：第一版 prompt 的示例词若再次出现，说明示例污染又回来了
      const LEAK_WORDS = [
        '报销',
        '发票',
        '财务部',
        '行政部',
        '费用台账',
        '费用类型',
        '审批额度',
        '部门经理',
        '财务审核员',
      ];
      const leaks = entities
        .map((e) => e.name)
        .filter((n) => LEAK_WORDS.some((w) => n.includes(w)));
      if (leaks.length > 0) {
        console.log(`    ⚠️ 疑似示例污染：${leaks.join('、')}`);
      }
    }
  }

  console.log(`\n${'='.repeat(70)}\n汇总\n`);
  console.log('文档\t\t\t\t组\t实体\t关系\t耗时');
  for (const r of results) {
    console.log(`${r.doc}\t${r.label}\t${r.n}\t${r.r}\t${r.ms}ms`);
  }

  // 按文档算提升倍数
  console.log('\n按文档对比：');
  for (const doc of DOCS) {
    const a = results.find((r) => r.doc === doc.name && r.label.startsWith('A'));
    const b = results.find((r) => r.doc === doc.name && r.label.startsWith('B'));
    if (!a || !b) continue;
    const ratio = a.n === 0 ? '∞' : (b.n / a.n).toFixed(1);
    console.log(`  ${doc.name}：${a.n} → ${b.n} 实体（${ratio}×）`);
  }

  await mongoose.connection.close();
}

main().catch((e) => {
  console.error('A/B 失败：', e);
  process.exit(1);
});
