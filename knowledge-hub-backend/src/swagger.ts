import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { APP_VERSION } from './health/app-version';

/**
 * Swagger / OpenAPI 挂载开关。
 *
 * 生产环境默认**关闭**：完整的 API 结构 + 全部 DTO schema 等于把攻击面地图公开，
 * 对内部知识库这种只给员工用的系统没有收益。
 * 需要时用 `ENABLE_SWAGGER=true` 显式打开（比如在预发环境联调）。
 */
export function isSwaggerEnabled(): boolean {
  if (process.env.ENABLE_SWAGGER === 'true') return true;
  if (process.env.ENABLE_SWAGGER === 'false') return false;
  return process.env.NODE_ENV !== 'production';
}

/** Swagger UI 路径（前端 nginx 与 README 引用此常量，保持一致） */
export const SWAGGER_PATH = 'api-docs';

/**
 * 构建 OpenAPI 文档并挂载到 /api-docs。
 *
 * - `addBearerAuth()`：Swagger UI 右上角出现 Authorize，可粘贴 access token 调试受保护接口。
 * - `persistAuthorization`：刷新页面不用重新粘贴 token。
 * - `tagsSorter/operationsSorter`：按字母序，接口多了之后分组更好找。
 */
export function setupSwagger(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Knowledge Hub API')
    .setDescription(
      [
        '企业级知识库后端接口文档。',
        '',
        '**鉴权**：除标注「公开」的接口外，全部需要 `Authorization: Bearer <accessToken>`。',
        '先调用 `POST /auth/login` 拿 `accessToken`，再点右上角 **Authorize** 填入。',
        '',
        '**健康检查**：`/health/live`（存活）、`/health/ready`（就绪，依赖不可用返回 503）、`/health`（汇总详情）。',
      ].join('\n'),
    )
    .setVersion(APP_VERSION)
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description:
          '粘贴 POST /auth/login 返回的 accessToken（不要带 "Bearer " 前缀）',
      },
      'bearer',
    )
    .addTag('auth', '认证：登录 / 刷新 / 登出 / 注册 / 找回密码')
    .addTag('document', '文档：上传 / 列表 / 详情 / 发布 / 审核')
    .addTag('health', '健康检查：存活 / 就绪 / 汇总详情')
    .addTag('search', '全文检索')
    .addTag('rag', 'RAG 检索')
    .addTag('kg', '知识图谱')
    .addTag('ai', 'AI 会话')
    .addTag('folder', '目录')
    .addTag('category', '分类字典')
    .addTag('tag', '标签字典')
    .addTag('team', '团队')
    .addTag('department', '部门')
    .addTag('user', '用户管理')
    .addTag('role', '角色与权限')
    .addTag('operation', '操作日志')
    .addTag('stats', '数据大盘')
    .addTag('announcement', '系统公告')
    .addTag('app', '根路由')
    .build();

  // deepScanRoutes：把嵌套 controller 的路由也扫进来，避免某些模块的路由在文档里缺失
  const document = SwaggerModule.createDocument(app, config, {
    deepScanRoutes: true,
  });

  // auth 控制器的补充文档。为什么不直接在 AuthController 上加装饰器：本工单的约束是
  // 不动 src/auth/*（并行分支正在改同一批文件）。这些补充是纯 OpenAPI 层的事实
  // （tag + 请求体示例），放在文档装配阶段等价，且不引入冲突。
  enrichAuthOperations(document);
  normalizeTags(document);

  SwaggerModule.setup(SWAGGER_PATH, app, document, {
    swaggerOptions: {
      persistAuthorization: true,
      tagsSorter: 'alpha',
      operationsSorter: 'alpha',
      docExpansion: 'none',
    },
    customSiteTitle: 'Knowledge Hub API Docs',
  });

  return document;
}

/** auth 接口的补充说明：路径 → { summary, body 示例 } */
const AUTH_OPERATIONS: Record<
  string,
  { summary: string; body?: Record<string, unknown> }
> = {
  'post /auth/login': {
    summary: '登录（公开）',
    body: { username: 'admin', password: '123456' },
  },
  'post /auth/refresh': {
    summary: '刷新 token（公开）',
    body: {
      refreshToken:
        'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMDAwMDAwMDAwMDAwMDAwMDAxIiwidHlwZSI6InJlZnJlc2gifQ.signature',
    },
  },
  'post /auth/logout': {
    summary: '登出（公开，吊销这一个 refresh token）',
    body: {
      refreshToken:
        'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMDAwMDAwMDAwMDAwMDAwMDAxIiwidHlwZSI6InJlZnJlc2gifQ.signature',
    },
  },
  'post /auth/register': {
    summary: '注册（公开）',
    body: {
      username: 'zhangsan',
      password: '123456',
      email: 'zhangsan@company.com',
      realName: '张三',
    },
  },
  'post /auth/password/send-code': {
    summary: '发送密码重置验证码（公开）',
    body: { email: 'admin@company.com' },
  },
  'post /auth/password/reset': {
    summary: '重置密码（公开）',
    body: {
      email: 'admin@company.com',
      code: '123456',
      newPassword: 'newpass123',
    },
  },
  'get /auth/me': { summary: '当前登录用户信息（需登录）' },
  'get /auth/permissions': { summary: '当前用户三级权限总览（需登录）' },
  'get /auth/reviewer-ids': { summary: '审批员列表（需登录）' },
};

/**
 * 把「没有 @ApiTags 的控制器」自动生成的类名 tag（Auth / Role / Ai / App）收敛到
 * 与文档顶层 tags 一致的小写名。
 *
 * 为什么需要：@nestjs/swagger 在控制器缺少 @ApiTags 时用类名（去掉 Controller 后缀）
 * 当 tag，于是 Swagger UI 侧栏会同时出现 `auth` 与 `Auth` 两个分组。涉及的文件都在
 * 本工单的禁改清单里（src/auth/*、src/ai/*），所以在文档装配阶段统一改名。
 */
const TAG_ALIASES: Record<string, string> = {
  Auth: 'auth',
  Role: 'role',
  Ai: 'ai',
  // 根控制器 AppController（GET /）没有归属模块，单独一组，避免混进业务分组
  App: 'app',
};

function normalizeTags(document: OpenAPIObject): void {
  for (const pathItem of Object.values(document.paths ?? {})) {
    for (const operation of Object.values(
      pathItem as Record<string, unknown>,
    )) {
      const op = operation as { tags?: string[] } | undefined;
      if (!op?.tags) continue;
      op.tags = op.tags.map((tag) => TAG_ALIASES[tag] ?? tag);
    }
  }
}

/**
 * 给 auth 路由补 tag / summary / 请求体示例。
 *
 * 只改「已由 createDocument 生成」的 operation 对象，不虚构不存在的路径：
 * 路径或方法对不上就跳过，避免文档与实际路由脱节。
 */
function enrichAuthOperations(document: OpenAPIObject): void {
  for (const [key, meta] of Object.entries(AUTH_OPERATIONS)) {
    const [method, path] = key.split(' ');
    const pathItem = document.paths?.[path] as
      Record<string, unknown> | undefined;
    const operation = pathItem?.[method] as
      | {
          tags?: string[];
          summary?: string;
          requestBody?: Record<string, unknown>;
        }
      | undefined;
    if (!operation) continue;

    operation.tags = ['auth'];
    operation.summary = meta.summary;
    if (meta.body) {
      operation.requestBody = {
        required: true,
        content: {
          'application/json': {
            schema: { type: 'object', example: meta.body },
          },
        },
      };
    }
  }
}
