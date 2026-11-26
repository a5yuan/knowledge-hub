import { stripHeadingOrdinals } from './context-text';

/**
 * 上下文文本清洗的单测。
 *
 * 这里钉住的是「章节序号不能被模型当成引用编号」这条约束的两侧：
 * 该剥的必须剥掉（真实文档结构），不该动的必须原样（内容里的编号、无序号标题）。
 */
describe('stripHeadingOrdinals（剥离标题序号，避免与 [n] 混淆）', () => {
  it('剥掉中文序号标题（真实文档结构）', () => {
    const doc = [
      '# 项目立项与审批流程',
      '',
      '## 一、发起',
      '立项由需求方发起。',
      '',
      '## 三、预算审批',
      '- 预算不超过 50 万元的立项，由部门负责人审批。',
    ].join('\n');

    expect(stripHeadingOrdinals(doc)).toBe(
      [
        '# 项目立项与审批流程',
        '',
        '## 发起',
        '立项由需求方发起。',
        '',
        '## 预算审批',
        '- 预算不超过 50 万元的立项，由部门负责人审批。',
      ].join('\n'),
    );
  });

  it('剥掉阿拉伯序号与全角点', () => {
    expect(stripHeadingOrdinals('### 1. 环境搭建')).toBe('### 环境搭建');
    expect(stripHeadingOrdinals('### 2．环境搭建')).toBe('### 环境搭建');
  });

  it('无序号标题原样返回', () => {
    expect(stripHeadingOrdinals('## 预算审批')).toBe('## 预算审批');
    expect(stripHeadingOrdinals('# 项目立项与审批流程')).toBe('# 项目立项与审批流程');
  });

  it('标题里的年份不当作序号（没有分隔符）', () => {
    expect(stripHeadingOrdinals('## 2026 年规划')).toBe('## 2026 年规划');
  });

  it('小数点版本号不被误切', () => {
    expect(stripHeadingOrdinals('## 1.5 版本说明')).toBe('## 1.5 版本说明');
  });

  it('不动正文里的有序列表（那是内容，不是标题）', () => {
    const text = '## 清单\n1. 账号开通\n2. 环境搭建\n';
    expect(stripHeadingOrdinals(text)).toBe(text);
  });

  it('空串安全', () => {
    expect(stripHeadingOrdinals('')).toBe('');
  });

  it('剥掉序号后不残留多余空格', () => {
    expect(stripHeadingOrdinals('##   三、  预算审批')).toBe('## 预算审批');
  });
});
