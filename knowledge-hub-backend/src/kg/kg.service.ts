import { Injectable, Logger } from '@nestjs/common';
import type { Chunk } from '../pipeline/chunker';
import type { Extraction } from './extraction.service';
import { Neo4jService } from './neo4j.service';
import {
  docVisibleClause,
  entityVisibleClause,
  relationVisibleClause,
  visibilityParams,
} from './graph-visibility';
import type { VisibilityScope } from '../es/visibility-scope';
import {
  descriptionFromKey,
  latestDescriptionAgg,
  latestDescriptionOr,
} from './latest-description';

/** 写图入参：分块结果与逐块抽取结果（下标一一对应） */
export interface GraphInput {
  docId: string;
  title: string;
  chunks: Chunk[];
  extractions: Extraction[];
  /**
   * 文档归属与可见性快照（工单 29）：必须落到 `Document` 节点上，
   * 否则图谱查询无从判断"这个节点属于谁"。缺失时按最保守值处理（非公开、无团队）。
   */
  visibility?: {
    authorId: string | null;
    teamId: string | null;
    status: number;
    isPublic: boolean;
  };
}

/** 聚合搜索命中：实体 */
export interface KgEntityHit {
  name: string;
  type: string;
  description: string | null;
}

/** 聚合搜索命中：RELATED_TO 边 */
export interface KgEdgeRow {
  sourceName: string;
  sourceType: string;
  relation: string;
  targetName: string;
  targetType: string;
}

/** 通用节点查询结果项（label + 节点业务属性，chunk 的 content 为 200 字预览） */
export interface KgNodeHit {
  label: 'entity' | 'document' | 'chunk';
  [key: string]: unknown;
}

/** 通用关系查询结果项（rel + 边两端摘要字段） */
export interface KgEdgeHit {
  rel: 'RELATED_TO' | 'MENTIONS' | 'HAS_CHUNK';
  [key: string]: unknown;
}

/** —— 全景图谱总览（GET /kg/overview，二期工单 07）—— */

/** 节点 id 约定（与 MERGE 键一致，全局唯一） */
export const kgNodeId = {
  document: (docId: string): string => `document:${docId}`,
  entity: (type: string, name: string): string => `entity:${type}:${name}`,
};

/** 画布节点（不含 Chunk 层：Chunk/HAS_CHUNK 属内部抽取结构） */
export interface KgOverviewNode {
  id: string;
  kind: 'document' | 'entity';
  /** document 节点 = title，entity 节点 = name */
  name: string;
  docId?: string;
  entityType?: string;
  description?: string | null;
}

/** 画布边：mentions 为 Document↔Entity 按 (docId, entity) 去重的直连边（原始 MENTIONS 挂在 Chunk 上） */
export interface KgOverviewEdge {
  source: string;
  target: string;
  kind: 'mentions' | 'related';
  relation?: string;
}

export interface KgOverviewStats {
  docNodes: number;
  entities: number;
  relatedEdges: number;
  mentionEdges: number;
  /** 标签体系预留，恒 0 */
  tags: number;
}

/** 热点实体 TOP5（按文档提及数降序） */
export interface KgHotEntity {
  name: string;
  entityType: string;
  mentionCount: number;
  relatedCount: number;
}

export interface KgOverview {
  nodes: KgOverviewNode[];
  edges: KgOverviewEdge[];
  stats: KgOverviewStats;
  typeDist: Array<{ type: string; count: number }>;
  hotTop5: KgHotEntity[];
  /** 节点数超 limit 被截断时为 true */
  truncated?: boolean;
}

/** 检索子图的文档直连边（Document→Entity 去重，供前端画文档节点与提及边） */
export interface KgDocEdgeRow {
  docId: string;
  title: string;
  entityName: string;
  entityType: string;
}

/**
 * 知识图谱构建服务（对应架构图"构建图谱""存储到 Neo4j"）
 * 图模型：(:Document)-[:HAS_CHUNK]->(:Chunk)-[:MENTIONS]->(:Entity)-[:RELATED_TO]->(:Entity)
 */
@Injectable()
export class KgService {
  private readonly logger = new Logger(KgService.name);

  constructor(private readonly neo4j: Neo4jService) { }

  /**
   * 字段级更新 Document 节点（工单 28）：标题/可见性变化时同步，不重建图。
   *
   * 节点不存在（文档从未进图）时 MATCH 空转，无副作用 —— 不补建，补建出来是一个
   * 没有 Chunk 的空文档节点。
   */
  async updateDocMeta(docId: string, props: Record<string, unknown>): Promise<void> {
    await this.neo4j.run(`MATCH (d:Document {docId: $docId}) SET d += $props`, { docId, props });
  }

  /** 发布幂等入口（对齐 RAG"先删后写"）：先清旧图再构建 */
  async rebuildGraph(input: GraphInput): Promise<void> {
    await this.removeDocGraph(input.docId);
    await this.buildGraph(input);
  }

  /**
   * 构建图谱，按用户指定顺序三步写入：
   * ① Document 节点 + Chunk 节点 + HAS_CHUNK
   * ② Entity 节点（MERGE 按 name+type 去重）+ MENTIONS
   * ③ Entity 间 RELATED_TO
   */
  private async buildGraph({
    docId,
    title,
    chunks,
    extractions,
    visibility,
  }: GraphInput): Promise<void> {
    /**
     * ① 文档节点 → chunk 节点 → HAS_CHUNK
     *
     * 工单 29：归属与可见性必须落在 Document 节点上，否则查询侧无从过滤。
     * 缺失快照时按最保守值写（非公开、无团队、非发布态）——宁可看不见，也不要漏。
     */
    await this.neo4j.run(
      `MERGE (d:Document {docId: $docId})
       SET d.title = $title,
           d.author_id = $authorId,
           d.team_id = $teamId,
           d.status = $status,
           d.is_public = $isPublic
       WITH d
       UNWIND $chunks AS c
       MERGE (chk:Chunk {docId: $docId, chunkIndex: c.index})
       SET chk.content = c.content
       MERGE (d)-[:HAS_CHUNK]->(chk)`,
      {
        docId,
        title,
        authorId: visibility?.authorId ?? null,
        teamId: visibility?.teamId ?? null,
        status: visibility?.status ?? 0,
        isPublic: visibility?.isPublic ?? false,
        chunks: chunks.map((c) => ({ index: c.index, content: c.content })),
      },
    );

    /**
     * ①.5 清掉本文档残留的孤儿 Chunk（工单 34）。
     *
     * 成因：`removeDocGraph` 里 `DETACH DELETE d, c` 若在那次执行时 Chunk 已与 Document
     * 断链，Chunk 就留了下来 —— 它的 docId 仍指向本文档，但没有任何 HAS_CHUNK 父文档。
     * 这些 Chunk 的 MENTIONS 边会永久算进图谱（实测曾有 20 个孤儿带 388 条边）。
     *
     * 放在写入之后：上面的 UNWIND 只 MERGE 本次传入的 `chunkIndex`，
     * 分块数变少时（重新切分）旧的高位 Chunk 会变成孤儿，这一步一并清掉。
     * 只删 Chunk 不删 Entity —— 实体可能被其他文档共享，清孤儿实体是 removeDocGraph 的职责。
     */
    await this.neo4j.run(
      `MATCH (c:Chunk {docId: $docId})
       WHERE NOT EXISTS { (:Document)-[:HAS_CHUNK]->(c) }
       DETACH DELETE c`,
      { docId },
    );

    // ② 实体节点（去重合并）+ Chunk-[:MENTIONS]->Entity
    const mentions = extractions.flatMap((ext, i) =>
      ext.entities.map((e) => ({
        docId,
        chunkIndex: chunks[i].index,
        name: e.name,
        type: e.type,
        description: e.description ?? null,
      })),
    );
    if (mentions.length) {
      await this.neo4j.run(
        /**
         * 工单 29：描述从实体节点下沉到 MENTIONS 边上（每条提及一份）。
         *
         * 原实现 `SET e.description = coalesce(m.description, e.description)` 是后写覆盖：
         * 同一实体在两篇文档里有不同描述时，谁后写谁赢，跨团队读到的就是别人的描述。
         * 现在实体节点不再写 description（保留旧值作兼容读取兜底），查询按可见文档取。
         */
        `UNWIND $mentions AS m
         MATCH (chk:Chunk {docId: m.docId, chunkIndex: m.chunkIndex})
         MERGE (e:Entity {name: m.name, type: m.type})
         MERGE (chk)-[mr:MENTIONS]->(e)
         SET mr.description = coalesce(m.description, mr.description),
             mr.updated_at = timestamp()`,
        { mentions },
      );
    }

    // ③ 实体间 RELATED_TO（relation 存关系属性，动态关系词不建多关系类型）
    const rels = extractions.flatMap((ext) =>
      ext.relations.map((r) => ({
        sourceName: r.source.name,
        sourceType: r.source.type,
        targetName: r.target.name,
        targetType: r.target.type,
        relation: r.relation,
      })),
    );
    if (rels.length) {
      await this.neo4j.run(
        /**
         * 工单 29 + ADR 0001：边上必须记"谁声明过这条关系"。
         *
         * 实体是全局共享的（同名同类型合并），一条关系可能由多篇文档断言。
         * 可见性判定为「`rel.docs` 与可见文档有交集」，所以这里要做的是**累积来源**，
         * 不是覆盖：同一 `(a, relation, b)` 被第二篇文档提及时追加 docId。
         * 旧边（`rel.docs` 为 null）一律不可见（fail-closed），靠重建补齐。
         */
        `UNWIND $rels AS r
         MATCH (a:Entity {name: r.sourceName, type: r.sourceType})
         MATCH (b:Entity {name: r.targetName, type: r.targetType})
         MERGE (a)-[rel:RELATED_TO]->(b)
         ON CREATE SET rel.relation = r.relation, rel.docs = [$docId]
         ON MATCH SET rel.docs =
           CASE
             WHEN rel.docs IS NULL THEN [$docId]
             WHEN $docId IN rel.docs THEN rel.docs
             ELSE rel.docs + $docId
           END`,
        { rels, docId },
      );
    }

    this.logger.log(
      `Neo4j 写图完成 docId=${docId} chunks=${chunks.length} entities=${mentions.length} relations=${rels.length}`,
    );
  }

  /**
   * 删除文档图谱（两步，用户指定顺序）：
   * ① 删 Document + 其 Chunk（DETACH DELETE 连带清理 HAS_CHUNK/MENTIONS）
   * ② 清理孤儿实体：不再被任何 Chunk MENTIONS 的 Entity（跨文档共享实体不受影响）
   */
  async removeDocGraph(docId: string): Promise<void> {
    await this.neo4j.run(
      `MATCH (d:Document {docId: $docId})
       OPTIONAL MATCH (d)-[:HAS_CHUNK]->(c:Chunk)
       DETACH DELETE d, c`,
      { docId },
    );
    await this.neo4j.run(
      `MATCH (e:Entity)
       WHERE NOT EXISTS { ()-[:MENTIONS]->(e) }
       DETACH DELETE e`,
    );
    this.logger.log(`Neo4j 图谱已清理 docId=${docId}`);
  }

  /** —— 以下为图谱只读查询（/kg 检索 API，Cypher 属性子串匹配）—— */

  /**
   * 实体 type 过滤 Cypher 片段（二期工单 07）：
   * person/org 精确匹配；knowledge 归并 tech/location/term/other；其余（含 document）不过滤
   * @param varName Cypher 变量名（如 'e' / 'a' / 'b'）
   */
  private typeCondition(varName: string, type: string | undefined): string {
    if (type === 'person' || type === 'org') return `${varName}.type = $type`;
    if (type === 'knowledge') return `${varName}.type IN ['tech','location','term','other']`;
    return '';
  }

  /**
   * ① 聚合搜索：q 同时匹配实体 name/description 与 RELATED_TO 的 relation/两端实体名
   * type 可选过滤实体与关系（document 类型时图侧返回空，仅 ES docs 生效）
   * docEdges：命中实体关联的文档直连边（Document→Entity 按 (docId, entity) 去重，前端画文档节点与提及边用）
   */
  async searchGraph(
    q: string,
    type: string | undefined,
    limit: number,
    scope?: VisibilityScope,
  ): Promise<{ entities: KgEntityHit[]; edges: KgEdgeRow[]; docEdges: KgDocEdgeRow[] }> {
    // type=document：图侧实体/关系为空，检索结果仅 ES 文档
    if (type === 'document') return { entities: [], edges: [], docEdges: [] };

    const lim = BigInt(limit);
    const params: Record<string, unknown> = {
      q,
      type: type ?? '',
      limit: lim,
      ...visibilityParams(scope),
    };
    /** 工单 29：三个查询各自接可见性；超管时返回 null，条件不拼 */
    const entityVis = entityVisibleClause('e', scope);
    const relationVis = relationVisibleClause('r', scope);
    const entityDocVis = docVisibleClause('vdE', scope);
    const docEdgeVis = docVisibleClause('d', scope);
    const entityCond = this.typeCondition('e', type);
    const entityWhere = `(${entityCond || 'true'})`;
    const aCond = this.typeCondition('a', type);
    const bCond = this.typeCondition('b', type);

    const entities = await this.neo4j.runRead(
      /**
       * 工单 29：实体可见 = 至少一篇可见文档提及；描述取可见文档里最新的一条，
       * 不再直接读实体节点上的全局字段（那是后写覆盖，跨团队会串）。
       */
      `MATCH (e:Entity)
       WHERE (toLower(e.name) CONTAINS toLower($q) OR toLower(coalesce(e.description, '')) CONTAINS toLower($q))
         AND ${entityWhere}
         ${entityVis ? `AND ${entityVis}` : ''}
       OPTIONAL MATCH (vdE:Document)-[:HAS_CHUNK]->(chkE:Chunk)-[mrE:MENTIONS]->(e)
         ${entityDocVis ? `WHERE ${entityDocVis}` : ''}
       WITH e, ${latestDescriptionAgg('mrE', 'chkE')}
       RETURN e.name AS name, e.type AS type,
              ${latestDescriptionOr('e.description')} AS description
       ORDER BY e.name LIMIT $limit`,
      params,
    );
    const edges = await this.neo4j.runRead(
      `MATCH (a:Entity)-[r:RELATED_TO]->(b:Entity)
       WHERE ((toLower(r.relation) CONTAINS toLower($q))
          OR (toLower(a.name) CONTAINS toLower($q))
          OR (toLower(b.name) CONTAINS toLower($q)))
         AND (${aCond || 'true'}) AND (${bCond || 'true'})
         ${relationVis ? `AND ${relationVis}` : ''}
       RETURN a.name AS sourceName, a.type AS sourceType, r.relation AS relation,
              b.name AS targetName, b.type AS targetType
       ORDER BY relation, sourceName LIMIT $limit`,
      params,
    );
    const docEdges = await this.neo4j.runRead(
      `MATCH (d:Document)-[:HAS_CHUNK]->(:Chunk)-[:MENTIONS]->(e:Entity)
       WHERE (toLower(e.name) CONTAINS toLower($q) OR toLower(coalesce(e.description, '')) CONTAINS toLower($q))
         AND ${entityWhere}
         ${docEdgeVis ? `AND ${docEdgeVis}` : ''}
       RETURN DISTINCT d.docId AS docId, d.title AS title, e.name AS entityName, e.type AS entityType
       ORDER BY docId, entityName LIMIT $limit`,
      params,
    );
    return {
      entities: entities as unknown as KgEntityHit[],
      edges: edges as unknown as KgEdgeRow[],
      docEdges: docEdges as unknown as KgDocEdgeRow[],
    };
  }

  /**
   * 按文档取实体子图（供 AI 对话的前置图谱预检使用）。
   *
   * **为什么不用 `searchGraph(q)`**：那是全库按「实体名 CONTAINS 查询词」匹配，
   * 短词会命中大量跨概念实体（2026-10-28 实测「生产」→ 安全生产 / 智能生产 /
   * 生产制造，噪音率 4/5）。本方法把范围限定在**已命中文档提及的实体**内 ——
   * 相关性由文档检索（BM25 + rerank）保证，图谱只负责展开关系。
   *
   * `toString(d.docId)`：兼容 docId 存成数字的历史数据（新数据是字符串）。
   */
  async getSubgraphByDocIds(
    docIds: string[],
    limit: number,
    scope?: VisibilityScope,
  ): Promise<{ entities: KgEntityHit[]; edges: KgEdgeRow[] }> {
    if (docIds.length === 0) return { entities: [], edges: [] };
    const lim = BigInt(limit);
    /** 工单 29：种子来自已过可见性的文档，但向外一跳的边必须按 provenance 再过滤 */
    const relationVis = relationVisibleClause('r', scope);
    const params: Record<string, unknown> = { docIds, limit: lim, ...visibilityParams(scope) };

    /**
     * ① 种子实体：这些文档提及的实体。
     *
     * 描述只能取**种子文档自己**的 MENTIONS 边（工单 29 追加）：实体节点上的
     * `description` 是跨文档共享的全局值，后写覆盖，可能来自别的团队。`$docIds`
     * 的唯一调用方 `AiAgentService.preSearchGraph` 传的是 `ragSearch.search(..., scope)`
     * 的结果，已经过可见性过滤，所以这里不再套 `docVisibleClause`；若将来出现
     * 未过滤的调用方，必须在种子 MATCH 上补 `docVisibleClause('d', scope)`。
     */
    const seeds = (await this.neo4j.runRead(
      `MATCH (d:Document)-[:HAS_CHUNK]->(chkSeed:Chunk)-[mr:MENTIONS]->(e:Entity)
       WHERE toString(d.docId) IN $docIds
       WITH e, ${latestDescriptionAgg('mr', 'chkSeed')}
       RETURN e.name AS name, e.type AS type,
              ${latestDescriptionOr('e.description')} AS description
       ORDER BY name LIMIT $limit`,
      params,
    )) as unknown as KgEntityHit[];

    const names = seeds.map((e) => e.name);
    if (names.length === 0) return { entities: [], edges: [] };

    /**
     * ② 关系：从种子**向外一跳**取边，而不是只找种子之间的边。
     *
     * 踩过的坑：一开始写 `a.name IN $names AND b.name IN $names`，实测
     * 「docs=5 → 实体=20 关系=0」—— 5 篇文档主题各异（钢铁 / 考勤 / 立项），
     * 它们的实体互相孤立，内部根本无边。关系必须允许一端在种子之外。
     */
    const edges = (await this.neo4j.runRead(
      `MATCH (a:Entity)-[r:RELATED_TO]->(b:Entity)
       WHERE (a.name IN $names OR b.name IN $names)
         ${relationVis ? `AND ${relationVis}` : ''}
       RETURN a.name AS sourceName, a.type AS sourceType, r.relation AS relation,
              b.name AS targetName, b.type AS targetType
       ORDER BY relation, sourceName LIMIT $limit`,
      { ...params, names },
    )) as unknown as KgEdgeRow[];

    // ③ 边端点也是图上的节点：补进 entities，否则前端画不出这些边
    const entMap = new Map<string, KgEntityHit>();
    for (const e of seeds) entMap.set(e.name, e);
    for (const r of edges) {
      if (!entMap.has(r.sourceName)) {
        entMap.set(r.sourceName, {
          name: r.sourceName,
          type: r.sourceType,
          description: null,
        });
      }
      if (!entMap.has(r.targetName)) {
        entMap.set(r.targetName, {
          name: r.targetName,
          type: r.targetType,
          description: null,
        });
      }
    }

    return { entities: [...entMap.values()], edges };
  }

  /**
   * ⓪ 全景图谱总览（二期工单 07）：全量节点/边 + 统计 + 类型分布 + 热点 TOP5
   * 不含 Chunk/HAS_CHUNK 层；mentions 边为 Document↔Entity 按 (docId, entity) 去重的直连边
   */
  async getOverview(limit: number, scope?: VisibilityScope): Promise<KgOverview> {
    /** 工单 29：全景图同样按可见性过滤；超管时各条件为 null，查询与改动前一致 */
    const docVis = docVisibleClause('d', scope);
    const docVisO = docVisibleClause('vdO', scope);
    const entityVis = entityVisibleClause('e', scope);
    const relationVis = relationVisibleClause('r', scope);
    const params = visibilityParams(scope);

    const docRows = await this.neo4j.runRead(
      `MATCH (d:Document)
       ${docVis ? `WHERE ${docVis}` : ''}
       RETURN d.docId AS docId, d.title AS title
       ORDER BY d.docId`,
      params,
    );
    /**
     * mentionCount = 覆盖文档数（DISTINCT Document，经 Chunk 中转）
     * relatedCount  = **关系边数**，且按 `name` 聚合（工单 34）
     *
     * 两处偏差都修在这个字段上：
     *
     * ① 原来用 `count(DISTINCT o)`（去重邻居数），而 `/kg/edges?rel=related_to` 的 `total`
     *    数的是边行数。同一对实体双向都有 RELATED_TO 时对不上
     *    （实测「人工智能」去重邻居 19、边 21）。
     *
     * ② 只把 DISTINCT 换成 `count(r)` 还不够：节点是**逐节点**算的，而 `/kg/edges`
     *    按 `a.name = $entity OR b.name = $entity` 查 —— 同一个名字可能挂着多个节点
     *    （实测 15 组同名不同 type，如「大数据」既有 tech 又有 term）。这时逐节点的
     *    边数小于按名字聚合的边数（实测「智能仪器仪表」4 vs 8）。
     *    所以先按 `name` 汇总再取边数，与 edges 接口同口径。
     *
     * 前端用 relatedCount 显示徽标、展开后调 edges 列表，两者必须相等，
     * 否则用户看到「关联 19 个」但列表里有 21 行。
     */
    const entityRows = await this.neo4j.runRead(
      `MATCH (e:Entity)
       ${entityVis ? `WHERE ${entityVis}` : ''}
       OPTIONAL MATCH (vdO:Document)-[:HAS_CHUNK]->(chkO:Chunk)-[mrO:MENTIONS]->(e)
         ${docVisO ? `WHERE ${docVisO}` : ''}
       WITH e, count(DISTINCT vdO) AS mentionCount, ${latestDescriptionAgg('mrO', 'chkO')}
       // 按 name 聚合同名节点的边：先收集 name，再统一数一次
       WITH e, e.name AS name, e.type AS type, e.description AS nodeDesc,
            mentionCount, ${descriptionFromKey()} AS descFromVisible
       OPTIONAL MATCH (an:Entity)-[r:RELATED_TO]-(bn:Entity)
         WHERE an.name = name
         ${relationVis ? `AND ${relationVis}` : ''}
       RETURN name, type,
              coalesce(descFromVisible, nodeDesc) AS description,
              mentionCount, count(DISTINCT r) AS relatedCount`,
      params,
    );
    const relatedRows = await this.neo4j.runRead(
      `MATCH (a:Entity)-[r:RELATED_TO]->(b:Entity)
       ${relationVis ? `WHERE ${relationVis}` : ''}
       RETURN a.name AS sourceName, a.type AS sourceType, r.relation AS relation,
              b.name AS targetName, b.type AS targetType`,
      params,
    );
    const mentionRows = await this.neo4j.runRead(
      `MATCH (d:Document)-[:HAS_CHUNK]->(:Chunk)-[:MENTIONS]->(e:Entity)
       ${docVis ? `WHERE ${docVis}` : ''}
       RETURN DISTINCT d.docId AS docId, e.name AS entityName, e.type AS entityType`,
      params,
    );
    const distRows = await this.neo4j.runRead(
      `MATCH (e:Entity)
       ${entityVis ? `WHERE ${entityVis}` : ''}
       RETURN e.type AS type, count(*) AS count
       ORDER BY count DESC, type`,
      params,
    );

    const docNodes: KgOverviewNode[] = docRows.map((r) => ({
      id: kgNodeId.document(r.docId as string),
      kind: 'document',
      name: (r.title as string) ?? (r.docId as string),
      docId: r.docId as string,
    }));
    const entityRowsWithCount = entityRows.map((r) => ({
      node: {
        id: kgNodeId.entity(r.type as string, r.name as string),
        kind: 'entity' as const,
        name: r.name as string,
        entityType: r.type as string,
        description: (r.description as string | null) ?? null,
      },
      mentionCount: Number(r.mentionCount ?? 0),
      relatedCount: Number(r.relatedCount ?? 0),
    }));
    const allEdges: KgOverviewEdge[] = [
      ...relatedRows.map((r) => ({
        source: kgNodeId.entity(r.sourceType as string, r.sourceName as string),
        target: kgNodeId.entity(r.targetType as string, r.targetName as string),
        kind: 'related' as const,
        relation: (r.relation as string) ?? '',
      })),
      ...mentionRows.map((r) => ({
        source: kgNodeId.document(r.docId as string),
        target: kgNodeId.entity(r.entityType as string, r.entityName as string),
        kind: 'mentions' as const,
      })),
    ];

    // 超限截断：文档节点全保留，实体按提及数降序保留，边仅保留两端均在画布内的
    let truncated = false;
    let kept = entityRowsWithCount;
    if (docNodes.length + kept.length > limit) {
      truncated = true;
      kept = [...kept]
        .sort((a, b) => b.mentionCount - a.mentionCount || b.relatedCount - a.relatedCount)
        .slice(0, Math.max(0, limit - docNodes.length));
    }
    const keepIds = new Set<string>(docNodes.map((n) => n.id));
    for (const k of kept) keepIds.add(k.node.id);
    const edges = allEdges.filter((e) => keepIds.has(e.source) && keepIds.has(e.target));
    const nodes: KgOverviewNode[] = [...docNodes, ...kept.map((k) => k.node)];

    const hotTop5: KgHotEntity[] = [...kept]
      .sort((a, b) => b.mentionCount - a.mentionCount || b.relatedCount - a.relatedCount)
      .slice(0, 5)
      .map((k) => ({
        name: k.node.name,
        entityType: k.node.entityType ?? 'other',
        mentionCount: k.mentionCount,
        relatedCount: k.relatedCount,
      }));

    return {
      nodes,
      edges,
      stats: {
        docNodes: docNodes.length,
        entities: kept.length,
        relatedEdges: allEdges.filter((e) => e.kind === 'related').length,
        mentionEdges: allEdges.filter((e) => e.kind === 'mentions').length,
        tags: 0,
      },
      typeDist: distRows.map((r) => ({ type: r.type as string, count: Number(r.count ?? 0) })),
      hotTop5,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  /** ② 通用节点查询：label 分派 Cypher，q 匹配对应节点属性（空 q=全量），entity 可选 type 过滤，分页 */
  async searchNodes(
    label: 'entity' | 'document' | 'chunk',
    q: string,
    type: string | undefined,
    page: number,
    pageSize: number,
    scope?: VisibilityScope,
  ): Promise<{ total: number; items: KgNodeHit[] }> {
    const skip = (page - 1) * pageSize;
    const params: Record<string, unknown> = {
      q,
      type: type ?? '',
      skip: BigInt(skip),
      limit: BigInt(pageSize),
      ...visibilityParams(scope),
    };
    const hasQ = q.length > 0;
    /** 工单 29：三个 label 各自接可见性（chunk 走所属文档） */
    const docVis = docVisibleClause('d', scope);
    const entityVis = entityVisibleClause('e', scope);

    // 各 label 的 MATCH 变量与 WHERE（仅 entity 支持 type 过滤；条件用括号包裹，防 AND/OR 优先级问题）
    let match: string;
    let where = '';
    if (label === 'entity') {
      match = 'MATCH (e:Entity)';
      const conds: string[] = [];
      if (hasQ) {
        conds.push("(toLower(e.name) CONTAINS toLower($q) OR toLower(coalesce(e.description, '')) CONTAINS toLower($q))");
      }
      if (type) conds.push('e.type = $type');
      if (entityVis) conds.push(entityVis);
      where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    } else if (label === 'document') {
      match = 'MATCH (d:Document)';
      const conds: string[] = [];
      if (hasQ) conds.push('toLower(d.title) CONTAINS toLower($q)');
      if (docVis) conds.push(docVis);
      where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    } else {
      // chunk 没有归属字段，可见性只能经所属文档判断：加一跳 HAS_CHUNK
      const conds: string[] = [];
      if (hasQ) conds.push('toLower(c.content) CONTAINS toLower($q)');
      if (docVis) {
        match = 'MATCH (d:Document)-[:HAS_CHUNK]->(c:Chunk)';
        conds.push(docVis);
      } else {
        match = 'MATCH (c:Chunk)';
      }
      where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    }

    // total 与 items 共用 MATCH/WHERE
    const countRows = await this.neo4j.runRead(`${match} ${where} RETURN count(*) AS total`, params);
    const total = Number(countRows[0]?.total ?? 0);

    /**
     * 工单 29 追加：entity 分支的两处计数与描述都要接可见性。
     * - description 取可见文档 MENTIONS 边上的最新一条（实体节点全局值是后写覆盖）
     * - mentionCount 经 HAS_CHUNK 回到 Document 再过滤，否则不可见文档也算进提及数
     * - relatedCount 与 `searchEdges(related_to)` 同一判据（`rel.docs` provenance），
     *   否则节点显示「关联 21 个」、展开只有 13 条边
     * 分页语义不变：聚合在 WITH 之后，SKIP/LIMIT 仍在 RETURN 末尾。
     */
    const entityDocVis = docVisibleClause('vdE', scope);
    const relationVis = relationVisibleClause('r', scope);
    const returnCypher =
      label === 'entity'
        ? `OPTIONAL MATCH (vdE:Document)-[:HAS_CHUNK]->(chk:Chunk)-[mr:MENTIONS]->(e)
           ${entityDocVis ? `WHERE ${entityDocVis}` : ''}
           WITH e, count(DISTINCT chk) AS mentionCount, ${latestDescriptionAgg('mr', 'chk')}
           // 工单 34：relatedCount 按 name 聚合，与 /kg/edges 同口径（同名不同 type 的节点会合并计数）
           WITH e.name AS name, e.type AS type, e.description AS nodeDesc,
                mentionCount, ${descriptionFromKey()} AS descFromVisible
           OPTIONAL MATCH (an:Entity)-[r:RELATED_TO]-(bn:Entity)
           WHERE an.name = name
           ${relationVis ? `AND ${relationVis}` : ''}
           RETURN name, type,
                  coalesce(descFromVisible, nodeDesc) AS description,
                  mentionCount, count(DISTINCT r) AS relatedCount
           ORDER BY mentionCount DESC, name SKIP $skip LIMIT $limit`
        : label === 'document'
          ? `RETURN d.docId AS docId, d.title AS title
             ORDER BY d.docId SKIP $skip LIMIT $limit`
          : `RETURN c.docId AS docId, c.chunkIndex AS chunkIndex, left(c.content, 200) AS contentPreview
             ORDER BY c.docId, c.chunkIndex SKIP $skip LIMIT $limit`;
    const rows = await this.neo4j.runRead(`${match} ${where} ${returnCypher}`, params);
    const items: KgNodeHit[] = rows.map((r) => ({ label, ...r }));
    return { total, items };
  }

  /** ③ 通用关系查询：rel 分派 Cypher，entity 可选过滤边两端的 Entity 节点（has_chunk 无 Entity 端，忽略），分页 */
  async searchEdges(
    rel: 'related_to' | 'mentions' | 'has_chunk',
    entity: string | undefined,
    page: number,
    pageSize: number,
    scope?: VisibilityScope,
  ): Promise<{ total: number; items: KgEdgeHit[] }> {
    const skip = (page - 1) * pageSize;
    const params: Record<string, unknown> = {
      entity: entity ?? '',
      skip: BigInt(skip),
      limit: BigInt(pageSize),
      ...visibilityParams(scope),
    };
    /** 工单 29：关系按边 provenance 过滤；chunk 侧的关系经所属文档过滤 */
    const relationVis = relationVisibleClause('r', scope);
    const docVis = docVisibleClause('d', scope);
    const and = (...conds: Array<string | false | null | undefined>) => {
      const kept = conds.filter((c): c is string => Boolean(c));
      return kept.length ? `WHERE ${kept.map((c) => `(${c})`).join(' AND ')}` : '';
    };

    const cyphers: Record<typeof rel, { match: string; where: string; ret: string }> = {
      related_to: {
        match: 'MATCH (a:Entity)-[r:RELATED_TO]->(b:Entity)',
        where: and(entity ? 'a.name = $entity OR b.name = $entity' : null, relationVis),
        ret: `RETURN a.name AS sourceName, a.type AS sourceType, r.relation AS relation,
                     b.name AS targetName, b.type AS targetType
              ORDER BY relation, sourceName SKIP $skip LIMIT $limit`,
      },
      mentions: {
        // chunk 自身没有归属，可见性由所属文档决定 → 加一跳
        match: docVis
          ? 'MATCH (d:Document)-[:HAS_CHUNK]->(c:Chunk)-[:MENTIONS]->(e:Entity)'
          : 'MATCH (c:Chunk)-[:MENTIONS]->(e:Entity)',
        where: and(entity ? 'e.name = $entity' : null, docVis),
        ret: `RETURN c.docId AS chunkDocId, c.chunkIndex AS chunkIndex,
                     e.name AS entityName, e.type AS entityType
              ORDER BY chunkDocId, chunkIndex SKIP $skip LIMIT $limit`,
      },
      has_chunk: {
        match: 'MATCH (d:Document)-[:HAS_CHUNK]->(c:Chunk)',
        where: and(docVis),
        ret: `RETURN d.docId AS docId, d.title AS title, c.chunkIndex AS chunkIndex,
                     left(c.content, 200) AS contentPreview
               ORDER BY d.docId, c.chunkIndex SKIP $skip LIMIT $limit`,
      },
    };
    const { match, where, ret } = cyphers[rel];

    const countRows = await this.neo4j.runRead(`${match} ${where} RETURN count(*) AS total`, params);
    const total = Number(countRows[0]?.total ?? 0);
    const rows = await this.neo4j.runRead(`${match} ${where} ${ret}`, params);
    const relLabel = rel === 'related_to' ? 'RELATED_TO' : rel === 'mentions' ? 'MENTIONS' : 'HAS_CHUNK';
    const items: KgEdgeHit[] = rows.map((r) => ({ rel: relLabel, ...r }));
    return { total, items };
  }
}
