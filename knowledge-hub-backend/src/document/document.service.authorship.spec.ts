import { Logger } from '@nestjs/common';
import { DocumentService } from './document.service';
import type { AuthUser } from '../auth/interfaces/auth-user.interface';

/**
 * 工单 36：署名字段（author_id / create_by）不得由请求体决定。
 *
 * 漏洞原貌：`author_id: dto.author_id ?? user?.userId` —— 任何登录用户都能替别人署名。
 * `author_id` 又是可见性规则 1（本人文档）的判据，伪造它等于伪造访问权，同时也是审计栽赃。
 *
 * 期望语义：
 * - 不传 → author_id = operated_by = 当前用户
 * - 传自己 → 等价于不传
 * - 传别人 → 仅 admin（代传），且被署名者必须真实存在；否则 403 / 400
 * - create_by 不再取请求体（强制 = 真实操作人）
 */

const ADMIN_ID = '1000000000000000001';
const USER_ID = '1000000000000000002';
const OTHER_ID = '7505815429877600256';

function authUser(userId: string, roles: string[]): AuthUser {
  return {
    userId,
    username: userId === ADMIN_ID ? 'admin' : 'user',
    realName: null,
    email: null,
    avatar: null,
    roles,
  };
}

const admin = authUser(ADMIN_ID, ['ROLE_ADMIN', 'ROLE_USER']);
const normalUser = authUser(USER_ID, ['ROLE_USER']);

interface Harness {
  svc: DocumentService;
  documentRepo: {
    create: jest.Mock;
    save: jest.Mock;
    findOne: jest.Mock;
    update: jest.Mock;
  };
  contentModel: { create: jest.Mock; findOne: jest.Mock; updateOne: jest.Mock };
  userRepo: { findOne: jest.Mock };
  rustfs: { upload: jest.Mock; publicUrl: jest.Mock };
  mq: { publish: jest.Mock };
  operation: { record: jest.Mock };
}

/**
 * @param existingAuthorIds 视为「存在且未删除」的用户ID集合（userRepo.findOne 的返回值由它决定）
 */
function makeService(existingAuthorIds: string[] = [ADMIN_ID, USER_ID, OTHER_ID]): Harness {
  const documentRepo = {
    create: jest.fn((input: Record<string, unknown>) => ({ ...input })),
    save: jest.fn((doc: unknown) => Promise.resolve(doc)),
    findOne: jest.fn().mockResolvedValue(null),
    update: jest.fn().mockResolvedValue(undefined),
  };
  const contentModel = {
    create: jest.fn().mockResolvedValue({ _id: { toString: () => 'content-id' } }),
    findOne: jest.fn().mockResolvedValue({ content: '' }),
    updateOne: jest.fn().mockResolvedValue(undefined),
  };
  // 作者有效性校验走这里：findOne 命中即「存在且未删除」
  const userRepo = {
    findOne: jest.fn(({ where }: { where: { id: string } }) =>
      Promise.resolve(existingAuthorIds.includes(where.id) ? { id: where.id } : null),
    ),
  };
  const rustfs = {
    upload: jest.fn().mockResolvedValue(undefined),
    publicUrl: jest.fn().mockReturnValue('http://storage/x'),
  };
  const mq = { publish: jest.fn().mockResolvedValue(undefined) };
  const operation = { record: jest.fn().mockResolvedValue(undefined) };

  const svc = new DocumentService(
    documentRepo as never,
    {} as never, // reviewRepo
    contentModel as never,
    {} as never, // fileService
    rustfs as never,
    mq as never,
    {} as never, // vectorIndex
    {} as never, // docIndex
    {} as never, // kg
    { get: jest.fn().mockReturnValue(undefined) } as never, // config
    {
      replaceDocumentTags: jest.fn(),
      getTagIdsByDocuments: jest.fn().mockResolvedValue(new Map()),
      getTagNamesByDocument: jest.fn().mockResolvedValue([]),
    } as never,
    operation as never,
    userRepo as never,
    {} as never, // teamService（工单 31：写操作授权只在拒绝分支用到）
  );

  return { svc, documentRepo, contentModel, userRepo, rustfs, mq, operation };
}

/** upload() 要的文件对象（只用到这几个字段） */
function fakeFile(): Express.Multer.File {
  return {
    originalname: 'test.md',
    mimetype: 'text/markdown',
    size: 12,
    buffer: Buffer.from('# hi'),
  } as unknown as Express.Multer.File;
}

/** 从 documentRepo.save 的入参里取出实际落库的署名三字段 */
function savedAuthorship(documentRepo: Harness['documentRepo']) {
  const saved = documentRepo.save.mock.calls[0][0] as {
    author_id: string | null;
    operated_by: string | null;
    create_by: string | null;
  };
  return {
    author_id: saved.author_id,
    operated_by: saved.operated_by,
    create_by: saved.create_by,
  };
}

describe('DocumentService 署名权限（工单 36）', () => {
  beforeEach(() => {
    // create() 里会打日志；静音，避免污染测试输出
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  // ---------------- create() ----------------

  describe('create()', () => {
    it('不传 author → author_id = operated_by = create_by = 当前用户', async () => {
      const { svc, documentRepo } = makeService();

      await svc.create({ title: '普通自传' } as never, normalUser);

      expect(savedAuthorship(documentRepo)).toEqual({
        author_id: USER_ID,
        operated_by: USER_ID,
        create_by: USER_ID,
      });
    });

    it('非 admin 传自己的 author_id → 放行，operated_by = 自己', async () => {
      const { svc, documentRepo } = makeService();

      await svc.create({ title: '自传', author_id: USER_ID } as never, normalUser);

      expect(savedAuthorship(documentRepo)).toEqual({
        author_id: USER_ID,
        operated_by: USER_ID,
        create_by: USER_ID,
      });
    });

    it('非 admin 传别人的 author_id → 403，且一条文档都不落库', async () => {
      const { svc, documentRepo, contentModel } = makeService();

      await expect(
        svc.create({ title: '栽赃', author_id: OTHER_ID } as never, normalUser),
      ).rejects.toThrow(/仅管理员可替他人署名/);

      expect(documentRepo.save).not.toHaveBeenCalled();
      // 校验必须在写正文之前 —— 否则每被拒一次就留一条 Mongo 孤儿记录
      expect(contentModel.create).not.toHaveBeenCalled();
    });

    it('admin 代传 → author_id = 被署名者，operated_by = create_by = admin', async () => {
      const { svc, documentRepo } = makeService();

      await svc.create({ title: '代传', author_id: OTHER_ID } as never, admin);

      expect(savedAuthorship(documentRepo)).toEqual({
        author_id: OTHER_ID,
        operated_by: ADMIN_ID,
        create_by: ADMIN_ID,
      });
    });

    it('admin 代传给不存在的用户 → 400，消息里带该 ID', async () => {
      const { svc, documentRepo } = makeService([]); // 任何用户都查不到

      await expect(
        svc.create({ title: '代传幽灵', author_id: OTHER_ID } as never, admin),
      ).rejects.toThrow(new RegExp(`代传作者 ${OTHER_ID} 不存在或已删除`));

      expect(documentRepo.save).not.toHaveBeenCalled();
    });

    /**
     * 两类「查库前就该拒」的 ID —— 不挡就是 PG 500（不是 404/400）：
     * - 非数字：PG 类型错误
     * - 超出 int8 上界：`value "9999999999999999999" is out of range for type bigint`
     * 后者是实测踩到的（真实 HTTP 验证时返回 500），所以单独列一条。
     */
    it.each([
      ['非数字 ID', 'abc'],
      ['超出 int8 上界', '9999999999999999999'],
    ])('admin 代传给%s → 400，且不查库', async (_label, badId) => {
      const { svc, userRepo } = makeService();

      await expect(
        svc.create({ title: '代传', author_id: badId } as never, admin),
      ).rejects.toThrow(/不存在或已删除/);

      // 拦在边界上：连 userRepo 都不该被问一次
      expect(userRepo.findOne).not.toHaveBeenCalled();
    });

    it('create_by 不再取请求体：传别人的 create_by 也会被忽略', async () => {
      const { svc, documentRepo } = makeService();

      await svc.create({ title: '伪造创建人', create_by: OTHER_ID } as never, normalUser);

      expect(savedAuthorship(documentRepo).create_by).toBe(USER_ID);
    });

    it('未登录（user 为 undefined）→ 署名一律 null，不接受请求体里的作者', async () => {
      const { svc, documentRepo } = makeService();

      await svc.create({ title: '匿名', author_id: OTHER_ID } as never, undefined);

      expect(savedAuthorship(documentRepo)).toEqual({
        author_id: null,
        operated_by: null,
        create_by: null,
      });
    });
  });

  // ---------------- upload() ----------------

  describe('upload()', () => {
    it('不传 authorId → author_id = operated_by = create_by = 当前用户', async () => {
      const { svc, documentRepo } = makeService();

      await svc.upload(fakeFile(), {} as never, normalUser);

      expect(savedAuthorship(documentRepo)).toEqual({
        author_id: USER_ID,
        operated_by: USER_ID,
        create_by: USER_ID,
      });
    });

    it('非 admin 传自己的 authorId → 放行', async () => {
      const { svc, documentRepo } = makeService();

      await svc.upload(fakeFile(), { authorId: USER_ID } as never, normalUser);

      expect(savedAuthorship(documentRepo).author_id).toBe(USER_ID);
      expect(savedAuthorship(documentRepo).operated_by).toBe(USER_ID);
    });

    it('非 admin 传别人的 authorId → 403，且不写 RustFS / Mongo', async () => {
      const { svc, rustfs, contentModel } = makeService();

      await expect(
        svc.upload(fakeFile(), { authorId: OTHER_ID } as never, normalUser),
      ).rejects.toThrow(/仅管理员可替他人署名/);

      // 关键：校验在落存储之前 —— 否则每次被拒都留一份无主的原文件
      expect(rustfs.upload).not.toHaveBeenCalled();
      expect(contentModel.create).not.toHaveBeenCalled();
    });

    it('admin 代传 → author_id = 被署名者，operated_by = admin', async () => {
      const { svc, documentRepo } = makeService();

      await svc.upload(fakeFile(), { authorId: OTHER_ID } as never, admin);

      expect(savedAuthorship(documentRepo)).toEqual({
        author_id: OTHER_ID,
        operated_by: ADMIN_ID,
        create_by: ADMIN_ID,
      });
    });

    it('admin 代传给不存在的用户 → 400，且不落任何存储', async () => {
      const { svc, rustfs, contentModel } = makeService([]);

      await expect(
        svc.upload(fakeFile(), { authorId: OTHER_ID } as never, admin),
      ).rejects.toThrow(/不存在或已删除/);

      expect(rustfs.upload).not.toHaveBeenCalled();
      expect(contentModel.create).not.toHaveBeenCalled();
    });

    it('createBy 被忽略：仍以真实操作人入库', async () => {
      const { svc, documentRepo } = makeService();

      await svc.upload(fakeFile(), { createBy: OTHER_ID } as never, normalUser);

      expect(savedAuthorship(documentRepo).create_by).toBe(USER_ID);
    });
  });

  // ---------------- update() ----------------

  /**
   * 工单里写着「PATCH 改不了作者，不用改」—— 这个前提不成立：
   * `UpdateDocumentDto extends PartialType(CreateDocumentDto)`，author_id/create_by 都在它身上，
   * 而 ROLE_USER 在 init.sql 里就持有 document:edit。不堵这里，上面两道门等于白加。
   */
  describe('update() 同样不能伪造署名', () => {
    /**
     * 工单 31 收口后，`update()` 多了「作者本人 / admin 才能写」的授权判定，
     * 所以「普通用户 PATCH 自己的文档」这组用例必须把作者设成调用者（USER_ID）。
     * `create_by` 仍是别人（OTHER_ID）—— 那正是代传上传留下的真实形态：
     * 作者是被署名者，创建人是当时按按钮的 admin。
     */
    function makeUpdateService(existingAuthorIds: string[] = [ADMIN_ID, USER_ID, OTHER_ID]) {
      const harness = makeService(existingAuthorIds);
      harness.documentRepo.findOne.mockResolvedValue({
        id: '7533717223832031232',
        title: '已有文档',
        summary: '',
        category_id: null,
        folder_id: null,
        author_id: USER_ID,
        operated_by: OTHER_ID,
        create_by: OTHER_ID,
        team_id: null,
        is_public: false,
        status: 0,
        publish_time: null,
      });
      return harness;
    }

    it('非 admin PATCH 别人的 author_id → 403，文档不被改写', async () => {
      const { svc, documentRepo } = makeUpdateService();

      // 文档原属 OTHER_ID；普通用户（USER_ID）想把它改成第三个人 —— 这就是栽赃
      await expect(
        svc.update('7533717223832031232', { author_id: ADMIN_ID } as never, normalUser),
      ).rejects.toThrow(/仅管理员可替他人署名/);

      expect(documentRepo.save).not.toHaveBeenCalled();
    });

    it('非 admin PATCH 自己的 author_id → 放行（等价于不传）', async () => {
      const { svc, documentRepo } = makeUpdateService();

      await svc.update('7533717223832031232', { author_id: USER_ID } as never, normalUser);

      const saved = documentRepo.save.mock.calls[0][0] as {
        author_id: string;
        operated_by: string;
        create_by: string;
      };
      expect(saved.author_id).toBe(USER_ID);
      expect(saved.operated_by).toBe(USER_ID);
      // create_by 是「创建人」，PATCH 不得改写
      expect(saved.create_by).toBe(OTHER_ID);
    });

    it('PATCH 里的 create_by / update_by 被忽略', async () => {
      const { svc, documentRepo } = makeUpdateService();

      await svc.update(
        '7533717223832031232',
        { create_by: USER_ID, update_by: USER_ID } as never,
        normalUser,
      );

      const saved = documentRepo.save.mock.calls[0][0] as {
        author_id: string;
        create_by: string;
        update_by: string | null;
      };
      expect(saved.author_id).toBe(USER_ID); // 作者没被碰（工单 31：非作者根本走不到这里）
      expect(saved.create_by).toBe(OTHER_ID); // 创建人没被改写
      expect(saved.update_by).toBeUndefined(); // 未被请求体注入
    });

    it('admin PATCH 代传 → author_id 换成被署名者，operated_by 记 admin', async () => {
      const { svc, documentRepo } = makeUpdateService();

      // 原文作者是 USER_ID，admin 改成 OTHER_ID（真正的一次作者变更）
      await svc.update('7533717223832031232', { author_id: OTHER_ID } as never, admin);

      const saved = documentRepo.save.mock.calls[0][0] as {
        author_id: string;
        operated_by: string;
      };
      expect(saved.author_id).toBe(OTHER_ID);
      expect(saved.operated_by).toBe(ADMIN_ID);
    });

    it('admin 代传改作者 → 审计日志里出现「修改作者」（否则事后查不出是谁改的）', async () => {
      const { svc, operation } = makeUpdateService();

      await svc.update('7533717223832031232', { author_id: OTHER_ID } as never, admin);

      const entry = operation.record.mock.calls[0][0] as { detail: string; actor?: AuthUser };
      expect(entry.detail).toContain('修改作者');
      // 审计要能指回真实操作人（代传时是 admin，不是被署名的 USER_ID）
      expect(entry.actor?.userId).toBe(ADMIN_ID);
    });

    it('PATCH 传 null → 不改动署名（手滑的 null 不该把文档挪给操作者）', async () => {
      const { svc, documentRepo } = makeUpdateService();

      await svc.update('7533717223832031232', { author_id: null } as never, admin);

      const saved = documentRepo.save.mock.calls[0][0] as {
        author_id: string;
        operated_by: string;
      };
      expect(saved.author_id).toBe(USER_ID);
      expect(saved.operated_by).toBe(OTHER_ID);
    });
  });
});
