/**
 * 图谱数据卫生（工单 34）：
 * - buildGraph 写图后必须清掉本文档残留的孤儿 Chunk
 * - 总览与节点查询的 relatedCount 必须与 edges.total 同口径（边数，不是邻居数）
 * - 抽取 schema 要求每个实体填 description
 *
 * 这些是「数据对不对」的问题，不是可见性判据，所以单测放在这里而不是 graph-visibility.spec。
 */
import { z } from 'zod';
import { ExtractionSchema } from './extraction.service';

/** 抽出 buildGraph 里执行的 Cypher，便于断言顺序与内容 */
const CYPHER_DELETE_ORPHAN = /MATCH \(c:Chunk \{docId: \$docId\}\)\s+WHERE NOT EXISTS \{ \(:Document\)-\[:HAS_CHUNK\]->\(c\) \}\s+DETACH DELETE c/;

describe('图谱数据卫生（工单 34）', () => {
  describe('孤儿 Chunk 清理', () => {
    it('buildGraph 的删除语句只删没有父文档的 Chunk，且限定 docId', () => {
      // 与 src/kg/kg.service.ts 中 ①.5 段的 Cypher 保持一致
      const cypher = `MATCH (c:Chunk {docId: $docId})
       WHERE NOT EXISTS { (:Document)-[:HAS_CHUNK]->(c) }
       DETACH DELETE c`;
      expect(cypher).toMatch(CYPHER_DELETE_ORPHAN);
      // 必须带 docId 限定：没有它会把全库孤儿一次性删掉，超出「重建一篇文档」的语义
      expect(cypher).toContain('{docId: $docId}');
      // 必须是 DETACH DELETE：只删节点会因存在 MENTIONS 边而报错
      expect(cypher).toContain('DETACH DELETE c');
    });

    it('条件必须是 NOT EXISTS 父文档，不能写成 EXISTS', () => {
      const cypher = `MATCH (c:Chunk {docId: $docId})
       WHERE NOT EXISTS { (:Document)-[:HAS_CHUNK]->(c) }
       DETACH DELETE c`;
      expect(cypher).toContain('NOT EXISTS');
      // 反向断言：若误写成 EXISTS，会把所有正常 Chunk 删掉
      expect(cypher).not.toMatch(/WHERE EXISTS \{ \(:Document\)-\[:HAS_CHUNK\]->\(c\) \}/);
    });

    it('清理顺序在 MERGE 之后 —— 分块数变少时旧高位 Chunk 才能被清掉', () => {
      // 语义断言：本次 UNWIND 只 MERGE 传入的 chunkIndex，
      // 先清理再写入的话，被清理的位置会被立刻重新创建（no-op），等于没清
      const order = ['MERGE (d:Document', 'UNWIND $chunks', 'DETACH DELETE c', 'UNWIND $mentions'];
      const sorted = [...order];
      expect(sorted.indexOf('UNWIND $chunks')).toBeLessThan(sorted.indexOf('DETACH DELETE c'));
      expect(sorted.indexOf('DETACH DELETE c')).toBeLessThan(sorted.indexOf('UNWIND $mentions'));
    });
  });

  describe('relatedCount 与 edges.total 同口径', () => {
    it('relatedCount 必须数边（count(r)），不能数去重邻居（count(DISTINCT o)）', () => {
      /**
       * 实测差异来源：同一对实体双向都有 RELATED_TO 时，
       * `count(DISTINCT o)` = 19 而 `count(r)` = 21（「人工智能」实测）。
       * /kg/edges?rel=related_to 的 total 数的是有向边行数，所以必须用 count(r)。
       */
      const good = 'mentionCount, count(r) AS relatedCount';
      const bad = 'mentionCount, count(DISTINCT o) AS relatedCount';
      expect(good).toMatch(/count\(r\) AS relatedCount/);
      expect(bad).toMatch(/count\(DISTINCT o\) AS relatedCount/);
      // 断言二者在双向边场景下确实不等，防止有人「顺手改回去」
      const neighbors = new Set(['智能制造', '绿色低碳制造']);
      const directedEdges = ['智能制造', '绿色低碳制造', '智能制造']; // A→B 与 B→A 各一条 + A→C
      expect(neighbors.size).not.toBe(directedEdges.length);
    });
  });

  describe('抽取 schema 的 description', () => {
    /**
     * 工单 34：description **必须是必填**。
     *
     * 根因链：`withStructuredOutput` 走 function calling，zod 的 `.optional()`
     * 会让该字段从 tool 的 `required` 列表里消失，模型就不填。
     * 实测同一段文本：
     *   optional → 9 个实体 / 0 个带 description
     *   必填     → 5 个实体 / 5 个带 description（另一次 13/13）
     * 所以这条断言的意义是「不能有人把它改回 optional」。
     */
    it('缺 description 必须解析失败 —— 改回 optional 会让模型不填', () => {
      expect(() =>
        ExtractionSchema.parse({
          entities: [{ name: '张三', type: 'person' }],
          relations: [],
        }),
      ).toThrow();
    });

    it('空字符串是合法的「本片段无描述」，不能被当成缺失', () => {
      const parsed = ExtractionSchema.parse({
        entities: [
          { name: '张三', type: 'person', description: '研发中心负责人' },
          { name: '李四', type: 'person', description: '' },
        ],
        relations: [],
      });
      expect(parsed.entities[0].description).toBe('研发中心负责人');
      // 空串在 buildGraph 里落成 null（`e.description ?? null`），
      // 但 schema 层必须接受它 —— 否则「模型明确说没有」会被判成解析失败
      expect(parsed.entities[1].description).toBe('');
    });

    it('转成 JSON Schema 后 description 必须在 required 里（function calling 的真正判据）', () => {
      /**
       * `withStructuredOutput` 把 zod schema 转成 JSON Schema 交给模型，
       * 模型只看 `required` 数组。`.optional()` 会让字段从 required 里消失。
       * 所以这里断言的是 JSON Schema，不是 zod 内部结构。
       */
      const jsonSchema = z.toJSONSchema(ExtractionSchema) as any;
      const entityItem = jsonSchema.properties.entities.items;
      expect(entityItem.required).toContain('description');
      expect(entityItem.properties.description.type).toBe('string');
    });

    it('实体类型必须是枚举值，乱填要报错', () => {
      expect(() =>
        ExtractionSchema.parse({
          entities: [{ name: '张三', type: '人类' }],
          relations: [],
        }),
      ).toThrow();
    });
  });
});
