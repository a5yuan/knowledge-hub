import { isNoisyEntityName } from './entity-filter';

/**
 * 实体名质量判据的单测（工单 26 §B）。
 *
 * 两组断言同等重要：**该拦的必须拦住**（真实脏数据），**不该拦的一个都不能拦**
 * （`3D岗位` / `5G` / 百分比 / 单字实体都是有意放行的）。
 */
describe('isNoisyEntityName（数量短语被当成实体）', () => {
  it('拦住 2026-11-01 实测到的全部 6 条脏数据', () => {
    const dirty = ['1 家', '15 家左右', '2026 年', '30 家以上', '6 个左右', '30 个以上'];
    for (const name of dirty) {
      expect(isNoisyEntityName(name)).toBe(true);
    }
  });

  it('拦住无空格写法', () => {
    expect(isNoisyEntityName('1家')).toBe(true);
    expect(isNoisyEntityName('2026年')).toBe(true);
  });

  it('不拦带数字的专名（数字开头但有语义）', () => {
    expect(isNoisyEntityName('3D岗位')).toBe(false);
    expect(isNoisyEntityName('5G')).toBe(false);
    expect(isNoisyEntityName('3D 岗位机器换人率')).toBe(false);
  });

  it('不拦百分比指标（需产品判断，工单 26 明确先放行）', () => {
    expect(isNoisyEntityName('55%')).toBe(false);
    expect(isNoisyEntityName('40%')).toBe(false);
  });

  it('不拦单字实体（云/端/边 在云计算语境下有意义）', () => {
    expect(isNoisyEntityName('云')).toBe(false);
    expect(isNoisyEntityName('端')).toBe(false);
    expect(isNoisyEntityName('边')).toBe(false);
  });

  it('不拦正文里的正常实体', () => {
    for (const name of ['PMO', 'CTO', '立项申请单', '高炉', '项目管理台账', '生产流程']) {
      expect(isNoisyEntityName(name)).toBe(false);
    }
  });

  it('空名与纯空白判为噪声', () => {
    expect(isNoisyEntityName('')).toBe(true);
    expect(isNoisyEntityName('   ')).toBe(true);
  });

  it('数量短语后面跟实质内容的不拦', () => {
    expect(isNoisyEntityName('1 家供应商')).toBe(false);
    expect(isNoisyEntityName('30 个以上场景')).toBe(false);
  });
});
