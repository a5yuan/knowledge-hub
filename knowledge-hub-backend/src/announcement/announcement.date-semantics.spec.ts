/**
 * 公告时间语义回归（ADR 0007 / 工单 25 D1：按天）。
 *
 * 这组测试钉的是**生成出来的 SQL**，不是查库结果 —— 因为最容易犯的错不是逻辑写错，
 * 而是「不小心用回 `CURRENT_DATE` / `NOW()`」：那种错在开发机上恰好是对的
 * （开发者就在 UTC+8，session 也可能被本地化），到 UTC 容器里才炸，
 * 而且是「晚 8 小时才出现」「多挂 8 小时」这种没人会立刻发现的表现。
 *
 * 所以这里的断言是：**只要 SQL 里出现 `CURRENT_DATE` 或裸 `NOW()` 比较，就红**。
 */
import { BUSINESS_TIMEZONE, BUSINESS_TODAY_SQL, businessDateOf } from '../common/utils/business-date';

describe('业务日期表达式', () => {
  it('今天必须按业务时区换算，不能依赖 session 时区', () => {
    expect(BUSINESS_TODAY_SQL).toBe(`(NOW() AT TIME ZONE '${BUSINESS_TIMEZONE}')::date`);
    expect(BUSINESS_TIMEZONE).toBe('Asia/Shanghai');
  });

  it('绝对时刻 → 业务日期，用 AT TIME ZONE 而不是直接 ::date', () => {
    // 直接 `publish_time::date` 会按 session 时区（UTC）取日，与上海差 8 小时
    expect(businessDateOf('publish_time')).toBe(
      `(publish_time AT TIME ZONE '${BUSINESS_TIMEZONE}')::date`,
    );
    expect(businessDateOf('publish_time')).not.toBe('publish_time::date');
  });
});

describe('announcement.service 的查询条件', () => {
  // 用源码断言而不是跑查询：本工单要防的是「有人把 SQL 改回去」，
  // 而跑查询需要真实 PG，且「今天」是动态值，很难构造出稳定的边界用例。
  const raw = require('node:fs').readFileSync(
    require('node:path').join(__dirname, 'announcement.service.ts'),
    'utf8',
  );

  /**
   * 剥掉注释再断言。
   *
   * 源码的注释里**故意**写着「不能用 `CURRENT_DATE`」来解释原因 —— 直接对原文
   * 断言 `not.toContain('CURRENT_DATE')` 会被自己的注释绊倒。要检查的是**代码**，
   * 不是解释。
   */
  const source = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');

  it('过期判断用 >= 今天（当天仍可见），不是 > 今天', () => {
    expect(source).toContain('a.expire_time >= ${BUSINESS_TODAY_SQL}');
    // 反例：写成 > 会让「最后有效日 = 今天」的公告当天就消失
    expect(source).not.toMatch(/a\.expire_time\s*>\s*\$\{BUSINESS_TODAY_SQL\}/);
  });

  it('发布判断用 <= 今天（当天即可见）', () => {
    expect(source).toContain('a.publish_time <= ${BUSINESS_TODAY_SQL}');
  });

  it('不能残留 CURRENT_DATE 或裸 NOW() 的时间比较', () => {
    expect(source).not.toContain('CURRENT_DATE');
    // 原来的写法 `expire_time > NOW()` / `publish_time <= NOW()` 必须已清除
    expect(source).not.toMatch(/a\.(expire_time|publish_time)\s*(>|<)[=]?\s*NOW\(\)/);
  });

  it('新建公告的 publish_time 用业务日期，不是 NOW()', () => {
    expect(source).toContain('publish_time: () => BUSINESS_TODAY_SQL');
    expect(source).not.toContain("publish_time: () => 'NOW()'");
  });
});
