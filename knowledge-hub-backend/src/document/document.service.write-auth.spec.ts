import { DocumentService } from './document.service';
import type { AuthUser } from '../auth/interfaces/auth-user.interface';
import type { KhDocument } from './entities/document.entity';

/**
 * 工单 31 收口：写操作授权（面 1/面 2 的回归锁）。
 *
 * 漏洞原貌（实测，2026-12-04）：`archive()` / `remove()` / `update()` / `saveContent()` /
 * `saveDraft()` / `publish()` 只判「文档存在」，不判「谁能改」；而 `document:edit` /
 * `document:delete` 两个权限码 ROLE_USER 本来就持有。于是普通用户 `user` 对 admin 的私有文档
 * 实测拿到：archive 201（status 变 3）、DELETE 200 `{success:true}`、PATCH 200 改掉了标题、
 * save-draft 201（把别人的已发布文档下架）。
 *
 * 期望语义（两条规则不可合并）：
 * - 可读 = 本人 ∪ 已发布公开 ∪ 已发布本团队（`isDocVisible`）
 * - 可写 = 作者本人 ∪ admin
 * 拒绝时的暴露口径与 `findOne` 一致：对这篇不可见 → 404；可见但不可写 → 403。
 */

const ADMIN_ID = '1000000000000000001';
const AUTHOR_ID = '1000000000000000002';
const STRANGER_ID = '1000000000000000003';
const DOC_ID = '7534164498702143488';
/** 团队成员（可见性规则 3 的命中条件） */
const TEAM_ID = '8000000000000000002';

function authUser(userId: string, roles: string[]): AuthUser {
  return {
    userId,
    username: userId,
    realName: null,
    email: null,
    avatar: null,
    roles,
  } as AuthUser;
}

const admin = authUser(ADMIN_ID, ['ROLE_ADMIN', 'ROLE_USER']);
const author = authUser(AUTHOR_ID, ['ROLE_USER']);
/** 同团队成员：能读到这篇，但不是作者 → 只能读 */
const teammate = authUser(STRANGER_ID, ['ROLE_USER']);

/** 待操作文档：已发布 + 非公开 + 归属 TEAM_ID（队友可见、外人不可见） */
function teamDoc(): KhDocument {
  return {
    id: DOC_ID,
    title: '紫晶项目预算审批（团队内）',
    summary: '摘要',
    category_id: null,
    folder_id: null,
    author_id: AUTHOR_ID,
    team_id: TEAM_ID,
    is_public: false,
    status: 1,
    publish_time: new Date(),
  } as unknown as KhDocument;
}

interface Harness {
  svc: DocumentService;
  documentRepo: { findOne: jest.Mock; save: jest.Mock; update: jest.Mock };
  reviewRepo: { find: jest.Mock; findOne: jest.Mock; save: jest.Mock; insert: jest.Mock };
  operation: { record: jest.Mock };
}

/**
 * @param doc 被操文档（默认 `teamDoc()`；传 null 模拟不存在）
 * @param teamIds 当前用户所在团队（决定「可见但不可写」走 403 还是 404）
 */
function makeService(doc: KhDocument | null, teamIds: string[] = [TEAM_ID]): Harness {
  const documentRepo = {
    findOne: jest.fn().mockResolvedValue(doc),
    save: jest.fn((d: unknown) => Promise.resolve(d)),
    update: jest.fn().mockResolvedValue(undefined),
  };
  const reviewRepo = {
    find: jest.fn().mockResolvedValue([{ id: 'r1', document_id: DOC_ID }]),
    findOne: jest.fn().mockResolvedValue({ id: 'r1', document_id: DOC_ID }),
    save: jest.fn().mockResolvedValue(undefined),
    insert: jest.fn().mockResolvedValue(undefined),
  };
  const contentModel = {
    findOne: jest.fn().mockResolvedValue({ content: '正文', parse_state: 'success' }),
    create: jest.fn().mockResolvedValue({ content: '', save: jest.fn() }),
    updateOne: jest.fn().mockResolvedValue(undefined),
  };
  const operation = { record: jest.fn().mockResolvedValue(undefined) };

  const svc = new DocumentService(
    documentRepo as never,
    reviewRepo as never,
    contentModel as never,
    {} as never, // fileService
    { publicUrl: jest.fn().mockReturnValue('http://storage/x') } as never,
    { publish: jest.fn().mockResolvedValue(undefined) } as never, // mq
    { removeDocChunks: jest.fn().mockResolvedValue(undefined) } as never, // vectorIndex
    { removeDoc: jest.fn().mockResolvedValue(undefined) } as never, // docIndex
    { removeDocGraph: jest.fn().mockResolvedValue(undefined) } as never, // kg
    { get: jest.fn().mockReturnValue(undefined) } as never, // config
    {
      replaceDocumentTags: jest.fn().mockResolvedValue(undefined),
      getTagIdsByDocuments: jest.fn().mockResolvedValue(new Map()),
      getTagNamesByDocument: jest.fn().mockResolvedValue([]),
    } as never, // tagsService
    operation as never,
    {} as never, // userRepo
    {
      // 工单 31：拒绝分支借一次作用域解析判断「该不该暴露存在性」
      resolveVisibilityScope: jest.fn((u: AuthUser) =>
        Promise.resolve({
          userId: u.userId,
          teamIds,
          isAdmin: u.roles.includes('ROLE_ADMIN'),
          canReview: u.roles.includes('ROLE_ADMIN') || u.roles.includes('ROLE_REVIEWER'),
        }),
      ),
    } as never, // teamService
  );

  return { svc, documentRepo, reviewRepo, operation };
}

describe('DocumentService 写操作授权（工单 31 收口）', () => {
  it('作者本人可以归档自己的文档', async () => {
    const { svc, documentRepo } = makeService(teamDoc());
    await expect(svc.archive(DOC_ID, author)).resolves.toEqual({ id: DOC_ID, status: 3 });
    expect(documentRepo.save).toHaveBeenCalled();
  });

  it('admin 可以归档/删除/改别人的文档（免过滤不变）', async () => {
    const { svc } = makeService(teamDoc());
    await expect(svc.archive(DOC_ID, admin)).resolves.toMatchObject({ status: 3 });
    await expect(svc.remove(DOC_ID, admin)).resolves.toEqual({ success: true });
    await expect(
      svc.update(DOC_ID, { title: '管理员改名' } as never, admin),
    ).resolves.toMatchObject({ title: '管理员改名' });
  });

  it('队友（可见但非作者）归档 → 403，且不落库', async () => {
    const { svc, documentRepo } = makeService(teamDoc(), [TEAM_ID]);
    await expect(svc.archive(DOC_ID, teammate)).rejects.toMatchObject({ status: 403 });
    expect(documentRepo.save).not.toHaveBeenCalled();
  });

  it('外人（不可见）删除 → 404，不暴露存在性', async () => {
    const { svc, documentRepo } = makeService(teamDoc(), []);
    await expect(svc.remove(DOC_ID, teammate)).rejects.toMatchObject({ status: 404 });
    expect(documentRepo.save).not.toHaveBeenCalled();
  });

  it('非作者 PATCH（批量移动的真实落点）→ 403，标题不被改', async () => {
    const { svc, documentRepo } = makeService(teamDoc(), [TEAM_ID]);
    await expect(
      svc.update(DOC_ID, { folder_id: '5000000000000000001' } as never, teammate),
    ).rejects.toMatchObject({ status: 403 });
    expect(documentRepo.save).not.toHaveBeenCalled();
  });

  it('非作者下架（save-draft）→ 403：这条路径原先连 user 入参都没有', async () => {
    const { svc, documentRepo } = makeService(teamDoc(), [TEAM_ID]);
    await expect(svc.saveDraft(DOC_ID, teammate)).rejects.toMatchObject({ status: 403 });
    expect(documentRepo.save).not.toHaveBeenCalled();
  });

  it('非作者改正文（saveContent）→ 403', async () => {
    const { svc } = makeService(teamDoc(), [TEAM_ID]);
    await expect(
      svc.saveContent(DOC_ID, { content: '别人的正文' } as never, teammate),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('非作者提审（publish）→ 403；作者本人可提审', async () => {
    const denied = makeService(teamDoc(), [TEAM_ID]);
    await expect(denied.svc.publish(DOC_ID, teammate)).rejects.toMatchObject({ status: 403 });

    const { svc } = makeService(teamDoc());
    // REVIEW_ENABLED 未配置 → 直发分支：status 回 1
    await expect(svc.publish(DOC_ID, author)).resolves.toMatchObject({ status: 1 });
  });

  it('reviewHistory：不可见的文档 → 404（原先只按 document_id 查库，读得到别人的审核意见）', async () => {
    const invisible = makeService(teamDoc(), []);
    await expect(
      invisible.svc.reviewHistory(DOC_ID, {
        userId: teammate.userId,
        teamIds: [],
        isAdmin: false,
        canReview: false,
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(invisible.reviewRepo.find).not.toHaveBeenCalled();
  });

  it('reviewHistory：可见即可读（作者本人）', async () => {
    const { svc, reviewRepo } = makeService(teamDoc());
    await expect(
      svc.reviewHistory(DOC_ID, {
        userId: AUTHOR_ID,
        teamIds: [],
        isAdmin: false,
        canReview: false,
      }),
    ).resolves.toHaveLength(1);
    expect(reviewRepo.find).toHaveBeenCalled();
  });

  it('未登录（user 缺失）→ 403，不留隐式放行口子', async () => {
    const { svc } = makeService(teamDoc());
    await expect(svc.archive(DOC_ID, undefined)).rejects.toMatchObject({ status: 403 });
  });
});
