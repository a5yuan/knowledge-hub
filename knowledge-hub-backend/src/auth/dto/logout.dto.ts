import { IsJWT } from 'class-validator';

/**
 * 登出请求体（refresh 吊销工单）：携带要吊销的那一个 refreshToken。
 *
 * 必填而非可选：没有 token 就无法定位会话，静默返回成功会让「登出没生效」
 * 变成一个查不出来的 bug。要一次踢掉全部会话，走改密/管理员禁用路径。
 */
export class LogoutDto {
  /** 要吊销的刷新令牌（登录/刷新时签发，type=refresh） */
  @IsJWT({ message: 'refreshToken 必填且格式须为 JWT' })
  refreshToken: string;
}
