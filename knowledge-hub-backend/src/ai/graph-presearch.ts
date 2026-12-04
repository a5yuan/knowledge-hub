/**
 * 图谱预检（工程债 5.2 从 `ai-agent.service.ts` 抽出）。
 *
 * 两块内容：
 * 1. `preSearchGraph` —— 12 号工单 `retrieve_graph` 的前置补充检索（原 service 私有方法，逐行搬运）
 * 2. `prepareGraphContext` —— 把预检结果映射成「前端图谱卡数据」+「注入上下文的带 [n] 关系文本」
 *
 * 为什么抽出来：这段逻辑此前是 `streamChatInner` 里最长的一段连续代码（约 70 行），
 * 却只依赖 `kg` / `logger` / `sources` 三样东西 —— 与编排主流程无关，
 * 抽走后主流程读起来是一条直线。依赖以 `deps` 注入（与 `tools/` 同一风格），
 * 因此可以脱离 Nest 容器单测。
 */
import type { Logger } from '@nestjs/common';
import type { KgEdgeRow, KgEntityHit, KgService } from '../kg/kg.service';
import type { VisibilityScope } from '../es/visibility-scope';
import type { SourceDraft } from './tools/types';
import { createSourceRegistry } from './tools/source-registry';
import { EXCERPT_LEN } from './tools/constants';

/** 预检依赖（只需要图谱查询与日志，避免拖整个 service） */
export interface GraphPresearchDeps {
  kg: Pick<KgService, 'getSubgraphByDocIds' | 'searchGraph'>;
  logger: Pick<Logger, 'log'>;
}

/** 预检原始结果（实体 + 关系，均未过滤） */
export interface GraphPreResult {
  entities: KgEntityHit[];
  edges: KgEdgeRow[];
}

/** 映射后的实体（下发给前端 / 进上下文） */
export interface GraphEntityView {
  name: string;
  type: string;
  description?: string;
}

/** 映射后的关系三元组 */
export interface GraphRelationView {
  source: string;
  relation: string;
  target: string;
}

/** 空预检结果（条件不满足时的常量，避免调用点重复写字面量） */
export const EMPTY_GRAPH_PRE: GraphPreResult = {
  entities: [] as KgEntityHit[],
  edges: [] as KgEdgeRow[],
};

/**
 * 图谱预检（12 号工单 `retrieve_graph` 的前置补充）。
 *
 * **为什么不能拿整句查**：`KgService.searchGraph` 的 Cypher 是
 * `toLower(e.name) CONTAINS toLower($q)` —— 判断「实体名是否包含查询词」。
 * 传「高炉炼铁涉及哪些技术」永远匹配不到名为「高炉」的实体（2026-10-28 实测实体=0）。
 * 图谱工具平时能用，是因为模型给它的本来就是短词。
 *
 * 所以用 planner 产出的 `suggestedTerms` 逐个查，按实体名 / 三元组去重合并。
 * 任一词失败不影响其它；整体失败由调用方 catch 降级为空。
 */
export async function preSearchGraph(
  deps: GraphPresearchDeps,
  docIds: string[],
  terms: string[],
  fallbackQuery: string,
  scope?: VisibilityScope,
): Promise<GraphPreResult> {
  /**
   * 主路径：按「已命中文档」取子图。
   *
   * 相关性由文档检索（BM25 + rerank）保证，图谱只展开这些文档里提到的实体关系 ——
   * 不靠猜查询词，因而没有短词噪音（实测按名字搜「生产」命中一堆跨概念实体）。
   */
  if (docIds.length > 0) {
    const sub = await deps.kg
      .getSubgraphByDocIds(docIds, 20, scope)
      .catch(() => null);
    if (sub && sub.entities.length >= 2 && sub.edges.length >= 1) {
      deps.logger.log(
        `图谱预检(按文档) docs=${docIds.length} → 实体=${sub.entities.length} 关系=${sub.edges.length}`,
      );
      return sub;
    }
    deps.logger.log(
      `图谱预检(按文档) docs=${docIds.length} → 实体=${sub?.entities.length ?? 0} 关系=${sub?.edges.length ?? 0}，转拆词兜底`,
    );
  }

  // 兜底：文档 0 命中、或文档内没抽出实体时，退回按短词全库匹配（有噪音，但总比没有强）
  const raw = terms.length > 0 ? terms : [fallbackQuery];
  /**
   * 词表扩展：中文复合词再取前 2 字。
   *
   * 图谱是 `实体名 CONTAINS 查询词`，而 planner 给的是「高炉炼铁 / 炼铁技术 / 冶金工艺」
   * 这类复合词 —— 实体名「高炉」并不包含「高炉炼铁」，于是明明有数据也查不到
   * （2026-10-28 实测：复合词 0 命中，拆出「高炉」后命中）。
   * 噪音由后面的「≥2 实体 + ≥1 关系」门槛过滤。
   */
  const expanded = new Set<string>();
  for (const t of raw) {
    const term = t.trim();
    if (!term) continue;
    expanded.add(term);
    if (term.length >= 3) expanded.add(term.slice(0, 2));
  }
  const queries = [...expanded].slice(0, 6);

  const results = await Promise.all(
    queries.map((q) =>
      deps.kg.searchGraph(q, undefined, 8, scope).catch(() => ({
        entities: [] as KgEntityHit[],
        edges: [] as KgEdgeRow[],
        docEdges: [],
      })),
    ),
  );

  const entMap = new Map<string, KgEntityHit>();
  const edgeMap = new Map<string, KgEdgeRow>();
  for (const r of results) {
    for (const e of r.entities) entMap.set(e.name, e);
    for (const e of r.edges) {
      edgeMap.set(`${e.sourceName}|${e.relation}|${e.targetName}`, e);
    }
  }
  deps.logger.log(
    `图谱预检 terms=[${queries.join(', ')}] → 实体=${entMap.size} 关系=${edgeMap.size}`,
  );
  /**
   * 锚定判据：兜底是「实体名 CONTAINS 查询词」的全库匹配，短词会跨概念命中
   * （实测问「项目立项的预算审批流程」→ terms 含「流程」→ 命中钢铁业务的
   * 「生产流程 —实现→ 操作少人化」，5 实体 / 8 关系全是噪声并被并入上下文）。
   *
   * 判据：**至少一个命中实体名必须是本轮改写查询的子串**。
   * 「项目立项」在原问题里 → 保留；「生产流程」不在 → 整批否决、不并入图谱。
   * 高炉那类场景不受影响：「高炉炼铁涉及哪些技术」的子串就是「高炉」，实体名恰好命中。
   */
  const normalizedQuery = fallbackQuery.trim();
  const anchored = [...entMap.keys()].filter(
    (name) => name.length >= 2 && normalizedQuery.includes(name),
  );
  if (anchored.length === 0) {
    deps.logger.log(
      `图谱预检 兜底否决：命中实体名均不在原问题中（实体=${entMap.size} 关系=${edgeMap.size}），不并入上下文`,
    );
    return { entities: [], edges: [] };
  }
  deps.logger.log(
    `图谱预检 锚定通过：${anchored.slice(0, 5).join('、')}（共 ${anchored.length} 个）`,
  );
  return { entities: [...entMap.values()], edges: [...edgeMap.values()] };
}

/**
 * 把预检结果变成「前端图谱卡数据」+「注入上下文的带 [n] 关系文本」。
 *
 * 顺序与抽取前逐行一致：映射 → 意义判定 → 打点日志 → 登记来源 → 拼文本。
 * 日志位置不能挪（「并入=false」这行是调触发率的唯一依据）。
 *
 * @param sources 本轮引用池（关系要在这里登记才能拿到全局编号）
 */
export function prepareGraphContext(
  kgPre: GraphPreResult,
  sources: SourceDraft[],
  query: string,
  logger: Pick<Logger, 'log'>,
): {
  kgEntities: GraphEntityView[];
  kgRelations: GraphRelationView[];
  kgMeaningful: boolean;
  graphText: string;
} {
  // ── 图谱预检结果映射（与 tools/retrieve-graph.ts 的映射保持一致）──
  const kgEntities = kgPre.entities.map((e) => ({
    name: e.name,
    type: e.type,
    ...(e.description ? { description: e.description } : {}),
  }));
  const kgRelations = kgPre.edges.map((e) => ({
    source: e.sourceName,
    relation: e.relation,
    target: e.targetName,
  }));
  // 只有「有意义的子图」才并入：零散单实体 / 无关系对回答没帮助，只会让卡片变噪音
  const kgMeaningful = kgEntities.length >= 2 && kgRelations.length >= 1;
  // 预检结果打点：触发率调优全靠这行日志（生产可降级 debug）
  logger.log(
    `图谱预检 q="${query}" 实体=${kgEntities.length} 关系=${kgRelations.length} 并入=${kgMeaningful}`,
  );
  /**
   * 注入上下文的关系文本：让模型真的用上图谱，而不是只在界面上画一下。
   *
   * **每条关系必须登记来源并带 [n]**：SYSTEM_PROMPT 承诺「图谱关系同样有编号」
   * 「回答此类问题优先引用对应 [n]」。若这里只拼纯文本，模型会照着承诺去编不存在的
   * 编号 —— 实测「本轮来源 1 条却写出 [2][3]」，被 `CitationStreamFilter` 全部吞掉，
   * 正文引用全空。登记格式与 `tools/retrieve-graph.ts` 保持一致（ref 用三元组做去重键），
   * 两条路径对模型呈现的资料形态必须相同。
   */
  const graphLines: string[] = [];
  if (kgMeaningful) {
    // 复用与工具层同一份登记表实现（去重键 kind + ref），避免两处漂移
    const registry = createSourceRegistry(sources);
    for (const r of kgRelations.slice(0, 10)) {
      const src = kgEntities.find((e) => e.name === r.source);
      const tgt = kgEntities.find((e) => e.name === r.target);
      const n = registry.register({
        kind: 'graph',
        title: `${r.source} —${r.relation}→ ${r.target}`,
        ref: `graph:${r.source}->${r.relation}->${r.target}`,
        excerpt:
          (src?.description ?? tgt?.description ?? '').slice(0, EXCERPT_LEN) ||
          undefined,
        heading: null,
      });
      graphLines.push(
        `[${n}] 图谱关系：${r.source}（${src?.type ?? 'unknown'}）—${r.relation}→ ${r.target}（${tgt?.type ?? 'unknown'}）`,
      );
    }
  }
  const graphText = graphLines.length
    ? `【知识图谱关联】\n${graphLines.join('\n')}`
    : '';

  return { kgEntities, kgRelations, kgMeaningful, graphText };
}
