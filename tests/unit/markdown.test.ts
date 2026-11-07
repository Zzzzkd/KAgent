import { describe, expect, it } from 'vitest'
import { MAX_MARKDOWN_CHARS, parseInline, parseMarkdown, safeHref, type Block, type Inline } from '../../src/renderer/src/markdown'

const blocks = (source: string): Block[] => parseMarkdown(source)
const text = (nodes: Inline[]): string => nodes.map((node) => {
  if (node.kind === 'text' || node.kind === 'code') return node.text
  if (node.kind === 'br') return '\n'
  if (node.kind === 'image') return node.alt
  if (node.kind === 'link') return text(node.children)
  return text(node.children)
}).join('')

describe('markdown blocks', () => {
  it('parses ATX headings and ignores a missing space', () => {
    expect(blocks('## 核心定位')).toEqual([{ kind: 'heading', level: 2, inline: [{ kind: 'text', text: '核心定位' }] }])
    expect(blocks('### 标题 ###')[0]).toMatchObject({ kind: 'heading', level: 3 })
    expect(text((blocks('### 标题 ###')[0] as { inline: Inline[] }).inline)).toBe('标题')
    expect(blocks('#标签')[0].kind).toBe('paragraph')
  })

  it('keeps line breaks inside a paragraph and splits on blank lines', () => {
    const parsed = blocks('第一行\n第二行\n\n第二段')
    expect(parsed).toHaveLength(2)
    expect(parsed[0]).toMatchObject({ kind: 'paragraph' })
    expect(text((parsed[0] as { inline: Inline[] }).inline)).toBe('第一行\n第二行')
    expect(text((parsed[1] as { inline: Inline[] }).inline)).toBe('第二段')
  })

  it('parses fenced code with a language and closes an unterminated fence', () => {
    const closed = blocks('```ts\nconst a = 1\n```')
    expect(closed).toEqual([{ kind: 'code', lang: 'ts', text: 'const a = 1' }])
    const open = blocks('```\n半截代码')
    expect(open).toEqual([{ kind: 'code', lang: '', text: '半截代码' }])
  })

  it('parses unordered, ordered and nested lists', () => {
    const parsed = blocks('- 桌面外壳：Electron 35\n- 界面：React 18')
    expect(parsed[0]).toMatchObject({ kind: 'list', ordered: false, start: 1 })
    expect((parsed[0] as { items: unknown[] }).items).toHaveLength(2)

    const ordered = blocks('3. 第三步\n4. 第四步')[0] as { ordered: boolean; start: number; items: unknown[] }
    expect(ordered).toMatchObject({ ordered: true, start: 3 })
    expect(ordered.items).toHaveLength(2)

    const nested = blocks('- 一级\n  - 二级\n    - 三级')[0] as { items: { depth: number }[] }
    expect(nested.items.map((item) => item.depth)).toEqual([0, 1, 2])
  })

  it('parses task list checkboxes', () => {
    const items = (blocks('- [x] 已完成\n- [ ] 未完成')[0] as { items: { checked?: boolean }[] }).items
    expect(items.map((item) => item.checked)).toEqual([true, false])
  })

  it('continues a wrapped list item instead of starting a new block', () => {
    const items = (blocks('- 这是一条很长的说明\n  续行内容')[0] as { items: { text: Inline[] }[] }).items
    expect(items).toHaveLength(1)
    expect(text(items[0].text)).toBe('这是一条很长的说明 续行内容')
  })

  it('parses blockquotes recursively', () => {
    const parsed = blocks('> 引用第一行\n> **重点**')
    expect(parsed[0]).toMatchObject({ kind: 'quote' })
    const inner = (parsed[0] as { blocks: Block[] }).blocks
    expect(inner[0].kind).toBe('paragraph')
    expect(JSON.stringify(inner)).toContain('"strong"')
  })

  it('parses GFM tables with alignment and escaped pipes', () => {
    const parsed = blocks('| 名称 | 数量 |\n| --- | ---: |\n| a \\| b | 1 |')
    expect(parsed[0]).toMatchObject({ kind: 'table', align: ['left', 'right'] })
    const table = parsed[0] as { head: Inline[][]; rows: Inline[][][] }
    expect(table.head).toHaveLength(2)
    expect(table.rows).toHaveLength(1)
    expect(text(table.rows[0][0])).toBe('a | b')
    // A pipe line without a separator row is just text.
    expect(blocks('a | b')[0].kind).toBe('paragraph')
  })

  it('parses thematic breaks', () => {
    expect(blocks('---')).toEqual([{ kind: 'hr' }])
    expect(blocks('* * *')).toEqual([{ kind: 'hr' }])
  })
})

describe('markdown inlines', () => {
  it('parses strong, em, del and inline code', () => {
    expect(parseInline('**KAgent** 项目')).toEqual([
      { kind: 'strong', children: [{ kind: 'text', text: 'KAgent' }] },
      { kind: 'text', text: ' 项目' },
    ])
    expect(parseInline('*斜体*')[0]).toMatchObject({ kind: 'em' })
    expect(parseInline('~~删除~~')[0]).toMatchObject({ kind: 'del' })
    expect(parseInline('`npm run dev`')[0]).toEqual({ kind: 'code', text: 'npm run dev' })
  })

  it('keeps markers literal when there is no closer', () => {
    expect(text(parseInline('**未闭合'))).toBe('**未闭合')
    expect(text(parseInline('`未闭合'))).toBe('`未闭合')
  })

  it('does not parse emphasis inside inline code', () => {
    expect(parseInline('`**不是粗体**`')).toEqual([{ kind: 'code', text: '**不是粗体**' }])
  })

  it('honours backslash escapes', () => {
    expect(text(parseInline('\\*不是斜体\\*'))).toBe('*不是斜体*')
    expect(parseInline('\\*不是斜体\\*')[0]).toMatchObject({ kind: 'text' })
  })

  it('does not turn snake_case identifiers into emphasis', () => {
    expect(text(parseInline('read_file 和 write_file'))).toBe('read_file 和 write_file')
  })
})

describe('markdown links', () => {
  it('accepts http, https and mailto only', () => {
    expect(safeHref('https://example.com/a')).toBe('https://example.com/a')
    expect(safeHref('HTTPS://Example.com/a')).toBe('https://example.com/a')
    expect(safeHref('mailto:a@b.com')).toBe('mailto:a@b.com')
    for (const bad of ['javascript:alert(1)', ' java\tScript:alert(1)', 'data:text/html,<b>x</b>', 'file:///C:/Windows', 'vbscript:msgbox', '/etc/passwd', 'https://']) {
      expect(safeHref(bad), bad).toBeNull()
    }
  })

  it('renders a safe link and rejects an unsafe one as text', () => {
    expect(parseInline('[文档](https://example.com/doc)')[0]).toMatchObject({ kind: 'link', href: 'https://example.com/doc' })
    const rejected = parseInline('[点我](javascript:alert(1))')
    expect(rejected.some((node) => node.kind === 'link')).toBe(false)
    expect(text(rejected)).toBe('[点我](javascript:alert(1))')
  })

  it('links bare URLs and trims trailing punctuation', () => {
    const nodes = parseInline('详见 https://example.com/a. 谢谢')
    const link = nodes.find((node) => node.kind === 'link')
    expect(link).toMatchObject({ href: 'https://example.com/a', children: [{ kind: 'text', text: 'https://example.com/a' }] })
    expect(text(nodes)).toBe('详见 https://example.com/a. 谢谢')
  })

  it('links angle-bracket autolinks', () => {
    expect(parseInline('<https://example.com>')[0]).toMatchObject({ kind: 'link', href: 'https://example.com/' })
  })

  it('never turns an image into a fetchable element', () => {
    expect(parseInline('![架构图](https://example.com/a.png)')[0]).toEqual({
      kind: 'image', alt: '架构图', src: 'https://example.com/a.png',
    })
  })
})

describe('markdown safety and limits', () => {
  it('leaves raw HTML as literal text', () => {
    expect(text(parseInline('<img src=x onerror=alert(1)>'))).toBe('<img src=x onerror=alert(1)>')
    expect(parseInline('<img src=x onerror=alert(1)>')).toEqual([{ kind: 'text', text: '<img src=x onerror=alert(1)>' }])
  })

  it('falls back to plain text beyond the size limit', () => {
    const huge = 'a'.repeat(MAX_MARKDOWN_CHARS + 1)
    expect(parseMarkdown(huge)).toEqual([{ kind: 'plain', text: huge }])
  })

  it('does not recurse forever on deeply nested quotes', () => {
    const parsed = parseMarkdown(`${'>'.repeat(40)} 深层引用`)
    expect(JSON.stringify(parsed)).toContain('深层引用')
  })

  it('is linear enough to parse a large reply quickly', () => {
    const source = Array.from({ length: 400 }, (_, i) => `## 小节 ${i}\n\n- 要点 **${i}** 与 \`code\`\n- 另一个要点 https://example.com/${i}`).join('\n\n')
    const started = performance.now()
    parseMarkdown(source)
    const elapsed = performance.now() - started
    expect(elapsed).toBeLessThan(80)
  })
})
