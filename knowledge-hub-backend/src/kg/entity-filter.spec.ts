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

/**
 * 第二组脏数据来自「加制度类抽取指引」之后（工单 26 §遗留）。
 *
 * 加了指引后制度文档实体数涨 2~8.5 倍，但模型顺带把**薪资条款的口径**也抽成实体：
 * `30 元/次`（餐补标准）、`1.5 倍工资` / `2 倍工资` / `3 倍工资`（加班工资倍数）。
 * 旧判据只认「数字+量词」结尾，这两种写法都漏了。
 *
 * 原则不变：**整名就是口径**才拦，后面还带实质内容的放行。
 */
describe('isNoisyEntityName（费率与倍数口径被当成实体）', () => {
  it('拦住计费单价（元/次）', () => {
    expect(isNoisyEntityName('30 元/次')).toBe(true);
    expect(isNoisyEntityName('30元/次')).toBe(true);
    expect(isNoisyEntityName('50 元/人/天')).toBe(true);
    expect(isNoisyEntityName('50 元 / 人 / 天')).toBe(true);
  });

  it('拦住工资倍数', () => {
    expect(isNoisyEntityName('1.5 倍工资')).toBe(true);
    expect(isNoisyEntityName('2 倍工资')).toBe(true);
    expect(isNoisyEntityName('3倍工资')).toBe(true);
    expect(isNoisyEntityName('1.5 倍')).toBe(true);
  });

  it('口径后面跟实质内容的不拦', () => {
    expect(isNoisyEntityName('30 元/次的餐补')).toBe(false);
    expect(isNoisyEntityName('1.5 倍工资标准')).toBe(false);
  });

  it('不误伤制度文档里的真实体', () => {
    for (const name of [
      '加班餐补',
      '直属主管',
      '调休',
      '每员工月度餐补上限',
      '公开',
      '内部',
      '机密',
      'IT 服务台',
      'OA 系统',
      '考勤与加班餐补制度',
      '20:00',
    ]) {
      expect(isNoisyEntityName(name)).toBe(false);
    }
  });
});
