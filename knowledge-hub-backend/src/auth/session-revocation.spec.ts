import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { FindOperator, Repository } from 'typeorm';
import { AuthService } from './auth.service';
import { UserService } from './user.service';
import { RefreshToken } from './entities/refresh-token.entity';
import { KhUser } from './entities/kh-user.entity';
import { RedisService } from './redis.service';
import { MailService } from './mail.service';
import type { OperationService } from '../operation/operation.service';
import type { AuthUser } from './interfaces/auth-user.interface';

/**
 * 跨 service 集成测试：**吊销动作真的到达表、并被 refresh 看见**。
 *
 * 为什么单独立一个文件 —— `auth.service.spec.ts` 与 `user.service.spec.ts` 各自
 * 只验证了链路的一半：
 *   - auth 侧：仓库行被吊销 → refresh 401
 *   - user 侧：resetPassword 调用了 `refreshTokenRepo.update`
 * 两半都绿，中间仍可能错位（比如 update 的 where 写成别的用户、或者改密走的是另一条
 * 不调吊销的分支）。本文件把真实 AuthService + 真实 UserService 接到**同一个**
 * 内存仓库上，从「登录拿 token」一路跑到「改密后用旧 token 换新」，中间不留假设。
 *
 * 内存仓库刻意不复用 `auth.service.spec.ts` 里的那份：抽成独立模块会被
 * `tsconfig.build.json` 编进 dist（只排除 `**\/*spec.ts`），而命名为 `*.spec.ts`
 * 又会被 jest 当成空测试套件报错。测试里的少量重复比这两种副作用都便宜。
 */
const TEST_SECRET = 'test-jwt-secret';
const ADMIN_ID = '1000000000000000001';
const OTHER_ID = '1000000000000000003';
const SEEDED_HASH = '$2a$10$N.zmdr9k7uOCQb376NoUnuTJ8iAt6Z5EHsM8lE9lBOsl7iKTVKIUi';

const isFindOperator = (v: unknown): v is FindOperator<unknown> =>
    typeof v === 'object' && v !== null && v.constructor?.name === 'FindOperator';

function matchesWhere(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([key, cond]) => {
        if (isFindOperator(cond)) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const type = (cond as any)._type as string;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const value = (cond as any)._value;
            if (type === 'isNull') return row[key] === null || row[key] === undefined;
            if (type === 'lessThan') {
                const left = row[key];
                if (!(left instanceof Date)) return false;
                return left.getTime() < (value as Date).getTime();
            }
            throw new Error(`测试用假仓库未实现 FindOperator: ${type}`);
        }
        return String(row[key]) === String(cond);
    });
}

function makeRefreshRepo() {
    const rows: RefreshToken[] = [];
    return {
        rows,
        insert: jest.fn(async (data: Partial<RefreshToken>) => {
            rows.push({ ...data } as RefreshToken);
            return { identifiers: [{ id: data.id }] };
        }),
        findOne: jest.fn(
            async ({ where }: { where: Record<string, unknown> }) =>
                (rows.find((r) =>
                    matchesWhere(r as unknown as Record<string, unknown>, where),
                ) ?? null) as RefreshToken | null,
        ),
        update: jest.fn(async (where: Record<string, unknown>, patch: Record<string, unknown>) => {
            const hit = rows.filter((r) =>
                matchesWhere(r as unknown as Record<string, unknown>, where),
            );
            hit.forEach((r) => Object.assign(r, patch));
            return { affected: hit.length };
        }),
        delete: jest.fn(async (where: Record<string, unknown>) => {
            const keep: RefreshToken[] = [];
            let affected = 0;
            for (const r of rows) {
                if (matchesWhere(r as unknown as Record<string, unknown>, where)) affected += 1;
                else keep.push(r);
            }
            rows.length = 0;
            rows.push(...keep);
            return { affected };
        }),
    };
}

/** 两个预置账号（admin / user），密码均为 123456 的 bcrypt 哈希 */
function makeUserRepo() {
    const users: KhUser[] = [
        {
            id: ADMIN_ID,
            username: 'admin',
            password: SEEDED_HASH,
            email: 'admin@company.com',
            real_name: '系统管理员',
            avatar: null,
            email_verified: 1,
            status: 1,
            deleted: false,
            department_id: null,
        },
        {
            id: OTHER_ID,
            username: 'user',
            password: SEEDED_HASH,
            email: 'user@company.com',
            real_name: '普通用户李四',
            avatar: null,
            email_verified: 1,
            status: 1,
            deleted: false,
            department_id: null,
        },
    ] as KhUser[];
    return {
        users,
        findOne: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
            const hit = users.find((u) =>
                matchesWhere(u as unknown as Record<string, unknown>, where),
            );
            return hit ? { ...hit } : null;
        }),
        update: jest.fn(async (where: Record<string, unknown>, patch: Record<string, unknown>) => {
            const hit = users.filter((u) =>
                matchesWhere(u as unknown as Record<string, unknown>, where),
            );
            hit.forEach((u) => Object.assign(u, patch));
            return { affected: hit.length };
        }),
    };
}

describe('会话吊销端到端：改密 / 登出真的让旧 refresh 换不出新 token', () => {
    let auth: AuthService;
    let authUserService: UserService;
    let refreshRepo: ReturnType<typeof makeRefreshRepo>;
    let userRepo: ReturnType<typeof makeUserRepo>;
    let redis: { get: jest.Mock; setex: jest.Mock; del: jest.Mock };

    const config = {
        get: (key: string, def?: unknown) =>
            ({ JWT_ACCESS_EXPIRES: '2h', JWT_REFRESH_EXPIRES: '7d', REQUIRE_EMAIL_VERIFICATION: 'false' })[key] ?? def,
    } as unknown as ConfigService;

    beforeEach(() => {
        refreshRepo = makeRefreshRepo();
        userRepo = makeUserRepo();
        redis = {
            get: jest.fn().mockResolvedValue(null),
            setex: jest.fn().mockResolvedValue(undefined),
            del: jest.fn().mockResolvedValue(undefined),
        };
        const jwt = new JwtService({ secret: TEST_SECRET, signOptions: { expiresIn: '2h' } });
        const roleRepo = { find: jest.fn().mockResolvedValue([{ role_code: 'ROLE_ADMIN', status: 1 }]) };
        const userRoleRepo = {
            find: jest.fn().mockResolvedValue([{ user_id: ADMIN_ID, role_id: '2000000000000000001' }]),
        };
        const deptRepo = { findOne: jest.fn().mockResolvedValue(null) };

        authUserService = new UserService(
            userRepo as unknown as Repository<KhUser>,
            roleRepo as unknown as Repository<never>,
            userRoleRepo as unknown as Repository<never>,
            deptRepo as unknown as Repository<never>,
            refreshRepo as unknown as Repository<RefreshToken>,
            redis as unknown as RedisService,
            { sendActivationMail: jest.fn(), sendResetCodeMail: jest.fn() } as unknown as MailService,
            config,
        );
        auth = new AuthService(
            authUserService,
            jwt,
            config,
            { record: jest.fn().mockResolvedValue(undefined) } as unknown as OperationService,
            refreshRepo as unknown as Repository<RefreshToken>,
        );
    });

    /** 直接造一条 Redis 验证码，模拟「用户收到了重置邮件」 */
    const seedResetCode = (email: string, code = '123456') => {
        redis.get.mockImplementation(async (key: string) =>
            key === `email:reset:${email}` ? code : null,
        );
    };

    it('改密（找回密码）后：改密前签发的所有 refresh 全部 401', async () => {
        // 两个会话（手机 + 电脑）
        const phone = await auth.login({ username: 'admin', password: '123456' });
        const laptop = await auth.login({ username: 'admin', password: '123456' });
        // 改密前两者都能换新
        await expect(auth.refresh({ refreshToken: phone.refreshToken })).resolves.toBeDefined();
        await expect(auth.refresh({ refreshToken: laptop.refreshToken })).resolves.toBeDefined();
        // 上面两次轮换产生了新的 refresh，重新取
        const phone2 = await auth.login({ username: 'admin', password: '123456' });
        const laptop2 = await auth.login({ username: 'admin', password: '123456' });

        seedResetCode('admin@company.com');
        await authUserService.resetPassword('admin@company.com', '123456', 'brand-new-pass');

        for (const token of [phone2.refreshToken, laptop2.refreshToken]) {
            await expect(auth.refresh({ refreshToken: token })).rejects.toMatchObject({
                message: 'refreshToken 已失效，请重新登录',
            });
        }
        // 改密后重新登录（用新密码）拿到的 token 仍然可用 —— 吊销的是旧会话，不是把账号锁死
        const after = await auth.login({ username: 'admin', password: 'brand-new-pass' });
        await expect(auth.refresh({ refreshToken: after.refreshToken })).resolves.toBeDefined();
    });

    it('改密只影响本人：另一个账号的会话不受牵连', async () => {
        const adminSession = await auth.login({ username: 'admin', password: '123456' });
        const otherSession = await auth.login({ username: 'user', password: '123456' });

        seedResetCode('admin@company.com');
        await authUserService.resetPassword('admin@company.com', '123456', 'brand-new-pass');

        await expect(
            auth.refresh({ refreshToken: adminSession.refreshToken }),
        ).rejects.toMatchObject({ message: 'refreshToken 已失效，请重新登录' });
        await expect(
            auth.refresh({ refreshToken: otherSession.refreshToken }),
        ).resolves.toBeDefined();
    });

    it('登出后：该会话 401，同账号另一会话不受影响', async () => {
        const phone = await auth.login({ username: 'admin', password: '123456' });
        const laptop = await auth.login({ username: 'admin', password: '123456' });

        await auth.logout({ refreshToken: phone.refreshToken });

        await expect(
            auth.refresh({ refreshToken: phone.refreshToken }),
        ).rejects.toMatchObject({ message: 'refreshToken 已失效，请重新登录' });
        await expect(
            auth.refresh({ refreshToken: laptop.refreshToken }),
        ).resolves.toBeDefined();
    });

    it('禁用账号后：即使行未显式吊销，refresh 也 401（重查用户兜底仍成立）', async () => {
        const session = await auth.login({ username: 'admin', password: '123456' });
        // 只改 status，不动 kh_refresh_token —— 模拟「旧数据 / 别的入口改的状态」
        userRepo.users[0].status = 0;

        await expect(auth.refresh({ refreshToken: session.refreshToken })).rejects.toMatchObject({
            message: '用户不存在或已被禁用',
        });
    });

    it('删除账号后：refresh 401', async () => {
        const session = await auth.login({ username: 'admin', password: '123456' });
        userRepo.users[0].deleted = true;

        await expect(auth.refresh({ refreshToken: session.refreshToken })).rejects.toMatchObject({
            message: '用户不存在或已被禁用',
        });
    });

    it('改密前签发的 access token 仍能用（access 无状态，设计如此）', async () => {
        const session = await auth.login({ username: 'admin', password: '123456' });
        seedResetCode('admin@company.com');
        await authUserService.resetPassword('admin@company.com', '123456', 'brand-new-pass');

        // 本文件不验签 access（那是 JwtStrategy 的事），这里只确认 refresh 已死、access 未参与吊销
        await expect(
            auth.refresh({ refreshToken: session.refreshToken }),
        ).rejects.toMatchObject({ message: 'refreshToken 已失效，请重新登录' });
        expect(session.accessToken).toEqual(expect.any(String));
    });
});

/** 让 TS 知道 AuthUser 被用到（类型导入不应被 tree-shake 掉报未使用） */
export type _AuthUserRef = AuthUser;
