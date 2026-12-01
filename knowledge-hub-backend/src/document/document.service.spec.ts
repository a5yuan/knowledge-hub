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
