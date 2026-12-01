/**
 * 文档「属性变更」判定（工单 28、ADR 0002）。
 *
 * 为什么单独抽出来：`update()` 里既要做审计摘要（给人看），又要决定是否通知索引
 * （给检索用）。两者判据不同 —— 审计关心「改了什么」，索引关心「哪些字段在索引里有副本」。
 * 混在一起写，迟早会出现「审计记了但索引没跟」或者反过来。
 *
 * 这里只列**索引里存了副本**的字段：正文不在其中（正文变化走重建，不走字段更新）。
 *
 * `author_id` 必须在列：它是可见性规则 1（本人文档）的判据，ES 与 Neo4j 都存了副本。
 * 漏掉它，改作者之后索引里仍是旧作者 —— 旧作者继续按「本人文档」看到这篇。
 *
 * `folder_id` 刻意不在列：三套索引都没有这个字段（`grep -rn folder_id src/es src/kg`
 * 零命中），列在这里只会发一次空更新。目录变更的审计摘要由 `describeDocumentChanges`
 * 单独负责 —— 那是另一个用途，别把 `snapshotOf` 里的 folder_id 一起删了。
 */
export const ATTRIBUTE_FIELDS = [
  'title',
  'summary',
  'category_id',
  'author_id',
  'team_id',
  'is_public',
  'status',
] as const;

export type AttributeField = (typeof ATTRIBUTE_FIELDS)[number];

export interface AttributeSnapshot {
  title: string | null;
  summary: string | null;
  category_id: string | null;
  author_id: string | null;
  team_id: string | null;
  is_public: boolean;
  status: number;
}

/** 返回发生变化的字段名（与 ES / Neo4j 中的字段名一致，便于直接拼更新体） */
export function diffAttributeChanges(
  before: AttributeSnapshot,
  after: AttributeSnapshot,
): AttributeField[] {
  return ATTRIBUTE_FIELDS.filter((field) => before[field] !== after[field]);
}
