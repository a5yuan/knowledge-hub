---
status: current
updated: 2026-12-09
---

# GET /document 列表接口 A/B 性能实验（补三字段前后）

> 目的：验证「列表接口补上文件类型 / 上传人 / 解析状态」这个改动会不会拖慢 `GET /document`。
> 基线 = HEAD（不带三字段），改后 = 工作树（w1 的未提交改动），两套代码分别构建、分别用 3701 / 3702 端口独立跑，**同一台机、同一个数据库**。

## 0. 一句话结论

**能接受。** 新增的两个批量查询把列表接口**中位数只抬高约 2ms**（交替配对 A/B：1.8–2.1ms），p95 抬高 4.5–8.7ms；接口总耗时仍在 **~14–23ms**（中位）/ **~26–30ms**（p95），距离 500ms 阈值有 20 倍以上余量。`_meta` 里 Mongo 查询 ≈2.9ms、kh_user join ≈2.2–3.3ms，与实测增量吻合，说明慢的部分确实来自这两条新查询，而不是别处。

**同时用实测证明「必须批量」不是教条**：同样取 10 个真实文档 id，Mongo 一次 `$in` 批量中位 **1.76ms**，逐条 `findOne` 循环中位 **18.77ms**，**差约 10 倍**（4 轮：9.0× / 9.5× / 10.6× / 10.8×）。

---

## 1. 环境与方法

| 项 | 值 |
|---|---|
| 机器 | Windows 11，12 逻辑核 |
| 基线代码 | `git worktree` 独立检出 HEAD `6660467`（`D:/tmp/kh-baseline`），确认其 `dist` **不含**三字段逻辑 |
| 改后代码 | 主工作树的 w1 改动（`document.service.ts` 15:58、`document.service.list-fields.spec.ts` 16:01 修改，测量前已稳定 50+ 分钟） |
| 构建 | 两边都 `node node_modules/@nestjs/cli/bin/nest.js build` |
| 端口 | before = 3701，after = 3702（不占 3000） |
| 数据 | `kh_document` 共 81 行，`deleted=false` 可见 **16 行**；Mongo `document_content` 总 97 条 |
| 压测方式 | `fetch` + `performance.now()`，预热 3 次丢弃，每种 pageSize 连打 30 次 |
| 用户名 | `admin`（可见全部 16 行） |

> 注意：因为可见文档只有 **16 条**，`pageSize=50` 和 `pageSize=100` 实际都只返回 16 条、工作量完全相同。所以 **pageSize 维度在 50/100 之间无法真正加压**，这是本实验的硬限制（详见 §5）。

## 2. 主对比表（任务协议：每配置 30 次 × 4 轮 = 120 样本/列）

`docs/engineering/evidence/2026-12-09-doc-list-perf/{before,after}.json` 是第 1 轮的 30 样本原文件；`raw/{before,after}-r{2,3,4}.json` 是复跑。合并后的统计（`aggregate.json`）：

| pageSize | before 中位(ms) | after 中位(ms) | Δ中位(ms) | Δ中位(%) | before p95(ms) | after p95(ms) | Δp95(ms) | Δp95(%) |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 10 | 18.27 | 20.90 | **+2.63** | +14.4% | 23.60 | 28.96 | +5.36 | +22.7% |
| 50 | 17.22 | 19.99 | **+2.77** | +16.1% | 25.24 | 26.17 | +0.93 | +3.7% |
| 100 | 14.10 | 22.64 | **+8.54** | +60.6% | 23.71 | 29.97 | +6.26 | +26.4% |

单轮波动很大，逐轮中位数如下（可见噪声量级）：

| pageSize | before R1/R2/R3/R4 | after R1/R2/R3/R4 |
|---:|---|---|
| 10 | 20.87 / 14.74 / 19.11 / 17.19 | 17.66 / 20.48 / 21.07 / 24.26 |
| 50 | 23.31 / 17.70 / 16.37 / 14.93 | 15.82 / 20.54 / 23.61 / 18.39 |
| 100 | 22.23 / 12.84 / 14.70 / 13.12 | 26.10 / 18.19 / 24.09 / 20.86 |

**为什么 pageSize=100 那一行 +60% 不可信**：基线 100 条那列的 4 轮中位数是 22.23/12.84/14.70/13.12，先慢后快；而 100 条和 50 条实际都只返回 16 条、工作量一样，基线 100 反而比基线 50 快，只能是「同一轮内 pageSize 按 10→50→100 顺序测量 + JIT/GC 落点」造成的顺序伪影。所以按任务协议的这张表**不能直接读百分比**，下面 §3 的交替配对才是干净的增量。

## 3. 交替配对 A/B（消除机器漂移与轮内顺序，最可信的增量）

同一循环里 before/after **交替请求**（60 对/档，奇偶轮换先后顺序），直接算每次配对的差值：

| pageSize | before 中位(ms) | after 中位(ms) | 配对Δ中位(ms) | 配对Δ p95(ms) | 配对Δ均值(ms) |
|---:|---:|---:|---:|---:|---:|
| 10 | 13.92 | 15.45 | **+1.85** | +4.53 | +1.85 |
| 50 | 14.24 | 16.14 | **+1.81** | +4.62 | +2.05 |
| 100 | 19.78 | 21.77 | **+2.06** | +8.70 | +1.92 |

三档高度一致：**真实增量 ≈ 2ms（中位）、p95 多 4.5–8.7ms**。与 `_meta` 记录的 mongo(2.9)+join(2.2)≈5ms 同量级（交替测里两次查询有重叠/缓存，增量略小于两者之和，合理）。

## 4. N+1 vs 批量（本实验最有价值的数据）

`document_content` 集合，`documentId` 为 camelCase 字符串雪花 id；取 `kh_document` 真实 10 个 id，各跑 10 轮取中位：

| 轮次 | 批量 `find({documentId:{$in:ids}})` 中位(ms) | 循环 `findOne` ×10 中位(ms) | 倍数 |
|---|---:|---:|---:|
| R1 | 2.41 | 21.73 | 9.04× |
| R2 | 1.19 | 11.36 | 9.50× |
| R3 | 2.04 | 21.58 | 10.60× |
| R4 | 1.48 | 15.95 | 10.78× |
| **汇总(中位)** | **1.76** | **18.77** | **10.05×** |

结论：仅 10 条 id，循环查询就比批量慢 **约 10 倍**（≈19ms vs ≈1.8ms）；这一项还没算 PG 上传人 join 若也逐条查的代价。**w1 的实现用的是批量 `$in`，方向正确。**

## 5. 数据可信度与限制（如实写）

1. **浏览器干扰：Chrome 已关，但 Edge 一直在跑。** 开测前 `tasklist` 检查：Chrome 无进程；Edge 有 38 个进程，实测 3 秒内消耗 ~3.6 CPU-秒（≈ 12 核的 10%，未「打满」）。任务要求的是"别开浏览器"，本条**不完全满足**——Edge 未被关闭，会带来一定噪声，这也是单轮波动大的主因之一，故采用 §3 交替配对来抵消。
2. **预热**：每轮每实例预热 3 次（pageSize=10）后丢弃。
3. **样本量**：主实验 4 轮 × 30 次 × 3 档 = 360 次/侧；交替配对 60 对 × 3 档。
4. **数据量限制（关键）**：`kh_document` 可见仅 **16 行**，所以 `pageSize=50` 与 `pageSize=100` 返回条数完全相同（都是 16），**页大小维度在 50/100 上没有被真正加压**。本实验能证明的是"在一页 10~16 条规模下补字段的固定开销"，不能代表"一页 100 条且数据充足"时的绝对耗时（那时 Mongo `$in` 与 join 的行数更多，但仍是单次查询，预计线性缓增，不会出现 N+1 的爆炸）。
5. **两实例同库**：baseline 与 after 连同一个 PG/Mongo，互相只在 HTTP 端口隔离；读接口无写冲突。
6. **响应体变大**：after 每条多了三字段，body 从 8247→8980（pageSize=10，+733B）、13598→14741（+1143B），传输增量可忽略。
7. **字段正确性 sanity check（after，pageSize=100，16 条）**：`file_type` 非空 9/16（null/txt/md/pdf 均有）、`owner_name` 非空 12/16、`parse_state` 非空 16/16；`_meta={"mongoQueryMs":4.26,"userJoinMs":3.34}`。
8. **没有美化**：单轮里 after 有时甚至比 before 快（如 R1 的 10/50），说明绝对差值小于噪声；最可信的 §3 配对结果才用于定性结论。

## 6. 复现

```bash
cd knowledge-hub-backend

# 基线（HEAD 独立 worktree）
git worktree add --detach D:/tmp/kh-baseline HEAD
# 给 worktree 挂同一份 node_modules（Windows junction）
cmd //c mklink //J "D:\tmp\kh-baseline\knowledge-hub-backend\node_modules" "%CD%\node_modules"
cd D:/tmp/kh-baseline/knowledge-hub-backend && node node_modules/@nestjs/cli/bin/nest.js build
PORT=3701 node --env-file="<abs>/.env" dist/main.js &

# 改后（主工作树）
cd <repo>/knowledge-hub-backend && node node_modules/@nestjs/cli/bin/nest.js build
PORT=3702 node --env-file=.env dist/main.js &

# 单轮压测（第 1 轮写 before.json / after.json；after 带 --n1）
node --env-file=.env scripts/bench-doc-list.mjs --base-url=http://127.0.0.1:3701 --out=../docs/engineering/evidence/2026-12-09-doc-list-perf/before.json --label=before
node --env-file=.env scripts/bench-doc-list.mjs --base-url=http://127.0.0.1:3702 --out=../docs/engineering/evidence/2026-12-09-doc-list-perf/after.json  --label=after --n1

# 交替配对
node scripts/bench-interleave.mjs --page-size=10 --pairs=60 --out=../docs/engineering/evidence/2026-12-09-doc-list-perf/raw/interleaved-ps10.json

# 汇总
node scripts/bench-aggregate.mjs
```

## 7. 文件清单

| 文件 | 内容 |
|---|---|
| `before.json` | 基线第 1 轮，3 种 pageSize × 30 原始样本 |
| `after.json` | 改后第 1 轮，3 种 pageSize × 30 原始样本 + `n1_vs_batch` |
| `raw/before-r{2,3,4}.json` / `raw/after-r{2,3,4}.json` | 复跑轮次 |
| `raw/interleaved-ps{10,50,100}.json` | 交替配对 A/B 原始样本 |
| `aggregate.json` | 4 轮合并统计（§2 主表来源） |

## 8. 判定

阈值 `< 500ms`：

- 改后最差的 p95 ≈ 30ms、最大单样本 ≈ 56ms，**全部远低于 500ms**。
- 增量 ≈ +2ms（中位）/ +5–9ms（p95），相对值虽因基线只有十几毫秒而显得百分比不小，**绝对开销可忽略**。
- **结论：改动可以接受。**
