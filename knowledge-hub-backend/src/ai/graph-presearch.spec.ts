/* eslint-disable @typescript-eslint/require-await -- 测试桩故意用 async 返回已 resolve 的值，无需 await */
import type { KgEdgeRow, KgEntityHit } from '../kg/kg.service';
import {
  EMPTY_GRAPH_PRE,
  prepareGraphContext,
  preSearchGraph,
  type GraphPresearchDeps,
} from './graph-presearch';
import type { SourceDraft } from './tools/types';

/**
 * 图谱预检（工程债 5.2）。
 *
 * 两块都要钉：
 * 1. `preSearchGraph` 的两级策略（按文档子图 → 拆词兜底 + 锚定否决）
 * 2. `prepareGraphContext` 的「有意义子图」门槛与 [n] 登记
 *
 * 第二块尤其重要：关系文本必须带全局编号，否则模型会照着 prompt 承诺去编不存在的编号。
 */

const ent = (name: string, type = 'Organization', description?: string): KgEntityHit =>
  ({ name, type, description }) as KgEntityHit;

const edge = (s: string, rel: string, t: string): KgEdgeRow => ({
  sourceName: s,
  sourceType: 'Organization',
  relation: rel,
  targetName: t,
  targetType: 'Organization',
});

function makeDeps(over: Partial<GraphPresearchDeps['kg']> = {}, logs: string[] = []): GraphPresearchDeps {
  return {
    kg: {
      getSubgraphByDocIds:
        over.getSubgraphByDocIds ??
        (async () => ({ entities: [], edges: [] })),
      searchGraph:
        over.searchGraph ??
        (async () => ({ entities: [], edges: [], docEdges: [] })),
    },
    logger: {
      log: (m: string) => {
        logs.push(m);
      },
    },
  };
}

describe('preSearchGraph', () => {
  it('按文档子图命中（≥2 实体 + ≥1 关系）→ 直接返回，不再拆词', async () => {
    let searchGraphCalls = 0;
    const deps = makeDeps({
      getSubgraphByDocIds: async () => ({
        entities: [ent('甲'), ent('乙')],
        edges: [edge('甲', '审批', '乙')],
      }),
      searchGraph: async () => {
        searchGraphCalls += 1;
        return { entities: [], edges: [], docEdges: [] };
      },
    });

    const out = await preSearchGraph(deps, ['doc-1'], ['甲'], '甲的问题');
    expect(out.entities).toHaveLength(2);
    expect(out.edges).toHaveLength(1);
    expect(searchGraphCalls).toBe(0);
  });

  it('文档子图不足门槛（只有 1 实体）→ 转拆词兜底', async () => {
    const deps = makeDeps({
      getSubgraphByDocIds: async () => ({
        entities: [ent('甲')],
        edges: [],
      }),
      searchGraph: async () => ({
        entities: [ent('高炉'), ent('炼铁')],
        edges: [edge('高炉', '用于', '炼铁')],
        docEdges: [],
      }),
    });

    const out = await preSearchGraph(deps, ['doc-1'], ['高炉'], '高炉炼铁涉及哪些技术');
    expect(out.entities.map((e) => e.name).sort()).toEqual(['炼铁', '高炉'].sort());
  });

  it('拆词兜底：中文复合词再取前 2 字（复合词查不到时靠拆词命中）', async () => {
    const queries: string[] = [];
    const deps = makeDeps({
      searchGraph: async (q: string) => {
        queries.push(q);
        return q === '高炉'
          ? { entities: [ent('高炉'), ent('炼铁')], edges: [edge('高炉', '用于', '炼铁')], docEdges: [] }
          : { entities: [], edges: [], docEdges: [] };
      },
    });

    await preSearchGraph(deps, [], ['高炉炼铁'], '高炉炼铁涉及哪些技术');
    // 「高炉炼铁」(4 字) 与其前 2 字「高炉」都被查了
    expect(queries).toContain('高炉炼铁');
    expect(queries).toContain('高炉');
  });

  it('锚定否决：命中实体名均不在原问题中 → 整批丢弃（防跨概念噪音）', async () => {
    const deps = makeDeps({
      searchGraph: async () => ({
        entities: [ent('生产流程'), ent('操作少人化')],
        edges: [edge('生产流程', '实现', '操作少人化')],
        docEdges: [],
      }),
    });

    const out = await preSearchGraph(deps, [], ['流程'], '项目立项的预算审批流程');
    // 「生产流程」不是「项目立项的预算审批流程」的子串 → 否决
    expect(out).toEqual({ entities: [], edges: [] });
  });

  it('锚定通过：至少一个实体名是原问题子串 → 保留', async () => {
    const deps = makeDeps({
      searchGraph: async () => ({
        entities: [ent('项目立项'), ent('预算审批')],
        edges: [edge('项目立项', '需要', '预算审批')],
        docEdges: [],
      }),
    });

    const out = await preSearchGraph(deps, [], ['立项'], '项目立项的预算审批流程');
    expect(out.entities).toHaveLength(2);
  });

  it('查询失败逐条降级（不抛错、其余词照常合并）', async () => {
    const deps = makeDeps({
      searchGraph: async (q: string) => {
        if (q === '坏词') throw new Error('neo4j down');
        return { entities: [ent('好词'), ent('另一个')], edges: [edge('好词', '关联', '另一个')], docEdges: [] };
      },
    });

    const out = await preSearchGraph(deps, [], ['坏词', '好词'], '好词相关的问题');
    expect(out.entities.length).toBeGreaterThanOrEqual(2);
  });
});

describe('prepareGraphContext', () => {
  const logger = { log: () => {} };

  it('少于 2 实体 → 不并入（kgMeaningful=false，graphText 为空）', () => {
    const sources: SourceDraft[] = [];
    const out = prepareGraphContext(
      { entities: [ent('甲')], edges: [] },
      sources,
      'q',
      logger,
    );
    expect(out.kgMeaningful).toBe(false);
    expect(out.graphText).toBe('');
    expect(sources).toHaveLength(0);
  });

  it('无关系 → 不并入（只有实体没有关系对回答没帮助）', () => {
    const sources: SourceDraft[] = [];
    const out = prepareGraphContext(
      { entities: [ent('甲'), ent('乙')], edges: [] },
      sources,
      'q',
      logger,
    );
    expect(out.kgMeaningful).toBe(false);
    expect(sources).toHaveLength(0);
  });

  it('≥2 实体 + ≥1 关系 → 登记 graph 来源并拼出带 [n] 的关系文本', () => {
    const sources: SourceDraft[] = [];
    const out = prepareGraphContext(
      { entities: [ent('甲', 'Org', '描述甲'), ent('乙')], edges: [edge('甲', '审批', '乙')] },
      sources,
      'q',
      logger,
    );

    expect(out.kgMeaningful).toBe(true);
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({
      kind: 'graph',
      ref: 'graph:甲->审批->乙',
      title: '甲 —审批→ 乙',
    });
    expect(out.graphText).toContain('【知识图谱关联】');
    expect(out.graphText).toContain('[1] 图谱关系：甲（Org）—审批→ 乙');
  });

  it('关系编号接续既有引用池（与知识库来源共用全局编号）', () => {
    const sources: SourceDraft[] = [
      { kind: 'knowledge', title: '文档', ref: 'doc-1', heading: null },
    ];
    const out = prepareGraphContext(
      { entities: [ent('甲'), ent('乙')], edges: [edge('甲', '审批', '乙')] },
      sources,
      'q',
      logger,
    );
    // 已有 1 条知识库来源 → 图谱关系是 [2]
    expect(out.graphText).toContain('[2] 图谱关系');
  });

  it('最多登记 10 条关系（防上下文膨胀）', () => {
    const sources: SourceDraft[] = [];
    const entities = Array.from({ length: 12 }, (_, i) => ent(`E${i}`));
    const edges = Array.from({ length: 12 }, (_, i) => edge(`E${i}`, '关联', `E${(i + 1) % 12}`));
    prepareGraphContext({ entities, edges }, sources, 'q', logger);
    expect(sources).toHaveLength(10);
  });

  it('EMPTY_GRAPH_PRE 是空结果（条件不满足时的常量）', () => {
    expect(EMPTY_GRAPH_PRE.entities).toHaveLength(0);
    expect(EMPTY_GRAPH_PRE.edges).toHaveLength(0);
  });
});
