import {
  docVisibleClause,
  entityVisibleClause,
  relationVisibleClause,
  visibilityParams,
} from './graph-visibility';
import type { VisibilityScope } from '../es/visibility-scope';

const scope: VisibilityScope = {
  userId: '1000000000000000003',
  teamIds: ['8000000000000000002'],
  isAdmin: false,
  canReview: false,
};

describe('图谱可见性判据（工单 29）', () => {
  describe('docVisibleClause', () => {
    it('普通用户：三条分支与 PG/ES 判据一一对应', () => {
      const clause = docVisibleClause('d', scope)!;
      expect(clause).toContain('d.author_id = $visUserId');
      expect(clause).toContain('d.status = 1');
      expect(clause).toContain('d.is_public = true');
      expect(clause).toContain('d.team_id IN $visTeamIds');
      expect(clause).toContain('$visCanReview');
    });

    it('超管免过滤', () => {
      expect(docVisibleClause('d', { ...scope, isAdmin: true })).toBeNull();
    });

    it('没有作用域时免过滤（内部重建路径）', () => {
      expect(docVisibleClause('d', undefined)).toBeNull();
    });
  });

  describe('entityVisibleClause', () => {
    it('实体可见性走「可见文档 → Chunk → MENTIONS」路径', () => {
      const clause = entityVisibleClause('e', scope)!;
      expect(clause).toContain('EXISTS');
      expect(clause).toContain('(vd:Document)-[:HAS_CHUNK]->(:Chunk)-[:MENTIONS]->(e)');
      expect(clause).toContain('vd.author_id = $visUserId');
    });

    it('超管不拼条件', () => {
      expect(entityVisibleClause('e', { ...scope, isAdmin: true })).toBeNull();
    });
  });

  describe('relationVisibleClause', () => {
    it('关系可见性按 rel.docs 交集判定（ADR 0001 边级 provenance）', () => {
      const clause = relationVisibleClause('r', scope)!;
      expect(clause).toContain('r.docs IS NOT NULL');
      expect(clause).toContain('vd.docId IN r.docs');
      expect(clause).toContain('vd.status = 1');
    });

    it('没有 provenance 的旧边在条件里被显式排除（fail-closed）', () => {
      // 少了这一条，旧边会因为 NULL 比较被静默放过
      expect(relationVisibleClause('r', scope)).toContain('r.docs IS NOT NULL');
    });
  });

  describe('visibilityParams', () => {
    it('按作用域映射参数名', () => {
      expect(visibilityParams(scope)).toEqual({
        visUserId: '1000000000000000003',
        visTeamIds: ['8000000000000000002'],
        visCanReview: false,
      });
    });

    it('缺失作用域时给最保守默认值', () => {
      expect(visibilityParams(undefined)).toEqual({
        visUserId: '',
        visTeamIds: [],
        visCanReview: false,
      });
    });
  });
});
