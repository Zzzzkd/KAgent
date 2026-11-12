// @vitest-environment jsdom
import React, { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '../../src/shared/api'
import { ProjectTree } from '../../src/renderer/src/features/navigation/ProjectTree'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const session = (id: string, title: string, extra: Partial<Session> = {}): Session => ({
  id, title, workspace: '', mode: 'chat', createdAt: '2026-11-10T00:00:00Z',
  updatedAt: '2026-11-10T00:00:00Z', approvalMode: 'ask', ...extra,
})
let root: Root | undefined
afterEach(() => {
  if (root) act(() => root!.unmount())
  root = undefined
  document.body.replaceChildren()
})

describe('pinned sessions folder', () => {
  it('moves sessions to the top folder and returns them to their project when unpinned', () => {
    function Tree(): React.JSX.Element {
      const [sessions, setSessions] = useState([session('a', '项目任务', { projectId: 'p1' }), session('b', '普通任务')])
      return <ProjectTree sessions={sessions} projects={[{ id: 'p1', displayName: '项目' }]} selectedId="a"
        pending={{}} canDelete runningSessions={{}} onSelect={vi.fn()} onDelete={vi.fn()} onArchive={vi.fn()}
        onPin={item => setSessions(current => current.map(entry => entry.id === item.id
          ? { ...entry, pinnedAt: entry.pinnedAt ? null : '2026-11-10T01:00:00Z' } : entry))} />
    }
    const host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    act(() => root!.render(<Tree />))
    expect(host.querySelector('.tree-group-head')?.textContent).toContain('项目')
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="任务操作 项目任务"]')!.click())
    act(() => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent === '置顶任务')!.click())
    const groups = host.querySelectorAll('.tree-group')
    expect(groups[0].querySelector('.tree-group-head')?.textContent).toContain('置顶')
    expect(groups[0].querySelector('.session-select')?.textContent).toContain('项目任务')
    expect(groups[0].querySelector('.session-select')?.getAttribute('aria-current')).toBe('true')
    expect(groups[1].querySelector('.tree-group-head')?.textContent).toContain('项目')
    expect(groups[1].querySelector('.session-item')).toBeNull()
    expect(host.querySelectorAll('.session-item')).toHaveLength(2)
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="任务操作 项目任务"]')!.click())
    act(() => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent === '取消置顶')!.click())
    expect(host.querySelector('.tree-group-head')?.textContent).toContain('项目')
    expect(host.querySelector('.tree-group .session-select')?.textContent).toContain('项目任务')
  })

  it('sorts pinned sessions by most recent pin and keeps archived sessions in the archive', () => {
    const host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    act(() => root!.render(<ProjectTree sessions={[
      session('a', '较早', { pinnedAt: '2026-11-09T00:00:00Z' }),
      session('b', '较新', { pinnedAt: '2026-11-10T00:00:00Z' }),
      session('c', '归档', { pinnedAt: '2026-11-10T01:00:00Z', archivedAt: '2026-11-10T02:00:00Z' }),
    ]} projects={[]} selectedId={undefined} pending={{}} canDelete runningSessions={{}}
      onSelect={vi.fn()} onDelete={vi.fn()} onPin={vi.fn()} onArchive={vi.fn()} />))
    const groups = host.querySelectorAll('.tree-group')
    expect([...groups[0].querySelectorAll('.session-select')].map(row => row.textContent)).toEqual(['较新', '较早'])
    expect(groups[1].querySelector('.tree-group-head')?.textContent).toContain('已归档')
    expect(groups[1].querySelector('.session-select')?.textContent).toContain('归档')
    const head = groups[0].querySelector<HTMLButtonElement>('.tree-group-head')!
    act(() => head.click())
    expect(head.getAttribute('aria-expanded')).toBe('false')
    expect(groups[0].querySelector('.tree-children')!.closest('.tree-collapse')!.hasAttribute('inert')).toBe(true)
    act(() => head.click())
    expect(groups[0].querySelectorAll('.session-select')).toHaveLength(2)
  })
})
