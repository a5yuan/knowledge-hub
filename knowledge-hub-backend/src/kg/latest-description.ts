/**
 * 「可见 MENTIONS 边上最新一条描述」的取法（P1 2.4）。
 *
 * ## 原实现的问题
 *
 * 四处查询都写成：
 *
 * ```cypher
 * WITH e, last([x IN collect(mr.description) WHERE x IS NOT NULL]) AS descFromVisible
 * ```
 *
 * `collect()` **不保证产出顺序**（Cypher 规范只承诺「一组值」，没承诺按输入顺序），
 * 所以 `last()` 取到的可能不是最新那条。同一实体被多篇文档提及时，用户读到的描述
 * 会随机在几篇文档的版本之间跳。
 *
 * ## 现实现
 *
 * 单趟聚合，把「排序键 + 描述」打包成一个列表再取 `max()`：
 *
 * ```cypher
 * max(CASE WHEN mr.description IS NOT NULL
 *          THEN [coalesce(mr.updated_at, 0), chk.chunkIndex, mr.description] END)
 * ```
 *
 * - 列表比较是**字典序**：先比写入时间（`mr.updated_at`，`buildGraph` 写边时落的毫秒时间戳），
 *   再比 `chunkIndex` 兜底 —— 同一批写入时同一文档里靠后的分块视为更新。
 * - `CASE` 把空描述折成 `null`，聚合函数忽略 `null`，所以「描述为 null 的提及」不会挤掉
 *   真正有描述的边（原本 `WHERE x IS NOT NULL` 的位置不变，计数语义也不变）。
 * - 历史边没有 `updated_at`（回填前写入的），`coalesce(..., 0)` 让它们排在新边之后：
 *   重新发布过的文档自然胜出，不会读到旧版本。
 *
 * 结果与输入顺序无关，且不额外增加一次图遍历（四个调用点原本各自只有一次 OPTIONAL MATCH）。
 */

/** 聚合结果在 WITH / RETURN 里的默认列名 */
export const LATEST_DESC_KEY = 'descKey';

/**
 * 生成聚合片段，直接放进 WITH 的投影列表：
 * `WITH e, count(DISTINCT vd) AS n, <本函数的输出>`
 *
 * @param rel   MENTIONS 边变量名（需带 `description` / `updated_at` 属性）
 * @param chunk 该边的 Chunk 变量名（提供 `chunkIndex` 兜底排序）
 * @param key   结果列别名，默认 `descKey`
 */
export function latestDescriptionAgg(
  rel: string,
  chunk: string,
  key: string = LATEST_DESC_KEY,
): string {
  return (
    `max(CASE WHEN ${rel}.description IS NOT NULL ` +
    `THEN [coalesce(${rel}.updated_at, 0), ${chunk}.chunkIndex, ${rel}.description] END) AS ${key}`
  );
}

/** 从聚合键里取出描述：无匹配时 key 为 null，`null[2]` 仍是 null */
export function descriptionFromKey(key: string = LATEST_DESC_KEY): string {
  return `${key}[2]`;
}

/**
 * 常见的「边上的最新描述，取不到就退回实体节点全局值」：
 * `coalesce(descKey[2], e.description)`
 */
export function latestDescriptionOr(
  fallback: string,
  key: string = LATEST_DESC_KEY,
): string {
  return `coalesce(${descriptionFromKey(key)}, ${fallback})`;
}
