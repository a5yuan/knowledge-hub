import { IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

/** 在线文档正文格式（与 `DocumentContentFormat` 保持一致） */
export const CONTENT_FORMATS = ['markdown', 'html'] as const;

/**
 * 保存在线文档正文（工单 35）。
 *
 * 起因：`POST /document` 只能在 Mongo 建一条空正文记录（`parse_state=pending`），
 * 而 `parse_state='success'` 只有文件解析路径会置。于是**在线新建的文档永远没有正文**，
 * 也就永远过不了 `approve()` 的空正文守卫 —— 整个「在线创作」链路是断的。
 *
 * 这个接口补上最后一块：把正文写进 Mongo 并置 `parse_state='success'`。
 */
export class SaveContentDto {
  /**
   * 正文内容（Markdown 或 HTML 原文）。
   *
   * 不允许空串：空正文等于没写，放进去只会让文档看起来"已填"但检索不到。
   * 上限 5MB —— ES 单文档默认上限远大于此，但正文是整篇塞进快照的，
   * 不设上限会让一条超大文档把索引写入打挂。
   */
  @IsString()
  @IsNotEmpty({ message: '正文不能为空' })
  @MaxLength(5_000_000, { message: '正文超过 5MB 上限' })
  content!: string;

  /** 正文格式，缺省 markdown */
  @IsOptional()
  @IsIn(CONTENT_FORMATS)
  format?: (typeof CONTENT_FORMATS)[number];
}
