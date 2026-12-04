import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { FindOperator, Repository } from 'typeorm';
import { AuthService } from './auth.service';
import { UserService } from './user.service';
import { RefreshToken } from './entities/refresh-token.entity';
import { hashRefreshToken, revokeAllForUser } from './refresh-token.util';
import type { OperationService } from '../operation/operation.service';
import type { KhUser } from './entities/kh-user.entity';

/**
 * 鉴权核心语义测试：为什么重要——
 * 1) 登录失败必须统一返回「用户名或密码错误」，泄露「用户不存在」会给撞库者提供用户名枚举通道；
 * 2) refresh 接口必须拒绝 type=access 的 token（双 token 隔离：access 泄露后不能被拿去无限续期）；
 * 3) refresh 必须按 userId 重查用户，禁用/删除账号即使持有有效 refreshToken 也必须失效；
 * 4) expiresIn 必须与 JWT_ACCESS_EXPIRES 配置一致（前端据此安排静默刷新）；
 * 5) 未激活账号（email_verified=0）即使密码正确也必须 403 明确提示（邮箱注册激活流程图要求）；
 * 6) refresh token 必须有服务端状态（kh_refresh_token）：登出/改密/轮换后旧 token 立即 401。
 *
 * 本组用例固化该约定：任何人放开枚举、混淆 token 类型、跳过用户重查、放行未激活账号、
 * 或把 refresh 退回纯无状态校验，测试必须变红。
 * 密码比对使用 init.sql 预置账号的真实 bcrypt 哈希（明文 123456）。
 */
const TEST_SECRET = 'test-jwt-secret';
/** init.sql 预置密码 123456 的 bcrypt 哈希（cost=10） */
const SEEDED_HASH = '$2a$10$N.zmdr9k7uOCQb376NoUnuTJ8iAt6Z5EHsM8lE9lBOsl7iKTVKIUi';
const ADMIN_ID = '1000000000000000001';

const makeUser = (overrides: Partial<KhUser> = {}): KhUser =>
    ({
        id: ADMIN_ID,
        username: 'admin',
        password: SEEDED_HASH,
        email: 'admin@company.com',
        real_name: '系统管理员',
        avatar: null,
        email_verified: 1,
        status: 1,
        deleted: false,
        ...overrides,
    }) as KhUser;

const makeAuthUser = (overrides: Record<string, unknown> = {}) => ({
    userId: ADMIN_ID,
    username: 'admin',
    realName: '系统管理员',
    email: 'admin@company.com',
    avatar: null,
    roles: ['ROLE_ADMIN'],
    department_id: null,
    department_name: null,
    ...overrides,
});

/** FindOperator 判别（TypeORM 的 where 条件值：IsNull() / LessThan(x)） */
const isFindOperator = (v: unknown): v is FindOperator<unknown> =>
    typeof v === 'object' && v !== null && v.constructor?.name === 'FindOperator';

/**
 * 一行是否命中 where。
 * 只实现本工单用到的三个算子 —— 多实现的假仓库比不实现更危险：
 * 它会「看起来支持」某个条件而实际语义不同，测试就变成自证。
 */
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

/**
 * kh_refresh_token 的内存实现。
 *
 * 刻意做成**有状态**的：本工单要证的正是「服务端状态决定 refresh 能否换新」，
 * 用 jest.fn() 逐个断言调用次数只能证明代码走到了某一行，证明不了「登出之后真的换不出来」。
 */
function makeRefreshRepo() {
    const rows: RefreshToken[] = [];
    const repo = {
        rows,
        insert: jest.fn(async (data: Partial<RefreshToken>) => {
            rows.push({ ...data } as RefreshToken);
            return { identifiers: [{ id: data.id }] };
        }),
        findOne: jest.fn(
            async ({ where }: { where: Record<string, unknown> }) =>
                (rows.find((r) => matchesWhere(r as unknown as Record<string, unknown>, where)) ??
                    null) as RefreshToken | null,
        ),
        update: jest.fn(
            async (where: Record<string, unknown>, patch: Record<string, unknown>) => {
                const hit = rows.filter((r) =>
                    matchesWhere(r as unknown as Record<string, unknown>, where),
                );
                hit.forEach((r) => Object.assign(r, patch));
                return { affected: hit.length };
            },
        ),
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
    return repo;
}

describe('AuthService 登录与刷新语义', () => {
    let svc: AuthService;
    let userService: { findByUsername: jest.Mock; getRoleCodes: jest.Mock; updateLastLogin: jest.Mock; getUserWithRoles: jest.Mock; resolveDepartmentName: jest.Mock };
    let jwt: JwtService;
    let refreshRepo: ReturnType<typeof makeRefreshRepo>;

    beforeEach(() => {
        jest.clearAllMocks();
        userService = {
            findByUsername: jest.fn(),
            getRoleCodes: jest.fn().mockResolvedValue(['ROLE_ADMIN', 'ROLE_REVIEWER']),
            updateLastLogin: jest.fn().mockResolvedValue(undefined),
            getUserWithRoles: jest.fn(),
            // 18 号工单：login 的 userInfo 补 department_name（无部门 → null）
            resolveDepartmentName: jest.fn().mockResolvedValue(null),
        };
        jwt = new JwtService({ secret: TEST_SECRET, signOptions: { expiresIn: '2h' } });
        const config = {
            get: (key: string, def?: unknown) =>
                ({ JWT_ACCESS_EXPIRES: '2h', JWT_REFRESH_EXPIRES: '7d' })[key] ?? def,
        };
        refreshRepo = makeRefreshRepo();
        svc = new AuthService(
            userService as unknown as UserService,
            jwt,
            config as unknown as ConfigService,
            // 19 号工单：登录审计埋点依赖（record 永不抛错）
            { record: jest.fn().mockResolvedValue(undefined) } as unknown as OperationService,
            // issues/36-refresh-revocation.md：refresh token 白名单
            refreshRepo as unknown as Repository<RefreshToken>,
        );
    });

    describe('login', () => {
        it('成功：返回双 token + expiresIn=7200 + userInfo（含角色），并更新 lastLoginAt', async () => {
            userService.findByUsername.mockResolvedValueOnce(makeUser());

            const result = await svc.login({ username: 'admin', password: '123456' });

            expect(result.tokenType).toBe('Bearer');
            expect(result.expiresIn).toBe(7200);
            expect(result.userInfo).toEqual({
                userId: ADMIN_ID,
                username: 'admin',
                realName: '系统管理员',
                email: 'admin@company.com',
                avatar: null,
                roles: ['ROLE_ADMIN', 'ROLE_REVIEWER'],
                // 18 号工单：userInfo 补部门字段（makeUser 无 department_id → 双 null）
                department_id: null,
                department_name: null,
            });
            // 双 token payload：sub/type 与流程图一致，且类型互异
            const access = jwt.verify(result.accessToken) as { sub: string; type: string };
            const refresh = jwt.verify(result.refreshToken) as { sub: string; type: string };
            expect(access).toMatchObject({ sub: ADMIN_ID, type: 'access' });
            expect(refresh).toMatchObject({ sub: ADMIN_ID, type: 'refresh' });
            expect(userService.updateLastLogin).toHaveBeenCalledWith(ADMIN_ID);
        });

        it('成功：refresh token 以 sha256 落库（不存明文），exp 与 JWT 同源', async () => {
            userService.findByUsername.mockResolvedValueOnce(makeUser());

            const result = await svc.login(
                { username: 'admin', password: '123456' },
                { userAgent: 'jest-agent', ip: '127.0.0.1' },
            );

            expect(refreshRepo.rows).toHaveLength(1);
            const row = refreshRepo.rows[0];
            // 库里绝不能出现明文 token
            expect(row.token_hash).toBe(hashRefreshToken(result.refreshToken));
            expect(row.token_hash).not.toBe(result.refreshToken);
            expect(row.user_id).toBe(ADMIN_ID);
            expect(row.revoked_at).toBeNull();
            // expires_at 必须等于 JWT 的 exp（两处独立解析迟早会不一致）
            const decoded = jwt.decode(result.refreshToken) as { exp: number };
            expect(row.expires_at.getTime()).toBe(decoded.exp * 1000);
            // 客户端信息为「我的登录设备」预留
            expect(row.user_agent).toBe('jest-agent');
            expect(row.ip).toBe('127.0.0.1');
        });

        it('用户不存在：401 且文案与「密码错误」一致（防用户名枚举）', async () => {
            userService.findByUsername.mockResolvedValueOnce(null);

            await expect(
                svc.login({ username: 'ghost', password: '123456' }),
            ).rejects.toMatchObject({
                constructor: UnauthorizedException,
                message: '用户名或密码错误',
            });
        });

        it('密码错误：401「用户名或密码错误」（真实 bcrypt 比对预置哈希）', async () => {
            userService.findByUsername.mockResolvedValueOnce(makeUser());

            await expect(
                svc.login({ username: 'admin', password: 'wrong-pass' }),
            ).rejects.toMatchObject({
                constructor: UnauthorizedException,
                message: '用户名或密码错误',
            });
        });

        it('邮箱未激活：即使密码正确也 403 明确提示（注册激活流程图要求）', async () => {
            userService.findByUsername.mockResolvedValueOnce(makeUser({ email_verified: 0, status: 0 }));

            await expect(
                svc.login({ username: 'admin', password: '123456' }),
            ).rejects.toMatchObject({
                constructor: ForbiddenException,
                message: '邮箱未激活，请查收激活邮件完成激活后再登录',
            });
            // 未激活账号不得签发 token
            expect(userService.updateLastLogin).not.toHaveBeenCalled();
            expect(refreshRepo.rows).toHaveLength(0);
        });

        it('账号被禁用：即使密码正确也 403「用户已被禁用」', async () => {
            userService.findByUsername.mockResolvedValueOnce(makeUser({ status: 0 }));

            await expect(
                svc.login({ username: 'admin', password: '123456' }),
            ).rejects.toMatchObject({
                constructor: ForbiddenException,
                message: '用户已被禁用',
            });
            // 禁用账号不得签发 token
            expect(userService.updateLastLogin).not.toHaveBeenCalled();
            expect(refreshRepo.rows).toHaveLength(0);
        });
    });

    describe('refresh', () => {
        const signRefresh = (type: 'access' | 'refresh', sub = ADMIN_ID) =>
            jwt.sign({ sub, username: 'admin', type });

        /** 直接造一行有效白名单记录（跳过 login，聚焦 refresh 分支） */
        const seedRow = (token: string, overrides: Partial<RefreshToken> = {}) => {
            refreshRepo.rows.push({
                id: '9000000000000000001',
                user_id: ADMIN_ID,
                token_hash: hashRefreshToken(token),
                expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000),
                revoked_at: null,
                user_agent: null,
                ip: null,
                created_at: new Date(),
                ...overrides,
            } as RefreshToken);
        };

        it('有效 refreshToken：轮换签发新双 token，且按 userId 重查用户', async () => {
            userService.getUserWithRoles.mockResolvedValueOnce(makeAuthUser());
            const oldToken = signRefresh('refresh');
            seedRow(oldToken);

            const result = await svc.refresh({ refreshToken: oldToken });

            const access = jwt.verify(result.accessToken) as { sub: string; type: string };
            const refresh = jwt.verify(result.refreshToken) as { sub: string; type: string };
            expect(access.type).toBe('access');
            expect(refresh.type).toBe('refresh');
            expect(result.expiresIn).toBe(7200);
            expect(result.userInfo.roles).toEqual(['ROLE_ADMIN']);
            // 轮换语义：必须重查用户（禁用/删除即时失效），而非仅验签放行
            expect(userService.getUserWithRoles).toHaveBeenCalledWith(ADMIN_ID);
        });

        it('轮换后：新 refresh 落库，旧 refresh 标记 revoked（一次性使用）', async () => {
            userService.getUserWithRoles.mockResolvedValue(makeAuthUser());
            const oldToken = signRefresh('refresh');
            seedRow(oldToken);

            const result = await svc.refresh({ refreshToken: oldToken });

            // 旧行已吊销，新行有效 —— 两行都在，账目可查
            expect(refreshRepo.rows).toHaveLength(2);
            const oldRow = refreshRepo.rows.find(
                (r) => r.token_hash === hashRefreshToken(oldToken),
            );
            expect(oldRow?.revoked_at).toBeInstanceOf(Date);
            const newRow = refreshRepo.rows.find(
                (r) => r.token_hash === hashRefreshToken(result.refreshToken),
            );
            expect(newRow?.revoked_at).toBeNull();
        });

        it('轮换后旧 refresh 重放：401（防重放，泄露的旧 token 不能再用）', async () => {
            userService.getUserWithRoles.mockResolvedValue(makeAuthUser());
            const oldToken = signRefresh('refresh');
            seedRow(oldToken);

            await svc.refresh({ refreshToken: oldToken });
            // 第二次用同一个旧 token
            await expect(svc.refresh({ refreshToken: oldToken })).rejects.toMatchObject({
                constructor: UnauthorizedException,
                message: 'refreshToken 已失效，请重新登录',
            });
            // 重放不得多签一份有效 token（否则攻击者能一直续命）
            const active = refreshRepo.rows.filter((r) => r.revoked_at === null);
            expect(active).toHaveLength(1);
        });

        it('登出后：同一 refresh 再调 refresh → 401', async () => {
            userService.findByUsername.mockResolvedValueOnce(makeUser());
            userService.getUserWithRoles.mockResolvedValue(makeAuthUser());
            const { refreshToken } = await svc.login({ username: 'admin', password: '123456' });

            await svc.logout({ refreshToken });

            await expect(svc.refresh({ refreshToken })).rejects.toMatchObject({
                constructor: UnauthorizedException,
                message: 'refreshToken 已失效，请重新登录',
            });
        });

        it('同一秒内两次登录签出的 refresh 必须不同（否则两行会话退化成一个）', async () => {
            userService.findByUsername.mockResolvedValue(makeUser());
            userService.getUserWithRoles.mockResolvedValue(makeAuthUser());
            // 冻结时钟：JWT 的 iat 只精确到秒。不冻结的话两次签发可能跨秒边界，
            // 测试就会「碰巧通过」—— 而真实故障恰恰是同一秒内的两次登录。
            const frozen = Date.now();
            const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(frozen);
            try {
                const a = await svc.login({ username: 'admin', password: '123456' });
                const b = await svc.login({ username: 'admin', password: '123456' });

                // 没有 jti 时这两串会字节完全相同
                expect(a.refreshToken).not.toBe(b.refreshToken);
                expect(new Set(refreshRepo.rows.map((r) => r.token_hash)).size).toBe(2);
            } finally {
                nowSpy.mockRestore();
            }
        });

        it('两个并存的会话各自独立可换新（互不影响）', async () => {
            userService.findByUsername.mockResolvedValue(makeUser());
            userService.getUserWithRoles.mockResolvedValue(makeAuthUser());
            const a = await svc.login({ username: 'admin', password: '123456' });
            const b = await svc.login({ username: 'admin', password: '123456' });

            await expect(svc.refresh({ refreshToken: a.refreshToken })).resolves.toBeDefined();
            await expect(svc.refresh({ refreshToken: b.refreshToken })).resolves.toBeDefined();
        });

        it('登出只吊销当前会话：另一个会话的 refresh 仍可用', async () => {
            userService.findByUsername.mockResolvedValue(makeUser());
            userService.getUserWithRoles.mockResolvedValue(makeAuthUser());
            const phone = await svc.login({ username: 'admin', password: '123456' });
            const laptop = await svc.login({ username: 'admin', password: '123456' });

            await svc.logout({ refreshToken: phone.refreshToken });

            // 手机端失效，电脑端不受影响 —— 这是「按单会话吊销」而非「踢全部」的关键区别
            await expect(
                svc.refresh({ refreshToken: phone.refreshToken }),
            ).rejects.toMatchObject({ constructor: UnauthorizedException });
            await expect(
                svc.refresh({ refreshToken: laptop.refreshToken }),
            ).resolves.toMatchObject({ tokenType: 'Bearer' });
        });

        it('登出幂等：已吊销 / 不存在的 token 也返回成功（不泄露 token 是否存在）', async () => {
            userService.findByUsername.mockResolvedValueOnce(makeUser());
            const { refreshToken } = await svc.login({ username: 'admin', password: '123456' });

            await expect(svc.logout({ refreshToken })).resolves.toEqual({ message: '已登出' });
            // 第二次（已吊销）+ 一个从未签发过的 token
            await expect(svc.logout({ refreshToken })).resolves.toEqual({ message: '已登出' });
            await expect(
                svc.logout({ refreshToken: signRefresh('refresh') }),
            ).resolves.toEqual({ message: '已登出' });
        });

        it('改密后：之前所有 refresh → 401（跨 service 集成见 session-revocation.spec.ts）', async () => {
            userService.findByUsername.mockResolvedValue(makeUser());
            userService.getUserWithRoles.mockResolvedValue(makeAuthUser());
            const session1 = await svc.login({ username: 'admin', password: '123456' });
            const session2 = await svc.login({ username: 'admin', password: '123456' });

            // 直接吊销仓库行（生产路径由 UserService.resetPassword / UserAdminService.update
            // 调同一个 util，见 session-revocation.spec.ts 的端到端用例）
            await revokeAllForUser(
                refreshRepo as unknown as Repository<RefreshToken>,
                ADMIN_ID,
            );

            for (const token of [session1.refreshToken, session2.refreshToken]) {
                await expect(svc.refresh({ refreshToken: token })).rejects.toMatchObject({
                    constructor: UnauthorizedException,
                    message: 'refreshToken 已失效，请重新登录',
                });
            }
        });

        it('白名单里没有的 refreshToken（例如上线前签发的存量 token）：401', async () => {
            userService.getUserWithRoles.mockResolvedValue(makeAuthUser());

            await expect(
                svc.refresh({ refreshToken: signRefresh('refresh') }),
            ).rejects.toMatchObject({
                constructor: UnauthorizedException,
                message: 'refreshToken 已失效，请重新登录',
            });
        });

        it('表里已过期但 JWT 仍能验签：401（表的时间是权威）', async () => {
            userService.getUserWithRoles.mockResolvedValue(makeAuthUser());
            const token = signRefresh('refresh');
            seedRow(token, { expires_at: new Date(Date.now() - 1000) });

            await expect(svc.refresh({ refreshToken: token })).rejects.toMatchObject({
                constructor: UnauthorizedException,
                message: 'refreshToken 已失效，请重新登录',
            });
        });

        it('token 的 sub 与白名单行归属不一致：401（伪造 payload 兜底）', async () => {
            userService.getUserWithRoles.mockResolvedValue(makeAuthUser());
            const token = signRefresh('refresh', '1000000000000000003');
            // 行归属 admin，token 声称是别人
            seedRow(token);

            await expect(svc.refresh({ refreshToken: token })).rejects.toMatchObject({
                constructor: UnauthorizedException,
                message: 'refreshToken 已失效，请重新登录',
            });
        });

        it('并发轮换：旧行已被抢先吊销时，后到的那次 401（affected=0 分支）', async () => {
            userService.getUserWithRoles.mockResolvedValue(makeAuthUser());
            const token = signRefresh('refresh');
            seedRow(token);
            // 模拟并发：查表读到有效行之后、update 之前被另一请求吊销
            const realUpdate = refreshRepo.update.getMockImplementation()!;
            refreshRepo.update.mockImplementationOnce(async () => ({ affected: 0 }));

            await expect(svc.refresh({ refreshToken: token })).rejects.toMatchObject({
                constructor: UnauthorizedException,
                message: 'refreshToken 已失效，请重新登录',
            });
            refreshRepo.update.mockImplementation(realUpdate);
        });

        it('传 accessToken 冒充 refreshToken：401（双 token 隔离，access 不得换新）', async () => {
            await expect(
                svc.refresh({ refreshToken: signRefresh('access') }),
            ).rejects.toMatchObject({
                constructor: UnauthorizedException,
                message: 'refreshToken 无效或已过期',
            });
            expect(userService.getUserWithRoles).not.toHaveBeenCalled();
        });

        it('伪造/损坏的 refreshToken：401', async () => {
            await expect(
                svc.refresh({ refreshToken: 'not-a-jwt-token' }),
            ).rejects.toMatchObject({
                constructor: UnauthorizedException,
                message: 'refreshToken 无效或已过期',
            });
        });

        it('用户已被禁用：即使 refreshToken 有效也 401（重查用户拦截）', async () => {
            const token = signRefresh('refresh');
            seedRow(token);
            userService.getUserWithRoles.mockRejectedValueOnce(
                new UnauthorizedException('用户不存在或已被禁用'),
            );

            await expect(svc.refresh({ refreshToken: token })).rejects.toMatchObject({
                constructor: UnauthorizedException,
                message: '用户不存在或已被禁用',
            });
        });

        it('签发新 token 时顺手清理该用户已过期的行（无定时任务，按需清）', async () => {
            userService.getUserWithRoles.mockResolvedValue(makeAuthUser());
            const token = signRefresh('refresh');
            seedRow(token);
            // 一条早已过期的历史行
            seedRow(signRefresh('refresh', '1000000000000000002'), {
                id: '9000000000000000002',
                user_id: ADMIN_ID,
                expires_at: new Date(Date.now() - 24 * 3600 * 1000),
                revoked_at: new Date(Date.now() - 24 * 3600 * 1000),
            });

            await svc.refresh({ refreshToken: token });

            const stale = refreshRepo.rows.filter(
                (r) => r.expires_at.getTime() <= Date.now(),
            );
            expect(stale).toHaveLength(0);
        });
    });
});
