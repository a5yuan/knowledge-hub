import {
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import { IsNull, LessThan, Repository } from 'typeorm';
import SnowflakeId from 'snowflake-id';
import { UserService } from './user.service';
import { OperationService } from '../operation/operation.service';
import { LoginDto } from './dto/login.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { LogoutDto } from './dto/logout.dto';
import { KhUser } from './entities/kh-user.entity';
import { RefreshToken } from './entities/refresh-token.entity';
import {
  hashRefreshToken,
  toClientColumns,
  type ClientContext,
} from './refresh-token.util';
import type { AuthUser, JwtPayload } from './interfaces/auth-user.interface';

/** 登录/refresh 统一返回结构 */
export interface TokenPairResult {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  /** accessToken 有效期（秒） */
  expiresIn: number;
  userInfo: AuthUser;
}

/** refreshToken 不可用时的统一文案（不区分「不存在 / 已吊销 / 已过期」，避免给攻击者探测信息） */
const REFRESH_REJECTED = 'refreshToken 已失效，请重新登录';
/** 验签失败 / 类型不对时的文案（与上者区分：这层是「这压根不是 refresh token」） */
const REFRESH_MALFORMED = 'refreshToken 无效或已过期';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  /** refresh token 行主键生成器（雪花，应用侧生成） */
  private readonly snowflake = new SnowflakeId();

  constructor(
    private readonly userService: UserService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    // 19 号工单：登录审计埋点
    private readonly operation: OperationService,
    // refresh 吊销工单（issues/36-refresh-revocation.md）：refresh token 白名单（服务端可吊销）
    @InjectRepository(RefreshToken)
    private readonly refreshTokenRepo: Repository<RefreshToken>,
  ) { }

  /**
   * 登录（对齐登录流程图）：
   * 用户不存在或密码错误 → 统一 401（防用户枚举）
   * 邮箱未激活（email_verified=0）/ 禁用（status=0）→ 403 明确提示
   * 通过后更新 lastLoginAt → 签发双 token（refresh 哈希落库）
   */
  async login(dto: LoginDto, client?: ClientContext): Promise<TokenPairResult> {
    const user = await this.userService.findByUsername(dto.username);
    const passwordOk = user
      ? await bcrypt.compare(dto.password, user.password)
      : false;
    if (!user || !passwordOk) {
      throw new UnauthorizedException('用户名或密码错误');
    }
    if (user.email_verified !== 1) {
      throw new ForbiddenException('邮箱未激活，请查收激活邮件完成激活后再登录');
    }
    if (user.status !== 1) {
      throw new ForbiddenException('用户已被禁用');
    }
    const roles = await this.userService.getRoleCodes(user.id);
    await this.userService.updateLastLogin(user.id);
    this.logger.log(`用户登录成功 userId=${user.id} username=${user.username}`);

    const result = await this.issueTokenPair(await this.toUserInfo(user, roles), client);
    // 19 号工单：审计埋点（仅登录成功路径；失败在抛异常处已返回，不产生日志）
    await this.operation.record({
      action: 'login',
      detail: '登录系统',
      actor: result.userInfo,
    });
    return result;
  }

  /**
   * 刷新 token（issues/36-refresh-revocation.md：服务端可吊销）：
   * 1) 验签 + type=refresh（无状态部分，拦伪造与 access 冒充）
   * 2) **查表**：token 哈希必须存在、未吊销、未过期（拦登出 / 改密 / 管理员踢人后的旧 token）
   * 3) 按 userId 重查用户（禁用/删除 → 401，角色实时新鲜）
   * 4) 轮换：旧行标记 revoked（一次性使用，重放必 401）→ 签发新双 token 并落库
   */
  async refresh(dto: RefreshTokenDto, client?: ClientContext): Promise<TokenPairResult> {
    let payload: JwtPayload;
    try {
      payload = this.jwt.verify<JwtPayload>(dto.refreshToken);
    } catch {
      throw new UnauthorizedException(REFRESH_MALFORMED);
    }
    if (payload.type !== 'refresh') {
      throw new UnauthorizedException(REFRESH_MALFORMED);
    }
    const row = await this.requireActiveRefreshToken(dto.refreshToken, payload.sub);
    // 按 userId 重查用户（禁用/删除 → 401），角色实时新鲜
    const user = await this.userService.getUserWithRoles(payload.sub);

    // 轮换：带 revoked_at IS NULL 条件，affected=0 说明已被并发请求抢先轮换（重放）
    const rotated = await this.refreshTokenRepo.update(
      { id: row.id, revoked_at: IsNull() },
      { revoked_at: new Date() },
    );
    if (!rotated.affected) {
      throw new UnauthorizedException(REFRESH_REJECTED);
    }
    this.logger.log(`token 刷新成功 userId=${user.userId}`);

    return this.issueTokenPair(user, client);
  }

  /**
   * 登出（refresh 吊销工单）：吊销**当前这一个** refresh token。
   *
   * 只吊销单会话是刻意的 —— 手机上登出不该把公司电脑的会话一起踢掉。
   * 幂等：token 不存在 / 已吊销 / 已过期都返回成功（登出失败没有可让用户处理的后果，
   * 报错只会让前端弹一个无意义 toast）。也刻意不区分，避免变成 token 存在性探测接口。
   *
   * 不需要登录态（@Public）：refreshToken 本身就是凭据；若要求带 access token，
   * access 过期后（2h）反而无法吊销 refresh，等于把泄露窗口重新开出来。
   */
  async logout(dto: LogoutDto): Promise<{ message: string }> {
    const row = await this.refreshTokenRepo.findOne({
      where: { token_hash: hashRefreshToken(dto.refreshToken) },
    });
    if (row && row.revoked_at === null) {
      await this.refreshTokenRepo.update({ id: row.id }, { revoked_at: new Date() });
      this.logger.log(`refreshToken 已吊销（登出）userId=${row.user_id}`);
    }
    return { message: '已登出' };
  }

  // ---------- 内部 ----------

  /** kh_user 实体 + 角色编码 → AuthUser（login 用；refresh 直接复用 getUserWithRoles 的结果） */
  private async toUserInfo(user: KhUser, roles: string[]): Promise<AuthUser> {
    const departmentId = user.department_id != null ? String(user.department_id) : null;
    return {
      userId: user.id,
      username: user.username,
      realName: user.real_name,
      email: user.email,
      avatar: user.avatar,
      roles,
      // 18 号工单：login 与 /auth/me 响应形状保持一致（都要带部门）
      department_id: departmentId,
      department_name: await this.userService.resolveDepartmentName(departmentId),
    };
  }

  /** 签发双 token：refresh 的 sha256 哈希落库（明文只回给客户端，服务端不存） */
  private async issueTokenPair(
    userInfo: AuthUser,
    client?: ClientContext,
  ): Promise<TokenPairResult> {
    const refreshToken = this.signRefreshToken(userInfo.userId, userInfo.username);
    await this.persistRefreshToken(userInfo.userId, refreshToken, client);
    return {
      accessToken: this.jwt.sign({
        sub: userInfo.userId,
        username: userInfo.username,
        type: 'access',
      }),
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: this.accessExpiresInSeconds(),
      userInfo,
    };
  }

  /** refresh token 落库（哈希 + 过期时间 + 客户端信息），顺带清理该用户已过期的历史行 */
  private async persistRefreshToken(
    userId: string,
    token: string,
    client?: ClientContext,
  ): Promise<void> {
    await this.purgeExpired(userId);
    await this.refreshTokenRepo.insert({
      id: this.snowflake.generate(),
      user_id: userId,
      token_hash: hashRefreshToken(token),
      expires_at: this.refreshExpiresAt(token),
      revoked_at: null,
      ...toClientColumns(client),
    });
  }

  /**
   * 取「存在 + 未吊销 + 未过期 + 归属该用户」的 refresh 行，否则 401。
   *
   * 四种情况合并成同一句文案：区分「已吊销」与「不存在」等于告诉攻击者
   * 某个 token 是否曾经合法（登出后与伪造的响应不同即可被枚举）。
   */
  private async requireActiveRefreshToken(
    token: string,
    userId: string,
  ): Promise<RefreshToken> {
    const row = await this.refreshTokenRepo.findOne({
      where: { token_hash: hashRefreshToken(token) },
    });
    if (
      !row ||
      row.revoked_at !== null ||
      row.expires_at.getTime() <= Date.now() ||
      // 哈希碰撞/伪造 payload 的兜底：token 的 sub 必须与行归属一致
      String(row.user_id) !== String(userId)
    ) {
      throw new UnauthorizedException(REFRESH_REJECTED);
    }
    return row;
  }

  /**
   * 按需清理：签发新 token 时删掉该用户已过期的行。
   *
   * 不做定时任务 —— 项目没有调度设施，为一个「过期行只是占空间」的表引入
   * 定时器不划算。登录/刷新是天然的低频触发点，一个用户的过期行永远不会堆积。
   */
  private async purgeExpired(userId: string): Promise<void> {
    await this.refreshTokenRepo.delete({
      user_id: userId,
      expires_at: LessThan(new Date()),
    });
  }

  /**
   * 签发 refreshToken（默认 signOptions 为 access 的 2h，此处单点覆盖为 7d）。
   *
   * payload 必须带随机 `jti`：JWT 的 `iat` 只精确到**秒**，同一用户在同一秒内
   * 登录两次会签出字节完全相同的 token（实测确认）。那会让「两行会话」退化成一行
   * —— 撞 token_hash 唯一索引直接 500，或（若忽略冲突）登出其中一个把另一个也带走。
   * jti 让每次签发唯一，会话才真正是 per-session。
   */
  private signRefreshToken(userId: string, username: string): string {
    return this.jwt.sign(
      { sub: userId, username, type: 'refresh', jti: crypto.randomUUID() },
      { expiresIn: this.config.get('JWT_REFRESH_EXPIRES', '7d') },
    );
  }

  /**
   * 从刚签发的 JWT 里取 exp 作为行过期时间 —— 与 token 自身**同源**，
   * 不重复解析 `JWT_REFRESH_EXPIRES`（两处解析迟早会不一致，届时表说有效、
   * JWT 说过期，或反过来让吊销多活一段）。
   */
  private refreshExpiresAt(token: string): Date {
    const decoded = this.jwt.decode(token) as { exp?: number } | null;
    if (!decoded?.exp) {
      // 只有 JWT_REFRESH_EXPIRES 被配成无 exp 的非法值才会到这里
      throw new InternalServerErrorException('refreshToken 缺少 exp，请检查 JWT_REFRESH_EXPIRES 配置');
    }
    return new Date(decoded.exp * 1000);
  }

  /** 解析 JWT_ACCESS_EXPIRES 为秒数（'2h' → 7200；'7200' → 7200），返回给前端展示用 */
  private accessExpiresInSeconds(): number {
    const raw = this.config.get<string>('JWT_ACCESS_EXPIRES', '2h').trim();
    const hours = /^(\d+)\s*h$/i.exec(raw);
    const seconds = hours ? Number(hours[1]) * 3600 : Number(raw);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 7200;
  }
}
