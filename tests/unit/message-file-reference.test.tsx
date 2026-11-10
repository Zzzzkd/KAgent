// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Markdown } from '../../src/renderer/src/markdown-view'
import { projectFilePath } from '../../src/renderer/src/project-file-reference'
import { parseInline, safeHref } from '../../src/renderer/src/markdown'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root | undefined
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.replaceChildren() })
function mount(text: string) {
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const onOpenFile = vi.fn()
  const onRevealFile = vi.fn()
  act(() => { root!.render(<Markdown text={text} projectRoot="D:/demo" onOpenFile={onOpenFile} onRevealFile={onRevealFile} />) })
  return { host, onOpenFile, onRevealFile }
}

describe('message file references', () => {
  it('normalizes project paths and line suffixes without accepting outside paths or code', () => {
    for (const [raw, expected] of [
      ['hello.txt', 'hello.txt'], ['./src/main.ts:12:3', 'src/main.ts'], ['src\\main.ts#L12-L18', 'src/main.ts'],
      ['D:\\demo\\说明.md', '说明.md'], ['d:/DEMO/src/main.ts', 'src/main.ts'], ['.gitignore', '.gitignore'],
    ]) expect(projectFilePath(raw, 'D:/demo')).toBe(expected)
    expect(projectFilePath('报告/工作 说明.txt', '', true)).toBe('报告/工作 说明.txt')
    expect(projectFilePath('output/hello%20world.txt', '', true)).toBe('output/hello world.txt')
    for (const raw of ['../private.txt', 'D:/else/private.txt', 'D:/demo-other/a.txt', '/etc/passwd', '//server/share/a.txt',
      '.kagent-recovery/a.txt', 'x/../a.txt', 'file:a.txt', 'https://example.com/a.txt', 'hello.txt:secret', 'foo.bar()',
      'const a = foo.ts', 'pnpm dev', 'v1.2', 'CON.txt', 'src//a.ts', 'a.txt\0'])
      expect(projectFilePath(raw, 'D:/demo')).toBeNull()
    expect(projectFilePath('%2e%2e/private.txt', '', true)).toBeNull()
    expect(projectFilePath('x%00.txt', '', true)).toBeNull()
  })

  it('opens inline filenames and explicit file links while leaving code blocks and URLs unchanged', () => {
    const { host, onOpenFile } = mount('已生成 `hello.txt`，见 [工作说明](<output/工作 说明.txt>)。\n\n`foo.bar()` `D:/else/a.txt`\n\n```txt\nhello.txt\n```\n\n[网页 `readme.md`](https://example.com) [危险](javascript:alert(1))')
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('.md-file'))
    expect(buttons.map(item => item.dataset.filePath)).toEqual(['hello.txt', 'output/工作 说明.txt'])
    act(() => buttons[0].click())
    expect(onOpenFile).toHaveBeenCalledWith('hello.txt')
    expect(host.querySelector('.md-pre')?.textContent).toBe('hello.txt')
    expect(host.querySelector('.md-link .md-file')).toBeNull()
    expect(host.querySelector('a')).toBeNull()
    expect(safeHref('hello.txt')).toBeNull()
    expect(parseInline('[文件](hello.txt)')[0]).toMatchObject({ kind: 'file', href: 'hello.txt' })
  })

  it('offers a keyboard accessible context menu and returns focus after revealing a file', () => {
    const { host, onRevealFile } = mount('`hello.txt`')
    const trigger = host.querySelector<HTMLButtonElement>('.md-file')!
    act(() => { trigger.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 9999, clientY: 9999 })) })
    const menu = document.querySelector<HTMLDivElement>('[role="menu"]')!
    expect(menu.parentElement).toBe(document.body)
    expect(Number.parseInt(menu.style.left)).toBeLessThan(window.innerWidth)
    expect(document.activeElement?.textContent).toBe('在侧栏打开')
    act(() => { menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })) })
    expect(document.activeElement?.textContent).toBe('在资源管理器中打开')
    act(() => (document.activeElement as HTMLButtonElement).click())
    expect(onRevealFile).toHaveBeenCalledWith('hello.txt')
    expect(document.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    act(() => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true })))
    expect(document.querySelector('[role="menu"]')).not.toBeNull()
    act(() => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(document.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('dismisses the menu on outside input, scrolling and unmount', () => {
    const { host } = mount('`hello.txt`')
    const open = () => act(() => host.querySelector('.md-file')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })))
    open()
    act(() => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })))
    expect(document.querySelector('[role="menu"]')).toBeNull()
    open()
    act(() => window.dispatchEvent(new Event('scroll')))
    expect(document.querySelector('[role="menu"]')).toBeNull()
    open()
    act(() => { root!.unmount(); root = undefined })
    expect(document.querySelector('[role="menu"]')).toBeNull()
  })
})
