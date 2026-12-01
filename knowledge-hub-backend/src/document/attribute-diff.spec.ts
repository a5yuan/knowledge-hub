import { ATTRIBUTE_FIELDS, diffAttributeChanges, type AttributeSnapshot } from './attribute-diff';

const base: AttributeSnapshot = {
  title: '项目立项与审批流程',
  summary: '摘要',
  category_id: '7514302224751661056',
  author_id: '1000000000000000001',
  team_id: '8000000000000000002',
  is_public: false,
  status: 1,
};

describe('属性变更判定（工单 28）', () => {
  it('没变 → 空数组（不会触发索引更新）', () => {
    expect(diffAttributeChanges(base, { ...base })).toEqual([]);
  });

  it('改团队 → 命中 team_id', () => {
    expect(diffAttributeChanges(base, { ...base, team_id: '8000000000000000001' })).toEqual([
      'team_id',
    ]);
  });

  it('改作者 → 命中 author_id（可见性规则 1 的判据，索引里存了副本）', () => {
    expect(diffAttributeChanges(base, { ...base, author_id: '1000000000000000003' })).toEqual([
      'author_id',
    ]);
    expect(diffAttributeChanges({ ...base, author_id: null }, base)).toEqual(['author_id']);
  });

  it('目录不在判定范围内（三套索引都没有 folder_id，同步它只会发空更新）', () => {
    const moved = { ...base, folder_id: '7514302224751661000' } as unknown as AttributeSnapshot;
    expect(diffAttributeChanges(base, moved)).toEqual([]);
    expect(ATTRIBUTE_FIELDS).not.toContain('folder_id');
  });

  it('改公开性 → 命中 is_public（false 与 true 都要能识别，不能用真值判断）', () => {
    expect(diffAttributeChanges(base, { ...base, is_public: true })).toEqual(['is_public']);
    expect(diffAttributeChanges({ ...base, is_public: true }, base)).toEqual(['is_public']);
  });

  it('多字段同时变 → 全部列出', () => {
    const after = { ...base, title: '新标题', status: 3 };
    expect(diffAttributeChanges(base, after)).toEqual(['title', 'status']);
  });

  it('null ↔ 值的切换算变更（清空团队也要同步）', () => {
    expect(diffAttributeChanges(base, { ...base, team_id: null })).toEqual(['team_id']);
  });

  it('正文不在判定范围内（正文变更走重建，不走字段更新）', () => {
    // 快照里根本没有 content 字段；这条断言防止有人后来把正文塞进来
    expect(Object.keys(base)).not.toContain('content');
  });
});
