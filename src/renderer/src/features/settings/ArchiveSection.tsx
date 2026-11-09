import React from 'react'
import type { Session } from '../../../../shared/api'
import { phaseHint, type Phase } from '../../load-phase'
import { Icon } from '../../components/icons'

export interface ArchiveSectionProps {
  sessions: Session[]
  phase: Phase
  error: string
  busy: boolean
  onReload: () => void
  onRestore: (session: Session) => void
  onDelete: (session: Session) => void
}

/** Archived tasks: still on this machine, one click away from the sidebar. */
export function ArchiveSection(props: ArchiveSectionProps): React.JSX.Element {
  return <section className="settings-section" aria-labelledby="settings-archive-title">
    <header className="settings-head">
      <div className="settings-head-text">
        <h1 id="settings-archive-title">归档管理</h1>
        <p>已归档的任务仍保存在本机，可以恢复回会话列表。</p>
      </div>
      <div className="settings-head-actions">
        <button type="button" className="icon-button" aria-label="重新加载归档列表" title="重新加载归档列表"
          onClick={props.onReload} disabled={props.busy}>
          <Icon name="refresh" size={16} />
        </button>
      </div>
    </header>
    <div className="settings-card">
      {props.sessions.length
        ? <ul className="archive-list">
          {props.sessions.map(session => <li className="archive-item" key={session.id}>
            <span className="archive-item-main">
              <strong>{session.title || '未命名会话'}</strong>
              <small>{session.updatedAt ? `更新于 ${session.updatedAt}` : '本机归档'}</small>
            </span>
            <span className="archive-item-actions">
              <button type="button" className="secondary small" onClick={() => props.onRestore(session)} disabled={props.busy}>恢复</button>
              <button type="button" className="text-danger small" onClick={() => props.onDelete(session)} disabled={props.busy}>删除</button>
            </span>
          </li>)}
        </ul>
        : <p className="empty-list">{phaseHint(props.phase, true, { loading: '正在加载归档任务…', empty: '还没有归档的任务。', error: props.error || '归档列表加载失败' })}</p>}
      {props.phase === 'error' && <button type="button" className="empty-retry" onClick={props.onReload} disabled={props.busy}>重试加载</button>}
    </div>
  </section>
}
