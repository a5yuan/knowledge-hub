import { Logger } from '@nestjs/common';
import { DocumentService } from './document.service';
import type { KhDocument } from './entities/document.entity';

/**
 * 属性同步的日志语义（工单 28）。
 *
 * 为什么单独测：syncIndexAttributes 逐索引 try/catch，索引失败只记 ERROR 后继续。
 * 原来循环结束后**无条件**打一条「属性同步完成」—— 值班 grep 这一句会以为全绿，
 * 而实际上 kh_chunk 或 Neo4j 已经掉队。失败与完成必须在日志里互斥。
 *
 * 这些用例不依赖真实 ES/Neo4j：只断言 Logger 收到的内容。
 */

const DOC = {
  id: '7532992098002276352',
  title: '紫晶项目预算审批（团队内）',
  summary: '摘要',
  category_id: null,
  folder_id: null,
  author_id: '1000000000000000001',
  team_id: '8000000000000000002',
  is_public: false,
  status: 1,
} as unknown as KhDocument;

function makeService(overrides: {
  docIndex?: { updateMeta: jest.Mock };
  vectorIndex?: { updateChunkMeta: jest.Mock };
  kg?: { updateDocMeta: jest.Mock };
}): DocumentService {
  const config = { get: jest.fn().mockReturnValue(undefined) };
  return new DocumentService(
    {} as never, // documentRepo
    {} as never, // reviewRepo
    {} as never, // contentModel
    {} as never, // fileService
    {} as never, // rustfs
    {} as never, // mq
    (overrides.vectorIndex ?? { updateChunkMeta: jest.fn() }) as never,
    (overrides.docIndex ?? { updateMeta: jest.fn() }) as never,
    (overrides.kg ?? { updateDocMeta: jest.fn() }) as never,
    config as never,
    {} as never, // tagsService
    {} as never, // operation
    {} as never, // userRepo
  );
}

/** 调私有方法：测试只关心它对外产生的日志 */
function sync(
  svc: DocumentService,
  changed: Parameters<DocumentService['syncIndexAttributes']>[1],
  tags?: string[],
): Promise<void> {
  return (svc as unknown as {
    syncIndexAttributes: (
      doc: KhDocument,
      changed: Parameters<DocumentService['syncIndexAttributes']>[1],
      tags?: string[],
    ) => Promise<void>;
  }).syncIndexAttributes(DOC, changed, tags);
}

describe('DocumentService.syncIndexAttributes 日志语义（工单 28）', () => {
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('全部成功 → 打「属性同步完成」，不打「部分失败」', async () => {
    const svc = makeService({
      docIndex: { updateMeta: jest.fn().mockResolvedValue(true) },
      vectorIndex: { updateChunkMeta: jest.fn().mockResolvedValue({ updated: 1, took: 1 }) },
      kg: { updateDocMeta: jest.fn().mockResolvedValue(undefined) },
    });

    await sync(svc, ['author_id', 'team_id']);

    const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('属性同步完成');
    expect(logged).not.toContain('部分失败');
  });

  it('某个索引抛错 → 不打「完成」，改打「部分失败」并列出失败索引', async () => {
    const svc = makeService({
      docIndex: { updateMeta: jest.fn().mockResolvedValue(true) },
      vectorIndex: { updateChunkMeta: jest.fn().mockRejectedValue(new Error('es down')) },
      kg: { updateDocMeta: jest.fn().mockResolvedValue(undefined) },
    });

    await sync(svc, ['author_id']);

    const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).not.toContain('属性同步完成');
    expect(logged).toContain('属性同步部分失败');
    expect(logged).toContain('kh_chunk');
    // 失败项仍要有一条 ERROR，带 index 与原因
    const errored = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain('属性同步失败 index=kh_chunk');
  });

  it('tags 同步时日志的 fields 里带上 tags（它不是 AttributeField，但确实同步了）', async () => {
    const svc = makeService({
      docIndex: { updateMeta: jest.fn().mockResolvedValue(true) },
      vectorIndex: { updateChunkMeta: jest.fn() },
      kg: { updateDocMeta: jest.fn() },
    });

    await sync(svc, [], ['知识图谱']);

    const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('fields=tags');
  });
});

/**
 * 工单 35：创建即发布必须投递索引。
 *
 * REVIEW_ENABLED=false 时 POST /document 可以带 status=1 —— 文档落库即「已发布」。
 * 原实现只写 PG，不投 rag/kg/search 任何一条消息，索引永远是空的，且对账都无从追溯。
 */
describe('DocumentService.create 创建即发布投递（工单 35）', () => {
  function makeCreateService(status: number) {
    const mq = { publish: jest.fn().mockResolvedValue(undefined) };
    const contentModel = {
      create: jest.fn().mockResolvedValue({ _id: { toString: () => 'content-id' } }),
      findOne: jest.fn().mockResolvedValue({ content: '' }),
    };
    const saved = {
      id: '7533717223832031232',
      title: '创建即发布',
      status,
      author_id: '1000000000000000001',
      team_id: null,
      is_public: false,
      publish_time: status === 1 ? new Date() : null,
    };
    const documentRepo = {
      create: jest.fn((input: Record<string, unknown>) => input),
      save: jest.fn().mockResolvedValue(saved),
    };
    const tagsService = {
      replaceDocumentTags: jest.fn(),
      getTagIdsByDocuments: jest.fn().mockResolvedValue(new Map()),
      getTagNamesByDocument: jest.fn().mockResolvedValue([]),
    };
    const operation = { record: jest.fn().mockResolvedValue(undefined) };
    const config = { get: jest.fn().mockReturnValue(undefined) };
    const svc = new DocumentService(
      documentRepo as never,
      {} as never, // reviewRepo
      contentModel as never,
      {} as never, // fileService
      {} as never, // rustfs
      mq as never,
      {} as never, // vectorIndex
      {} as never, // docIndex
      {} as never, // kg
      config as never,
      tagsService as never,
      operation as never,
      {} as never, // userRepo
    );
    return { svc, mq };
  }

  it('status=1 → 投 rag、kg 与 search 快照三条消息', async () => {
    const { svc, mq } = makeCreateService(1);

    await svc.create({ title: '创建即发布', status: 1 } as never, undefined);

    const keys = mq.publish.mock.calls.map((c) => c[0]);
    expect(keys).toEqual(expect.arrayContaining(['rag', 'kg', 'document.index']));
  });

  it('status=0 → 不投递任何索引消息', async () => {
    const { svc, mq } = makeCreateService(0);

    await svc.create({ title: '草稿' } as never, undefined);

    expect(mq.publish).not.toHaveBeenCalled();
  });
});

/**
 * 工单 35：空正文不得通过审核。
 *
 * 判据必须与两条索引管线一致（`parse_state === 'success'` 且正文非空）。
 * 否则「审核通过 → 已发布 → 管线跳过 → 检索查不到」，审核人却以为发布成功了。
 * 实测过的真实场景：4 篇空正文文档走完 approve，三套索引里一个分块都没有。
 */
describe('DocumentService.approve 空正文守卫（工单 35）', () => {
  function makeApproveService(content: { parse_state: string; content: string } | null) {
    const mq = { publish: jest.fn().mockResolvedValue(undefined) };
    const doc = {
      id: '7533717223832031232',
      title: '待审核文档',
      status: 2, // STATUS_PENDING_REVIEW
      author_id: '1000000000000000001',
      team_id: null,
      is_public: false,
      publish_time: null,
    };
    const documentRepo = {
      findOne: jest.fn().mockResolvedValue({ ...doc }),
      save: jest.fn().mockImplementation((d) => Promise.resolve(d)),
    };
    const contentModel = { findOne: jest.fn().mockResolvedValue(content) };
    const operation = { record: jest.fn().mockResolvedValue(undefined) };
    const snowflake = { generate: jest.fn().mockReturnValue('rid') };
    const svc = new DocumentService(
      documentRepo as never,
      {
        // settleReview 会先 findOne 出待审记录再 update
        findOne: jest.fn().mockResolvedValue({ id: 'review-1', document_id: '7533717223832031232' }),
        update: jest.fn().mockResolvedValue(undefined),
        save: jest.fn().mockResolvedValue(undefined),
        insert: jest.fn().mockResolvedValue(undefined),
      } as never, // reviewRepo
      contentModel as never,
      {} as never, // fileService
      {} as never, // rustfs
      mq as never,
      {} as never, // vectorIndex
      {} as never, // docIndex
      {} as never, // kg
      { get: jest.fn().mockReturnValue(undefined) } as never,
      {
        getTagIdsByDocuments: jest.fn().mockResolvedValue(new Map()),
        getTagNamesByDocument: jest.fn().mockResolvedValue([]),
      } as never,
      operation as never,
      {} as never, // userRepo
    );
    // settleReview 用到 snowflake，这里不需要它真的跑，但方法可能引用；保持对象可用即可
    void snowflake;
    return { svc, mq, documentRepo };
  }

  const cases: Array<[string, { parse_state: string; content: string } | null]> = [
    ['正文记录不存在', null],
    ['parse_state=pending（在线文档没走文件解析）', { parse_state: 'pending', content: '' }],
    ['parse_state=success 但正文是空串', { parse_state: 'success', content: '' }],
    ['parse_state=success 但正文只有空白字符', { parse_state: 'success', content: '   \n\t ' }],
    ['parse_state=failed（解析失败）', { parse_state: 'failed', content: '' }],
  ];

  for (const [name, content] of cases) {
    it(`${name} → 拒绝审核并提示补正文`, async () => {
      const { svc, mq } = makeApproveService(content);

      await expect(svc.approve('7533717223832031232', {} as never, undefined)).rejects.toThrow(
        /正文为空或未解析成功/,
      );
      // 关键：必须一条消息都不投递 —— 否则索引侧又会写出一个空文档快照
      expect(mq.publish).not.toHaveBeenCalled();
    });
  }

  it('parse_state=success 且有正文 → 正常通过并投递三条消息', async () => {
    const { svc, mq } = makeApproveService({
      parse_state: 'success',
      content: '# 标题\n\n有正文的文档。',
    });

    await svc.approve('7533717223832031232', {} as never, undefined);

    const keys = mq.publish.mock.calls.map((c) => c[0]);
    expect(keys).toEqual(expect.arrayContaining(['rag', 'kg', 'document.index']));
  });
});
