import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Markdown } from '../../src/renderer/src/markdown-view'

const render = (text: string): string => renderToStaticMarkup(<Markdown text={text} />)

describe('markdown rendering', () => {
  it('keeps ordinary paragraph whitespace and empty content consistent', () => {
    expect(render('  hello   world  ')).toBe('<div class="md"><p class="md-paragraph">hello   world</p></div>')
    expect(render('  \t ')).toBe('<div class="md"></div>')
    expect(render('')).toBe('<div class="md"></div>')
  })

  it.each([
    ['---', '<hr class="md-hr"/>'],
    ['- - -', '<hr class="md-hr"/>'],
    ['+', '<ul class="md-list"><li></li></ul>'],
    ['1.', '<ol class="md-list" start="1"><li></li></ol>'],
    ['\\- item', '<p class="md-paragraph">- item</p>'],
    ['first\nsecond', '<p class="md-paragraph">first<br/>second</p>'],
  ])('preserves syntax for %j beside ordinary text', (text, expected) => {
    expect(render(text)).toBe(`<div class="md">${expected}</div>`)
  })

  it('renders headings, paragraphs, emphasis and inline code as elements', () => {
    const html = render('## 核心定位\n\n这是一个 **KAgent** 项目，运行 `pnpm dev`。')
    expect(html).toContain('<h2 class="md-heading">核心定位</h2>')
    expect(html).toContain('<strong>KAgent</strong>')
    expect(html).toContain('<code class="md-code">pnpm dev</code>')
    expect(html).not.toContain('**')
    expect(html).not.toContain('##')
  })

  it('renders lists, code blocks and tables with structure', () => {
    const html = render('- 桌面外壳：Electron\n- 界面：React\n\n```ts\nconst a = 1\n```\n\n| 名称 | 数量 |\n| --- | ---: |\n| a | 1 |')
    expect(html).toContain('<ul class="md-list">')
    expect(html).toContain('<li>桌面外壳：Electron</li>')
    expect(html).toContain('<pre class="md-pre" tabindex="0" role="group" aria-label="ts 代码块"><code>const a = 1</code></pre>')
    expect(html).toContain('<table class="md-table">')
    expect(html).toContain('style="text-align:right"')
    expect(html).toContain('<td style="text-align:left">a</td>')
  })

  it('marks ordered list starts and nested indentation', () => {
    const html = render('3. 第三步\n4. 第四步\n  - 子项')
    expect(html).toContain('<ol class="md-list" start="3">')
    expect(html).toContain('margin-left:16px')
  })

  it('escapes raw HTML instead of mounting it', () => {
    const html = render('<img src=x onerror=alert(1)> 和 <script>alert(1)</script>')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<script')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
  })

  it('renders links as copy buttons and rejects unsafe protocols', () => {
    const safe = render('见 [文档](https://example.com/a)')
    expect(safe).toContain('class="md-link"')
    expect(safe).toContain('data-href="https://example.com/a"')
    expect(safe).toContain('type="button"')
    // No anchor that could ever navigate inside the app window.
    expect(safe).not.toContain('<a ')

    const unsafe = render('[点我](javascript:alert(1))')
    expect(unsafe).not.toContain('md-link')
    expect(unsafe).toContain('点我')
  })

  it('never emits an image element for markdown images', () => {
    const html = render('![架构图](https://example.com/a.png)')
    expect(html).not.toContain('<img')
    expect(html).toContain('图片：架构图（未加载）')
  })

  it('renders oversized content verbatim', () => {
    const html = render('a'.repeat(120_001))
    expect(html).toContain('class="md-plain"')
    expect(html).not.toContain('md-paragraph')
  })
})
