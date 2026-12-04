import { IsOptional, IsString, Matches } from 'class-validator';

/**
 * 上传文件的可选表单字段（multipart 其余字段）
 * 雪花ID必须为纯数字字符串，避免精度丢失
 */
export class UploadDocumentDto {
    /**
     * 作者ID（雪花ID，写入 kh_document.author_id）—— **代传专用**（36 号工单）。
     *
     * - 不传：作者 = 当前登录用户（普通自传，推荐；前端已不再发送本字段）
     * - 传了且等于自己：等价于不传
     * - 传了且 ≠ 自己：**必须是 admin**，否则 403；且服务端会校验该用户在 kh_user 存在且未删除，否则 400
     *
     * 真实操作人一律记入 `operated_by`（取自 token，不取请求体）。
     */
    @IsOptional()
    @IsString()
    @Matches(/^\d+$/, { message: 'authorId 必须为纯数字雪花ID字符串' })
    authorId?: string;

    /**
     * 创建人ID（雪花ID）
     * @deprecated 36 号工单：服务端**强制取当前登录用户**，本字段被忽略。
     * 保留仅为不破坏仍在发送它的旧前端（字段本身仍做格式校验）。
     */
    @IsOptional()
    @IsString()
    @Matches(/^\d+$/, { message: 'createBy 必须为纯数字雪花ID字符串' })
    createBy?: string;
}
