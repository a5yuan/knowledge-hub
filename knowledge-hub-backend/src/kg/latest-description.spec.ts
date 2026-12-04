import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  LATEST_DESC_KEY,
  descriptionFromKey,
  latestDescriptionAgg,
  latestDescriptionOr,
} from './latest-description';

/**
 * P1 2.4 回归：描述必须按「写入时间 → chunkIndex」确定性取最新，
 * 不能再依赖 `collect()` 的产出顺序。
 */
describe('latest-description', () => {
  it('聚合片段带上时间戳与 chunkIndex 两个排序键，空描述不参与比较', () => {
    const expr = latestDescriptionAgg('mr', 'chk');
    expect(expr).toContain('max(CASE WHEN mr.description IS NOT NULL');
    expect(expr).toContain('coalesce(mr.updated_at, 0)');
    expect(expr).toContain('chk.chunkIndex');
    expect(expr).toContain(`AS ${LATEST_DESC_KEY}`);
    // 不能用 collect —— 它的顺序才是这段时间不确定的根因
    expect(expr).not.toContain('collect');
  });

  it('别名可覆盖（同一查询里取两次最新描述时避免撞列名）', () => {
    expect(latestDescriptionAgg('mr', 'chk', 'recentDesc')).toContain(
      'AS recentDesc',
    );
  });

  it('取描述 = 聚合键的第 3 项', () => {
    expect(descriptionFromKey()).toBe(`${LATEST_DESC_KEY}[2]`);
    expect(latestDescriptionOr('e.description')).toBe(
      `coalesce(${LATEST_DESC_KEY}[2], e.description)`,
    );
  });

  /**
   * 结构守卫：四处查询曾经各写一份 `last([x IN collect(...)])`，
   * 修完一处漏三处是最可能的重犯方式，所以直接对源码断言。
   */
  describe('kg.service.ts 不再出现顺序不定的取法', () => {
    const source = readFileSync(join(__dirname, 'kg.service.ts'), 'utf8');

    it('没有 last(collect(...))', () => {
      expect(source).not.toMatch(/last\(\s*\[[^\]]*collect\(/);
      expect(source).not.toMatch(/last\(\s*collect\(/);
    });

    it('MENTIONS 边写入时记录 updated_at（最新判定的第一排序键）', () => {
      expect(source).toMatch(
        /MERGE \(chk\)-\[mr:MENTIONS\]->\(e\)[\s\S]{0,200}mr\.updated_at = timestamp\(\)/,
      );
    });
  });
});
