import { filterCitedSources } from './citation';

/**
 * 引用过滤（11 号工单阶段6，工程债 5.2 抽成纯函数后首次可直测）。
 *
 * 决定「data-sources 下发哪几条」。三个回退分支都是**故意的**：
 * 无标记 / 过滤后为空 → 回退全量（宁可多给来源，也别让用户看到空引用块）。
 * 这条兜底一旦被「优化」掉，没有标编号的回答就会丢失全部来源。
 */
describe('filterCitedSources', () => {
  const kb = (ref: string) => ({
    kind: 'knowledge' as const,
    title: ref,
    ref,
  });
  const web = (url: string) => ({ kind: 'web' as const, title: url, url });
  const graph = (ref: string) => ({ kind: 'graph' as const, title: ref, ref });

  it('无任何标记 → 回退全量（现状兜底，不能让来源凭空消失）', () => {
    const drafts = [kb('doc-1'), kb('doc-2')];
    const out = filterCitedSources('一段没有任何编号的回答。', drafts);
    expect(out).toHaveLength(2);
    // index 是登记顺序（1-based）
    expect(out.map((s) => s.index)).toEqual([1, 2]);
  });

  it('空答案 → 回退全量', () => {
    expect(filterCitedSources('', [kb('doc-1')])).toHaveLength(1);
  });

  it('空引用池 → 返回空数组', () => {
    expect(filterCitedSources('答案 [1]', [])).toEqual([]);
  });

  it('只保留被 [n] 引用的知识库来源', () => {
    const drafts = [kb('doc-1'), kb('doc-2'), kb('doc-3')];
    const out = filterCitedSources('依据甲 [1]，依据丙 [3]。', drafts);
    expect(out.map((s) => s.index)).toEqual([1, 3]);
  });

  it('图谱来源与知识库同池编号，同样按 [n] 过滤', () => {
    const drafts = [kb('doc-1'), graph('graph:甲->审批->乙')];
    const out = filterCitedSources('文档 [1] 与图谱 [2]。', drafts);
    expect(out).toHaveLength(2);
    const onlyGraph = filterCitedSources('只有图谱 [2]。', drafts);
    expect(onlyGraph).toHaveLength(1);
    expect(onlyGraph[0].kind).toBe('graph');
  });

  it('web 来源按 [Wk] 局部编号映射到全局 index', () => {
    const drafts = [kb('doc-1'), web('https://a.example.com/x')];
    // W1 是 web 的局部第 1 条 → 全局 index 2
    const out = filterCitedSources('文档 [1] 与网页 [W1]。', drafts);
    expect(out.map((s) => s.kind)).toEqual(['knowledge', 'web']);
  });

  it('web 来源也可按 (来源: 域名) 命中（半角括号，与 SYSTEM_PROMPT 约定的格式一致）', () => {
    const drafts = [kb('doc-1'), web('https://a.example.com/x')];
    const out = filterCitedSources('据某网报道 (来源: a.example.com)。', drafts);
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('web');
  });

  /**
   * ⚠️ 既有行为（不是本重构引入）：`(来源: ...)` 的探测只认**半角** `(`。
   * 中文回答里模型常写全角 `（来源: ...）`，那种形态不算 domain hint，
   * 于是「只标了全角来源、没标 [Wk]」的 web 来源会被过滤掉，然后靠
   * `kept.length === 0` 的回退兜底把全量放回来 —— 结果多下发了知识库来源。
   *
   * 断言现状而不是断言「应该」：这是重构安全网，改行为要另开单子。
   */
  it('全角（来源: ...）不触发 domain hint（既有行为，仅记录）', () => {
    const drafts = [kb('doc-1'), web('https://a.example.com/x')];
    const out = filterCitedSources('据某网报道（来源: a.example.com）。', drafts);
    // 无 [n] / [Wk] / 半角 domain hint → 走「无标记回退全量」
    expect(out).toHaveLength(2);
  });

  it('引用了但过滤结果为空 → 回退全量（编号全越界时不至于空引用块）', () => {
    const drafts = [kb('doc-1')];
    // 只有 [9]，越界 → kept 为空 → 回退全量
    const out = filterCitedSources('依据 [9]。', drafts);
    expect(out).toHaveLength(1);
  });

  it('越界编号与合法编号混写：保留合法的那条', () => {
    const drafts = [kb('doc-1'), kb('doc-2')];
    const out = filterCitedSources('甲 [1] 乙 [7]。', drafts);
    expect(out.map((s) => s.index)).toEqual([1]);
  });
});
