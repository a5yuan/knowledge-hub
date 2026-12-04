import { ConfigService } from '@nestjs/config';
import { ExtractionService } from './extraction.service';

/**
 * 工单 26：制度类文档被模型整篇判成「无可抽取内容」时的补抽行为。
 *
 * 只钉**外部可观察的行为**：调用几次、第二次带不带补抽指令、最终返回什么。
 * 不打真实模型（慢且不确定），
 * 用 `chain` 桩替掉 `getChain()` 的产物（它已初始化时直接返回，不读配置）。
 */
describe('ExtractionService.extract（零产出补抽）', () => {
  function makeService(responses: Array<{ entities: unknown[]; relations: unknown[] }>) {
    const service = new ExtractionService({ get: () => undefined } as unknown as ConfigService);
    const invoke = jest.fn();
    for (const r of responses) invoke.mockResolvedValueOnce(r);
    // 预置 chain：getChain() 见 chain 已存在即返回，不会去校验 API key 配置
    (service as unknown as { chain: unknown }).chain = { invoke };
    return { service, invoke };
  }

  const entity = (name: string) => ({
    name,
    type: 'term' as const,
    description: `${name} 的描述`,
  });

  it('第一次就有实体时只调用一次（补抽不进入正常路径）', async () => {
    const { service, invoke } = makeService([
      { entities: [entity('加班餐补')], relations: [] },
    ]);

    const out = await service.extract('加班需提前在 OA 系统提交申请');

    expect(out.entities).toHaveLength(1);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('第一次零产出时带补抽指令再要一次，并采用补抽结果', async () => {
    const { service, invoke } = makeService([
      { entities: [], relations: [] },
      { entities: [entity('直属主管'), entity('加班餐补')], relations: [] },
    ]);

    const out = await service.extract('加班需经直属主管审批通过后方可计入加班时长');

    expect(out.entities.map((e) => e.name)).toEqual(['直属主管', '加班餐补']);
    expect(invoke).toHaveBeenCalledTimes(2);
    // 第二次的系统提示必须带补抽指令，否则 temperature=0 重跑等于原样空返回
    const secondSystemPrompt = invoke.mock.calls[1][0][0].content as string;
    expect(secondSystemPrompt).toContain('上一次对这段文本的抽取结果是 0 个实体');
  });

  it('两次都为空的文本只消耗两次调用，返回空结果而不抛错', async () => {
    const { service, invoke } = makeService([
      { entities: [], relations: [] },
      { entities: [], relations: [] },
    ]);

    const out = await service.extract('## 一、适用范围');

    expect(out.entities).toHaveLength(0);
    expect(out.relations).toHaveLength(0);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('只被噪声过滤清空的块也走补抽（过滤后为 0 与模型返回 0 同样不可用）', async () => {
    const { service, invoke } = makeService([
      { entities: [entity('600 元'), entity('1.5 倍工资')], relations: [] },
      { entities: [entity('调休')], relations: [] },
    ]);

    const out = await service.extract('休息日加班优先安排调休');

    expect(out.entities.map((e) => e.name)).toEqual(['调休']);
    expect(invoke).toHaveBeenCalledTimes(2);
  });
});
