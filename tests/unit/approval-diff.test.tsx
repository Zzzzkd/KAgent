import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { textDiff } from '../../src/renderer/src/text-diff'
import { ApprovalDiff, ApprovalIdentity, originalChunkCount, ORIGINAL_CHUNK, visibleJson } from '../../src/renderer/src/approval-diff'

function checkRoundTrip(before: string, after: string): void {
  const { lines } = textDiff(before, after)
  expect(lines.filter(line => line.kind !== 'add').map(line => line.text).join('')).toBe(before)
  expect(lines.filter(line => line.kind !== 'delete').map(line => line.text).join('')).toBe(after)
}

describe('approval text diff', () => {
  it('escapes and isolates approval path and description', () => {
    const html = renderToStaticMarkup(<ApprovalIdentity proposal={{ relativePath: 'a\u202eb\u061c', description: 'x\u2066y\u061c' }} />)
    expect(html).toContain('a\\u202eb')
    expect(html).toContain('x\\u2066y')
    expect(html.match(/<bdi dir="auto">/g)).toHaveLength(2)
    expect(html).not.toContain('\u202e')
    expect(html.match(/\\u061c/g)).toHaveLength(2)
    expect(html).not.toContain('\u061c')
  })
  it('escapes default-ignorable and control code points without changing content', () => {
    const text = '字\u00ad\u034f\u180e\ufe0f\u0085\u2028\u{e0100}😀'
    const encoded = visibleJson(text)
    for (const escape of ['\\u00ad', '\\u034f', '\\u180e', '\\ufe0f', '\\u0085', '\\u2028', '\\udb40\\udd00']) expect(encoded).toContain(escape)
    expect(JSON.parse(encoded)).toBe(text)
    const identity = renderToStaticMarkup(<ApprovalIdentity proposal={{ relativePath: text, description: text }} />)
    expect(identity).toContain('\\u00ad\\u034f\\u180e\\ufe0f')
    const content = renderToStaticMarkup(<ApprovalDiff proposal={{ operation: 'create', relativePath: 'x', description: '', diff: { before: null, after: text } }} />)
    expect(content).toContain('\\u00ad\\u034f\\u180e\\ufe0f')
  })
  it('prioritizes changes after 500 unchanged lines and marks omissions', () => {
    const prefix = Array.from({ length: 700 }, (_, i) => `same${i}\n`).join('')
    const html = renderToStaticMarkup(<ApprovalDiff proposal={{ operation: 'modify', relativePath: 'x', description: '', diff: { before: prefix + 'removed\n', after: prefix + 'added\n' } }} />)
    const preview = html.slice(0, html.indexOf('data-original-toggle'))
    expect(preview).toContain('diff-delete')
    expect(preview).toContain('removed\\n')
    expect(preview).toContain('diff-add')
    expect(preview).toContain('added\\n')
    expect(preview).toContain('省略')
    // P0-4: a closed review neither mounts nor computes the escaped full text.
    expect(html).toContain('data-original-toggle')
    expect(html).not.toContain('class="diff-original"')
    expect(html.includes(visibleJson(prefix + 'added\n').replace(/"/g, '&quot;'))).toBe(false)
  })
  it('keeps full originals available in bounded, on-demand segments', () => {
    expect(originalChunkCount(0, 0)).toBe(1)
    expect(originalChunkCount(900_000, 10)).toBe(Math.ceil(900_000 / ORIGINAL_CHUNK))
    const big = '\u00ad'.repeat(450_000)
    const html = renderToStaticMarkup(<ApprovalDiff proposal={{ operation: 'modify', relativePath: 'x', description: '', diff: { before: big, after: 'short' } }} />)
    expect(html).toContain(`共 ${originalChunkCount(big.length, 6)} 段`)
    expect(html).not.toContain(visibleJson(big).slice(0, 200))
    expect(html).not.toContain('class="diff-original"')
  })
  it('identifies added, removed and unchanged lines', () => {
    expect(textDiff('same\nold\nend\n', 'same\nnew\nend\n').lines).toEqual([
      { kind: 'equal', text: 'same\n' }, { kind: 'delete', text: 'old\n' },
      { kind: 'add', text: 'new\n' }, { kind: 'equal', text: 'end\n' }
    ])
  })
  it.each([['', ''], ['', 'a\n'], ['a\n', ''], ['a\r\nb\r', 'a\nb'], ['\n\n  \t\0', '\n  \t\0\n'], ['same', 'same\n'], ['a\nb\na\n', 'a\na\nb\n'], ['中文😀\n', '中文\n😀']])('preserves both versions exactly', (before, after) => checkRoundTrip(before, after))
  it('falls back without dropping content for large changes', () => {
    const before = Array.from({ length: 1100 }, (_, i) => `old ${i}\n`).join('')
    const after = Array.from({ length: 1100 }, (_, i) => `new ${i}\n`).join('')
    expect(textDiff(before, after).coarse).toBe(true)
    checkRoundTrip(before, after)
  })
  it('handles a million newlines as lossless whole text with bounded preview nodes', () => {
    const after = '\n'.repeat(1_048_576) + '终\u061c\r\n'
    const result = textDiff('', after)
    expect(result.wholeText).toBe(true)
    expect(result.lines).toEqual([{ kind: 'add', text: after }])
    checkRoundTrip('', after)
    const html = renderToStaticMarkup(<ApprovalDiff proposal={{ operation: 'create', relativePath: 'x', description: '', diff: { before: null, after } }} />)
    expect(html).toContain('新建（create）')
    expect(html).toContain('整段文本预览')
    expect(html).toContain('预览截断')
    expect(html.match(/class="diff-line diff-/g)).toHaveLength(1)
    expect(html.includes(visibleJson(after).replace(/"/g, '&quot;'))).toBe(false)
    expect(JSON.parse(visibleJson(after))).toBe(after)
  })
  it('limits preview rows while keeping complete original text', () => {
    const after = Array.from({ length: 1000 }, (_, i) => `${i}\n`).join('')
    const html = renderToStaticMarkup(<ApprovalDiff proposal={{ operation: 'modify', relativePath: 'x', description: '', diff: { before: '', after } }} />)
    expect(html.match(/class="diff-line diff-/g)).toHaveLength(500)
    expect(html).toContain('省略 500 项')
    expect(html.includes(visibleJson(after).replace(/"/g, '&quot;'))).toBe(false)
    expect(html).toContain('按需加载')
  })
  it('renders operation, distinct additions and deletions, and full escaped originals', () => {
    const html = renderToStaticMarkup(<ApprovalDiff proposal={{ operation: 'modify', relativePath: 'x', description: '', diff: { before: 'old\r\n', after: 'new\n' } }} />)
    expect(html).toContain('修改（modify）')
    expect(html).toContain('diff-delete')
    expect(html).toContain('diff-add')
    expect(html).toContain('old\\r\\n')
    expect(html).toContain('new\\n')
    expect(html).toContain('核对完整原文')
    const created = renderToStaticMarkup(<ApprovalDiff proposal={{ operation: 'create', relativePath: 'x', description: '', diff: { before: null, after: '' } }} />)
    expect(created).toContain('新建（create）')
    expect(created).toContain('核对完整原文（共 1 段，按需加载）')
    expect(created).not.toContain('新文件，无原内容')
    const controls = renderToStaticMarkup(<ApprovalDiff proposal={{ operation: 'create', relativePath: 'x', description: '', diff: { before: null, after: 'a\u202eb\u200b\u061c' } }} />)
    expect(controls).toContain('a\\u202eb\\u200b\\u061c')
  })
})
