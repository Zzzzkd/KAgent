import React from 'react'
import type { Session } from '../../../../shared/api'
import { actionKey, isPending, pendingLabel, type Pending } from '../../action-state'
import { phaseHint, type Phase } from '../../load-phase'

export interface ProjectSummary { id: string; displayName: string }

export interface SessionSidebarProps {
  sessions: Session[]
  projects: ProjectSummary[]
  query: string
  selectedId: string | undefined
  sessionsPhase: Phase
  pending: Pending
  canCreate: boolean
  canDelete: boolean
  onSelect: (sessionId: string) => void
  onNew: () => void
  onDelete: (session: Session) => void
  onRetrySessions: () => void
  onOpenSettings: () => void
  onQueryChange: (query: string) => void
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
  return <div className={`session-item ${props.selected ? 'selected' : ''}`}>
    <button className="session-select" onClick={() => props.onSelect(session.id)} title={session.title || '未命名会话'}>
      {session.pinnedAt && <span className="session-icon" title="已置顶">▲</span>}
      {!session.pinnedAt && <span className="session-icon">▤</span>}
      <span className="truncate">{session.title || '未命名会话'}{archived ? '（已归档）' : ''}</span>
    </button>
    <button className="delete-session" aria-label={(session.pinnedAt ? '取消置顶 ' : '置顶 ') + (session.title || '未命名会话')}
      onClick={() => props.onPin(session)}>{session.pinnedAt ? '▲' : '△'}</button>
    <button className="delete-session" aria-label={(archived ? '取消归档 ' : '归档 ') + (session.title || '未命名会话')}
      onClick={() => props.onArchive(session)}>{archived ? '↩' : '⌸'}</button>
    <button className="delete-session" aria-label={`删除 ${session.title}`} disabled={!props.canDelete || isPending(props.pending, actionKey.sessionDelete(session.id))}
      onClick={() => props.onDelete(session)}>×</button>
  </div>
}

/** Two-level navigation: project groups with their tasks, search, archived state. */
export function SessionSidebar(props: SessionSidebarProps): React.JSX.Element {
  const active = props.sessions.filter(session => !session.archivedAt)
  const archived = props.sessions.filter(session => session.archivedAt)
  const knownProjects = props.projects
    .map(project => ({ project, sessions: active.filter(session => session.projectId === project.id) }))
    .filter(group => group.sessions.length > 0)
  const ungrouped = active.filter(session => !session.projectId || !props.projects.some(project => project.id === session.projectId))
  const groups: Array<{ label: string; sessions: Session[] }> = [
    ...knownProjects.map(group => ({ label: group.project.displayName, sessions: group.sessions })),
    ...(ungrouped.length ? [{ label: '未分组', sessions: ungrouped }] : []),
    ...(archived.length ? [{ label: '已归档', sessions: archived }] : []),
  ]
  const searching = props.query.trim().length > 0
  return <aside className="sidebar">
    <div className="brand"><span className="brand-mark">K</span><div><strong>KAgent</strong><small>你的本地工作伙伴</small></div></div>
    <button className="new-session" onClick={props.onNew} disabled={!props.canCreate || isPending(props.pending, actionKey.sessionCreate)} aria-busy={isPending(props.pending, actionKey.sessionCreate)}>
      <span>＋</span> {pendingLabel(props.pending, actionKey.sessionCreate, '新建会话', '创建中…')}
    </button>
    <input className="session-search" type="search" value={props.query} aria-label="搜索任务"
      placeholder="搜索任务标题与内容…" onChange={event => props.onQueryChange(event.target.value)} />
    {searching
      ? <div className="sidebar-heading">搜索结果 <span>{props.sessions.length}</span></div>
      : <div className="sidebar-heading">会话 <span>{props.sessions.length}</span></div>}
    <nav className="session-list" aria-label="会话列表" tabIndex={-1}>
      {props.sessions.length
        ? groups.map(group => <div key={group.label}>
          <div className="sidebar-heading">{group.label} <span>{group.sessions.length}</span></div>
          {group.sessions.map(session => <SessionRow key={session.id} session={session} selected={props.selectedId === session.id}
            canDelete={props.canDelete} pending={props.pending} onSelect={props.onSelect}
            onDelete={props.onDelete} onPin={props.onPin} onArchive={props.onArchive} />)}
        </div>)
        : <p className="empty-list">{searching ? '没有匹配的任务。' : phaseHint(props.sessionsPhase, true, { loading: '正在加载会话…', empty: '暂无会话', error: '会话加载失败' })}</p>}
      {props.sessionsPhase === 'error' && !searching && <button type="button" className="empty-retry" onClick={props.onRetrySessions}>重试加载会话</button>}
    </nav>
    <div className="sidebar-bottom"><button className="settings-link" onClick={props.onOpenSettings}><span>⚙</span> 模型设置 <span className="arrow">›</span></button></div>
  </aside>
}
