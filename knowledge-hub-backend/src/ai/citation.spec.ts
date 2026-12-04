import {
  CitationStreamFilter,
  findInvalidCitations,
  stripCitationMarkers,
} from './citation';

/**
 * 工单 24 P0 的纯函数单测。
 *
 * 为什么这两个值得测：编排层的其它逻辑都要起后端 + 打模型才能验，
 * 而这两个是「答案文本 → 判定」的纯函数，越界引用又恰好是已确认的真缺陷，
 * 不测等于把唯一能确定的部分也交给运气。
 */
describe('stripCitationMarkers（注入历史时剥离旧编号）', () => {
  it('剥掉数字标记', () => {
    expect(stripCitationMarkers('加班餐补上限 500 元 [1]。')).toBe(
      '加班餐补上限 500 元 。',
    );
  });

  it('剥掉多个标记，保留正文与其它方括号', () => {
    expect(stripCitationMarkers('A [1] B [12] C [备注]')).toBe(
      'A  B  C [备注]',
    );
  });

  it('剥掉 web 局部编号 [W1]', () => {
    expect(stripCitationMarkers('钢材价格回升（来源: 某某网）[W2]')).toBe(
      '钢材价格回升（来源: 某某网）',
    );
  });

  it('不误伤四位以上数字（年份等）', () => {
    expect(stripCitationMarkers('编号 [1234] 与 [2026]')).toBe(
      '编号 [1234] 与 [2026]',
    );
  });

  it('剥掉多编号组与全角标记（G3 4.4.4：旧实现漏掉这些形态）', () => {
    expect(stripCitationMarkers('甲 [1,3] 乙 [2、4] 丙【5】')).toBe('甲  乙  丙');
  });

  it('幂等：连续调用两次结果相同', () => {
    const once = stripCitationMarkers('文本 [1] [W3] 结束');
    expect(stripCitationMarkers(once)).toBe(once);
  });
});

describe('findInvalidCitations（越界引用编号检测）', () => {
  it('全部合法时返回空数组', () => {
    expect(findInvalidCitations('甲 [1] 乙 [2]', 2)).toEqual([]);
  });

  it('只有 1 条来源却引 [3] —— s05 实测到的那一例', () => {
    expect(findInvalidCitations('试用期为 6 个月 [3]。', 1)).toEqual([3]);
  });

  it('混合合法与越界，只报越界的并升序去重', () => {
    expect(findInvalidCitations('[1] [9] [2] [9] [0]', 3)).toEqual([0, 9]);
  });

  it('来源为 0 时任何数字标记都算越界', () => {
    expect(findInvalidCitations('结论 [1]', 0)).toEqual([1]);
  });

  it('空答案返回空数组', () => {
    expect(findInvalidCitations('', 5)).toEqual([]);
  });

  it('[Wn] 走 web 局部编号映射，不计入越界', () => {
    expect(findInvalidCitations('（来源: 某某）[W1]', 0)).toEqual([]);
  });

  it('多编号组里的越界编号也要报（G3 4.4.4 实测到的那一例：[1,3] + 1 条来源）', () => {
    expect(findInvalidCitations('上限 600 元 [1]\n[1,3]', 1)).toEqual([3]);
    expect(findInvalidCitations('甲 [1、3] 乙 [2,9]', 2)).toEqual([3, 9]);
    expect(findInvalidCitations('甲【3】乙 [ 4 ]', 1)).toEqual([3, 4]);
  });
});

describe('CitationStreamFilter（流式丢弃越界编号）', () => {
  const mk = (max: number | (() => number)) => {
    const get = typeof max === 'function' ? max : () => max;
    return new CitationStreamFilter(get);
  };

  it('合法编号原样下发', () => {
    expect(mk(2).push('试用期 6 个月 [1]。')).toBe('试用期 6 个月 [1]。');
  });

  it('越界编号在下发前就被丢掉，正文不动', () => {
    const f = mk(1);
    expect(f.push('试用期 6 个月 [3]。')).toBe('试用期 6 个月 。');
  });

  it('编号被拆在两个 delta 里也能判出来', () => {
    const f = mk(1);
    expect(f.push('试用期 [')).toBe('试用期 ');
    expect(f.push('3] 结束')).toBe(' 结束');
  });

  it('拆分时合法编号不丢', () => {
    const f = mk(3);
    expect(f.push('见 [')).toBe('见 ');
    expect(f.push('2] 段')).toBe('[2] 段');
  });

  it('[备注]、[W1] 这类不算引用，原样放行', () => {
    const f = mk(0);
    expect(f.push('[备注] [W1]')).toBe('[备注] [W1]');
  });

  it('合法时多编号组原样下发，不做任何改写', () => {
    expect(mk(3).push('资料 [1,3] 与 [2、3]')).toBe('资料 [1,3] 与 [2、3]');
  });

  it('组内部分越界：只摘掉越界编号，保留合法引用（G3 4.4.4）', () => {
    const f = mk(1);
    expect(f.push('上限 600 元 [1,3]')).toBe('上限 600 元 [1]');
    expect(f.droppedCount).toBe(1);
    expect(f.droppedList).toEqual([3]);
  });

  it('组内全部越界：整组丢弃并逐个计数', () => {
    const f = mk(1);
    expect(f.push('甲 [2,3] 乙【4】 丙 [ 5 ]')).toBe('甲  乙 丙 ');
    expect(f.droppedCount).toBe(4);
    expect(f.droppedList).toEqual([2, 3, 4, 5]);
  });

  it('全角标记与带空格标记：合法保留、越界摘掉', () => {
    expect(mk(2).push('甲【2】乙')).toBe('甲【2】乙');
    const f = mk(1);
    expect(f.push('甲【3】乙 [ 2 ]')).toBe('甲乙 ');
  });

  it('多编号组被拆在两个 delta 里也能判出来', () => {
    const f = mk(1);
    expect(f.push('上限 [1,')).toBe('上限 ');
    expect(f.push('3] 元')).toBe('[1] 元');
  });

  it('四位数字（年份）不会被当成引用标记', () => {
    const f = mk(1);
    expect(f.push('2026 年 [2026] 计划')).toBe('2026 年 [2026] 计划');
    expect(f.droppedCount).toBe(0);
  });

  it('合法上限实时变化：先来的越界、后来的合法', () => {
    let max = 0;
    const f = mk(() => max);
    expect(f.push('甲 [1]')).toBe('甲 ');
    max = 2;
    expect(f.push('乙 [1]')).toBe('乙 [1]');
  });

  it('统计被丢掉的越界编号个数（否则无法区分「没编」和「编了被吞」）', () => {
    const f = mk(1);
    f.push('甲 [2] 乙 [3] 丙 [1]');
    expect(f.droppedCount).toBe(2);
  });

  it('合法上限为 0 时，每个编号都计入丢弃', () => {
    const f = mk(0);
    f.push('[1] [2]');
    expect(f.droppedCount).toBe(2);
  });

  it('flush 吐出未闭合的残留（否则末字被吞）', () => {
    const f = mk(1);
    expect(f.push('尾巴 [')).toBe('尾巴 ');
    expect(f.flush()).toBe('[');
    expect(f.flush()).toBe('');
  });

  it('纯文本多 chunk 拼接后与原文一致', () => {
    const f = mk(5);
    const parts = ['结论：', '试用期', '为 6 个月', '。'];
    const out = parts.map((p) => f.push(p)).join('') + f.flush();
    expect(out).toBe('结论：试用期为 6 个月。');
  });
});
