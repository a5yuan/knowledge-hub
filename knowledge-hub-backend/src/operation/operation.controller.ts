import { Controller, Get, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { OperationService } from './operation.service';
import { QueryOperationLogDto } from './dto/query-operation-log.dto';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthUser } from '../auth/interfaces/auth-user.interface';

/**
 * 操作日志接口（/operation，单数前缀）。
 *
 * ★ **只读**：不提供 POST / PATCH / DELETE。
 * 允许外部 POST 日志 = 允许伪造审计记录 —— 日志只能由 service 内部埋点产生。
 *
 * 权限：仅需登录，但**非管理员只能看到自己的操作**（工单 31 收尾发现：
 * 此前全员可见，日志里的 target_title 会把别人团队文档的标题泄露出去）。
 */
@ApiTags('operation')
@Controller('operation')
export class OperationController {
  constructor(private readonly operationService: OperationService) {}

  /** 操作日志分页（created_at DESC），支持 action / user_id / target_type 三筛选 */
  @Get()
  findAll(@Query() query: QueryOperationLogDto, @CurrentUser() user: AuthUser) {
    return this.operationService.findAll(query, {
      userId: user.userId,
      isAdmin: user.roles?.includes('ROLE_ADMIN') ?? false,
    });
  }
}
