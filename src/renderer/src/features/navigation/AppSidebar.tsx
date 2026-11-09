import React, { useRef } from 'react'
import type { Session } from '../../../../shared/api'
import { Icon } from '../../components/icons'
import { actionKey, isPending, pendingLabel, type Pending } from '../../action-state'
import { phaseHint, type Phase } from '../../load-phase'
import { ProjectTree, type ProjectSummary } from './ProjectTree'

export type { ProjectSummary } from './ProjectTree'

export interface AppSidebarProps {
  sessions: Session[]
  projects: ProjectSummary[]
  query: string
  selectedId: string | undefined
  sessionsPhase: Phase
  pending: Pending
  connected: boolean
  canCreate: boolean
  canDelete: boolean
  collapsed: boolean
  onToggleCollapsed: () => void
  onSelect: (sessionId: string) => void
  onNew: () => void
  onDelete: (session: Session) => void
  onRetrySessions: () => void
  onOpenSettings: () => void
  onQueryChange: (query: string) => void
  onPin: (session: Session) => void
  onArchive: (session: Session) => void
}

/**
 * Left rail of the app: brand + rail icons, primary actions, the project tree
 * and the local-only status. Collapsed mode keeps only the icon rail, so every
 * hidden control leaves the tab sequence with it.
 */
export function AppSidebar(props: AppSidebarProps): React.JSX.Element {
  const searchRef = useRef<HTMLInputElement>(null)
  const searching = props.query.trim().length > 0
  const creating = isPending(props.pending, actionKey.sessionCreate)
  return <aside className={`sidebar ${props.collapsed ? 'collapsed' : ''}`}>
    <div className="rail">
      <span className="brand-mark" aria-hidden="true">K</span>
      <button type="button" className="rail-button" aria-label="搜索会话" title="搜索会话"
        onClick={() => { searchRef.current?.focus(); searchRef.current?.select() }}><Icon name="search" size={16} /></button>
      <button type="button" className="rail-button" aria-label={props.collapsed ? '展开侧栏' : '折叠侧栏'}
        aria-pressed={props.collapsed} title={props.collapsed ? '展开侧栏' : '折叠侧栏'}
        onClick={props.onToggleCollapsed}><Icon name="panel" size={16} /></button>
    </div>
    <nav className="side-nav" aria-label="主导航">
      <button type="button" className="nav-item new-session" onClick={props.onNew} disabled={!props.canCreate || creating}
        aria-busy={creating} title="新建会话">
        <span className="nav-icon"><Icon name="plus" size={16} /></span>
        <span className="nav-label">{pendingLabel(props.pending, actionKey.sessionCreate, '新建会话', '创建中…')}</span>
      </button>
    </nav>
    <p className="scope-pill" title="会话、文件与审批记录都保存在本机；第一版不含云端同步。">
      <Icon name="lock" size={13} />
      <span className="nav-label">本地运行</span>
    </p>
    <div className="side-search" hidden={props.collapsed}>
      <Icon name="search" size={14} />
      <input ref={searchRef} className="session-search" type="search" value={props.query} aria-label="搜索任务"
        placeholder="搜索任务标题与内容…" onChange={event => props.onQueryChange(event.target.value)} />
    </div>
    <div className="tree-head">{searching ? '搜索结果' : '项目'}</div>
    <nav className="session-list" aria-label="会话列表" tabIndex={-1} hidden={props.collapsed}>
      {props.sessions.length
        ? searching
          ? <div className="tree-children">
            {props.sessions.map(session => <div className={`session-item ${props.selectedId === session.id ? 'selected' : ''}`} key={session.id}>
              <button className="session-select" onClick={() => props.onSelect(session.id)} title={session.title || '未命名会话'}>
                <Icon name="message" size={13} />
                <span className="truncate">{session.title || '未命名会话'}</span>
              </button>
            </div>)}
          </div>
          : <ProjectTree sessions={props.sessions} projects={props.projects} selectedId={props.selectedId}
            pending={props.pending} canDelete={props.canDelete} onSelect={props.onSelect}
            onDelete={props.onDelete} onPin={props.onPin} onArchive={props.onArchive} />
        : <p className="empty-list">{searching ? '没有匹配的任务。' : phaseHint(props.sessionsPhase, true, { loading: '正在加载会话…', empty: '暂无会话', error: '会话加载失败' })}</p>}
      {props.sessionsPhase === 'error' && !searching && <button type="button" className="empty-retry" onClick={props.onRetrySessions}>重试加载会话</button>}
    </nav>
    <div className="sidebar-bottom">
      <div className="user-chip">
        <span className="user-avatar" aria-hidden="true">K</span>
        <span className="nav-label user-name">本机用户</span>
        <span className={`status-dot ${props.connected ? 'connected' : ''}`} role="img"
          aria-label={props.connected ? '本地服务已连接' : '本地服务未连接'} />
      </div>
      <button type="button" className="settings-link" onClick={props.onOpenSettings} aria-label="设置" title="设置">
        <span className="nav-icon"><Icon name="settings" size={16} /></span>
        <span className="nav-label">设置</span>
      </button>
    </div>
  </aside>
}
