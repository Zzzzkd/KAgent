import React from 'react'
import type { Session } from '../../../../shared/api'
import { actionKey, isPending, pendingLabel, type Pending } from '../../action-state'
import { phaseHint, type Phase } from '../../load-phase'

export interface SessionSidebarProps {
  sessions: Session[]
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
}

/** Left navigation: brand, new-session action, the session list, settings entry. */
export function SessionSidebar(props: SessionSidebarProps): React.JSX.Element {
  return <aside className="sidebar">
    <div className="brand"><span className="brand-mark">K</span><div><strong>KAgent</strong><small>你的本地工作伙伴</small></div></div>
    <button className="new-session" onClick={props.onNew} disabled={!props.canCreate || isPending(props.pending, actionKey.sessionCreate)} aria-busy={isPending(props.pending, actionKey.sessionCreate)}>
      <span>＋</span> {pendingLabel(props.pending, actionKey.sessionCreate, '新建会话', '创建中…')}
    </button>
    <div className="sidebar-heading">会话 <span>{props.sessions.length}</span></div>
    <nav className="session-list" aria-label="会话列表">
      {props.sessions.length ? props.sessions.map((item) => <div className={`session-item ${props.selectedId === item.id ? 'selected' : ''}`} key={item.id}>
        <button className="session-select" onClick={() => props.onSelect(item.id)} title={item.title || '未命名会话'}><span className="session-icon">▤</span><span className="truncate">{item.title || '未命名会话'}</span></button>
        <button className="delete-session" aria-label={`删除 ${item.title}`} disabled={!props.canDelete || isPending(props.pending, actionKey.sessionDelete(item.id))} onClick={() => props.onDelete(item)}>×</button>
      </div>) : <p className="empty-list">{phaseHint(props.sessionsPhase, true, { loading: '正在加载会话…', empty: '暂无会话', error: '会话加载失败' })}</p>}
      {props.sessionsPhase === 'error' && <button type="button" className="empty-retry" onClick={props.onRetrySessions}>重试加载会话</button>}
    </nav>
    <div className="sidebar-bottom"><button className="settings-link" onClick={props.onOpenSettings}><span>⚙</span> 模型设置 <span className="arrow">›</span></button></div>
  </aside>
}
