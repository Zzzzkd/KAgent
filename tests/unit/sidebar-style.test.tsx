// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '../../src/shared/api'
import { ProjectTree } from '../../src/renderer/src/features/navigation/ProjectTree'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/renderer/src')
const read = (path: string): string => readFileSync(resolve(sourceRoot, path), 'utf8')
const tokens = read('tokens.css')
const style = read('style.css')
const extra = read('extra.css')
const settings = read('settings.css')
const css = [tokens, style, extra, settings].join('\n')
const sidebarTsx = read('features/navigation/AppSidebar.tsx')
const treeTsx = read('features/navigation/ProjectTree.tsx')

/** All rules for a simple selector, in stylesheet order. */
function rules(selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')
  return [...css.matchAll(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, 'gm'))]
    // Comments often mention the very declaration we are guarding against
    // (e.g. "never display:none"), so they must not reach the assertions.
    .map(match => match[1].replace(/\/\*[\s\S]*?\*\//g, ''))
}
const rule = (selector: string): string => rules(selector).join('')

const px = (source: string, name: string): number =>
  Number(source.match(new RegExp(`--${name}:\\s*(\\d+)px`))![1])

describe('flat project tree styling', () => {
  it('paints the near-white sidebar with one continuous divider', () => {
    expect(tokens).toMatch(/--bg-sidebar:\s*var\(--p-gray-75\)/)
    expect(rules('.sidebar').join('')).toMatch(/background:\s*var\(--bg-sidebar\)/)
    // Both pages must use the same border colour or the line changes tone
    // when the settings page takes over.
    expect(rules('.sidebar').join('')).toMatch(/border-right:\s*1px solid var\(--border\)/)
    expect(rules('.sidebar').join('')).not.toMatch(/border-right:[^;]*border-subtle/)
    expect(rule('.settings-nav')).toMatch(/border-right:\s*1px solid var\(--border\)/)
  });

  it('lines session titles up with the project label in one text column', () => {
    const head = rule('.tree-group-head')
    const select = rule('.session-select')
    const space2 = px(tokens, 'space-2')
    const indent = px(tokens, 'tree-indent')
    const iconSize = Number(treeTsx.match(/tree-icon[\s\S]*?size=\{(\d+)\}/)![1])
    expect(head).toMatch(/padding:\s*0 var\(--space-2\)/)
    expect(head).toMatch(/gap:\s*var\(--space-2\)/)
    expect(select).toMatch(/padding:\s*0 var\(--space-2\)/)
    expect(rule('.tree-children')).toMatch(/padding-left:\s*var\(--tree-indent\)/)
    // Project label offset (padding + icon + gap) === child offset (indent + padding).
    expect(space2 + iconSize + space2).toBe(indent + space2)
  });

  it('uses a 32px row with body-sized text and a soft hover surface', () => {
    expect(px(tokens, 'tree-row-height')).toBe(32)
    expect(rule('.tree-group-head')).toMatch(/height:\s*var\(--tree-row-height\)/)
    expect(rule('.session-item')).toMatch(/min-height:\s*var\(--tree-row-height\)/)
    expect(rule('.session-select')).toMatch(/min-height:\s*var\(--tree-row-height\)/)
    expect(rule('.session-select')).toMatch(/font-size:\s*var\(--fs-3\)/)
    // The reference tree is plain text: hover gets a lighter neutral surface,
    // while the selected row keeps the stronger neutral surface.
    expect(rule('.session-item')).toMatch(/background:\s*transparent/)
    expect(css).toMatch(/\.session-item:hover:not\(\.selected\)\s*\{[^}]*background:\s*var\(--row-bg\)/)
    expect(css).not.toMatch(/\.tree-group-head:hover\s*\{[^}]*background/)
    expect(rule('.session-item.selected')).toMatch(/background:\s*var\(--row-bg\)/)
    expect(rule('.session-item.selected')).toMatch(/--row-bg:\s*var\(--bg-selected-soft\)/)
    expect(css).toMatch(/\.session-item:hover \.session-select\s*\{[^}]*color:\s*var\(--text-1\)/)
    expect(css).toMatch(/\.tree-group-head:hover\s*\{[^}]*color:\s*var\(--text-1\)/)
    expect(css).not.toMatch(/\.session-item:hover \.session-select\s*\{[^}]*accent-text/)
    // A neutral grey, not the blue accent plate used elsewhere in the app.
    expect(tokens).toMatch(/--bg-selected-soft:\s*var\(--p-gray-150\)/)
    expect(tokens).toMatch(/--p-gray-150:\s*#e8e8e8/)
    expect(css).toMatch(/:root\[data-theme="dark"\][\s\S]*?--bg-selected-soft:\s*var\(--p-gray-800\)/)
  });

  it('draws the selection as a full-width rounded rectangle', () => {
    const row = rule('.session-item')
    expect(row).toMatch(/border-radius:\s*var\(--radius-md\)/)
    expect(tokens).toMatch(/--radius-md:\s*8px/)
    // Hanging out of the group indent makes the selection span the whole list
    // width without moving the label off the shared text column.
    expect(row).toMatch(/margin-left:\s*calc\(-1 \* var\(--tree-indent\)\)/)
    expect(row).toMatch(/padding-left:\s*var\(--tree-indent\)/)
    // The floating actions must never paint a square patch over the selection.
    expect(rule('.session-actions')).toMatch(/background:\s*var\(--row-bg\)/)
    expect(rule('.session-actions')).toMatch(/border-radius:\s*var\(--radius-md\)/)
  });

  it('hides per-row glyphs and counters and keeps selection semantic', () => {
    expect(rule('.session-select > svg')).toMatch(/display:\s*none/)
    expect(rule('.tree-count')).toMatch(/display:\s*none/)
    expect(rule('.tree-group-head')).toMatch(/font-weight:\s*400/)
    // No blue plate, no left marker, and the selected label keeps its normal
    // colour and weight. aria-current carries the state (R37).
    expect(css).not.toMatch(/\.session-item\.selected::before/)
    expect(css).not.toMatch(/\.session-item\.selected \.session-select/)
    expect(treeTsx).toMatch(/aria-current=\{props\.selected \? 'true' : undefined\}/)
    expect(css).toMatch(/@media \(forced-colors: active\)[\s\S]*?\.session-item\.selected \{ border: 1px solid Highlight/)
  });

  it('keeps row actions keyboard reachable while hiding them by default', () => {
    const actions = rule('.session-actions')
    expect(actions).toMatch(/opacity:\s*0/)
    expect(actions).toMatch(/pointer-events:\s*none/)
    expect(actions).not.toMatch(/display:\s*none/)
    expect(css).toMatch(/\.session-item:focus-within \.session-actions[^{]*\{[^}]*opacity:\s*1/)
  });

  it('opens search in a dialog instead of replacing the project tree', () => {
    expect(sidebarTsx).toContain('<SearchDialog')
    expect(read('features/navigation/SearchDialog.tsx')).toContain("'搜索结果' : '最近任务'")
  });

  it('leaves the title bar and sidebar widths untouched', () => {
    expect(css.match(/--sidebar-width:\s*\d+px/g)?.length).toBe(3)
    expect(tokens).toMatch(/--topbar-height:\s*40px/)
    expect(tokens).toMatch(/--rail-height:\s*var\(--topbar-height\)/)
    expect(rule('.rail')).toMatch(/height:\s*var\(--rail-height\)/)
  });

  it('folds the sidebar away completely, leaving no icon rail behind', () => {
    // Folding used to keep a 121px strip with the K logo, new-session icon,
    // user avatar and settings gear. The column must disappear; the brand
    // moves to the window title bar alongside the reopen control.
    expect(tokens).toMatch(/--sidebar-collapsed-width:\s*0px/)
    const folded = rule('.sidebar.collapsed')
    expect(folded).toMatch(/display:\s*none/)
    expect(folded).toMatch(/width:\s*var\(--sidebar-collapsed-width\)/)
    expect(folded).toMatch(/border:\s*0/)
    expect(folded).toMatch(/padding:\s*0/)
    expect(style).not.toMatch(/\.sidebar\.collapsed \.rail\s*\{/)
    expect(style).not.toMatch(/\.sidebar\.collapsed \.nav-label/)
    // AppShell interaction tests verify the folded aside has no controls;
    // search remains mounted independently when a resize folds navigation.
    // The 40px strip keeps the logo and gains one reopen control.
    expect(tokens).toMatch(/--topbar-height:\s*40px/)
    expect(rule('.sidebar-reopen')).toMatch(/width:\s*var\(--rail-icon-size\)/)
    expect(style).toMatch(/\.topbar:has\(\.sidebar-reopen\) \.topbar-title\s*\{[^}]*margin-right:\s*auto/)
    expect(read('app/AppShell.tsx')).toContain('className="sidebar-reopen"')
    // The quick-jump gutter still follows the (now zero) fold width.
    expect(style).toMatch(/\.app-shell:has\(\.sidebar\.collapsed\) \.prompt-rail\s*\{[^}]*--sidebar-collapsed-width/)
  });

  it('draws the running indicator as a thin grey ring', () => {
    const ring = rule('.session-running')
    expect(ring).toMatch(/position:\s*absolute/)
    expect(ring).toMatch(/width:\s*var\(--tree-running-size\)/)
    expect(ring).toMatch(/border:\s*var\(--tree-running-ring\) solid var\(--text-3\)/)
    expect(ring).toMatch(/border-radius:\s*50%/)
    expect(ring).toMatch(/pointer-events:\s*none/)
    expect(css).toMatch(/@media \(forced-colors: active\)[\s\S]*?\.session-running \{ border-color: GrayText/)
    // The state reaches the tree through the app shell, not a local flag.
    expect(read('app/AppShell.tsx')).toContain('runningSessions={props.runningSessions}')
  });
});

const session = (id: string, title: string, extra: Partial<Session> = {}): Session =>
  ({ id, title, workspace: '', mode: 'chat', createdAt: '2026-11-09T00:00:00Z',
    updatedAt: '2026-11-09T00:00:00Z', approvalMode: 'ask', ...extra })

const sessions: Session[] = [
  session('s1', '检查第一步开发是否完成', { projectId: 'p1' }),
  session('s2', '评估当前项目设计', { projectId: 'p1' }),
  session('s3', '全面审查开发计划', { projectId: 'p1' }),
]

const mounted: Root[] = []
afterEach(async () => {
  for (const root of mounted.splice(0)) await act(async () => root.unmount())
  document.body.replaceChildren()
  vi.clearAllMocks()
})

function mount(selectedId?: string, runningSessions: Record<string, boolean> = {}): { host: HTMLDivElement; onSelect: ReturnType<typeof vi.fn> } {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  mounted.push(root)
  const onSelect = vi.fn()
  act(() => {
    root.render(<ProjectTree sessions={sessions} projects={[{ id: 'p1', displayName: 'KAgent' }]}
      selectedId={selectedId} pending={{}} canDelete runningSessions={runningSessions} onSelect={onSelect}
      onDelete={vi.fn()} onPin={vi.fn()} onArchive={vi.fn()} />)
  })
  return { host, onSelect }
}

describe('project tree behaviour is unchanged by the restyle', () => {
  it('renders one folder row with its plain-text session titles', () => {
    const { host } = mount()
    const head = host.querySelector('.tree-group-head')!
    expect(head.textContent).toContain('KAgent')
    expect(head.querySelector('.tree-icon svg')).not.toBeNull()
    expect(host.querySelectorAll('.tree-children .session-item')).toHaveLength(3)
    expect(host.querySelector('.tree-children')!.textContent).toContain('检查第一步开发是否完成')
    // The decorative count and disclosure stay in the DOM (CSS hides them).
    expect(host.querySelector('.tree-count')?.textContent).toBe('3')
    expect(host.querySelector('.tree-chevron')).not.toBeNull()
  });

  it('still collapses the group and selects a session', () => {
    const { host, onSelect } = mount('s1')
    const head = host.querySelector<HTMLButtonElement>('.tree-group-head')!
    expect(head.getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('.session-item.selected')?.textContent).toContain('检查第一步开发是否完成')
    const children = host.querySelector('.tree-children')!
    const region = children.closest('.tree-collapse')!
    act(() => { head.click() })
    expect(head.getAttribute('aria-expanded')).toBe('false')
    // Content remains available for the exit animation, but cannot receive focus.
    expect(region.getAttribute('aria-hidden')).toBe('true')
    expect(region.hasAttribute('inert')).toBe(true)
    act(() => { head.click() })
    expect(host.querySelector('.tree-children')).toBe(children)
    expect(region.getAttribute('aria-hidden')).toBe('false')
    expect(region.hasAttribute('inert')).toBe(false)
    act(() => { host.querySelector<HTMLButtonElement>('.session-select')!.click() })
    expect(onSelect).toHaveBeenCalledWith('s1')
  });

  it('preserves folder state when its project section closes and reopens', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    mounted.push(root)
    const render = (projectsCollapsed: boolean): void => act(() => {
      root.render(<ProjectTree sessions={sessions} projects={[{ id: 'p1', displayName: 'KAgent' }]}
        selectedId="s1" pending={{}} canDelete runningSessions={{}} projectsCollapsed={projectsCollapsed}
        onSelect={vi.fn()} onDelete={vi.fn()} onPin={vi.fn()} onArchive={vi.fn()} />)
    })
    render(false)
    const head = host.querySelector<HTMLButtonElement>('.tree-group-head')!
    const section = head.closest('.tree-group')!.parentElement!.closest('.tree-collapse')!
    act(() => { head.click() })
    render(true)
    expect(section.hasAttribute('inert')).toBe(true)
    render(false)
    expect(section.hasAttribute('inert')).toBe(false)
    expect(host.querySelector('.tree-group-head')).toBe(head)
    expect(head.getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('.tree-children')!.closest('.tree-collapse')!.hasAttribute('inert')).toBe(true)
  });

  it('exposes the selected row through aria-current, not colour alone', () => {
    const { host } = mount('s2')
    const buttons = host.querySelectorAll<HTMLButtonElement>('.session-select')
    expect(buttons[0].hasAttribute('aria-current')).toBe(false)
    expect(buttons[1].getAttribute('aria-current')).toBe('true')
    expect(host.querySelectorAll('.session-item.selected')).toHaveLength(1)
  });

  it('shows the running ring only on sessions that are still streaming', () => {
    const { host } = mount('s1', { s2: true })
    const rows = host.querySelectorAll('.session-item')
    expect(rows[0].querySelector('.session-running')).toBeNull()
    expect(rows[2].querySelector('.session-running')).toBeNull()
    const ring = rows[1].querySelector('.session-running')!
    expect(ring).not.toBeNull()
    expect(ring.getAttribute('role')).toBe('img')
    expect(ring.getAttribute('aria-label')).toBe('运行中')
    // It precedes the actions, so those can cover it on hover/focus.
    expect(ring.nextElementSibling?.className).toBe('session-actions')
    // Selection and running state are independent.
    expect(rows[0].classList.contains('selected')).toBe(true)
    expect(rows[0].querySelector('.session-running')).toBeNull()
  });
});
