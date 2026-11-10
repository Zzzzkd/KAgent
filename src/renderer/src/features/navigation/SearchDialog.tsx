import React, { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import type { Session } from '../../../../shared/api'
import { Icon, type IconName } from '../../components/icons'
import { FOCUSABLE_SELECTOR, tabTarget } from '../../dialog-focus'
import type { ProjectSummary } from './ProjectTree'
import settingsIcon from '../../assets/settings.svg'

interface SearchDialogProps {
  query: string
  sessions: Session[]
  results: Session[] | null
  failed: boolean
  projects: ProjectSummary[]
  canCreate: boolean
  onQueryChange: (query: string) => void
  onClose: () => void
  onSelect: (id: string) => void
  onNew: () => void
  onOpenSettings: () => void
}

export function SearchDialog(props: SearchDialogProps): React.JSX.Element {
  const dialogRef = useRef<HTMLDivElement>(null)
  const searching = Boolean(props.query.trim())
  const needle = props.query.trim().toLocaleLowerCase()
  const actions: { label: string; icon: IconName; run: () => void; disabled?: boolean }[] = [
    { label: '新建会话', icon: 'plus', run: props.onNew, disabled: !props.canCreate },
    { label: '设置', icon: 'settings', run: props.onOpenSettings },
  ]
  const matchingActions = actions.filter(action => !needle || action.label.toLocaleLowerCase().includes(needle))
  const results = searching ? props.results : props.sessions.filter(session => !session.archivedAt).slice(0, 5)

  useEffect(() => {
    const shell = document.querySelector<HTMLElement>('.app-shell')
    shell?.setAttribute('inert', '')
    return () => shell?.removeAttribute('inert')
  }, [])

  const run = (action: () => void): void => { props.onClose(); action() }
  return createPortal(<div className="search-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) props.onClose() }}>
    <div ref={dialogRef} className="search-dialog" role="dialog" aria-modal="true" aria-label="搜索会话和操作"
      onKeyDown={event => {
        event.stopPropagation()
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); props.onClose(); return }
        const nodes = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR) ?? [])
        if (event.key === 'Tab') {
          const next = tabTarget(nodes.indexOf(document.activeElement as HTMLElement), nodes.length, event.shiftKey)
          if (next !== null) { event.preventDefault(); nodes[next].focus() }
        } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement && !event.nativeEvent.isComposing) {
          const first = dialogRef.current?.querySelector<HTMLButtonElement>('.search-result-row:not(:disabled)')
          if (first) { event.preventDefault(); first.click() }
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          const rows = Array.from(dialogRef.current?.querySelectorAll<HTMLButtonElement>('.search-result-row:not(:disabled)') ?? [])
          if (!rows.length) return
          const index = rows.indexOf(document.activeElement as HTMLButtonElement)
          const next = index < 0 ? (event.key === 'ArrowDown' ? 0 : rows.length - 1) : (index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length
          event.preventDefault(); rows[next].focus()
        }
      }}>
      <div className="search-dialog-header">
        <Icon name="search" size={17} />
        <input autoFocus type="search" aria-label="搜索任务" placeholder="搜索任务标题、内容或操作…"
          value={props.query} onChange={event => props.onQueryChange(event.target.value)} />
        <button type="button" className="search-dialog-close" aria-label="关闭搜索" onClick={props.onClose}><Icon name="x" size={16} /></button>
      </div>
      <div className="search-dialog-body">
        {matchingActions.length > 0 && <section aria-label="快捷操作">
          <div className="search-dialog-label">快捷操作</div>
          {matchingActions.map(action => <button type="button" className="search-result-row" key={action.label} disabled={action.disabled}
            onClick={() => run(action.run)}>{action.icon === 'settings'
              ? <img src={settingsIcon} width={15} height={15} alt="" aria-hidden="true" />
              : <Icon name={action.icon} size={15} />}<span>{action.label}</span></button>)}
        </section>}
        <section aria-label={searching ? '搜索结果' : '最近任务'}>
          <div className="search-dialog-label">{searching ? '搜索结果' : '最近任务'}</div>
          {searching && props.failed ? <p className="search-dialog-empty" role="status">搜索失败，请修改关键词后重试。</p>
            : results === null ? <p className="search-dialog-empty" role="status">正在搜索…</p>
            : results.length === 0 ? <p className="search-dialog-empty">{searching ? '没有匹配的任务。' : '暂无任务。'}</p>
            : results.map(session => <button type="button" className="search-result-row" key={session.id}
              onClick={() => run(() => props.onSelect(session.id))}>
              <Icon name="message" size={15} /><span className="search-result-title">{session.title || '未命名会话'}</span>
              <span className="search-result-meta">{session.archivedAt ? '已归档' : props.projects.find(project => project.id === session.projectId)?.displayName ?? ''}</span>
            </button>)}
        </section>
      </div>
    </div>
  </div>, document.body)
}
