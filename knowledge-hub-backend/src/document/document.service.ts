import {
    BadRequestException,
    ForbiddenException,
    Injectable,
    InternalServerErrorException,
    Logger,
    NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, In, IsNull, Repository } from 'typeorm';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { ConfigService } from '@nestjs/config';
import SnowflakeId from 'snowflake-id';
import { KhDocument } from './entities/document.entity';
import { KhDocumentReview } from './entities/document-review.entity';
import {
    DocumentContent,
    DocumentContentDocument,
} from './schemas/document-content.schema';
import { CreateDocumentDto } from './dto/create-document.dto';
import { QueryDocumentDto } from './dto/query-document.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';
import { UploadDocumentDto } from './dto/upload-document.dto';
import { ReviewActionDto } from './dto/review-action.dto';
import { SaveContentDto } from './dto/save-content.dto';
import { normalizeSnowflakeId } from '../common/utils/snowflake-id.util';
import { FileService } from '../file/file.service';
import { RustfsService } from '../storage/rustfs.service';
import {
    MqService,
    ROUTING_KEYS,
    ROUTING_KEY_DOC_INDEX,
    SEARCH_EXCHANGE,
    type DocumentIndexPayload,
    type RoutingKey,
} from '../mq/mq.service';
import { VectorIndexService } from '../es/vector-index.service';
import { DocIndexService } from '../es/doc-index.service';
import { isDocVisible, type VisibilityScope } from '../es/visibility-scope';
import { diffAttributeChanges, type AttributeField } from './attribute-diff';
import { KgService } from '../kg/kg.service';
import { TeamService } from '../team/team.service';
import { TagsService } from '../doc-meta/tags.service';
import { OperationService } from '../operation/operation.service';
import { KhUser } from '../auth/entities/kh-user.entity';
import type { AuthUser } from '../auth/interfaces/auth-user.interface';

/** 文档状态机：仅 1=已发布 参与三套索引（kh_chunk / kh_document / Neo4j） */
export const STATUS_DRAFT = 0;
export const STATUS_PUBLISHED = 1;
export const STATUS_PENDING_REVIEW = 2;
export const STATUS_ARCHIVED = 3;

@Injectable()
export class DocumentService {
    private readonly logger = new Logger(DocumentService.name);
    /** 应用侧雪花ID生成器（generate() 返回字符串，精度安全） */
    private readonly snowflake = new SnowflakeId();
    /** 审核开关（REVIEW_ENABLED=true: /publish=提审，需 /approve 通过才发布） */
    private readonly reviewEnabled: boolean;

    constructor(
        @InjectRepository(KhDocument)
        private readonly documentRepo: Repository<KhDocument>,
        @InjectRepository(KhDocumentReview)
        private readonly reviewRepo: Repository<KhDocumentReview>,
        @InjectModel(DocumentContent.name)
        private readonly contentModel: Model<DocumentContentDocument>,
        private readonly fileService: FileService,
        private readonly rustfs: RustfsService,
        private readonly mq: MqService,
        private readonly vectorIndex: VectorIndexService,
        private readonly docIndex: DocIndexService,
        private readonly kg: KgService,
        private readonly config: ConfigService,
        // 17 号工单：标签归属的唯一真相源在关联表，写侧与读侧都必须经本服务
        private readonly tagsService: TagsService,
        // 19 号工单：操作日志埋点（显式埋点，不用拦截器）
        private readonly operation: OperationService,
        // 18 号工单：zone=department 需按「同部门作者」构造 author_id 过滤
        @InjectRepository(KhUser)
        private readonly userRepo: Repository<KhUser>,
        // 工单 31 收口：写操作拒绝分支要判「这篇对他是否可见」，复用 09 号工单的作用域解析
        private readonly teamService: TeamService,
    ) {
        this.reviewEnabled = this.config.get('REVIEW_ENABLED') === 'true';
    }

    /**
     * 解析「作者 / 真实操作人」这一对署名（36 号工单）。
     *
     * 背景：此前 `author_id` 与 `create_by` 直接取自请求体，
     * 任何登录用户都能替别人署名 —— 而 `author_id` 是可见性规则 1（本人文档）的判据，
     * 伪造它等于伪造访问权，也是审计上的栽赃。
     *
     * 语义（保留 admin 代传能力）：
     * - `author_id`     = 被署名的作者（代传时是别人）
     * - `operated_by`   = 真实按下按钮的人（永远取 token，不取请求体）
     * - `create_by`     = 创建人，普通自传时与上面两者相同；**不再从请求体读取**
     *
     * 规则：
     * - 不传 → 自传，`author_id = operated_by = 当前用户`
     * - 传了且等于自己 → 等价于不传（放行）
     * - 传了且不等于自己 → 必须是 admin，否则 403；是 admin 时还要校验被署名者真实存在
     * - 未登录 → 一律 null（不允许凭空署名）
     */
    private async resolveAuthorship(
        requestedAuthor: string | null | undefined,
        user?: AuthUser,
    ): Promise<{ authorId: string | null; operatedBy: string | null }> {
        const operatorId = user?.userId ?? null;
        // 未登录（正常走不到：全局 JwtAuthGuard 兜底），不接受任何署名
        if (!operatorId) {
            return { authorId: null, operatedBy: null };
        }
        // 空串/纯空白视同未传（避免「传了空字符串」被当成一次代传）
        const requested = requestedAuthor?.trim() || null;
        if (!requested || requested === operatorId) {
            return { authorId: operatorId, operatedBy: operatorId };
        }
        // 到这里是代传：author ≠ operator
        if (!user?.roles?.includes('ROLE_ADMIN')) {
            throw new ForbiddenException('仅管理员可替他人署名（代传）');
        }
        /**
         * bigint 列的边界校验，两段都不能少：
         * 1. 非纯数字 → PG 类型错误（500）
         * 2. 纯数字但超出 int8 范围（> 9223372036854775807）→ PG 同样 500，
         *    报 `value "..." is out of range for type bigint`。
         * 两种情况语义上都是「这个作者不存在」，所以统一按 400 答复，
         * 而不是把一个 500 泄漏给调用方（也不会在日志里堆 QueryFailedError）。
         */
        if (!/^\d+$/.test(requested) || BigInt(requested) > 9223372036854775807n) {
            throw new BadRequestException(`代传作者 ${requested} 不存在或已删除`);
        }
        const exists = await this.userRepo.findOne({
            where: { id: requested, deleted: false },
            select: { id: true },
        });
        if (!exists) {
            throw new BadRequestException(`代传作者 ${requested} 不存在或已删除`);
        }
        return { authorId: requested, operatedBy: operatorId };
    }

    /**
     * 写操作授权（工单 31 收口：批量归档/删除/移动、单文档保存、状态流转共用）。
     *
     * 漏洞原貌：`archive()` / `remove()` / `update()` / `saveContent()` / `saveDraft()` / `publish()`
     * 只判「文档存在」，不判「谁能改」—— 而 `document:edit` / `document:delete` 两个权限码
     * ROLE_USER **本来就持有**（init.sql:175-176）。于是任何登录用户拿到一个文档 id
     * 就能归档、删除、改标题、把别人的文档挪进自己的目录。前端批量操作只是把同一批请求
     * 扇出 N 次（`batchDocuments`），所以「批量」并不需要单独的守护。
     *
     * 判据与可见性**是两条规则，不能合并**：可见 = 能读（本人 ∪ 已发布公开 ∪ 已发布本团队），
     * 可写 = 作者本人 ∪ admin。团队成员能读到别人的公开文档，但绝不能改它。
     * 因此这里不复制可见性规则，只在「拒绝」分支借一次 `isDocVisible` 决定错误的暴露口径：
     * - 对这篇不可见 → 404（与 `findOne` 同一口径，不暴露存在性）
     * - 可见但不可写 → 403（他列表里看得到这篇，回「不存在」才是误导）
     */
    private async assertDocWritable(doc: KhDocument, user?: AuthUser): Promise<void> {
        // 未登录（正常走不到：全局 JwtAuthGuard 兜底）一律拒绝，不留隐式放行口子
        if (!user?.userId) {
            throw new ForbiddenException('仅文档作者或管理员可执行该操作');
        }
        if (user.roles?.includes('ROLE_ADMIN')) return;
        // 作者本人是唯一合法的非管理员写者（代传时 author_id 是被署名者，语义正确）
        if (doc.author_id && doc.author_id === user.userId) return;
        const scope = await this.teamService.resolveVisibilityScope(user);
        if (!isDocVisible(doc, scope)) {
            throw new NotFoundException(`文档 ${doc.id} 不存在`);
        }
        throw new ForbiddenException('仅文档作者或管理员可执行该操作');
    }

    /**
     * 上传文件并提交异步解析（对应流程图：上传 → RustFS 原文件 → PG 草稿 → 后台解析）
     * 立即返回草稿摘要 JSON，前端轮询 GET /document/:id 拿状态与正文
     */
    async upload(file: Express.Multer.File, dto?: UploadDocumentDto, user?: AuthUser) {
        // multer 在 Windows 下把 originalname 按 latin1 解码，中文文件名需转回 UTF-8
        const filename = Buffer.from(file.originalname, 'latin1').toString('utf8');

        /**
         * 36 号工单：署名必须在**落任何存储之前**定下来 ——
         * 403/400 若发生在 RustFS/Mongo 写入之后，就会留下一份没有归属的孤儿文件。
         */
        const { authorId, operatedBy } = await this.resolveAuthorship(dto?.authorId, user);

        const id = this.snowflake.generate();
        const objectKey = `documents/${id}/${filename}`;

        // 1. RustFS 存原文件
        await this.rustfs.upload(objectKey, file.buffer, file.mimetype || 'application/octet-stream');

        // 2. Mongo 写正文记录（空正文 + parse_state=pending）
        const content = await this.contentModel.create({
            documentId: id,
            parse_state: 'pending',
            source_file_name: filename,
            source_file_key: objectKey,
        });

        // 3. PG 写草稿元数据（title = 文件名去扩展名）
        const title = filename.replace(/\.[^.]+$/, '') || filename;
        const doc = this.documentRepo.create({
            id,
            title,
            content_id: content._id.toString(),
            status: 0, // 草稿
            // 20 号工单：文件体积入元数据（个人中心存储占用 / 列表 fileSize 的唯一来源）
            file_size: String(file.size),
            // 36 号工单：作者/操作人来自 token（代传仅 admin），不再取请求体的 create_by
            author_id: authorId,
            operated_by: operatedBy,
            create_by: operatedBy,
        });
        await this.documentRepo.save(doc);
        this.logger.log(`文件上传完成 docId=${id} filename=${filename} size=${file.size} bytes`);

        // 19 号工单：审计埋点（业务落库之后；record 内部吞错，绝不阻断上传）
        await this.operation.record({
            action: 'upload',
            target_type: 'document',
            target_id: id,
            target_title: title,
            detail: `上传文件 ${filename}`,
            actor: user,
        });

        // 4. 后台解析，不阻塞请求
        void this.processParse(id, file.buffer, filename);

        // 5. 返回草稿摘要 JSON
        return {
            id,
            title,
            parse_state: 'pending',
            poll_url: `/document/${id}`,
            source_file_url: this.rustfs.publicUrl(objectKey),
        };
    }

    /** 后台解析：FileService 分发 → markdown 落 Mongo → summary/word_count 更新 PG */
    private async processParse(docId: string, buffer: Buffer, filename: string): Promise<void> {
        await this.contentModel
            .updateOne({ documentId: docId }, { parse_state: 'running' })
            .catch(() => undefined);
        try {
            const { markdown } = await this.fileService.dispatch(buffer, filename, docId);
            const summary = markdown
                .replace(/[#>*`~\[\]()!|>-]/g, '')
                .trim()
                .slice(0, 200);
            const wordCount = markdown.replace(/\s/g, '').length;

            await this.contentModel.updateOne(
                { documentId: docId },
                { content: markdown, format: 'markdown', parse_state: 'success', parse_error: '' },
            );
            await this.documentRepo.update({ id: docId }, { summary, word_count: wordCount });
        } catch (err) {
            const message = (err as Error).message?.slice(0, 500) ?? '未知解析错误';
            await this.contentModel
                .updateOne({ documentId: docId }, { parse_state: 'failed', parse_error: message })
                .catch(() => undefined);
        }
    }

    /** 创建文档：先写正文（Mongo）取 _id 作为 content_id，再写元数据（PG）；作者缺省取当前登录用户（09 号工单） */
    async create(dto: CreateDocumentDto, user?: AuthUser) {
        // 堵绕审口子：审核开启时禁止直发（状态机唯一发布入口 = /publish 提审 → /approve）
        if (this.reviewEnabled && dto.status === STATUS_PUBLISHED) {
            throw new BadRequestException('审核已开启，请创建草稿后走 /publish 提审流程');
        }
        /**
         * 17 号工单：tag_ids 走关联表；tags 是派生值，剔除避免客户端直写造成串/关联漂移。
         * 36 号工单：`author_id` / `create_by` 也一并摘掉，由服务端重新赋值 ——
         * 只覆盖不摘掉，署名就仍然依赖「展开与赋值谁在后面」这种顺序巧合。
         */
        const requestedAuthor = dto.author_id;
        const { tag_ids, ...rest } = dto;
        delete (rest as { tags?: string }).tags;
        delete rest.author_id;
        delete rest.create_by;

        // 校验在写库之前：403/400 不该留下一条半成品文档
        const { authorId, operatedBy } = await this.resolveAuthorship(requestedAuthor, user);

        const id = this.snowflake.generate();
        const content = await this.contentModel.create({ documentId: id });
        const doc = this.documentRepo.create({
            ...rest,
            id,
            content_id: content._id.toString(),
            author_id: authorId,
            operated_by: operatedBy,
            create_by: operatedBy,
        });
        const saved = await this.documentRepo.save(doc);
        const tagIds = tag_ids ?? [];
        if (tagIds.length > 0) {
            await this.tagsService.replaceDocumentTags(saved.id, tagIds);
        }
        /**
         * 工单 35：创建即发布（仅 REVIEW_ENABLED=false 时 dto.status=1 能走到这里）
         * 必须与 /publish 一样投递三套索引 —— 否则 PG 已是「已发布」，索引里却什么都没有，
         * 且没有任何消息可供对账追溯。此前该路径只落库、不投递。
         */
        if (saved.status === STATUS_PUBLISHED) {
            await this.dispatchPublish(saved);
            await this.dispatchIndex(saved);
        }
        // 19 号工单：审计埋点（主体 + 标签全部落库成功后）
        await this.operation.record({
            action: 'upload',
            target_type: 'document',
            target_id: saved.id,
            target_title: saved.title,
            detail: '创建在线文档',
            actor: user,
        });
        return { ...saved, tag_ids: tagIds };
    }

    /**
     * 分页查询文档元数据列表（09 号工单：非 admin 按可见性三规则过滤——
     * 本人任何状态 ∪ 已发布+公开 ∪ 已发布+本团队；审核人另可见待审核）
     * 客户端 filter 与可见性 AND 求交（只能收紧不能放宽）
     */
    async findAll(query: QueryDocumentDto, scope?: VisibilityScope, user?: AuthUser) {
        const {
            page = 1,
            pageSize = 20,
            id,
            title,
            category_id,
            folder_id,
            team_id,
            author_id,
            tags,
            status,
            is_public,
            zone,
            exclude_archived,
        } = query;
        const qb = this.documentRepo
            .createQueryBuilder('d')
            .where('d.deleted = :deleted', { deleted: false });
        if (id !== undefined) qb.andWhere('d.id = :id', { id });
        if (category_id !== undefined) qb.andWhere('d.category_id = :category_id', { category_id });
        if (folder_id !== undefined) qb.andWhere('d.folder_id = :folder_id', { folder_id });
        if (team_id !== undefined) qb.andWhere('d.team_id = :team_id', { team_id });
        if (author_id !== undefined) qb.andWhere('d.author_id = :author_id', { author_id });
        if (status !== undefined) qb.andWhere('d.status = :status', { status });
        // 20 号工单：mine/public 分区需要「不等于归档」，status 精确值表达不了（见 DTO 注释）
        if (exclude_archived) {
            qb.andWhere('d.status != :excludeArchived', { excludeArchived: STATUS_ARCHIVED });
        }
        if (is_public !== undefined) qb.andWhere('d.is_public = :is_public', { is_public });
        if (title !== undefined) qb.andWhere('d.title LIKE :title', { title: `%${title}%` });
        // ⚠️ 17 号工单遗留：这是对「派生串」的模糊匹配（D 方案下串只是历史兼容值）。
        // 前端已不再发送该参数；保留仅为不破坏既有调用方。后续应改为按关联表 tag_id 过滤。
        if (tags !== undefined) qb.andWhere('d.tags LIKE :tags', { tags: `%${tags}%` });
        // 18 号工单（决策 10d）：部门分区 = 「文档作者所属部门 = 当前用户所属部门」
        if (zone === 'department') {
            const myDeptId = user?.department_id;
            if (!myDeptId) {
                throw new BadRequestException('当前用户未归属任何部门，无法查看部门文档');
            }
            const peers = await this.userRepo.find({
                where: { department_id: myDeptId, deleted: false },
                select: { id: true },
            });
            // In([]) 在 TypeORM 中生成 IN (NULL) 恒假条件，这里显式短路，语义更清晰
            // （与 17 号工单的 N+1/空集处理同一坑）
            if (peers.length === 0) {
                return { items: [], total: 0, page, pageSize, _meta: emptyListMeta() };
            }
            qb.andWhere('d.author_id IN (:...deptAuthorIds)', {
                deptAuthorIds: peers.map((p) => String(p.id)),
            });
        }
        if (scope && !scope.isAdmin) {
            // 语义与 es/visibility-scope.ts 的 buildVisibilityFilter 一一对应
            qb.andWhere(
                new Brackets((inner) => {
                    // 规则 1：本人文档（任何状态）
                    inner.where('d.author_id = :visUid', { visUid: scope.userId });
                    // 规则 2：已发布 + 公开
                    inner.orWhere('d.status = :visPub AND d.is_public = true', {
                        visPub: STATUS_PUBLISHED,
                    });
                    // 规则 3：已发布 + 本团队（无团队时该分支恒不命中）
                    inner.orWhere(
                        new Brackets((team) => {
                            team.where('d.status = :visPub2', { visPub2: STATUS_PUBLISHED });
                            if (scope.teamIds.length > 0) {
                                team.andWhere('d.team_id IN (:...visTeamIds)', {
                                    visTeamIds: scope.teamIds,
                                });
                            } else {
                                team.andWhere('1 = 0');
                            }
                        }),
                    );
                    // 审核人可见待审核（审核工作台依赖）
                    if (scope.canReview) {
                        inner.orWhere('d.status = :visPending', { visPending: STATUS_PENDING_REVIEW });
                    }
                }),
            );
        }
        const [items, total] = await qb
            .orderBy('d.created_at', 'DESC')
            .skip((page - 1) * pageSize)
            .take(pageSize)
            .getManyAndCount();
        // 17 号工单：标签由关联表得出（绝不解析 tags 串）；一次 SQL 覆盖整页，避免 N+1
        const tagMap = await this.tagsService.getTagIdsByDocuments(items.map((d) => d.id));
        /**
         * 列表补前端三列（文件类型 / 上传人 / 解析状态）所需的批量查询。
         *
         * 关键约束：**整页一次查询，禁止 N+1**。一页最多 100 条，逐条 findOne 会把
         * 列表接口从百毫秒级拖到秒级；这里两条查询都按 `$in` / `In(ids)` 一次取全，
         * 且并发执行。`_meta` 分别记录两条查询的耗时（毫秒），供 A/B（批量 vs 循环）对比。
         *
         * - 文件类型 / 解析状态：Mongo `document_content`（camelCase `documentId`，雪花ID字符串）
         * - 上传人：PG `kh_user`（`kh_document.author_id` → `kh_user.username`，real_name 优先）
         */
        const ids = items.map((d) => String(d.id));
        const authorIds = [
            ...new Set(items.map((d) => d.author_id).filter((id): id is string => !!id)),
        ];
        const [contents, users] = await Promise.all([
            timeIt(async () => {
                if (ids.length === 0) return [] as DocumentContentLite[];
                return await this.contentModel
                    .find({ documentId: { $in: ids }, deleted: false })
                    .select({ documentId: 1, parse_state: 1, source_file_name: 1, format: 1 })
                    .lean<DocumentContentLite[]>();
            }),
            timeIt(async () => {
                if (authorIds.length === 0) return [] as KhUserMinimal[];
                return await this.userRepo.find({
                    where: { id: In(authorIds) },
                    select: { id: true, username: true, real_name: true },
                });
            }),
        ]);
        const mongoQueryMs = contents.ms;
        const userJoinMs = users.ms;
        const contentById = new Map(contents.value.map((c) => [String(c.documentId), c]));
        // 显示名优先 real_name（真实姓名），缺失则回落 username（登录名，必非空）
        const nameById = new Map(
            users.value.map((u) => [String(u.id), u.real_name?.trim() || u.username]),
        );
        return {
            items: items.map((d) => {
                const content = contentById.get(String(d.id));
                const ownerName = d.author_id
                    ? (nameById.get(String(d.author_id)) ?? null)
                    : null;
                return {
                    ...d,
                    tag_ids: tagMap.get(String(d.id)) ?? [],
                    // 优先按原始文件名取扩展名；在线创建 / 无文件名的文档回退用 content.format
                    // （format=markdown → md），否则这三列在“在线文档”上又会是空的
                    file_type:
                        fileTypeFromFileName(content?.source_file_name) ??
                        formatToFileType(content?.format),
                    owner_name: ownerName,
                    parse_state: content?.parse_state ?? null,
                };
            }),
            total,
            page,
            pageSize,
            _meta: {
                mongoQueryMs: roundMs(mongoQueryMs),
                userJoinMs: roundMs(userJoinMs),
            },
        };
    }

    /**
     * 查询文档详情（元数据 + MongoDB 正文 + 解析状态），供前端轮询（09 号工单：按可见性判定，不可见与不存在同为 404 不暴露存在性）
     */
    async findOne(id: string, scope?: VisibilityScope) {
        const docId = normalizeSnowflakeId(id, 'id');
        const doc = await this.documentRepo.findOne({
            where: { id: docId, deleted: false },
        });
        if (!doc) {
            throw new NotFoundException(`文档 ${docId} 不存在`);
        }
        if (scope && !isDocVisible(doc, scope)) {
            throw new NotFoundException(`文档 ${docId} 不存在`);
        }
        const content = await this.contentModel.findOne({
            documentId: docId,
            deleted: false,
        });
        // 17 号工单：标签由关联表得出（读侧只认关联表）
        const tagMap = await this.tagsService.getTagIdsByDocuments([docId]);
        return {
            ...doc,
            tag_ids: tagMap.get(String(docId)) ?? [],
            content: content?.content ?? null,
            parse_state: content?.parse_state ?? 'pending',
            parse_error: content?.parse_error ?? null,
            source_file_name: content?.source_file_name ?? null,
            source_file_url: content?.source_file_key
                ? this.rustfs.publicUrl(content.source_file_key)
                : null,
        };
    }

    /**
     * 发布入口（按 REVIEW_ENABLED 分叉）：
     * false → 直接发布：status=1 + publish_time + 投递 RAG/KG 队列 + Search 快照索引消息（现状行为）
     * true  → 提审：status=2 + 写审核记录（before_status），需 /approve 通过才发布；
     *         已发布文档重复提审会先清三套索引（离开 Published 即无索引）
     */
    async publish(id: string, user?: AuthUser) {
        const docId = normalizeSnowflakeId(id, 'id');
        const doc = await this.documentRepo.findOne({
            where: { id: docId, deleted: false },
        });
        if (!doc) {
            throw new NotFoundException(`文档 ${docId} 不存在`);
        }
        // 工单 31 收口：状态流转同样是写操作 —— 不能让别人替你提审/发布你的文档
        await this.assertDocWritable(doc, user);
        if (doc.status === STATUS_ARCHIVED) {
            throw new BadRequestException('文档已归档，不可再发布');
        }
        if (doc.status === STATUS_PENDING_REVIEW) {
            throw new BadRequestException('文档已在待审核中，请等待审核结果');
        }
        if (!this.reviewEnabled) {
            // 开关关闭：直发（重复发布幂等）
            doc.status = STATUS_PUBLISHED;
            doc.publish_time = new Date();
            await this.documentRepo.save(doc);
            await this.dispatchPublish(doc);
            await this.dispatchIndex(doc);
            // 19 号工单：审计埋点
            await this.operation.record({
                action: 'publish',
                target_type: 'document',
                target_id: doc.id,
                target_title: doc.title,
                detail: '发布文档',
                actor: user,
            });
            return {
                id: doc.id,
                status: doc.status,
                publish_time: doc.publish_time,
                queues: [...ROUTING_KEYS],
                indexExchange: SEARCH_EXCHANGE,
            };
        }
        // 开关开启：提审
        const beforeStatus = doc.status;
        if (beforeStatus === STATUS_PUBLISHED) {
            await this.clearThreeIndexes(docId);
        }
        doc.status = STATUS_PENDING_REVIEW;
        await this.documentRepo.save(doc);
        await this.reviewRepo.insert({
            id: this.snowflake.generate(),
            document_id: docId,
            before_status: beforeStatus,
        });
        this.logger.log(`文档提审 docId=${docId} before_status=${beforeStatus}`);
        // 19 号工单：提审与直发共用 action=publish，靠 detail 区分（前端 tag 语义仍是「发布」）
        await this.operation.record({
            action: 'publish',
            target_type: 'document',
            target_id: docId,
            target_title: doc.title,
            detail: '提交审核',
            actor: user,
        });
        return {
            id: doc.id,
            status: doc.status,
            before_status: beforeStatus,
            review: 'submitted',
            next: 'POST /document/:id/approve | POST /document/:id/reject',
        };
    }

    /**
     * 审核通过（仅待审核）：回填审核记录 → status=1 → 投递 MQ 重建三套索引
     * 审核人身份取自当前登录用户（token 注入），不再信任请求体
     */
    async approve(id: string, dto: ReviewActionDto, user?: AuthUser) {
        const docId = normalizeSnowflakeId(id, 'id');
        const doc = await this.documentRepo.findOne({
            where: { id: docId, deleted: false },
        });
        if (!doc) {
            throw new NotFoundException(`文档 ${docId} 不存在`);
        }
        if (doc.status !== STATUS_PENDING_REVIEW) {
            throw new BadRequestException('仅待审核状态的文档可通过审核');
        }
        /**
         * 工单 35：空正文不得通过审核。
         *
         * 判据与两条索引管线**完全一致**（`pipeline.service.ts:48` /
         * `kg-pipeline.service.ts:49`）：`parse_state === 'success'` 且正文非空。
         * 否则会出现「审核通过 → 状态变已发布 → 管线跳过 → 检索与图谱永远查不到」，
         * 而审核人以为自己发布成功了。
         *
         * 实测背景（2026-12-02 E2E 夹具）：4 篇空正文文档走完了 upload→publish→approve，
         * 结果三套索引里一个分块、一个图谱节点都没有，只有一张 PG 状态。
         *
         * 注意：`parse_state='success'` 目前**只有文件解析路径**（`processParse`）会置。
         * 在线创建/编辑的正文没有对应接口，所以在线文档必然停在 `pending` ——
         * 这条守卫会如实挡住它们，这正是期望行为（没有正文的文档不该被发布）。
         */
        const content = await this.contentModel.findOne({ documentId: docId, deleted: false });
        if (!content || content.parse_state !== 'success' || !content.content?.trim()) {
            throw new BadRequestException(
                `文档正文为空或未解析成功（parse_state=${content?.parse_state ?? 'not_found'}），` +
                    `通过审核后会成为一条检索不到的空文档。请先上传/补全正文后再提交审核`,
            );
        }
        await this.settleReview(docId, 1, user, dto?.comment?.trim() || null);
        doc.status = STATUS_PUBLISHED;
        // 首审通过写入发布时间，复审（1→2→1）保留首次发布时间
        if (!doc.publish_time) {
            doc.publish_time = new Date();
        }
        await this.documentRepo.save(doc);
        await this.dispatchPublish(doc);
        await this.dispatchIndex(doc);
        // 19 号工单：审计埋点（审核意见可空，非空时并入明细）
        const approveComment = dto?.comment?.trim();
        await this.operation.record({
            action: 'review-approve',
            target_type: 'document',
            target_id: docId,
            target_title: doc.title,
            detail: approveComment ? `审核通过：${approveComment}` : '审核通过',
            actor: user,
        });
        return {
            id: doc.id,
            status: doc.status,
            publish_time: doc.publish_time,
            queues: [...ROUTING_KEYS],
            indexExchange: SEARCH_EXCHANGE,
        };
    }

    /**
     * 驳回（仅待审核，comment 必填）：回填审核记录 → status=0 回草稿（待审核本就无索引，无需清理）
     * 审核人身份取自当前登录用户（token 注入），不再信任请求体
     */
    async reject(id: string, dto: ReviewActionDto, user?: AuthUser) {
        const docId = normalizeSnowflakeId(id, 'id');
        const comment = dto?.comment?.trim();
        if (!comment) {
            throw new BadRequestException('驳回意见 comment 必填');
        }
        const doc = await this.documentRepo.findOne({
            where: { id: docId, deleted: false },
        });
        if (!doc) {
            throw new NotFoundException(`文档 ${docId} 不存在`);
        }
        if (doc.status !== STATUS_PENDING_REVIEW) {
            throw new BadRequestException('仅待审核状态的文档可驳回');
        }
        await this.settleReview(docId, 2, user, comment);
        doc.status = STATUS_DRAFT;
        await this.documentRepo.save(doc);
        // 19 号工单：审计埋点（驳回原因必填，直接进明细）
        await this.operation.record({
            action: 'review-reject',
            target_type: 'document',
            target_id: docId,
            target_title: doc.title,
            detail: `审核驳回：${comment}`,
            actor: user,
        });
        return { id: doc.id, status: doc.status, review: 'rejected' };
    }

    /** 回填该文档最新一条待审记录（review_result / 审核人取自登录用户 / 意见 / 时间） */
    private async settleReview(
        docId: string,
        result: 1 | 2,
        user: AuthUser | undefined,
        comment: string | null,
    ): Promise<void> {
        const pending = await this.reviewRepo.findOne({
            where: { document_id: docId, review_result: IsNull() },
            order: { created_at: 'DESC' },
        });
        if (!pending) return;
        pending.review_result = result;
        pending.reviewer_id = user?.userId ?? null;
        pending.reviewer_name = user?.realName ?? null;
        pending.review_comment = comment;
        pending.reviewed_at = new Date();
        await this.reviewRepo.save(pending);
    }

    /** 下架编辑（仅已发布）：同步清三套索引后 status=0 回草稿；清理失败即抛错不落库，避免下架后检索残留 */
    async saveDraft(id: string, user?: AuthUser) {
        const docId = normalizeSnowflakeId(id, 'id');
        const doc = await this.documentRepo.findOne({
            where: { id: docId, deleted: false },
        });
        if (!doc) {
            throw new NotFoundException(`文档 ${docId} 不存在`);
        }
        /**
         * 工单 31 收口：本接口原先连 `user` 都没有入参 —— 任何登录用户（哪怕只有
         * document:list）都能把**任何人**的已发布文档下架。下架会清三套索引，
         * 是比归档更狠的「让它从检索里消失」，必须与其它写路径同一把锁。
         */
        await this.assertDocWritable(doc, user);
        if (doc.status !== STATUS_PUBLISHED) {
            throw new BadRequestException('仅已发布状态的文档可下架编辑');
        }
        const failed = await this.clearThreeIndexes(docId);
        if (failed.length > 0) {
            throw new InternalServerErrorException(
                `索引清理失败(${failed.join(',')})，文档仍为已发布状态，请重试`,
            );
        }
        doc.status = STATUS_DRAFT;
        await this.documentRepo.save(doc);
        return { id: doc.id, status: doc.status, publish_time: doc.publish_time };
    }

    /** 归档（仅已发布）：status=3 先落库，三套索引异步清理（fire-and-forget）；归档为终态，正文与原文件保留 */
    async archive(id: string, user?: AuthUser) {
        const docId = normalizeSnowflakeId(id, 'id');
        const doc = await this.documentRepo.findOne({
            where: { id: docId, deleted: false },
        });
        if (!doc) {
            throw new NotFoundException(`文档 ${docId} 不存在`);
        }
        // 工单 31 收口：归档是不可逆终态，且本接口原先没有任何权限码守卫 —— 作者/管理员之外一律拒绝
        await this.assertDocWritable(doc, user);
        if (doc.status !== STATUS_PUBLISHED) {
            throw new BadRequestException('仅已发布状态的文档可归档');
        }
        doc.status = STATUS_ARCHIVED;
        await this.documentRepo.save(doc);
        /**
         * 工单 30：清理失败必须**可被发现**。
         *
         * 原实现是 `void this.clearThreeIndexes(docId)` —— 返回值里的失败项直接丢掉，
         * 只剩一条普通日志。归档语义是「不再出现」，可索引残留会让它继续被召回，
         * 而用户在日志里看不到任何异常。这里等结果，并把失败项打成结构化 ERROR
         * （对账脚本按同样的字段捞：`indexCleanupFailed=docId,索引名`）。
         */
        const failedIndexes = await this.clearThreeIndexes(docId);
        if (failedIndexes.length > 0) {
          this.logger.error(
            `indexCleanupFailed docId=${docId} indexes=${failedIndexes.join(',')} ` +
              `归档已落库，但索引残留会让该文档继续被召回，需对账修复`,
          );
        }
        // 19 号工单：审计埋点（索引清理是 fire-and-forget，日志不等它）
        await this.operation.record({
            action: 'archive',
            target_type: 'document',
            target_id: docId,
            target_title: doc.title,
            detail: '归档文档',
            actor: user,
        });
        return { id: doc.id, status: doc.status };
    }

    /** 待审核数量（前端角标轮询；命中 idx_kh_document_review_pending 部分索引） */
    async pendingReviewCount() {
        const count = await this.reviewRepo.count({
            where: { review_result: IsNull() },
        });
        return { count };
    }

    /** 审核待办列表（review_result IS NULL，附带文档标题/状态） */
    async pendingReviews() {
        return this.reviewRepo
            .createQueryBuilder('r')
            .leftJoin(KhDocument, 'd', 'd.id = r.document_id')
            .where('r.review_result IS NULL')
            .orderBy('r.created_at', 'DESC')
            .addSelect('r.id', 'id')
            .addSelect('r.document_id', 'document_id')
            .addSelect('d.title', 'title')
            .addSelect('d.status', 'doc_status')
            .addSelect('r.before_status', 'before_status')
            .addSelect('r.created_at', 'created_at')
            .getRawMany();
    }

    /**
     * 单文档审核历史（含通过/驳回，按提审时间倒序）。
     *
     * 工单 31 收口：原先只按 `document_id` 查库 —— 随便猜一个 id 就能读到别人的
     * 审核意见与审核人姓名（驳回意见往往写着「这篇数据有问题」这类内部判断）。
     * 可见性口径与 `findOne` 完全一致：不可见与不存在同为 404。
     */
    async reviewHistory(id: string, scope?: VisibilityScope) {
        const docId = normalizeSnowflakeId(id, 'id');
        if (scope) {
            const doc = await this.documentRepo.findOne({
                where: { id: docId, deleted: false },
            });
            if (!doc || !isDocVisible(doc, scope)) {
                throw new NotFoundException(`文档 ${docId} 不存在`);
            }
        }
        return this.reviewRepo.find({
            where: { document_id: docId },
            order: { created_at: 'DESC' },
        });
    }

    /** 投递发布消息到 RAG/KG 队列（09 号工单：携带可见性字段，kh_chunk 写入用）；单队列失败仅记日志，不阻断发布 */
    private async dispatchPublish(doc: KhDocument): Promise<void> {
        const payload = {
            docId: doc.id,
            title: doc.title,
            publishedAt: new Date().toISOString(),
            authorId: doc.author_id,
            teamId: doc.team_id,
            status: doc.status,
            isPublic: doc.is_public,
        };
        for (const key of ROUTING_KEYS as readonly RoutingKey[]) {
            try {
                await this.mq.publish(key, payload);
            } catch (err) {
                this.logger.error(
                    `发布消息投递失败 docId=${doc.id} routingKey=${key}: ${(err as Error).message}`,
                );
            }
        }
    }

    /**
     * 构建文档快照（整篇元数据 + 正文）并投递全文检索索引消息（routing key document.index）
     * 失败仅记日志，不阻断发布
     */
    private async dispatchIndex(doc: KhDocument): Promise<void> {
        try {
            const [content, tagNames] = await Promise.all([
                this.contentModel.findOne({ documentId: doc.id, deleted: false }),
                // 17 号工单：标签取自关联表，不解析 doc.tags 串
                this.tagsService.getTagNamesByDocument(doc.id),
            ]);
            const snapshot: DocumentIndexPayload = {
                docId: doc.id,
                title: doc.title,
                summary: doc.summary,
                content: content?.content ?? '',
                // ES mapping 中 tags 为 keyword 数组：必须投递数组，逗号串会让 term 过滤永不命中
                tags: tagNames.length > 0 ? tagNames : null,
                authorId: doc.author_id,
                categoryId: doc.category_id,
                teamId: doc.team_id,
                status: doc.status,
                isPublic: doc.is_public,
                wordCount: doc.word_count,
                publishTime: doc.publish_time ? new Date(doc.publish_time).toISOString() : null,
                publishedAt: new Date().toISOString(),
            };
            await this.mq.publish(ROUTING_KEY_DOC_INDEX, snapshot);
        } catch (err) {
            this.logger.error(
                `全文检索快照投递失败 docId=${doc.id}: ${(err as Error).message}`,
            );
        }
    }

    /** 更新文档元数据（仅更新传入字段）；status 0→1 跳变视为发布并触发投递 */
    async update(id: string, dto: UpdateDocumentDto, user?: AuthUser) {
        const docId = normalizeSnowflakeId(id, 'id');
        // 堵绕审口子：审核开启时 PATCH 不可直发
        if (this.reviewEnabled && dto.status === STATUS_PUBLISHED) {
            throw new BadRequestException('审核已开启，发布请走 /publish 提审与 /approve');
        }
        const doc = await this.documentRepo.findOne({
            where: { id: docId, deleted: false },
        });
        if (!doc) {
            throw new NotFoundException(`文档 ${docId} 不存在`);
        }
        /**
         * 工单 31 收口：PATCH 是「批量移动」的真实落点（前端扇出 N 次 `PATCH { folder_id }`），
         * 也是改标题/改分类/改可见性的入口。36 号工单已堵住「改作者」，但没堵住
         * 「改别人的文档」—— 普通用户对任意文档 PATCH 一样能成功。
         */
        await this.assertDocWritable(doc, user);
        const prevStatus = doc.status;
        // 19 号工单：审计快照必须在 Object.assign 之前取（之后 doc 已被就地改写）
        const before = snapshotOf(doc);
        // 17 号工单：tag_ids 走关联表；tags 是派生值，剔除避免客户端直写造成串/关联漂移
        const { tag_ids, ...rest } = dto;
        const patch: Partial<UpdateDocumentDto> = { ...rest };
        delete patch.tags;
        /**
         * 36 号工单：PATCH 也能改作者 —— 必须堵住，否则 create/upload 加的那道门等于白加。
         *
         * `UpdateDocumentDto extends PartialType(CreateDocumentDto)`，所以 `author_id` /
         * `create_by` / `update_by` **确实**在这个 DTO 上（工单里「PATCH 改不了作者」的前提不成立），
         * 而 ROLE_USER 在 init.sql 里就持有 `document:edit`（kh_role_permission 4100000000000000009）。
         * 换句话说：不堵这里，普通用户 PATCH { author_id: 别人 } 一样能栽赃，
         * 还能顺手把文档从真正作者的「本人文档」里挪走（可见性规则 1 的判据就是 author_id）。
         *
         * 处理方式与 create 保持一致：传了别人的 author_id 就按代传走同一套校验（仅 admin + 存在性），
         * 同时 `operated_by` 记真实操作人；`create_by` 是创建人，PATCH 一律忽略。
         */
        const requestedAuthor = dto.author_id;
        delete patch.author_id;
        delete patch.create_by;
        delete patch.update_by;
        // 只有真的带了一个作者值才动署名：PATCH 传 null/空串按「不改动」处理，
        // 否则一次手滑的 null 会把文档作者静默改成操作者本人（等于把文档从原作者手里挪走）
        if (requestedAuthor !== undefined && String(requestedAuthor ?? '').trim() !== '') {
            const { authorId, operatedBy } = await this.resolveAuthorship(requestedAuthor, user);
            doc.author_id = authorId;
            doc.operated_by = operatedBy;
        }
        Object.assign(doc, patch);
        // PATCH 触发的发布同样补齐 publish_time，与 publish 接口行为一致
        if (doc.status === 1 && prevStatus !== 1 && !doc.publish_time) {
            doc.publish_time = new Date();
        }
        const saved = await this.documentRepo.save(doc);
        // 显式判 !== undefined：不传 = 不改动标签；传 [] = 清空标签（与 folder_id 的 null 语义同款）
        let tagIds: string[];
        if (tag_ids !== undefined) {
            await this.tagsService.replaceDocumentTags(docId, tag_ids);
            tagIds = [...new Set(tag_ids.map((t) => String(t)))];
        } else {
            tagIds = (await this.tagsService.getTagIdsByDocuments([docId])).get(String(docId)) ?? [];
        }
        if (saved.status === 1 && prevStatus !== 1) {
            void this.dispatchPublish(saved);
            void this.dispatchIndex(saved);
        } else {
            /**
             * 工单 28 + ADR 0002：非「首次发布」的路径上，属性变更只更新索引里的字段。
             *
             * 此前这里没有任何分支 —— 已发布文档改团队/标题之后，索引永远停留在首次发布
             * 时的值：旧团队仍能召回到它（越权），新团队召回不到（漏召回），引用卡片显示旧标题。
             */
            const changed = diffAttributeChanges(before, snapshotOf(saved));
            /**
             * 工单 28：tags 是派生值（取自关联表），不进 AttributeSnapshot 的字段比对 ——
             * 它没有「PG 列」可比，快照里也不该出现。传了 tag_ids 就是一次标签变更；
             * 已发布文档必须把它写进 kh_document.tags，否则 `/search?tags=新标签` 召回不到、
             * `/search?tags=已删标签` 反而仍命中（首次发布路径由 dispatchIndex 投递，见 :649）。
             * 只对已发布状态同步：草稿/待审/归档在索引里没有快照，查名只会换来一条 404 warn。
             */
            const tags =
                tag_ids !== undefined && saved.status === STATUS_PUBLISHED
                    ? await this.tagsService.getTagNamesByDocument(docId)
                    : undefined;
            if (changed.length > 0 || tags !== undefined) {
                await this.syncIndexAttributes(saved, changed, tags);
            }
        }
        // 19 号工单：审计埋点（变更摘要取自 before/after 快照 diff）
        const changes = describeDocumentChanges(before, snapshotOf(saved));
        // tag_ids 走关联表，不在快照字段内；传了即视为一次标签变更（不传 = 不改）
        if (tag_ids !== undefined) changes.push('修改标签');
        await this.operation.record({
            action: 'update',
            target_type: 'document',
            target_id: saved.id,
            target_title: saved.title,
            detail: changes.length > 0 ? changes.join('；') : '更新文档元数据',
            actor: user,
        });
        return { ...saved, tag_ids: tagIds };
    }

    /**
     * 保存在线文档正文（工单 35）。
     *
     * 为什么需要这个接口：
     * `create()` 只在 Mongo 建一条空正文记录（`parse_state='pending'`），而
     * `parse_state='success'` **只有文件解析路径**（`processParse`）会置。
     * 于是「在线新建 → 写正文 → 提审 → 审核」这条链路根本走不通：
     * 正文永远是空，`approve()` 的空正文守卫会如实挡住它。
     *
     * 关键点：
     * 1. 置 `parse_state='success'` —— 否则管线（`pipeline.service.ts:48`）仍然跳过
     * 2. 同步 PG 的 `summary` / `word_count`，与文件解析路径的行为一致
     * 3. 已发布的文档改正文后**必须重投索引**，否则检索命中的还是旧内容
     *    （分块是按正文切的，改正文等于换掉整篇）
     * 4. 草稿/待审不投递 —— 它们本来就该在索引里没有痕迹，发布时自然会投
     */
    async saveContent(id: string, dto: SaveContentDto, user?: AuthUser) {
        const docId = normalizeSnowflakeId(id, 'id');
        const doc = await this.documentRepo.findOne({
            where: { id: docId, deleted: false },
        });
        if (!doc) {
            throw new NotFoundException(`文档 ${docId} 不存在`);
        }
        // 工单 31 收口：改正文等于换掉整篇，别人不能替你写（已发布文档还会连带重建索引）
        await this.assertDocWritable(doc, user);

        const text = String(dto.content ?? '');
        // DTO 已挡空串，这里再挡纯空白（"   \n" 过得了 IsNotEmpty，但等于没正文）
        if (!text.trim()) {
            throw new BadRequestException('正文不能为空（或只有空白字符）');
        }

        /**
         * 正文记录可能已逻辑删除（文档被删过又恢复之类），
         * 所以查的时候**不带 deleted 过滤**，找到就复活，找不到才新建 ——
         * 直接 create 会撞 `documentId` 的唯一索引。
         */
        let contentDoc = await this.contentModel.findOne({ documentId: docId });
        if (!contentDoc) {
            contentDoc = await this.contentModel.create({ documentId: docId });
        }
        contentDoc.content = text;
        contentDoc.format = dto.format ?? 'markdown';
        contentDoc.parse_state = 'success';
        contentDoc.parse_error = '';
        contentDoc.deleted = false;
        await contentDoc.save();

        // 与 processParse 同一套派生值算法，保证「在线写」与「文件解析」产出的摘要口径一致
        const summary = text
            .replace(/[#>*`~\[\]()!|>-]/g, '')
            .trim()
            .slice(0, 200);
        const wordCount = text.replace(/\s/g, '').length;
        await this.documentRepo.update({ id: docId }, { summary, word_count: wordCount });

        // 已发布（或已归档但仍可能被检索到）时要重建索引，否则检索结果与正文脱节
        const published = doc.status === STATUS_PUBLISHED;
        if (published) {
            // 投递用的快照要带上刚算出来的 summary/word_count，不能读旧值
            const snapshot = { ...doc, summary, word_count: wordCount };
            await this.dispatchPublish(snapshot);
            await this.dispatchIndex(snapshot);
        }

        await this.operation.record({
            action: 'update',
            target_type: 'document',
            target_id: docId,
            target_title: doc.title,
            detail: published ? '更新正文（已重投索引）' : '更新正文',
            actor: user,
        });

        return {
            id: docId,
            word_count: wordCount,
            summary,
            parse_state: 'success',
            reindexed: published,
        };
    }

    /** 删除文档：PG 与 Mongo 均逻辑删除（deleted = true），并清理 ES 中 kh_chunk/kh_document 数据 */
    async remove(id: string, user?: AuthUser) {
        const docId = normalizeSnowflakeId(id, 'id');
        const doc = await this.documentRepo.findOne({
            where: { id: docId, deleted: false },
        });
        if (!doc) {
            throw new NotFoundException(`文档 ${docId} 不存在`);
        }
        /**
         * 工单 31 收口：`document:delete` 是 ROLE_USER 也持有的权限码，原先这道门只校验
         * 「你能不能删文档」而不校验「这一篇是不是你的」—— 拿到 id 就能删别人的文档。
         */
        await this.assertDocWritable(doc, user);
        // 19 号工单：标题必须在删除前取（软删后 findOne 不再命中，日志会退化成裸 ID）
        const title = doc.title;
        doc.deleted = true;
        await this.documentRepo.save(doc);
        await this.contentModel.updateOne(
            { documentId: docId },
            { $set: { deleted: true } },
        );
        // 清理三套索引（kh_chunk/kh_document/Neo4j）；失败仅记日志，不阻断删除
        await this.clearThreeIndexes(docId);
        await this.operation.record({
            action: 'delete',
            target_type: 'document',
            target_id: docId,
            target_title: title,
            detail: '删除文档',
            actor: user,
        });
        return { success: true };
    }

    /**
     * 把属性变更同步到三套索引（工单 28、ADR 0002）。
     *
     * 逐项独立 try/catch：索引不可用时降级为 ERROR 日志，不阻断保存本身
     * —— 但这正是「对账（工单 30）是必要组成而不是可选项」的原因。
     */
    private async syncIndexAttributes(
        doc: KhDocument,
        changed: AttributeField[],
        tags?: string[],
    ): Promise<void> {
        const set = new Set(changed);
        const docFields: Record<string, unknown> = {};
        if (set.has('title')) docFields.title = doc.title;
        if (set.has('summary')) docFields.summary = doc.summary;
        if (set.has('category_id')) docFields.category_id = doc.category_id;
        if (set.has('author_id')) docFields.author_id = doc.author_id;
        if (set.has('team_id')) docFields.team_id = doc.team_id;
        if (set.has('is_public')) docFields.is_public = doc.is_public;
        if (set.has('status')) docFields.status = doc.status;
        // tags 是派生值，不走 changed 比对：传进来即代表本次标签有变更。
        // 语义对齐首次发布路径（dispatchIndex）：空数组写 null，keyword 数组里 [] 与「不写」不是一回事
        if (tags !== undefined) docFields.tags = tags.length > 0 ? tags : null;
        // 日志里要能看见 tags 这次也同步了，但它不是 AttributeField
        const fields = tags !== undefined ? [...changed, 'tags'] : changed;

        // 分块冗余可见性四字段与标题，摘要/分类不存
        const chunkFields: Record<string, unknown> = {};
        if (set.has('title')) chunkFields.doc_title = doc.title;
        if (set.has('author_id')) chunkFields.author_id = doc.author_id;
        if (set.has('team_id')) chunkFields.team_id = doc.team_id;
        if (set.has('is_public')) chunkFields.is_public = doc.is_public;
        if (set.has('status')) chunkFields.status = doc.status;

        const neo4jFields: Record<string, unknown> = {};
        if (set.has('title')) neo4jFields.title = doc.title;
        if (set.has('author_id')) neo4jFields.author_id = doc.author_id;
        if (set.has('team_id')) neo4jFields.team_id = doc.team_id;
        if (set.has('is_public')) neo4jFields.is_public = doc.is_public;
        if (set.has('status')) neo4jFields.status = doc.status;

        // 三个索引各自可能得到空字段集（例如只改了索引里没有的字段），
        // 空更新对 ES 是无意义的 noop 请求、对 Neo4j 是空 SET，一律跳过
        const tasks: Array<[string, () => Promise<unknown>]> = [];
        if (Object.keys(docFields).length > 0) {
            tasks.push(['kh_document', () => this.docIndex.updateMeta(doc.id, docFields)]);
        }
        if (Object.keys(chunkFields).length > 0) {
            tasks.push(['kh_chunk', () => this.vectorIndex.updateChunkMeta(doc.id, chunkFields)]);
        }
        if (Object.keys(neo4jFields).length > 0) {
            tasks.push(['neo4j', () => this.kg.updateDocMeta(doc.id, neo4jFields)]);
        }

        const failed: string[] = [];
        for (const [index, run] of tasks) {
            try {
                await run();
            } catch (err) {
                failed.push(index);
                this.logger.error(
                    `属性同步失败 index=${index} docId=${doc.id} fields=${fields.join(',')}: ${(err as Error).message}`,
                );
            }
        }
        // 「完成」与「部分失败」互斥：值班 grep「属性同步完成」必须等价于三套索引全绿
        if (failed.length === 0) {
            this.logger.log(`属性同步完成 docId=${doc.id} fields=${fields.join(',')}`);
        } else {
            this.logger.log(
                `属性同步部分失败 indexes=${failed.join(',')} docId=${doc.id} fields=${fields.join(',')}`,
            );
        }
    }

    /**
     * 清理三套索引（kh_chunk 向量 / kh_document 全文 / Neo4j 图谱）
     * 各自独立 try/catch：失败仅记日志（含 docId），返回失败项列表供调用方决定是否阻断
     */
    private async clearThreeIndexes(docId: string): Promise<string[]> {
        const failed: string[] = [];
        try {
            await this.vectorIndex.removeDocChunks(docId);
        } catch (err) {
            failed.push('kh_chunk');
            this.logger.error(`清理 kh_chunk 失败 docId=${docId}: ${(err as Error).message}`);
        }
        try {
            await this.docIndex.removeDoc(docId);
        } catch (err) {
            failed.push('kh_document');
            this.logger.error(`清理 kh_document 失败 docId=${docId}: ${(err as Error).message}`);
        }
        try {
            await this.kg.removeDocGraph(docId);
        } catch (err) {
            failed.push('neo4j');
            this.logger.error(`清理 Neo4j 图谱失败 docId=${docId}: ${(err as Error).message}`);
        }
        return failed;
    }
}

// ---------- 19 号工单：审计变更摘要（文件级工具，不参与 DI） ----------

/** 参与「变更摘要」的字段快照（view_count 等计数字段不算人工操作，故不纳入） */
interface DocumentChangeSnapshot {
    title: string | null;
    summary: string | null;
    category_id: string | null;
    folder_id: string | null;
    author_id: string | null;
    team_id: string | null;
    is_public: boolean;
    status: number;
}

const CHANGE_FIELDS: { field: keyof DocumentChangeSnapshot; label: string }[] = [
    { field: 'title', label: '标题' },
    { field: 'summary', label: '摘要' },
    { field: 'category_id', label: '分类' },
    { field: 'folder_id', label: '目录' },
    /**
     * 36 号工单：作者变更必须留痕。
     * 代传（admin 替别人署名）本身是合法操作，但它改的正是可见性规则 1 的判据 ——
     * 不进审计摘要的话，日志里只会看到一条「更新文档元数据」，
     * 事后没人能查出「这篇文档是什么时候、被谁改到了谁名下」。
     */
    { field: 'author_id', label: '作者' },
    { field: 'team_id', label: '所属团队' },
    { field: 'is_public', label: '可见范围' },
    { field: 'status', label: '状态' },
];

function snapshotOf(doc: KhDocument): DocumentChangeSnapshot {
    return {
        title: doc.title,
        summary: doc.summary,
        category_id: doc.category_id,
        folder_id: doc.folder_id,
        author_id: doc.author_id,
        team_id: doc.team_id,
        is_public: doc.is_public,
        status: doc.status,
    };
}

/**
 * before/after 快照 diff → 中文变更片段。
 * 用 String() 归一后再比：bigint 列经 pg 驱动是字符串、status 是数字，直接 !== 会误判。
 */
function describeDocumentChanges(
    before: DocumentChangeSnapshot,
    after: DocumentChangeSnapshot,
): string[] {
    const parts: string[] = [];
    for (const { field, label } of CHANGE_FIELDS) {
        if (String(before[field]) === String(after[field])) continue;
        if (field === 'is_public') {
            parts.push(after.is_public ? '可见范围改为全公司' : '可见范围改为仅本团队');
            continue;
        }
        parts.push(`修改${label}`);
    }
    return parts;
}

// ---------- 列表补字段（文件类型 / 上传人 / 解析状态）辅助，文件级工具，不参与 DI ----------

/** 列表批量查询 Mongo `document_content` 时只取这三个字段 */
interface DocumentContentLite {
    documentId: string;
    parse_state?: string;
    source_file_name?: string;
    /** 正文格式（当前库内全是 markdown）；无原始文件名的在线文档靠它推文件类型 */
    format?: string;
}

/** Mongo `content.format` → 列表「文件类型」列用的扩展名；不认识的格式返回 null */
export function formatToFileType(format: string | null | undefined): string | null {
    switch (format?.trim().toLowerCase()) {
        case 'markdown':
        case 'md':
            return 'md';
        case 'text':
        case 'txt':
        case 'plain':
            return 'txt';
        case 'html':
            return 'html';
        default:
            return null;
    }
}

/** 列表批量 join PG `kh_user` 时只取这三个字段 */
interface KhUserMinimal {
    id: string;
    username: string;
    real_name: string | null;
}

/** 测一次异步查询的耗时（毫秒，高精度时钟），供 `_meta` 的 A/B 对比 */
async function timeIt<T>(run: () => Promise<T>): Promise<{ value: T; ms: number }> {
    const start = performance.now();
    const value = await run();
    return { value, ms: performance.now() - start };
}

/** 耗时保留两位小数，响应里可直接对比 */
function roundMs(ms: number): number {
    return Math.round(ms * 100) / 100;
}

/** 空结果页也带同一形状的 `_meta`，避免前端 / A/B 脚本判空时类型不一致 */
function emptyListMeta(): { mongoQueryMs: number; userJoinMs: number } {
    return { mongoQueryMs: 0, userJoinMs: 0 };
}

/**
 * 由原始文件名推导文件类型（小写、无点）。
 * - `钢铁行业数字化转型实施指南.pdf` → `pdf`
 * - `.PDF` 大小写不敏感 → `pdf`
 * - 无扩展名 / 空文件名 / 点开头（`.gitignore`）/ 点结尾 → null
 * - 在线文档没有 `source_file_name` → null
 */
export function fileTypeFromFileName(name: string | null | undefined): string | null {
    const trimmed = name?.trim();
    if (!trimmed) return null;
    const dot = trimmed.lastIndexOf('.');
    if (dot <= 0 || dot === trimmed.length - 1) return null;
    const ext = trimmed.slice(dot + 1).toLowerCase();
    // 扩展名里混进路径分隔符说明这不是常规文件名，按无类型处理
    return /[\\/]/.test(ext) ? null : ext;
}
