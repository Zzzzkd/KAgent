import React, { useRef, useState } from 'react'
import type { Session } from '../../../../shared/api'
import { Icon } from '../../components/icons'
import { actionKey, isPending, pendingLabel, type Pending } from '../../action-state'
import { phaseHint, type Phase } from '../../load-phase'
import { ProjectTree, type ProjectSummary } from './ProjectTree'
import { SearchDialog } from './SearchDialog'
import settingsIcon from '../../assets/settings.svg'

export type { ProjectSummary } from './ProjectTree'

export interface AppSidebarProps {
  sessions: Session[]
  searchResults: Session[] | null
  searchFailed: boolean
  projects: ProjectSummary[]
  query: string
  selectedId: string | undefined
  sessionsPhase: Phase
  pending: Pending
  connected: boolean
  canCreate: boolean
  canDelete: boolean
  /** Sessions currently streaming a reply, keyed by session id. */
  runningSessions: Record<string, boolean>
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
  onNewProject?: (projectId: string) => void
  onRenameSession?: (session: Session, title: string) => Promise<void>
  onOpenProjectFiles?: (projectId: string) => void
  onOpenProject?: (projectId: string) => void
  onRenameProject?: (projectId: string, displayName: string) => Promise<void>
  onDeleteProject?: (projectId: string) => void
  canRenameProject?: boolean
}

/**
 * Left column of the app: brand + rail icons, primary actions, the project
 * tree. Folding removes the column completely —
 * no icon rail is left behind — so the empty aside carries no controls, no
 * hit area and no tab stops. The brand and reopen button live in the shared
 * title bar while the column is folded.
 */
export function AppSidebar(props: AppSidebarProps): React.JSX.Element {
  const [searchOpen, setSearchOpen] = useState(false)
  const [projectsCollapsed, setProjectsCollapsed] = useState(false)
  const searchButtonRef = useRef<HTMLButtonElement>(null)
  const creating = isPending(props.pending, actionKey.sessionCreate)
  const closeSearch = (): void => {
    document.querySelector<HTMLElement>('.app-shell')?.removeAttribute('inert')
    props.onQueryChange('')
    setSearchOpen(false)
    const target = searchButtonRef.current ?? document.querySelector<HTMLButtonElement>('.sidebar-reopen')
    target?.focus()
  }
  return <>
  {props.collapsed ? <aside className="sidebar collapsed" aria-hidden="true" /> : <aside className="sidebar">
    <div className="rail">
      <span className="brand-mark" role="img" aria-label="KAgent" />
      <button type="button" className="rail-button" aria-label="折叠侧栏" aria-pressed={props.collapsed}
        aria-keyshortcuts="Control+B Meta+B" title="折叠侧栏 (Ctrl+B)"
        onClick={props.onToggleCollapsed}><Icon name="panel" size={16} /></button>
    </div>
    <nav className="side-nav" aria-label="主导航">
      <button type="button" className="nav-item new-session" onClick={props.onNew} disabled={!props.canCreate || creating}
        aria-busy={creating} title="新建会话">
        <span className="nav-icon"><Icon name="plus" size={16} /></span>
        <span className="nav-label">{pendingLabel(props.pending, actionKey.sessionCreate, '新建会话', '创建中…')}</span>
      </button>
    </nav>
    <nav className="session-list" aria-label="会话列表" tabIndex={-1}>
      <ProjectTree sessions={props.sessions} projects={props.projects} selectedId={props.selectedId}
            pending={props.pending} canDelete={props.canDelete} runningSessions={props.runningSessions}
            onSelect={props.onSelect} onDelete={props.onDelete} onPin={props.onPin} onArchive={props.onArchive}
            onNewProject={props.onNewProject} onNewUngrouped={props.onNew} canCreate={props.canCreate}
            onRenameSession={props.onRenameSession} onOpenProjectFiles={props.onOpenProjectFiles}
            onOpenProject={props.onOpenProject} onRenameProject={props.onRenameProject}
            onDeleteProject={props.onDeleteProject} canRenameProject={props.canRenameProject}
            projectsCollapsed={projectsCollapsed}
            projectsHeader={<div className="tree-section-head">
              <button type="button" className="tree-section-toggle" aria-expanded={!projectsCollapsed}
                onClick={() => setProjectsCollapsed(value => !value)}>
                <span>项目</span><Icon name="chevron-right" size={12} />
              </button>
              <button ref={searchButtonRef} type="button" className="rail-button tree-section-search" aria-label="搜索会话" title="搜索会话"
                aria-haspopup="dialog" aria-expanded={searchOpen} onClick={() => setSearchOpen(true)}><Icon name="search" size={16} /></button>
            </div>} />
      {!props.sessions.length && <p className="empty-list">{phaseHint(props.sessionsPhase, true, { loading: '正在加载会话…', empty: '暂无会话', error: '会话加载失败' })}</p>}
      {props.sessionsPhase === 'error' && <button type="button" className="empty-retry" onClick={props.onRetrySessions}>重试加载会话</button>}
    </nav>
    <div className="sidebar-bottom">
      <div className="user-chip">
        <span className="user-avatar" aria-hidden="true">K</span>
        <span className="nav-label user-name">本机用户</span>
        <span className={`status-dot ${props.connected ? 'connected' : ''}`} role="img"
          aria-label={props.connected ? '本地服务已连接' : '本地服务未连接'} />
      </div>
      <button type="button" className="settings-link" onClick={props.onOpenSettings} aria-label="设置" title="设置">
        <img src={settingsIcon} width={16} height={16} alt="" aria-hidden="true" />
      </button>
    </div>
  </aside>}
    {searchOpen && <SearchDialog query={props.query} sessions={props.sessions} results={props.searchResults}
      failed={props.searchFailed} projects={props.projects} canCreate={props.canCreate && !creating}
      onQueryChange={props.onQueryChange} onClose={closeSearch} onSelect={props.onSelect}
      onNew={props.onNew} onOpenSettings={props.onOpenSettings} />}
  </>
}
