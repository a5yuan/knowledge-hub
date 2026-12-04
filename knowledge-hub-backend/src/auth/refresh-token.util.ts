import * as crypto from 'crypto';
import { IsNull, Repository } from 'typeorm';
import { RefreshToken } from './entities/refresh-token.entity';

/** user_agent / ip 列长度上限（与 init.sql 的 VARCHAR 一致，超长必须主动截断） */
const USER_AGENT_MAX = 255;
const IP_MAX = 64;

/**
 * refresh token 的落库哈希（refresh 吊销工单）。
 *
 * sha256 而非 bcrypt：token 是 32 字节随机量的 JWT 签名串，本身不可枚举，
 * 不需要慢哈希抗暴力破解；而校验必须能按哈希**直接查表**（bcrypt 加盐后无法索引查询）。
 */
export function hashRefreshToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

/** 客户端信息（登录 / 刷新时落库，便于后续「我的登录设备」与排障） */
export interface ClientContext {
  userAgent?: string | null;
  ip?: string | null;
}

/** 字符串裁剪：超长主动截断优于被动抛 22001 丢记录 */
export function clipClient(value: string | null | undefined, max: number): string | null {
  if (!value) return null;
  return value.length > max ? value.slice(0, max) : value;
}

/** 客户端信息 → 列值（长度按列定义分别截断） */
export function toClientColumns(client?: ClientContext | null): {
  user_agent: string | null;
  ip: string | null;
} {
  return {
    user_agent: clipClient(client?.userAgent, USER_AGENT_MAX),
    ip: clipClient(client?.ip, IP_MAX),
  };
}

/**
 * 吊销某用户的**全部**活跃 refresh token（改密 / 禁用账号 / 无 body 的登出）。
 *
 * 放在 util 而不是某个 service 里：鉴权域（`auth/user.service.ts`）、
 * 管理端（`user/user.service.ts`）都要用，跨模块注入 service 会把
 * UserModule → AuthModule 的依赖方向反过来（模块注释明确避免）。
 * 直接传 Repository 是本项目「不加 Repository 抽象层」的既定写法。
 *
 * @returns 实际吊销的行数
 */
export async function revokeAllForUser(
  repo: Repository<RefreshToken>,
  userId: string,
  now: Date = new Date(),
): Promise<number> {
  const result = await repo.update(
    { user_id: userId, revoked_at: IsNull() },
    { revoked_at: now },
  );
  return result.affected ?? 0;
}
