/**
 * 图谱可见性判据（工单 29、ADR 0001）。
 *
 * 抽成纯函数的原因：判据必须与 `es/visibility-scope.ts` 的 `buildVisibilityFilter` 语义
 * 一一对应，三处各写一遍必然漂移。这里只产出 Cypher 片段与参数，不做查询。
 *
 * 约定：节点别名上的属性名与 PG 列名一致（`author_id` / `team_id` / `status` / `is_public`），
 * 由图谱写入侧（`KgService.buildGraph`）从消息负载落库。
 */
import type { VisibilityScope } from '../es/visibility-scope';

/** Cypher 参数（与 `$visUserId` / `$visTeamIds` / `$visCanReview` 对应） */
export interface GraphVisibilityParams {
  visUserId: string;
  visTeamIds: string[];
  visCanReview: boolean;
  /** 允许直接并进 `Record<string, unknown>` 的 Cypher 参数对象 */
  [key: string]: unknown;
}

/**
 * 文档节点的可见性表达式。
 *
 * 返回 `null` 表示**免过滤**（超管，或调用方没有作用域——内部重建路径）。
 * 返回字符串时直接拼进 `WHERE`。
 */
export function docVisibleClause(alias: string, scope?: VisibilityScope): string | null {
  if (!scope || scope.isAdmin) return null;
  return (
    `(${alias}.author_id = $visUserId` +
    ` OR (${alias}.status = 1 AND (${alias}.is_public = true OR ${alias}.team_id IN $visTeamIds))` +
    ` OR ($visCanReview AND ${alias}.status = 2))`
  );
}

/** 实体可见：至少有一篇可见文档的分块提及过它 */
export function entityVisibleClause(entityAlias: string, scope?: VisibilityScope): string | null {
  const clause = docVisibleClause('vd', scope);
  if (!clause) return null;
  return (
    `EXISTS { MATCH (vd:Document)-[:HAS_CHUNK]->(:Chunk)-[:MENTIONS]->(${entityAlias}) ` +
    `WHERE ${clause} }`
  );
}

/**
 * 关系可见：`rel.docs` 里至少有一个 docId 属于可见文档（ADR 0001 的边级 provenance）。
 *
 * 没有 provenance 的旧边一律不可见 —— fail-closed。重建（`rebuild-kg` / 重放 kg 队列）
 * 会把 `rel.docs` 补上；在此之前图谱看起来"变空"是预期行为，不是故障。
 */
export function relationVisibleClause(relAlias: string, scope?: VisibilityScope): string | null {
  const clause = docVisibleClause('vd', scope);
  if (!clause) return null;
  return (
    `EXISTS { MATCH (vd:Document) ` +
    `WHERE ${relAlias}.docs IS NOT NULL AND vd.docId IN ${relAlias}.docs AND ${clause} }`
  );
}

/** 按作用域生成参数；`scope` 缺失时给安全默认值（全部不可见） */
export function visibilityParams(scope?: VisibilityScope): GraphVisibilityParams {
  return {
    visUserId: scope?.userId ?? '',
    visTeamIds: scope?.teamIds ?? [],
    visCanReview: scope?.canReview ?? false,
  };
}
