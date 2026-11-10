import React, { useState } from 'react'
import type { Session } from '../../../../shared/api'
import { Icon } from '../../components/icons'
import { actionKey, isPending, type Pending } from '../../action-state'

export interface ProjectSummary { id: string; displayName: string; canonicalRoot?: string }

type GroupKind = 'pinned' | 'project' | 'archived'

interface TreeGroup {
  key: string
  label: string
  kind: GroupKind
  sessions: Session[]
  projectId?: string
}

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
  /** Sessions currently streaming a reply, keyed by session id. */
  runningSessions: Record<string, boolean>
  onSelect: (sessionId: string) => void
  onDelete: (session: Session) => void
  onPin: (session: Session) => void
  onArchive: (session: Session) => void
  onNewProject?: (projectId: string) => void
  onNewUngrouped?: () => void
  canCreate?: boolean
  projectsCollapsed?: boolean
  projectsHeader?: React.ReactNode
}

/** One session row: select, pin toggle, archive toggle, delete. */
function SessionRow(props: {
  session: Session; selected: boolean; canDelete: boolean; pending: Pending; running: boolean;
  onSelect: (id: string) => void; onDelete: (session: Session) => void;
  onPin: (session: Session) => void; onArchive: (session: Session) => void;
}): React.JSX.Element {
  const { session } = props
  const archived = Boolean(session.archivedAt)
  return <div className={`session-item ${props.selected ? 'selected' : ''} ${archived ? 'archived' : ''}`}>
    <button className="session-select" aria-current={props.selected ? 'true' : undefined}
      onClick={() => props.onSelect(session.id)} title={session.title || '未命名会话'}>
      {session.pinnedAt ? <Icon name="pin" size={13} /> : <Icon name="message" size={13} />}
      <span className="truncate">{session.title || '未命名会话'}{archived ? '（已归档）' : ''}</span>
    </button>
    {/* A thin grey ring at the right end of the row means the agent is still
        running here. It is a status, so it is exposed to assistive tech too. */}
    {props.running && <span className="session-running" role="img" aria-label="运行中" title="运行中" />}
    <div className="session-actions">
      <button className="row-action" aria-label={(session.pinnedAt ? '取消置顶 ' : '置顶 ') + (session.title || '未命名会话')}
        onClick={() => props.onPin(session)} title={session.pinnedAt ? '取消置顶' : '置顶'}><Icon name="pin" size={13} /></button>
      <button className="row-action" aria-label={(archived ? '取消归档 ' : '归档 ') + (session.title || '未命名会话')}
        onClick={() => props.onArchive(session)} title={archived ? '取消归档' : '归档'}><Icon name="archive" size={13} /></button>
      <button className="row-action danger" aria-label={`删除 ${session.title}`} disabled={!props.canDelete || isPending(props.pending, actionKey.sessionDelete(session.id))}
        onClick={() => props.onDelete(session)} title="删除"><Icon name="trash" size={13} /></button>
    </div>
  </div>
}

/** Project tree: one row per project, sessions nested underneath. */
export function ProjectTree(props: ProjectTreeProps): React.JSX.Element {
  const [collapsedKeys, setCollapsedKeys] = useState<string[]>([])
  const [tasksCollapsed, setTasksCollapsed] = useState(false)
  const active = props.sessions.filter(session => !session.archivedAt)
  const archived = props.sessions.filter(session => session.archivedAt)
  const pinned = active.filter(session => session.pinnedAt)
    .sort((a, b) => (b.pinnedAt ?? '').localeCompare(a.pinnedAt ?? ''))
  const unpinned = active.filter(session => !session.pinnedAt)
  const knownProjects = props.projects
    .filter(project => active.some(session => session.projectId === project.id))
    .map(project => ({ project, sessions: unpinned.filter(session => session.projectId === project.id) }))
  const ungrouped = unpinned.filter(session => !session.projectId || !props.projects.some(project => project.id === session.projectId))
  const groups: TreeGroup[] = [
    ...knownProjects.map(group => ({ key: `project:${group.project.id}`, label: group.project.displayName, projectId: group.project.id, kind: 'project' as GroupKind, sessions: group.sessions })),
    ...(pinned.length ? [{ key: 'pinned', label: '置顶', kind: 'pinned' as GroupKind, sessions: pinned }] : []),
    ...(archived.length ? [{ key: 'archived', label: '已归档', kind: 'archived' as GroupKind, sessions: archived }] : []),
  ]
  const toggle = (key: string): void => setCollapsedKeys(keys => keys.includes(key) ? keys.filter(item => item !== key) : [...keys, key])
  const renderGroup = (group: TreeGroup): React.JSX.Element => {
      const collapsed = collapsedKeys.includes(group.key)
      const folder = group.kind === 'project' || group.kind === 'pinned'
      return <div className="tree-group" key={group.key}>
        <div className="tree-group-head-wrap">
          <button type="button" className="tree-group-head" aria-expanded={!collapsed} onClick={() => toggle(group.key)}>
            <span className="tree-chevron"><Icon name="chevron-right" size={12} /></span>
            <span className={`tree-icon${folder ? ' tree-folder' : ''}`}>
              {folder ? <><Icon name="folder" size={16} /><Icon name="folder-open" size={16} /></>
                : <Icon name="archive" size={16} />}
            </span>
            <span className="truncate tree-label">{group.label}</span>
            <span className="tree-count">{group.sessions.length}</span>
          </button>
          {group.projectId && props.onNewProject && <button type="button" className="tree-new-session" aria-label={`在${group.label}下新建会话`}
            title="在此文件夹下新建会话" disabled={!props.canCreate || isPending(props.pending, actionKey.sessionCreate)}
            onClick={() => { setCollapsedKeys(keys => keys.filter(key => key !== group.key)); props.onNewProject?.(group.projectId!) }}><Icon name="plus" size={14} /></button>}
        </div>
        <TreeCollapse expanded={!collapsed}><div className="tree-children">
          {group.sessions.map(session => <SessionRow key={session.id} session={session} selected={props.selectedId === session.id}
            running={Boolean(props.runningSessions[session.id])}
            canDelete={props.canDelete} pending={props.pending} onSelect={props.onSelect}
            onDelete={props.onDelete} onPin={props.onPin} onArchive={props.onArchive} />)}
        </div></TreeCollapse>
      </div>
  }
  return <>
    {groups.filter(group => group.kind === 'pinned').map(renderGroup)}
    {props.projectsHeader}
    <TreeCollapse expanded={!props.projectsCollapsed}>
      {groups.filter(group => group.kind === 'project').map(renderGroup)}
    </TreeCollapse>
    <div className="tree-section-head">
      <button type="button" className="tree-section-toggle" aria-expanded={!tasksCollapsed}
        onClick={() => setTasksCollapsed(value => !value)}>
        <span>任务</span><Icon name="chevron-right" size={12} />
      </button>
      {props.onNewUngrouped && <button type="button" className="rail-button" aria-label="新建任务" title="新建任务"
        disabled={!props.canCreate || isPending(props.pending, actionKey.sessionCreate)}
        onClick={() => { setTasksCollapsed(false); props.onNewUngrouped?.() }}><Icon name="plus" size={16} /></button>}
    </div>
    <TreeCollapse expanded={!tasksCollapsed}>
      <div className="tree-children">
        {ungrouped.map(session => <SessionRow key={session.id} session={session} selected={props.selectedId === session.id}
          running={Boolean(props.runningSessions[session.id])}
          canDelete={props.canDelete} pending={props.pending} onSelect={props.onSelect}
          onDelete={props.onDelete} onPin={props.onPin} onArchive={props.onArchive} />)}
      </div>
      {groups.filter(group => group.kind === 'archived').map(renderGroup)}
    </TreeCollapse>
  </>
}
