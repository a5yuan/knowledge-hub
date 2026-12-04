/**
 * markdown 渲染 —— 安全边界。
 *
 * 为什么值得测：正文来自用户上传文件的解析结果，完全不可信。render.ts 的注释写明
 * 安全姿态是三层（html:false + 白名单标签属性 + 外链加 rel），三层缺一不可。
 * 这层防线被改坏时页面看起来完全正常 —— 只是 XSS 能过了。所以用断言把它钉住。
 */
import { describe, expect, it } from 'vitest'
import { renderMarkdown } from '@/components/markdown/render'

describe('renderMarkdown — 基础渲染', () => {
  it('空输入返回空串（不产出空 <p>）', () => {
    expect(renderMarkdown('')).toBe('')
  })

  it('标题 / 加粗 / 列表按 markdown 语义渲染', () => {
    expect(renderMarkdown('# 标题')).toContain('<h1>标题</h1>')
    expect(renderMarkdown('**重点**')).toContain('<strong>重点</strong>')
    expect(renderMarkdown('- 甲\n- 乙')).toContain('<li>甲</li>')
  })
})

describe('renderMarkdown — 安全姿态', () => {
  it('正文里的原始 <script> 被转义成文本，不会成为可执行标签', () => {
    const html = renderMarkdown('<script>alert(1)</script>')
    expect(html).not.toContain('<script')
    expect(html).toContain('&lt;script&gt;')
  })

  it('内联事件处理器（onerror）不会成为真实属性 —— 整段被转义成文本', () => {
    const html = renderMarkdown('<img src=x onerror="alert(1)">')
    // 断言的是「浏览器不会解析出这个属性」，而不是「文本里不含 onerror 这个词」：
    // 转义后的 &lt;img ... onerror=...&gt; 是纯文本，安全。用 DOM 解析验证真实语义。
    const el = document.createElement('div')
    el.innerHTML = html
    expect(el.querySelector('img')).toBeNull()
    expect(el.innerHTML).not.toContain('<img')
  })

  it('javascript: 链接不会产出可点击的 <a> 执行入口', () => {
    const html = renderMarkdown('[点我](javascript:alert(1))')
    const el = document.createElement('div')
    el.innerHTML = html
    const anchors = [...el.querySelectorAll('a')]
    // markdown-it 的 linkify 不识别 javascript: 协议，整段作为文本保留；
    // 无论走哪条分支，都不能出现 href 为 javascript: 的锚点。
    for (const a of anchors) expect(a.getAttribute('href') ?? '').not.toMatch(/^\s*javascript:/i)
  })

  it('外链强制带 target=_blank 与 rel=noopener noreferrer', () => {
    const html = renderMarkdown('[示例](https://example.com)')
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noopener noreferrer"')
  })

  it('白名单之外的标签（iframe）被剥掉', () => {
    const html = renderMarkdown('<iframe src="https://evil.test"></iframe>')
    expect(html).not.toContain('<iframe')
  })
})

describe('renderMarkdown — 代码块', () => {
  it('围栏代码块产出带语言标签与复制按钮的结构', () => {
    const html = renderMarkdown('```ts\nconst a = 1\n```')
    expect(html).toContain('md-code-block')
    expect(html).toContain('md-code-lang')
    expect(html).toContain('复制')
  })

  it('代码块内的 HTML 被转义（不能借代码块夹带标签）', () => {
    const html = renderMarkdown('```\n<script>alert(1)</script>\n```')
    expect(html).not.toContain('<script')
  })
})
