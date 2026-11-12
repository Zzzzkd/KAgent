// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProjectExplorer } from '../../src/renderer/src/features/navigation/ProjectExplorer'
import type { KAgentApi, ProjectDirectory, ProjectFilesInput } from '../../src/shared/api'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const mounted: Root[] = []
afterEach(() => {
  act(() => mounted.splice(0).forEach(root => root.unmount()))
  document.body.replaceChildren()
})
function mount(onList: (input: ProjectFilesInput) => Promise<ProjectDirectory>, onRead?: KAgentApi['readProjectFile']) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  mounted.push(root)
  const onClose = vi.fn()
  act(() => { root.render(<ProjectExplorer sessionId="s1" projectName="演示项目" hasProject onList={onList} onRead={onRead} onClose={onClose} />) })
  return { host, root, onClose }
}
const empty: ProjectDirectory = { entries: [], truncated: false }
const listing: ProjectDirectory = { entries: [{ path: 'src', type: 'directory' }, { path: 'README.md', type: 'file' }], truncated: false }

describe('project explorer', () => {
  it('toggles only the file tree while preserving the preview, filter and expanded folders', async () => {
    const onList = vi.fn(async ({ directory }: ProjectFilesInput) => directory === '' ? listing
      : { entries: [{ path: 'src/main.ts', type: 'file' as const }], truncated: false })
    const onRead = vi.fn(async () => ({ available: true as const, content: '# 项目说明' }))
    const { host, onClose } = mount(onList, onRead)
    await act(async () => { await Promise.resolve() })
    await act(async () => host.querySelector<HTMLButtonElement>('[data-path="src"]')!.click())
    await act(async () => host.querySelector<HTMLButtonElement>('[data-path="README.md"]')!.click())
    act(() => host.querySelector<HTMLButtonElement>('.explorer-preview-toggle')!.click())
    const preview = host.querySelector('.explorer-file-content')
    const filter = host.querySelector<HTMLInputElement>('[aria-label="筛选文件"]')!
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    act(() => { set.call(filter, 'read'); filter.dispatchEvent(new Event('input', { bubbles: true })) })
    const toggle = host.querySelector<HTMLButtonElement>('.explorer-tree-toggle')!
    const directory = host.querySelector<HTMLElement>(`#${toggle.getAttribute('aria-controls')}`)!
    expect(toggle.getAttribute('aria-expanded')).toBe('true')

    act(() => toggle.click())
    expect(toggle.getAttribute('aria-label')).toBe('展开文件树')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(directory.hidden).toBe(true)
    expect(host.querySelector('.explorer-file-content')).toBe(preview)
    expect(preview?.querySelector('pre')?.textContent).toBe('# 项目说明')
    expect(host.querySelector('.explorer-tab strong')?.textContent).toBe('README.md')
    expect(onClose).not.toHaveBeenCalled()

    act(() => toggle.click())
    expect(toggle.getAttribute('aria-label')).toBe('收起文件树')
    expect(directory.hidden).toBe(false)
    expect(filter.value).toBe('read')
    expect(host.querySelector('[data-path="README.md"]')?.getAttribute('aria-selected')).toBe('true')
    act(() => { set.call(filter, ''); filter.dispatchEvent(new Event('input', { bubbles: true })) })
    expect(host.querySelector('[data-path="src"]')?.getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('[data-path="src/main.ts"]')).not.toBeNull()
    expect(onList).toHaveBeenCalledTimes(2)
    expect(onRead).toHaveBeenCalledTimes(1)
  })

  it('returns focus to the folder toggle when the preview closes with the tree hidden', async () => {
    const { host } = mount(vi.fn(async () => listing), vi.fn(async () => ({ available: true as const, content: 'hello' })))
    await act(async () => { await Promise.resolve() })
    await act(async () => host.querySelector<HTMLButtonElement>('[data-path="README.md"]')!.click())
    const toggle = host.querySelector<HTMLButtonElement>('.explorer-tree-toggle')!
    act(() => toggle.click())
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="关闭文件预览"]')!.click())
    expect(document.activeElement).toBe(toggle)
    expect(host.querySelector<HTMLElement>('.explorer-directory')?.hidden).toBe(true)
    expect(host.querySelector('.explorer-preview')?.textContent).toContain('点击右上角的文件夹图标选择文件')
  })

  it('opens an external nested file, expands its ancestors and rereads the same file on another request', async () => {
    const onList = vi.fn(async ({ directory }: ProjectFilesInput) => directory === '' ? listing
      : { entries: directory === 'src' ? [{ path: 'src/nested', type: 'directory' as const }]
        : [{ path: 'src/nested/hello.txt', type: 'file' as const }], truncated: false })
    const onRead = vi.fn(async () => ({ available: true as const, content: 'hello' }))
    const { root, host, onClose } = mount(onList, onRead)
    const renderRequest = async (revision: number) => act(async () => root.render(<ProjectExplorer sessionId="s1" projectName="演示项目" hasProject
      onList={onList} onRead={onRead} onClose={onClose} openFile={{ path: 'src/nested/hello.txt', revision }} />))
    await renderRequest(1)
    expect(host.querySelector('.explorer-file-content pre')?.textContent).toBe('hello')
    expect(host.querySelector('.explorer-preview-toggle')).toBeNull()
    expect(host.querySelector('[data-path="src/nested/hello.txt"]')?.getAttribute('aria-selected')).toBe('true')
    expect(onList).toHaveBeenCalledWith({ sessionId: 's1', directory: 'src/nested' })
    expect(document.activeElement).toBe(host.querySelector('.explorer-preview'))
    const reads = onRead.mock.calls.length
    await renderRequest(2)
    expect(onRead.mock.calls.length).toBe(reads + 1)
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="关闭文件预览"]')!.click())
    await renderRequest(3)
    expect(host.querySelector('.explorer-file-content pre')?.textContent).toBe('hello')
  })

  it('previews Markdown by default, toggles its source, keeps HTML inert and filters the loaded tree', async () => {
    const content = '<script>danger()</script>\n\n# 说明\n\n**加粗**\n\n| 名称 | 内容 |\n| --- | --- |\n| 示例 | 正文 |\n\n```ts\nconst value = 1\n```'
    const onRead = vi.fn(async () => ({ available: true as const, content }))
    const { host } = mount(vi.fn(async () => listing), onRead)
    await act(async () => { await Promise.resolve() })
    expect(host.querySelector('.explorer-preview')?.textContent).toContain('从右侧目录树中选择文件')
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-path="README.md"]')!.click() })
    expect(onRead).toHaveBeenCalledWith({ sessionId: 's1', path: 'README.md' })
    expect(host.querySelector('.explorer-file-content h1')?.textContent).toBe('说明')
    expect(host.querySelector('.explorer-file-content strong')?.textContent).toBe('加粗')
    expect(host.querySelector('.explorer-file-content table td')?.textContent).toBe('示例')
    expect(host.querySelector('.explorer-file-content .md-pre code')?.textContent).toBe('const value = 1')
    expect(host.querySelector('.explorer-file-content')?.textContent).toContain('<script>danger()</script>')
    expect(host.querySelector('.explorer-file-content script')).toBeNull()
    const toggle = host.querySelector<HTMLButtonElement>('.explorer-preview-toggle')!
    expect(toggle.textContent).toBe('查看源代码')
    act(() => toggle.click())
    expect(toggle.textContent).toBe('打开预览')
    expect(host.querySelector('.explorer-file-content > pre')?.textContent).toBe(content)
    expect(host.querySelector('.explorer-file-content .md')).toBeNull()
    expect(host.querySelector('.explorer-file-content script')).toBeNull()
    act(() => toggle.click())
    expect(toggle.textContent).toBe('查看源代码')
    expect(host.querySelector('.explorer-file-content h1')?.textContent).toBe('说明')
    expect(onRead).toHaveBeenCalledTimes(1)
    const input = host.querySelector<HTMLInputElement>('[aria-label="筛选文件"]')!
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    act(() => { set.call(input, 'read'); input.dispatchEvent(new Event('input', { bubbles: true })) })
    expect(host.querySelector('[data-path="README.md"]')).not.toBeNull()
    expect(host.querySelector('[data-path="src"]')).toBeNull()
    act(() => toggle.click())
    act(() => { host.querySelector<HTMLButtonElement>('[aria-label="关闭文件预览"]')!.click() })
    expect(host.querySelector('.explorer-file-content')).toBeNull()
    expect(host.querySelector('.explorer-preview-toggle')).toBeNull()
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-path="README.md"]')!.click() })
    expect(host.querySelector('.explorer-file-content h1')?.textContent).toBe('说明')
    expect(host.querySelector('.explorer-preview-toggle')?.textContent).toBe('查看源代码')
  })

  it('ignores late file previews and explains unsupported files', async () => {
    let resolveOld!: (value: { available: true; content: string }) => void
    const old = new Promise<{ available: true; content: string }>(resolve => { resolveOld = resolve })
    const onRead = vi.fn().mockReturnValueOnce(old).mockResolvedValueOnce({ available: false, reason: 'binary' })
    const onList = vi.fn(async () => ({ entries: [{ path: 'old.txt', type: 'file' as const }, { path: 'image.png', type: 'file' as const }], truncated: false }))
    const { host } = mount(onList, onRead)
    await act(async () => { await Promise.resolve() })
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-path="old.txt"]')!.click() })
    expect(host.textContent).toContain('正在打开文件')
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-path="image.png"]')!.click() })
    expect(host.textContent).toContain('暂不支持预览')
    await act(async () => { resolveOld({ available: true, content: 'outdated file' }) })
    expect(host.textContent).not.toContain('outdated file')
    expect(host.textContent).toContain('暂不支持预览')
  })

  it('loads folders lazily, caches collapsed folders, selects files and supports tree keys', async () => {
    const onList = vi.fn(async ({ directory }: ProjectFilesInput) => directory === '' ? listing
      : { entries: [{ path: 'src/main.ts', type: 'file' as const }], truncated: false })
    const { host, onClose } = mount(onList)
    await act(async () => { await Promise.resolve() })
    expect(onList).toHaveBeenCalledTimes(1)
    const folder = host.querySelector<HTMLButtonElement>('[data-path="src"]')!
    expect(host.textContent).not.toContain('main.ts')
    await act(async () => { folder.click() })
    expect(onList).toHaveBeenLastCalledWith({ sessionId: 's1', directory: 'src' })
    expect(host.textContent).toContain('main.ts')
    act(() => { folder.focus(); folder.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })) })
    const file = host.querySelector<HTMLButtonElement>('[data-path="src/main.ts"]')!
    expect(document.activeElement).toBe(file)
    act(() => { file.click() })
    expect(file.getAttribute('aria-selected')).toBe('true')
    expect(host.querySelector('.explorer-footer')?.textContent).toContain('src/main.ts')
    act(() => { file.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })) })
    expect(document.activeElement).toBe(folder)
    act(() => { folder.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })) })
    expect(host.querySelector('[data-path="src/main.ts"]')).toBeNull()
    await act(async () => { folder.click() })
    expect(onList).toHaveBeenCalledTimes(2)
    expect(host.querySelector('[data-path="src/main.ts"]')).not.toBeNull()
    act(() => { folder.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('ignores an older pending result after refresh and reports partial listings', async () => {
    let resolveOld!: (value: ProjectDirectory) => void
    const old = new Promise<ProjectDirectory>(resolve => { resolveOld = resolve })
    const onList = vi.fn().mockReturnValueOnce(old).mockResolvedValueOnce({ entries: [{ path: 'new.txt', type: 'file' }], truncated: true })
    const { host } = mount(onList)
    expect(host.textContent).toContain('正在加载')
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="刷新项目文件"]')!.click() })
    expect(host.textContent).toContain('new.txt')
    expect(host.textContent).toContain('仅显示前 200 项')
    await act(async () => { resolveOld(listing) })
    expect(host.textContent).toContain('new.txt')
    expect(host.querySelector('[data-path="src"]')).toBeNull()
  })

  it('retries failures and shows an empty folder', async () => {
    const onList = vi.fn().mockRejectedValueOnce(new Error('private path')).mockResolvedValueOnce(empty)
    const { host } = mount(onList)
    await act(async () => { await Promise.resolve() })
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('无法读取此文件夹')
    expect(host.textContent).not.toContain('private path')
    await act(async () => { host.querySelector<HTMLButtonElement>('.explorer-error button')!.click() })
    expect(host.textContent).toContain('空文件夹')
  })
})
