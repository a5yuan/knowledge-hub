import {
  Controller,
  Get,
  Post,
  Patch,
  Put,
  Delete,
  Body,
  Param,
  Query,
  UploadedFile,
  UseInterceptors,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { DocumentService } from './document.service';
import { CreateDocumentDto } from './dto/create-document.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';
import { QueryDocumentDto } from './dto/query-document.dto';
import { UploadDocumentDto } from './dto/upload-document.dto';
import { ReviewActionDto } from './dto/review-action.dto';
import { SaveContentDto } from './dto/save-content.dto';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthUser } from '../auth/interfaces/auth-user.interface';
import { TeamService } from '../team/team.service';
import { ALLOWED_EXTENSIONS } from '../file/file.service';

@ApiTags('document')
@ApiBearerAuth('bearer')
@Controller('document')
export class DocumentController {
  constructor(
    private readonly documentService: DocumentService,
    private readonly teamService: TeamService,
  ) { }

  /**
   * 上传文件并提交异步解析（pdf/docx/pptx/xlsx/txt/md）
   * 立即返回草稿摘要 JSON，前端轮询 GET /document/:id
   */
  @ApiOperation({
    summary: '上传文件并提交异步解析',
    description:
      '支持 pdf/docx/pptx/xlsx/txt/md，单文件 ≤10MB。立即返回草稿摘要，解析进度由前端轮询 GET /document/:id。',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    description: '文件 + 可选表单字段',
    schema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: { type: 'string', format: 'binary', description: '待解析的文档文件' },
        authorId: {
          type: 'string',
          description: '代传作者ID（雪花ID，仅 admin 可传他人）；不传 = 当前登录用户',
          example: '1000000000000000001',
        },
      },
    },
  })
  @Post('upload')
  @UseInterceptors(
    FileInterceptor('file', {
      // 对齐默认 flash 通道限制：≤10MB（切 self-hosted/cloud 可按需调大）
      limits: { fileSize: 10 * 1024 * 1024 },
    }),
  )
  upload(
    @CurrentUser() user: AuthUser,
    @UploadedFile() file?: Express.Multer.File,
    @Body() dto?: UploadDocumentDto,
  ) {
    if (!file) {
      throw new BadRequestException('缺少文件字段 file');
    }
    const ext = file.originalname.split('.').pop()?.toLowerCase() ?? '';
    if (!(ALLOWED_EXTENSIONS as readonly string[]).includes(ext)) {
      throw new BadRequestException(
        `不支持的文件格式 .${ext}，允许: ${ALLOWED_EXTENSIONS.join(', ')}`,
      );
    }
    return this.documentService.upload(file, dto, user);
  }

  /** 创建文档（需权限码 document:create，Admin 旁路；作者缺省取当前登录用户——09 号工单） */
  @ApiOperation({
    summary: '创建文档',
    description: '需权限码 document:create（Admin 旁路）。作者缺省取当前登录用户。',
  })
  @RequirePermission('document:create')
  @Post()
  create(@Body() dto: CreateDocumentDto, @CurrentUser() user: AuthUser) {
    return this.documentService.create(dto, user);
  }

  /** 分页查询文档列表（09 号工单：按当前用户可见性过滤；18 号工单：支持 zone=department） */
  @ApiOperation({
    summary: '分页查询文档列表',
    description: '按当前登录用户的可见性过滤（个人 / 团队 / 公开），支持标题模糊、分类、目录、团队、状态筛选。',
  })
  @ApiQuery({ name: 'page', required: false, description: '页码，从 1 开始', example: 1 })
  @ApiQuery({ name: 'pageSize', required: false, description: '每页条数', example: 20 })
  @ApiQuery({
    name: 'zone',
    required: false,
    description: '分区：mine / public / department / archive（只有 department 由后端解析）',
  })
  @Get()
  async findAll(@Query() query: QueryDocumentDto, @CurrentUser() user: AuthUser) {
    const scope = await this.teamService.resolveVisibilityScope(user);
    return this.documentService.findAll(query, scope, user);
  }

  /**
   * 待审核数量（角标轮询用）。注意：必须注册在 @Get(':id') 之前，否则被 :id 吞掉
   *
   * 工单 31 收口：此前**没有任何守卫**（工单 31 追加记录里写的「有 ROLE_REVIEWER 守卫」
   * 与代码不符，实测普通用户 200 且能拿到待审文档标题）。待审列表带 `title`，
   * 等于把一批还没发布的标题广播给全体登录用户，因此与 approve/reject 同一套守卫。
   */
  @Roles('ROLE_REVIEWER', 'ROLE_ADMIN')
  @RequirePermission('document:review')
  @Get('reviews/pending/count')
  pendingCount() {
    return this.documentService.pendingReviewCount();
  }

  /** 审核待办列表（review_result IS NULL，带文档标题）。注意：必须注册在 @Get(':id') 之前 */
  @Roles('ROLE_REVIEWER', 'ROLE_ADMIN')
  @RequirePermission('document:review')
  @Get('reviews/pending')
  pending() {
    return this.documentService.pendingReviews();
  }

  /** 单文档审核历史（含通过/驳回；09 号工单可见性口径：不可见与不存在同为 404） */
  @Get(':id/reviews')
  async history(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    const scope = await this.teamService.resolveVisibilityScope(user);
    return this.documentService.reviewHistory(id, scope);
  }

  /** 查询文档详情（09 号工单：不可见与不存在同为 404，不暴露存在性） */
  @ApiOperation({
    summary: '查询文档详情',
    description: '不可见与不存在一律 404，不暴露文档存在性。',
  })
  @ApiParam({ name: 'id', description: '文档ID（雪花ID）', example: '7532992098002276352' })
  @Get(':id')
  async findOne(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    const scope = await this.teamService.resolveVisibilityScope(user);
    return this.documentService.findOne(id, scope);
  }

  /** 更新文档元数据（需权限码 document:edit；审核开启时携带 status=1 会 400；关闭时 status 0→1 跳变触发投递） */
  @RequirePermission('document:edit')
  @Patch(':id')
  update(
    @Param('id') id: string,
    @Body() dto: UpdateDocumentDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.documentService.update(id, dto, user);
  }

  /**
   * 保存在线文档正文（工单 35）。
   *
   * 补的是断掉的最后一环：此前只有 `POST /document/upload`（文件解析）能写正文并置
   * `parse_state='success'`，在线新建的文档永远是空正文 → 永远过不了 approve 的空正文守卫。
   *
   * 已发布文档改正文会**重建索引**（重投 rag/kg/document.index），否则检索到的还是旧内容。
   */
  @ApiOperation({
    summary: '保存在线文档正文',
    description:
      '需权限码 document:edit。已发布文档改正文会重建索引（重投 rag/kg/document.index），否则检索到的仍是旧内容。',
  })
  @ApiParam({ name: 'id', description: '文档ID（雪花ID）' })
  @RequirePermission('document:edit')
  @Put(':id/content')
  saveContent(
    @Param('id') id: string,
    @Body() dto: SaveContentDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.documentService.saveContent(id, dto, user);
  }

  /**
   * 发布入口（按 REVIEW_ENABLED 分叉）：
   * false → 直接发布（status=1 + 投递 RAG/KG 队列 + Search 快照索引消息）
   * true  → 提审（status=2 + 审核记录；已发布重复提审会先清三套索引）
   */
  @ApiOperation({
    summary: '发布 / 提审',
    description:
      '按 REVIEW_ENABLED 分叉：false → 直接发布（status=1 + 投递 RAG/KG 队列 + Search 快照索引）；true → 提审（status=2 + 审核记录）。',
  })
  @ApiParam({ name: 'id', description: '文档ID（雪花ID）' })
  @Post(':id/publish')
  publish(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.documentService.publish(id, user);
  }

  /**
   * 审核通过（仅待审核，需 ROLE_REVIEWER / ROLE_ADMIN）：status=1 并投递 MQ 重建三套索引
   * 审核人身份取自 token 注入的当前登录用户
   */
  @Roles('ROLE_REVIEWER', 'ROLE_ADMIN')
  @RequirePermission('document:review')
  @Post(':id/approve')
  approve(
    @Param('id') id: string,
    @Body() dto: ReviewActionDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.documentService.approve(id, dto, user);
  }

  /**
   * 驳回（仅待审核，comment 必填，需 ROLE_REVIEWER / ROLE_ADMIN）：status=0 回草稿
   * 审核人身份取自 token 注入的当前登录用户
   */
  @Roles('ROLE_REVIEWER', 'ROLE_ADMIN')
  @RequirePermission('document:review')
  @Post(':id/reject')
  reject(
    @Param('id') id: string,
    @Body() dto: ReviewActionDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.documentService.reject(id, dto, user);
  }

  /** 下架编辑（仅已发布）：同步清三套索引后 status=0 回草稿（作者或管理员） */
  @Post(':id/save-draft')
  saveDraft(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.documentService.saveDraft(id, user);
  }

  /** 归档（仅已发布，作者或管理员）：status=3，三套索引异步清理，正文保留 */
  @Post(':id/archive')
  archive(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.documentService.archive(id, user);
  }

  /** 删除文档（逻辑删除；需权限码 document:delete **且** 是作者或管理员） */
  @RequirePermission('document:delete')
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.documentService.remove(id, user);
  }
}
