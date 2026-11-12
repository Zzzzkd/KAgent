import React, { useEffect, useRef, useState } from 'react'
import type { Session } from '../../../../shared/api'
import { Icon } from '../../components/icons'
import { isImeComposing } from '../../a11y/regions'
import { actionKey, isPending, type Pending } from '../../action-state'
import { NavigationContextMenu, type NavigationMenuItem, type NavigationMenuTarget } from './NavigationContextMenu'
import { ProjectInfoCard } from './ProjectInfoCard'
import { TaskInfoCard } from './TaskInfoCard'

export interface ProjectSummary { id: string; displayName: string; canonicalRoot?: string }

type GroupKind = 'pinned' | 'project' | 'archived'
interface TreeGroup { key: string; label: string; kind: GroupKind; sessions: Session[]; projectId?: string }
type MenuTarget = NavigationMenuTarget & ({ kind: 'session'; id: string } | { kind: 'project'; id: string })
type RenameTarget = { kind: 'session' | 'project'; id: string; name: string }

/** Keep content mounted so a closing transition can finish and reverse smoothly. */
function TreeCollapse({ expanded, children }: { expanded: boolean; children: React.ReactNode }): React.JSX.Element {
  return <div className="tree-collapse" aria-hidden={!expanded} {...(expanded ? {} : { inert: '' })}>
    <div className="tree-collapse-content">{children}</div>
  </div>
}

export interface ProjectTreeProps {
  sessions: Session[]
  projects: ProjectSummary[]
  selectedId: string | undefined
  pending: Pending
  canDelete: boolean
  runningSessions: Record<string, boolean>
  onSelect: (sessionId: string) => void
  onDelete: (session: Session) => void
  onPin: (session: Session) => void
  onArchive: (session: Session) => void
  onRenameSession?: (session: Session, title: string) => Promise<void>
  onNewProject?: (projectId: string) => void
  onOpenProjectFiles?: (projectId: string) => void
  onOpenProject?: (projectId: string) => void
  onRenameProject?: (projectId: string, name: string) => Promise<void>
  onDeleteProject?: (projectId: string) => void
  canRenameProject?: boolean
  onNewUngrouped?: () => void
  canCreate?: boolean
  projectsCollapsed?: boolean
  projectsHeader?: React.ReactNode
}

function InlineRename({ target, onSave, onCancel }: {
  target: RenameTarget; onSave: (name: string) => Promise<void>; onCancel: () => void
}): React.JSX.Element {
  const [value, setValue] = useState(target.name)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const submitting = useRef(false)
  useEffect(() => { input.current?.focus(); input.current?.select() }, [])
  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault()
    const name = value.trim()
    if (!name || submitting.current) return
    if (name === target.name) { onCancel(); return }
    submitting.current = true; setSaving(true); setError('')
    try { await onSave(name); onCancel() }
    catch { setError('重命名失败，请重试。'); queueMicrotask(() => input.current?.focus()) }
    finally { submitting.current = false; setSaving(false) }
  }
  return <form className="tree-inline-rename" onSubmit={event => void submit(event)} onKeyDown={event => {
    if (isImeComposing(event.nativeEvent)) { if (event.key === 'Enter') event.preventDefault(); return }
    if (event.key === 'Escape' && !saving) { event.preventDefault(); event.stopPropagation(); onCancel() }
  }} onContextMenu={event => event.stopPropagation()}>
    <input ref={input} aria-label={target.kind === 'session' ? '任务名称' : '项目名称'} maxLength={200} value={value} disabled={saving}
      onChange={event => { setValue(event.target.value); setError('') }} />
    <button type="submit" aria-label="保存名称" title="保存名称" disabled={saving || !value.trim()}><Icon name="check" size={16} /></button>
    <button type="button" aria-label="取消重命名" title="取消重命名" disabled={saving} onClick={onCancel}><Icon name="x" size={16} /></button>
    {error && <span className="tree-rename-error" role="alert">{error}</span>}
  </form>
}

function SessionRow(props: {
  session: Session; selected: boolean; running: boolean; renaming: RenameTarget | null;
  projectName?: string; menuOpen: boolean;
  onSelect: (id: string) => void; onOpen: (target: MenuTarget) => void;
  onSaveName: (name: string) => Promise<void>; onCancelRename: () => void;
}): React.JSX.Element {
  const { session } = props
  const archived = Boolean(session.archivedAt)
  const select = useRef<HTMLButtonElement>(null)
  const openAt = (trigger: HTMLElement, x: number, y: number): void => props.onOpen({ kind: 'session', id: session.id, trigger, x, y })
  return <TaskInfoCard title={session.title || '未命名会话'} projectName={props.projectName} updatedAt={session.updatedAt}
    disabled={props.menuOpen || Boolean(props.renaming)}>{descriptionId => <div className={`session-item ${props.selected ? 'selected' : ''} ${archived ? 'archived' : ''}`} onContextMenu={event => {
    if (props.renaming) return
    event.preventDefault(); event.stopPropagation()
    openAt(select.current ?? event.currentTarget, event.clientX, event.clientY)
  }}>
    {props.renaming ? <InlineRename target={props.renaming} onSave={props.onSaveName} onCancel={props.onCancelRename} />
      : <button ref={select} className="session-select" aria-describedby={descriptionId} aria-current={props.selected ? 'true' : undefined}
        aria-haspopup="menu" onClick={() => props.onSelect(session.id)} onKeyDown={event => {
          if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
          event.preventDefault(); const rect = event.currentTarget.getBoundingClientRect(); openAt(event.currentTarget, rect.left, rect.bottom)
        }}>
        {session.pinnedAt ? <Icon name="pin" size={13} /> : <Icon name="message" size={13} />}
        <span className="truncate">{session.title || '未命名会话'}{archived ? '（已归档）' : ''}</span>
      </button>}
    {props.running && <span className="session-running" role="img" aria-label="运行中" title="运行中" />}
    {!props.renaming && <div className="session-actions">
      <button type="button" className="row-action" aria-label={`任务操作 ${session.title || '未命名会话'}`} title="任务操作" aria-haspopup="menu"
        onClick={event => { const rect = event.currentTarget.getBoundingClientRect(); openAt(event.currentTarget, rect.right, rect.bottom) }}><Icon name="more" size={18} /></button>
    </div>}
  </div>}</TaskInfoCard>
}

/** Project tree: one row per project, sessions nested underneath. */
export function ProjectTree(props: ProjectTreeProps): React.JSX.Element {
  const [collapsedKeys, setCollapsedKeys] = useState<string[]>([])
  const [tasksCollapsed, setTasksCollapsed] = useState(false)
  const [menu, setMenu] = useState<MenuTarget | null>(null)
  const [rename, setRename] = useState<RenameTarget | null>(null)
  const active = props.sessions.filter(session => !session.archivedAt)
  const archived = props.sessions.filter(session => session.archivedAt)
  const pinned = active.filter(session => session.pinnedAt).sort((a, b) => (b.pinnedAt ?? '').localeCompare(a.pinnedAt ?? ''))
  const unpinned = active.filter(session => !session.pinnedAt)
  const knownProjects = props.projects.filter(project => active.some(session => session.projectId === project.id))
    .map(project => ({ project, sessions: unpinned.filter(session => session.projectId === project.id) }))
  const ungrouped = unpinned.filter(session => !session.projectId || !props.projects.some(project => project.id === session.projectId))
  const groups: TreeGroup[] = [
    ...knownProjects.map(group => ({ key: `project:${group.project.id}`, label: group.project.displayName, projectId: group.project.id, kind: 'project' as GroupKind, sessions: group.sessions })),
    ...(pinned.length ? [{ key: 'pinned', label: '置顶', kind: 'pinned' as GroupKind, sessions: pinned }] : []),
    ...(archived.length ? [{ key: 'archived', label: '已归档', kind: 'archived' as GroupKind, sessions: archived }] : []),
  ]
  const toggle = (key: string): void => setCollapsedKeys(keys => keys.includes(key) ? keys.filter(item => item !== key) : [...keys, key])
  const session = menu?.kind === 'session' ? props.sessions.find(item => item.id === menu.id) : undefined
  const project = menu?.kind === 'project' ? props.projects.find(item => item.id === menu.id) : undefined
  const menuItems: NavigationMenuItem[] = session ? [
    { label: '重命名', icon: 'edit', disabled: !props.onRenameSession, onSelect: () => setRename({ kind: 'session', id: session.id, name: session.title }) },
    { label: session.pinnedAt ? '取消置顶' : '置顶任务', icon: 'pin', onSelect: () => props.onPin(session) },
    { label: '删除任务', icon: 'trash', danger: true, separatorBefore: true, disabled: !props.canDelete || isPending(props.pending, actionKey.sessionDelete(session.id)), onSelect: () => props.onDelete(session) },
  ] : project ? [
    { label: '创建新任务', icon: 'plus', disabled: !props.onNewProject || !props.canCreate || isPending(props.pending, actionKey.sessionCreate), onSelect: () => props.onNewProject?.(project.id) },
    { label: '文件管理', icon: 'panel-right', disabled: !props.onOpenProjectFiles, onSelect: () => props.onOpenProjectFiles?.(project.id) },
    { label: '在资源管理器打开', icon: 'folder-open', disabled: !props.onOpenProject, onSelect: () => props.onOpenProject?.(project.id) },
    { label: '编辑项目', icon: 'edit', disabled: !props.onRenameProject || props.canRenameProject === false, onSelect: () => setRename({ kind: 'project', id: project.id, name: project.displayName }) },
    { label: '删除', icon: 'trash', danger: true, separatorBefore: true, disabled: !props.onDeleteProject, onSelect: () => props.onDeleteProject?.(project.id) },
  ] : []
  const renderSession = (item: Session): React.JSX.Element => <SessionRow key={item.id} session={item} selected={props.selectedId === item.id}
    projectName={props.projects.find(project => project.id === item.projectId)?.displayName} menuOpen={Boolean(menu)}
    running={Boolean(props.runningSessions[item.id])} renaming={rename?.kind === 'session' && rename.id === item.id ? rename : null}
    onSelect={props.onSelect} onOpen={setMenu} onCancelRename={() => setRename(null)}
    onSaveName={name => props.onRenameSession ? props.onRenameSession(item, name) : Promise.reject(new Error('重命名不可用'))} />
  const renderGroup = (group: TreeGroup): React.JSX.Element => {
    const collapsed = collapsedKeys.includes(group.key)
    const folder = group.kind === 'project' || group.kind === 'pinned'
    const renaming = rename?.kind === 'project' && rename.id === group.projectId ? rename : null
    const openProjectMenu = (trigger: HTMLElement, x: number, y: number): void => {
      if (group.projectId) setMenu({ kind: 'project', id: group.projectId, trigger, x, y })
    }
    const renderHead = (descriptionId?: string): React.JSX.Element => <div className={`tree-group-head-wrap${group.projectId ? ' tree-project-head-wrap' : ''}`} onContextMenu={event => {
        if (!group.projectId || renaming) return
        event.preventDefault(); event.stopPropagation()
        const trigger = event.currentTarget.querySelector<HTMLElement>('.tree-group-head') ?? event.currentTarget
        openProjectMenu(trigger, event.clientX, event.clientY)
      }}>
        {renaming ? <InlineRename target={renaming} onCancel={() => setRename(null)}
          onSave={name => props.onRenameProject ? props.onRenameProject(renaming.id, name) : Promise.reject(new Error('重命名不可用'))} />
          : <button type="button" className="tree-group-head" aria-expanded={!collapsed} aria-haspopup={group.projectId ? 'menu' : undefined} aria-describedby={descriptionId}
            onClick={() => toggle(group.key)} onKeyDown={event => {
              if (!group.projectId || (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))) return
              event.preventDefault(); const rect = event.currentTarget.getBoundingClientRect(); openProjectMenu(event.currentTarget, rect.left, rect.bottom)
            }}>
            <span className="tree-chevron"><Icon name="chevron-right" size={12} /></span>
            <span className={`tree-icon${folder ? ' tree-folder' : ''}`}>
              {folder ? <><Icon name="folder" size={16} /><Icon name="folder-open" size={16} /></> : <Icon name="archive" size={16} />}
            </span>
            <span className="truncate tree-label">{group.label}</span><span className="tree-count">{group.sessions.length}</span>
          </button>}
        {group.projectId && !renaming && <button type="button" className="tree-project-menu" aria-label={`项目操作 ${group.label}`} title="项目操作" aria-haspopup="menu"
          onClick={event => { const rect = event.currentTarget.getBoundingClientRect(); openProjectMenu(event.currentTarget, rect.right, rect.bottom) }}><Icon name="more" size={16} /></button>}
        {group.projectId && props.onNewProject && !renaming && <button type="button" className="tree-new-session" aria-label={`在${group.label}下新建会话`}
          title="在此文件夹下新建会话" disabled={!props.canCreate || isPending(props.pending, actionKey.sessionCreate)}
          onClick={() => { setCollapsedKeys(keys => keys.filter(key => key !== group.key)); props.onNewProject?.(group.projectId!) }}><Icon name="plus" size={10} /></button>}
      </div>
    const groupProject = props.projects.find(item => item.id === group.projectId)
    return <div className="tree-group" key={group.key}>
      {groupProject ? <ProjectInfoCard name={groupProject.displayName} path={groupProject.canonicalRoot} disabled={Boolean(menu || renaming)}>{renderHead}</ProjectInfoCard> : renderHead()}
      <TreeCollapse expanded={!collapsed}><div className="tree-children">{group.sessions.map(renderSession)}</div></TreeCollapse>
    </div>
  }
  return <>
    {groups.filter(group => group.kind === 'pinned').map(renderGroup)}
    {props.projectsHeader}
    <TreeCollapse expanded={!props.projectsCollapsed}>{groups.filter(group => group.kind === 'project').map(renderGroup)}</TreeCollapse>
    <div className="tree-section-head">
      <button type="button" className="tree-section-toggle" aria-expanded={!tasksCollapsed} onClick={() => setTasksCollapsed(value => !value)}>
        <span>任务</span><Icon name="chevron-right" size={12} />
      </button>
      {props.onNewUngrouped && <button type="button" className="rail-button" aria-label="新建任务" title="新建任务"
        disabled={!props.canCreate || isPending(props.pending, actionKey.sessionCreate)}
        onClick={() => { setTasksCollapsed(false); props.onNewUngrouped?.() }}><Icon name="plus" size={16} /></button>}
    </div>
    <TreeCollapse expanded={!tasksCollapsed}>
      <div className="tree-children">{ungrouped.map(renderSession)}</div>
      {groups.filter(group => group.kind === 'archived').map(renderGroup)}
    </TreeCollapse>
    {menu && menuItems.length > 0 && <NavigationContextMenu target={menu} items={menuItems} ariaLabel={session ? '任务右键菜单' : '项目右键菜单'} onClose={() => setMenu(null)} />}
  </>
}
