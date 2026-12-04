import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { UserAdminService } from './user.service';
import { UserController } from './user.controller';
import { KhUser } from '../auth/entities/kh-user.entity';
import { KhRole } from '../auth/entities/kh-role.entity';
import { KhUserRole } from '../auth/entities/kh-user-role.entity';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { KhDepartment } from '../department/entities/kh-department.entity';
import { OperationModule } from '../operation/operation.module';

/**
 * 用户模块（管理端 CRUD，/user）
 * 三个鉴权域实体跨模块 forFeature 注册（角色关联读写 + 部门名校验），不 import AuthModule（无循环依赖）
 */
@Module({
    imports: [
        // refresh 吊销工单（issues/36-refresh-revocation.md）：RefreshToken 仅用于「禁用 / 重置密码 / 删除」时吊销该用户全部会话
        TypeOrmModule.forFeature([KhUser, KhRole, KhUserRole, KhDepartment, RefreshToken]),
        // 19 号工单：用户增删改审计埋点
        OperationModule,
    ],
    controllers: [UserController],
    providers: [UserAdminService],
    exports: [UserAdminService],
})
export class UserModule {}
