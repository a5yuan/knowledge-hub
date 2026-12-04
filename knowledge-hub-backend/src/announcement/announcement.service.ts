import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import SnowflakeId from 'snowflake-id';
import { KhAnnouncement } from './entities/kh-announcement.entity';
import { CreateAnnouncementDto } from './dto/create-announcement.dto';
import { UpdateAnnouncementDto } from './dto/update-announcement.dto';
import { QueryAnnouncementDto } from './dto/query-announcement.dto';
import { normalizeSnowflakeId } from '../common/utils/snowflake-id.util';
import { OperationService } from '../operation/operation.service';
import { BUSINESS_TODAY_SQL } from '../common/utils/business-date';
import type { AuthUser } from '../auth/interfaces/auth-user.interface';

/**
 * 公告服务（21 号工单）。
 *
 * **时间语义**（ADR 0007 / 工单 25 D1 定为「按天」）：
 * `publish_time` / `expire_time` 是 `date`，取的是 **Asia/Shanghai 的日历日**。
 * 比较一律用 `BUSINESS_TODAY_SQL`（`(NOW() AT TIME ZONE 'Asia/Shanghai')::date`），
 * **不能用 `CURRENT_DATE`** —— DB session 时区是 `Etc/UTC`，那会差 8 小时，
 * 导致「今天的公告晚 8 小时才出现」「过期的公告多挂 8 小时」。
 *
 * 过期语义是「**最后有效的那一天**」，所以判据是 `expire_time >= 今天`（含等号）：
 * `expire_time = 2026-12-31` 表示 12-31 当天仍可见，1 月 1 日零点起消失。
 */
@Injectable()
export class AnnouncementService {
    private readonly snowflake = new SnowflakeId();

    constructor(
        @InjectRepository(KhAnnouncement)
        private readonly repo: Repository<KhAnnouncement>,
        // 21 号工单：公告增删改审计埋点（复用 19 号工单的显式埋点体系）
        private readonly operation: OperationService,
    ) {}

    /**
     * 公告列表。
     *
     * `enabled === true` 是**前台语义**：只要启用的、已到发布时间的、未过期的。
     * 三个条件缺一不可 —— 少了 publish 过滤会让「定时公告」提前露出，
     * 少了 expire 过滤会让过期公告一直挂在大盘上。
     */
    async findAll(query: QueryAnnouncementDto) {
        const { enabled, title, page, pageSize } = query;
        const qb = this.repo
            .createQueryBuilder('a')
            .where('a.deleted = false')
            .orderBy('a.sort', 'ASC')
            // NULL 发布时间的排在最后（未发布的沉底，但管理页仍要能看到）
            .addOrderBy('a.publish_time', 'DESC', 'NULLS LAST')
            .addOrderBy('a.id', 'DESC');

        // ★ 显式判 !== undefined（AGENTS.md 硬约定：0 / false 都是合法值）
        if (enabled !== undefined) {
            qb.andWhere('a.status = :status', { status: enabled ? 1 : 0 });
        }
        if (enabled === true) {
            // 过期语义是「最后有效的那一天」→ 用 >=（含等号）。
            // 原实现是 `expire_time > NOW()`，在时刻语义下正确；改按天后必须换成日期比较，
            // 否则 `expire_time = 今天` 会因为「今天 00:00 不 > 现在」而被误判为已过期。
            qb.andWhere(
                `(a.expire_time IS NULL OR a.expire_time >= ${BUSINESS_TODAY_SQL})`,
            );
            qb.andWhere(
                `(a.publish_time IS NULL OR a.publish_time <= ${BUSINESS_TODAY_SQL})`,
            );
        }
        if (title !== undefined) {
            qb.andWhere('a.title LIKE :title', { title: `%${title}%` });
        }

        const [items, total] = await qb
            .skip((page - 1) * pageSize)
            .take(pageSize)
            .getManyAndCount();

        return { items, total, page, pageSize };
    }

    /** 公告详情，404 兜底 */
    async findOne(id: string) {
        const target = await this.repo.findOne({
            where: { id: normalizeSnowflakeId(id, 'id'), deleted: false },
        });
        if (!target) throw new NotFoundException('公告不存在');
        return target;
    }

    /**
     * 新建公告：`publish_time` 缺省为**业务时区的今天**（立即发布）。
     *
     * 用 QueryBuilder 而非 `repo.save()`：需要在 INSERT 里塞 SQL 表达式，
     * 而 `save()` 只能传 JS 值。
     *
     * 写成 `(NOW() AT TIME ZONE 'Asia/Shanghai')::date` 而不是 `CURRENT_DATE`：
     * session 时区是 UTC，`CURRENT_DATE` 在北京时间 00:00~08:00 这段会返回昨天，
     * 公告就会「发布时显示成昨天」。
     */
    async create(dto: CreateAnnouncementDto, user?: AuthUser) {
        const id = this.snowflake.generate();
        const status = dto.status ?? 1;

        await this.repo
            .createQueryBuilder()
            .insert()
            .into(KhAnnouncement)
            .values({
                id,
                title: dto.title,
                content: dto.content,
                status,
                sort: dto.sort ?? 0,
                publish_time: () => BUSINESS_TODAY_SQL,
                create_by: user?.userId ?? null,
                update_by: user?.userId ?? null,
                // created_at / updated_at / expire_time / deleted 交给 DDL 默认值
            })
            .execute();

        await this.operation.record({
            action: 'announcement-create',
            target_type: 'announcement',
            target_id: id,
            target_title: dto.title,
            detail: `新建公告：${dto.title}`,
            actor: user ?? null,
        });

        return this.findOne(id);
    }

    /** 更新公告：只改传了的字段；`updated_at` 由 SQL `NOW()` 写入（同基准） */
    async update(id: string, dto: UpdateAnnouncementDto, user?: AuthUser) {
        const target = await this.findOne(id);

        const patch: Partial<KhAnnouncement> = {};
        if (dto.title !== undefined) patch.title = dto.title;
        if (dto.content !== undefined) patch.content = dto.content;
        if (dto.status !== undefined) patch.status = dto.status;
        if (dto.sort !== undefined) patch.sort = dto.sort;
        if (user?.userId) patch.update_by = user.userId;

        // updated_at 必须走 SQL，不能由应用写 Date
        await this.repo
            .createQueryBuilder()
            .update(KhAnnouncement)
            .set({ ...patch, updated_at: () => 'NOW()' })
            .where('id = :id', { id: target.id })
            .execute();

        await this.operation.record({
            action: 'announcement-update',
            target_type: 'announcement',
            target_id: target.id,
            target_title: dto.title ?? target.title,
            detail: describeAnnouncementChanges(target, dto),
            actor: user ?? null,
        });

        return this.findOne(target.id);
    }

    /** 软删公告 */
    async remove(id: string, user?: AuthUser) {
        const target = await this.findOne(id);

        // 删前取标题：删后目标已不可查，审计需要快照
        const title = target.title;
        await this.repo.update({ id: target.id }, { deleted: true });

        await this.operation.record({
            action: 'announcement-delete',
            target_type: 'announcement',
            target_id: target.id,
            target_title: title,
            detail: `删除公告：${title}`,
            actor: user ?? null,
        });

        return { id: target.id, deleted: true };
    }
}

/**
 * 生成「改了什么」的可读描述（审计 detail）。
 *
 * 只描述**业务语义**变更，不做字段 diff 的全量罗列 —— 审计要的是人一眼看懂，
 * 不是把 patch 原样抄一遍。
 */
function describeAnnouncementChanges(
    before: KhAnnouncement,
    dto: UpdateAnnouncementDto,
): string {
    const changes: string[] = [];
    if (dto.title !== undefined && dto.title !== before.title) changes.push('修改标题');
    if (dto.content !== undefined && dto.content !== before.content) changes.push('修改正文');
    if (dto.status !== undefined && dto.status !== before.status) {
        changes.push(dto.status === 1 ? '启用公告' : '停用公告');
    }
    if (dto.sort !== undefined && dto.sort !== before.sort) changes.push('调整排序');
    return changes.length > 0 ? changes.join('、') : '无实质变更';
}
