// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '../../src/shared/api'
import { ProjectTree, type ProjectTreeProps } from '../../src/renderer/src/features/navigation/ProjectTree'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const session = (id: string, title: string, projectId: string): Session => ({
  id, title, projectId, workspace: '', mode: 'chat', createdAt: '2026-11-10T00:00:00Z',
  updatedAt: '2026-11-10T00:00:00Z', approvalMode: 'ask',
})
const a = session('a', '任务甲', 'p1')
const b = session('b', '任务乙', 'p2')
let root: Root | undefined
afterEach(() => {
  if (root) act(() => root!.unmount())
  root = undefined
  document.body.replaceChildren()
})

function mount(overrides: Partial<ProjectTreeProps> = {}): { host: HTMLDivElement; props: ProjectTreeProps } {
  const props: ProjectTreeProps = {
    sessions: [a, b], projects: [{ id: 'p1', displayName: '项目甲' }, { id: 'p2', displayName: '项目乙' }],
    selectedId: 'a', pending: {}, canDelete: true, canCreate: true, canRenameProject: true, runningSessions: {},
    onSelect: vi.fn(), onPin: vi.fn(), onArchive: vi.fn(), onDelete: vi.fn(), onRenameSession: vi.fn(async () => {}),
    onNewProject: vi.fn(), onOpenProjectFiles: vi.fn(), onOpenProject: vi.fn(),
    onRenameProject: vi.fn(async () => {}), onDeleteProject: vi.fn(), ...overrides,
  }
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => root!.render(<ProjectTree {...props} />))
  return { host, props }
}
function rightClick(element: Element): void {
  act(() => element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 })))
}
function row(host: HTMLElement, name: string): HTMLButtonElement {
  return [...host.querySelectorAll<HTMLButtonElement>('.session-select')].find(element => element.textContent?.includes(name))!
}
function group(host: HTMLElement, name: string): HTMLButtonElement {
  return [...host.querySelectorAll<HTMLButtonElement>('.tree-group-head')].find(element => element.textContent?.includes(name))!
}
function menuItems(): HTMLButtonElement[] { return [...document.querySelectorAll<HTMLButtonElement>('.navigation-context-menu [role="menuitem"]')] }
function choose(label: string): void { act(() => menuItems().find(item => item.textContent === label)!.click()) }
function changeValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => { setter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) })
}

describe('navigation context menus', () => {
  it('targets the right-clicked task, permits switching target, and calls pin and delete for that task', () => {
    const { host, props } = mount()
    rightClick(row(host, '任务甲'))
    expect(menuItems().map(item => item.textContent)).toEqual(['重命名', '置顶任务', '删除任务'])
    rightClick(row(host, '任务乙'))
    expect(menuItems()).toHaveLength(3)
    choose('置顶任务')
    expect(props.onPin).toHaveBeenCalledWith(b)
    expect(props.onSelect).not.toHaveBeenCalled()
    rightClick(row(host, '任务乙'))
    choose('删除任务')
    expect(props.onDelete).toHaveBeenCalledWith(b)
    expect(props.onDelete).not.toHaveBeenCalledWith(a)
  })

  it('supports the menu button, keyboard context key, menu navigation, and Escape focus return', () => {
    const { host } = mount()
    const trigger = row(host, '任务甲')
    act(() => { trigger.focus(); trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true })) })
    expect(document.activeElement?.textContent).toBe('重命名')
    const menu = document.querySelector<HTMLElement>('.navigation-context-menu')!
    act(() => menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    expect(document.activeElement?.textContent).toBe('置顶任务')
    act(() => menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })))
    expect(document.activeElement?.textContent).toBe('删除任务')
    act(() => menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(document.querySelector('.navigation-context-menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="任务操作 任务甲"]')!.click())
    expect(menuItems()).toHaveLength(3)
  })

  it('renames the target task after retrying a failure and trims its name', async () => {
    const onRenameSession = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined)
    const { host } = mount({ onRenameSession })
    rightClick(row(host, '任务乙'))
    choose('重命名')
    const input = host.querySelector<HTMLInputElement>('[aria-label="任务名称"]')!
    expect(document.activeElement).toBe(input)
    changeValue(input, '  更新任务  ')
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="保存名称"]')!.click() })
    expect(onRenameSession).toHaveBeenCalledWith(b, '更新任务')
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('重命名失败')
    expect(input.value).toBe('  更新任务  ')
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="保存名称"]')!.click() })
    expect(onRenameSession).toHaveBeenCalledTimes(2)
    expect(host.querySelector('[aria-label="任务名称"]')).toBeNull()
  })

  it('routes every project menu action to the project clicked and edits its name', async () => {
    const { host, props } = mount()
    const project = group(host, '项目乙')
    rightClick(project)
    expect(menuItems().map(item => item.textContent)).toEqual(['创建新任务', '文件管理', '在资源管理器打开', '编辑项目', '删除'])
    choose('创建新任务')
    expect(props.onNewProject).toHaveBeenCalledWith('p2')
    rightClick(project); choose('文件管理')
    expect(props.onOpenProjectFiles).toHaveBeenCalledWith('p2')
    rightClick(project); choose('在资源管理器打开')
    expect(props.onOpenProject).toHaveBeenCalledWith('p2')
    rightClick(project); choose('删除')
    expect(props.onDeleteProject).toHaveBeenCalledWith('p2')
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="项目操作 项目乙"]')!.click())
    choose('编辑项目')
    const input = host.querySelector<HTMLInputElement>('[aria-label="项目名称"]')!
    changeValue(input, '  新项目名  ')
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="保存名称"]')!.click() })
    expect(props.onRenameProject).toHaveBeenCalledWith('p2', '新项目名')
    expect(host.querySelector('[aria-label="项目名称"]')).toBeNull()
  })

  it('does not allow unavailable or pending actions', () => {
    const { host } = mount({ canDelete: false, canCreate: false, onOpenProject: undefined, onRenameSession: undefined })
    rightClick(row(host, '任务甲'))
    expect(menuItems().map(item => item.disabled)).toEqual([true, false, true])
    rightClick(group(host, '项目甲'))
    expect(menuItems().map(item => item.disabled)).toEqual([true, false, true, false, false])
  })

  it('keeps project menu, new task, and expand actions independent', () => {
    const { host, props } = mount()
    const head = group(host, '项目乙')
    const projectRow = head.closest('.tree-group-head-wrap')!
    const more = projectRow.querySelector<HTMLButtonElement>('.tree-project-menu')!
    const create = projectRow.querySelector<HTMLButtonElement>('.tree-new-session')!
    expect(head.getAttribute('aria-expanded')).toBe('true')
    act(() => more.click())
    expect(menuItems().map(item => item.textContent)).toEqual(['创建新任务', '文件管理', '在资源管理器打开', '编辑项目', '删除'])
    expect(head.getAttribute('aria-expanded')).toBe('true')
    act(() => document.querySelector<HTMLElement>('.navigation-context-menu')!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    act(() => head.click())
    expect(head.getAttribute('aria-expanded')).toBe('false')
    act(() => create.click())
    expect(props.onNewProject).toHaveBeenCalledExactlyOnceWith('p2')
    expect(head.getAttribute('aria-expanded')).toBe('true')
  })

  it('shows the hovered project name and directory and hides the card on exit', () => {
    const { host } = mount({ projects: [
      { id: 'p1', displayName: '项目甲', canonicalRoot: 'D:\\Code\\alpha' },
      { id: 'p2', displayName: '项目乙', canonicalRoot: 'D:\\Code\\beta' },
    ] })
    const head = group(host, '项目乙')
    const row = head.closest('.project-info-anchor')!
    expect(document.querySelector('.project-info-card')).toBeNull()
    act(() => row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })))
    const card = document.querySelector('.project-info-card')!
    expect(card.textContent).toContain('项目乙')
    expect(card.textContent).toContain('D:\\Code\\beta')
    expect(card.textContent).not.toContain('项目甲')
    act(() => row.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })))
    expect(document.querySelector('.project-info-card')).toBeNull()
  })

  it('exposes project details to keyboard users and hides the card while the menu is open', () => {
    const { host } = mount({ projects: [
      { id: 'p1', displayName: '项目甲', canonicalRoot: 'D:\\Code\\alpha' },
      { id: 'p2', displayName: '项目乙', canonicalRoot: 'D:\\Code\\beta' },
    ] })
    const head = group(host, '项目乙')
    const description = document.getElementById(head.getAttribute('aria-describedby')!)!
    expect(description.textContent).toContain('项目乙')
    expect(description.textContent).toContain('D:\\Code\\beta')
    act(() => head.focus())
    expect(document.querySelector('.project-info-card')?.textContent).toContain('D:\\Code\\beta')
    const more = head.closest('.tree-group-head-wrap')!.querySelector<HTMLButtonElement>('.tree-project-menu')!
    act(() => more.click())
    expect(document.querySelector('.navigation-context-menu')).not.toBeNull()
    expect(document.querySelector('.project-info-card')).toBeNull()
  })

  it('shows the hovered pinned task with its own project and update time, then hides on exit', () => {
    const pinned = { ...b, pinnedAt: '2026-11-10T00:00:00Z', updatedAt: new Date(Date.now() - 60_000).toISOString() }
    const { host } = mount({ sessions: [a, pinned] })
    const task = row(host, '任务乙')
    expect(task.closest('.tree-group')?.querySelector('.tree-group-head')?.textContent).toContain('置顶')
    const anchor = task.closest('.task-info-anchor')!
    expect(document.querySelector('.task-info-card')).toBeNull()
    act(() => anchor.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })))
    const card = document.querySelector('.task-info-card')!
    expect(card.textContent).toContain('任务乙')
    expect(card.textContent).toContain('项目乙')
    expect(card.textContent).not.toContain('项目甲')
    expect(card.textContent).toMatch(/1\s*分钟/)
    act(() => anchor.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })))
    expect(document.querySelector('.task-info-card')).toBeNull()
  })

  it('closes the task card after clicking a task and moving the pointer away', () => {
    const { host } = mount()
    const task = row(host, '任务乙')
    const anchor = task.closest('.task-info-anchor')!
    act(() => {
      anchor.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }))
      task.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      task.focus()
      task.click()
    })
    expect(document.querySelector('.task-info-card')).not.toBeNull()
    act(() => anchor.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })))
    expect(document.querySelector('.task-info-card')).toBeNull()
  })

  it('exposes task details on focus and hides them when the task menu opens', () => {
    const { host } = mount()
    const task = row(host, '任务乙')
    const description = document.getElementById(task.getAttribute('aria-describedby')!)!
    expect(description.textContent).toContain('任务乙')
    expect(description.textContent).toContain('项目乙')
    act(() => task.focus())
    expect(document.querySelector('.task-info-card')?.textContent).toContain('项目乙')
    const more = task.closest('.session-item')!.querySelector<HTMLButtonElement>('[aria-label="任务操作 任务乙"]')!
    act(() => more.click())
    expect(document.querySelector('.navigation-context-menu')).not.toBeNull()
    expect(document.querySelector('.task-info-card')).toBeNull()
  })


  it('handles a task without a known project or valid update time', () => {
    const { host } = mount({ sessions: [{ ...a, projectId: null, updatedAt: 'invalid' }] })
    const anchor = row(host, '任务甲').closest('.task-info-anchor')!
    act(() => anchor.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })))
    const card = document.querySelector('.task-info-card')!
    expect(card.textContent).toContain('未分组')
    expect(card.textContent).toContain('更新时间未知')
  })

})
