import { Entity, PrimaryColumn, Column, CreateDateColumn } from 'typeorm';
import { normalizeSnowflakeId } from '../../common/utils/snowflake-id.util';

/**
 * kh_refresh_token 表映射（见 init-scripts/postgresql/init.sql，refresh 吊销工单）
 *
 * refresh token 的服务端白名单：**只存 sha256 哈希，不存明文**。
 * - 不用 bcrypt：它不是用户口令，无需慢哈希；且每次 refresh 都要按哈希查表，
 *   bcrypt 只能全表比对（盐随机），根本查不了。
 * - `revoked_at IS NULL` = 有效；轮换 / 登出 / 改密 / 禁用都只是写这个时间戳，
 *   行不删（保留审计线索，便于「我的登录设备」与事后排查）。
 * - 行过期后由 `AuthService` 在签发新 token 时按用户顺手清掉（见 purgeExpired）。
 */
@Entity('kh_refresh_token')
export class RefreshToken {
  /** 记录ID（雪花ID，应用侧生成；对外不出参，仅作行主键） */
  @PrimaryColumn({
    type: 'bigint',
    transformer: {
      to: (value: string | number) => normalizeSnowflakeId(value, 'id'),
      from: (value: string) => value,
    },
  })
  id: string;

  /** 归属用户 → kh_user.id */
  @Column({ type: 'bigint', nullable: false })
  user_id: string;

  /** refresh token 的 sha256 十六进制串（唯一，见 uk_kh_refresh_token_hash） */
  @Column({ type: 'varchar', length: 64, nullable: false })
  token_hash: string;

  /** 过期时间（与 JWT 的 exp 一致，避免只验签不看表） */
  @Column({ type: 'timestamptz', nullable: false })
  expires_at: Date;

  /** 吊销时间：NULL = 有效；非 NULL = 已作废（轮换 / 登出 / 改密 / 禁用） */
  @Column({ type: 'timestamptz', nullable: true })
  revoked_at: Date | null;

  /** 签发时的客户端 UA（截断 255；为「我的登录设备」预留，不参与校验） */
  @Column({ type: 'varchar', length: 255, nullable: true })
  user_agent: string | null;

  /** 签发时的客户端 IP（截断 64；同上，仅展示用） */
  @Column({ type: 'varchar', length: 64, nullable: true })
  ip: string | null;

  /** 签发时间 */
  @CreateDateColumn({ type: 'timestamptz' })
  created_at: Date;
}
