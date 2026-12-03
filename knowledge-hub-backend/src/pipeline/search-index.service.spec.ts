import { Logger } from '@nestjs/common';
import { SearchIndexService } from './search-index.service';
import type { DocumentIndexPayload } from '../mq/mq.service';

/**
 * 工单 35：归档竞态的 fail-closed 守卫。
 *
 * 复现顺序（实测 2026-12-02 02:22:36）：
 *   approve 投递 kh_document 快照 → archive 同步 clearThreeIndexes（快照尚不存在，删除是 no-op）
 *   → 快照消息随后到达，把 status=1 的快照写回去，归档文档继续被检索到。
 * 守卫要求：写入前回查 PG，非「已发布且未删除」就丢弃，并清掉可能存在的旧快照。
 */

const PAYLOAD: DocumentIndexPayload = {
  docId: '7533717226117926912',
  title: '[E2E] 已归档制度-v1',
  summary: null,
  content: '',
  tags: null,
  authorId: '1000000000000000001',
  categoryId: null,
  teamId: null,
  status: 1, // 消息里的旧状态：投递时还是已发布
  isPublic: false,
  wordCount: 0,
  publishTime: null,
  publishedAt: '2026-12-02T02:22:36.565Z',
};

function makeService(pgRow: { id: string; status: number } | null) {
  const mq = { consume: jest.fn() };
  const docIndex = {
    indexDocument: jest.fn().mockResolvedValue(undefined),
    removeDoc: jest.fn().mockResolvedValue(undefined),
  };
  const documentRepo = { findOne: jest.fn().mockResolvedValue(pgRow) };
  const svc = new SearchIndexService(mq as never, docIndex as never, documentRepo as never);
  return { svc, docIndex, documentRepo };
}

function run(svc: SearchIndexService): Promise<void> {
  return (
    svc as unknown as { process: (p: DocumentIndexPayload) => Promise<void> }
  ).process(PAYLOAD);
}

describe('SearchIndexService 写入前校验 PG 状态（工单 35）', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('PG 已发布 → 正常写入快照', async () => {
    const { svc, docIndex } = makeService({ id: PAYLOAD.docId, status: 1 });

    await run(svc);

    expect(docIndex.indexDocument).toHaveBeenCalledWith(PAYLOAD);
    expect(docIndex.removeDoc).not.toHaveBeenCalled();
  });

  it('先删后写：归档清理已执行，晚到的快照消息必须被拒', async () => {
    const { svc, docIndex } = makeService({ id: PAYLOAD.docId, status: 3 });

    // archive 已经清过一次（顺序正是竞态现场：删除先于消息到达）
    await docIndex.removeDoc(PAYLOAD.docId);
    await run(svc);

    expect(docIndex.indexDocument).not.toHaveBeenCalled();
    // fail-closed：即使旧快照残留也要删掉，不能只做到「不写」
    expect(docIndex.removeDoc).toHaveBeenCalledTimes(2);
  });

  it('PG 查不到（已软删）→ 丢弃写入并清理快照', async () => {
    const { svc, docIndex } = makeService(null);

    await run(svc);

    expect(docIndex.indexDocument).not.toHaveBeenCalled();
    expect(docIndex.removeDoc).toHaveBeenCalledWith(PAYLOAD.docId);
  });
});
