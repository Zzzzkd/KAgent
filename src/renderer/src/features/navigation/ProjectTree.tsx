import React, { useState } from 'react'
import type { Session } from '../../../../shared/api'
import { Icon } from '../../components/icons'
import { actionKey, isPending, type Pending } from '../../action-state'

export interface ProjectSummary { id: string; displayName: string }

type GroupKind = 'project' | 'plain' | 'archived'

interface TreeGroup {
  key: string
  label: string
  kind: GroupKind
  sessions: Session[]
}

export interface ProjectTreeProps {
  sessions: Session[]
  projects: ProjectSummary[]
  selectedId: string | undefined
  pending: Pending
  canDelete: boolean
  onSelect: (sessionId: string) => void
  onDelete: (session: Session) => void
  onPin: (session: Session) => void
  onArchive: (session: Session) => void
}

/** One session row: select, pin toggle, archive toggle, delete. */
function SessionRow(props: {
  session: Session; selected: boolean; canDelete: boolean; pending: Pending;
  onSelect: (id: string) => void; onDelete: (session: Session) => void;
  onPin: (session: Session) => void; onArchive: (session: Session) => void;
}): React.JSX.Element {
  const { session } = props
  const archived = Boolean(session.archivedAt)
  return <div className={`session-item ${props.selected ? 'selected' : ''} ${archived ? 'archived' : ''}`}>
    <button className="session-select" onClick={() => props.onSelect(session.id)} title={session.title || '未命名会话'}>
      {session.pinnedAt ? <Icon name="pin" size={13} /> : <Icon name="message" size={13} />}
      <span className="truncate">{session.title || '未命名会话'}{archived ? '（已归档）' : ''}</span>
    </button>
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
  const active = props.sessions.filter(session => !session.archivedAt)
  const archived = props.sessions.filter(session => session.archivedAt)
  const knownProjects = props.projects
    .map(project => ({ project, sessions: active.filter(session => session.projectId === project.id) }))
    .filter(group => group.sessions.length > 0)
  const ungrouped = active.filter(session => !session.projectId || !props.projects.some(project => project.id === session.projectId))
  const groups: TreeGroup[] = [
    ...knownProjects.map(group => ({ key: `project:${group.project.id}`, label: group.project.displayName, kind: 'project' as GroupKind, sessions: group.sessions })),
    ...(ungrouped.length ? [{ key: 'ungrouped', label: '未分组', kind: 'plain' as GroupKind, sessions: ungrouped }] : []),
    ...(archived.length ? [{ key: 'archived', label: '已归档', kind: 'archived' as GroupKind, sessions: archived }] : []),
  ]
  const toggle = (key: string): void => setCollapsedKeys(keys => keys.includes(key) ? keys.filter(item => item !== key) : [...keys, key])
  return <>
    {groups.map(group => {
      const collapsed = collapsedKeys.includes(group.key)
      return <div className="tree-group" key={group.key}>
        <button type="button" className="tree-group-head" aria-expanded={!collapsed} onClick={() => toggle(group.key)}>
          <span className="tree-chevron"><Icon name={collapsed ? 'chevron-right' : 'chevron'} size={12} /></span>
          <span className="tree-icon"><Icon name={group.kind === 'project' ? 'folder' : group.kind === 'archived' ? 'archive' : 'message'} size={14} /></span>
          <span className="truncate tree-label">{group.label}</span>
          <span className="tree-count">{group.sessions.length}</span>
        </button>
        {!collapsed && <div className="tree-children">
          {group.sessions.map(session => <SessionRow key={session.id} session={session} selected={props.selectedId === session.id}
            canDelete={props.canDelete} pending={props.pending} onSelect={props.onSelect}
            onDelete={props.onDelete} onPin={props.onPin} onArchive={props.onArchive} />)}
        </div>}
      </div>
    })}
  </>
}
