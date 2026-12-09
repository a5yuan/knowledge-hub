import { DocumentService, fileTypeFromFileName } from './document.service';
import type { KhDocument } from './entities/document.entity';

/**
 * 列表补字段（文件类型 / 上传人 / 解析状态）。
 *
 * 前端文档管理页三列此前恒为「—」：`GET /document` 只返回 PG 主表字段。
 * 这三个字段全部来自查询（不是存储）：
 * - 文件类型 / 解析状态 ← Mongo `document_content`（source_file_name / parse_state）
 * - 上传人 ← PG `kh_user`（author_id → username）
 *
 * 硬约束：整页一次批量查询，**禁止 N+1**。本组用例锁住「每页只查一次」这条底线，
 * 并覆盖扩展名推导、姓名映射、缺记录时的 null 兜底与 `_meta` 耗时字段。
 */

interface ContentRow {
  documentId: string;
  parse_state?: string;
  source_file_name?: string;
}

function doc(over: Partial<KhDocument> & { id: string }): KhDocument {
  return {
    title: '标题',
    summary: null,
    category_id: null,
    folder_id: null,
    author_id: null,
    team_id: null,
    is_public: false,
    status: 1,
    file_size: null,
    created_at: new Date('2026-01-01'),
    updated_at: new Date('2026-01-01'),
    ...over,
  } as unknown as KhDocument;
}

function makeService(opts: { items: KhDocument[]; contents: ContentRow[]; users: unknown[] }) {
  const qb = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    getManyAndCount: jest.fn().mockResolvedValue([opts.items, opts.items.length]),
  };
  const documentRepo = { createQueryBuilder: jest.fn().mockReturnValue(qb) };
  const contentModel = {
    find: jest.fn().mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(opts.contents),
      }),
    }),
  };
  const userRepo = { find: jest.fn().mockResolvedValue(opts.users) };
  const tagsService = { getTagIdsByDocuments: jest.fn().mockResolvedValue(new Map()) };

  const svc = new DocumentService(
    documentRepo as never,
    {} as never, // reviewRepo
    contentModel as never,
    {} as never, // fileService
    {} as never, // rustfs
    {} as never, // mq
    {} as never, // vectorIndex
    {} as never, // docIndex
    {} as never, // kg
    { get: jest.fn().mockReturnValue(undefined) } as never, // config
    tagsService as never,
    {} as never, // operation
    userRepo as never,
    {} as never, // teamService
  );
  return { svc, documentRepo, contentModel, userRepo, tagsService };
}

describe('DocumentService.findAll 补三列（批量、非 N+1）', () => {
  it('一次 Mongo 查询 + 一次用户查询覆盖整页（不逐条查）', async () => {
    const items = [
      doc({ id: '1', author_id: 'u1' }),
      doc({ id: '2', author_id: 'u1' }),
      doc({ id: '3', author_id: 'u2' }),
    ];
    const { svc, contentModel, userRepo } = makeService({ items, contents: [], users: [] });

    await svc.findAll({} as never);

    expect(contentModel.find).toHaveBeenCalledTimes(1);
    // documentId 是 camelCase 的 `$in`，整页 id 一次性传入
    expect(contentModel.find).toHaveBeenCalledWith({
      documentId: { $in: ['1', '2', '3'] },
      deleted: false,
    });
    expect(userRepo.find).toHaveBeenCalledTimes(1);
    // 作者去重后一次 In()
    const where = (userRepo.find.mock.calls[0][0] as { where: { id: unknown } }).where;
    expect(where.id).toBeDefined();
  });

  it('三个字段正确回填：file_type / owner_name / parse_state', async () => {
    const items = [
      doc({ id: '1', author_id: 'u1' }),
      doc({ id: '2', author_id: 'u2' }),
      doc({ id: '3', author_id: 'ghost' }),
    ];
    const { svc } = makeService({
      items,
      contents: [
        { documentId: '1', source_file_name: '钢铁行业数字化转型实施指南.pdf', parse_state: 'success' },
        { documentId: '2', source_file_name: 'RULES.PDF', parse_state: 'pending' },
      ],
      users: [
        { id: 'u1', username: 'admin', real_name: '系统管理员' },
        { id: 'u2', username: 'reviewer', real_name: '' },
      ],
    });

    const res = await svc.findAll({} as never);

    expect(res.items[0]).toMatchObject({
      file_type: 'pdf',
      owner_name: '系统管理员',
      parse_state: 'success',
    });
    // real_name 为空串 → 回落 username；大小写扩展名统一小写
    expect(res.items[1]).toMatchObject({
      file_type: 'pdf',
      owner_name: 'reviewer',
      parse_state: 'pending',
    });
    // 作者不在 kh_user + 无 content 记录 → 均为 null，但字段仍存在（向后兼容的「新增」）
    expect(res.items[2]).toMatchObject({
      file_type: null,
      owner_name: null,
      parse_state: null,
    });
    expect(res.items[2]).toHaveProperty('file_type');
    expect(res.items[2]).toHaveProperty('owner_name');
    expect(res.items[2]).toHaveProperty('parse_state');
  });

  it('在线文档（有 content 记录但无 source_file_name）→ file_type 为 null', async () => {
    const items = [doc({ id: '1', author_id: null })];
    const { svc } = makeService({
      items,
      contents: [{ documentId: '1', parse_state: 'pending' }],
      users: [],
    });

    const res = await svc.findAll({} as never);

    expect(res.items[0].file_type).toBeNull();
    expect(res.items[0].owner_name).toBeNull();
    expect(res.items[0].parse_state).toBe('pending');
  });

  it('返回 _meta 耗时字段（mongoQueryMs / userJoinMs 为数字）', async () => {
    const { svc } = makeService({
      items: [doc({ id: '1', author_id: 'u1' })],
      contents: [{ documentId: '1', parse_state: 'success' }],
      users: [{ id: 'u1', username: 'admin', real_name: null }],
    });

    const res = await svc.findAll({} as never);

    expect(res._meta).toEqual({
      mongoQueryMs: expect.any(Number),
      userJoinMs: expect.any(Number),
    });
  });

  it('空页 → 不发起任何批量查询，仍返回同形状的 _meta', async () => {
    const { svc, contentModel, userRepo } = makeService({
      items: [],
      contents: [],
      users: [],
    });

    const res = await svc.findAll({} as never);

    expect(contentModel.find).not.toHaveBeenCalled();
    expect(userRepo.find).not.toHaveBeenCalled();
    expect(res).toMatchObject({
      items: [],
      total: 0,
      _meta: { mongoQueryMs: expect.any(Number), userJoinMs: expect.any(Number) },
    });
  });

  it('原有字段不被改动（title / author_id / tag_ids 仍原样返回）', async () => {
    const items = [doc({ id: '1', title: '原标题', author_id: 'u1' })];
    const { svc } = makeService({ items, contents: [], users: [] });

    const res = await svc.findAll({} as never);

    expect(res.items[0]).toMatchObject({ id: '1', title: '原标题', author_id: 'u1', tag_ids: [] });
  });
});

describe('fileTypeFromFileName', () => {
  it.each([
    ['钢铁行业数字化转型实施指南.pdf', 'pdf'],
    ['a.PDF', 'pdf'],
    ['archive.Tar.GZ', 'gz'],
    ['no-extension', null],
    ['', null],
    [null, null],
    [undefined, null],
    ['.gitignore', null], // 点开头没有扩展名
    ['trailing.', null], // 点结尾
    ['  spaced.txt  ', 'txt'], // 首尾空白先 trim
  ])('%s → %s', (input, expected) => {
    expect(fileTypeFromFileName(input as string | null | undefined)).toBe(expected);
  });
});
