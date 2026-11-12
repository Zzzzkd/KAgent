import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { SessionChangeSummary } from '../../../../shared/api'
import { Icon } from '../../components/icons'
import { ChangeStats, ChangedFileRow } from './ChangeCard'
import { summarizeChanges } from './change-summary'

export interface SessionChangesButtonProps {
  sessionId: string
  title: string
  changes: SessionChangeSummary[]
  onOpen: (changeId?: string) => void
  onOpenHistory: () => void
}

export function SessionChangesButton(props: SessionChangesButtonProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState({ top: 40, left: 8 })
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const id = useId()
  const summary = summarizeChanges(props.changes, 'session')
  useEffect(() => { setOpen(false) }, [props.sessionId])
  useLayoutEffect(() => {
    if (!open) return
    const place = (): void => {
      const bounds = trigger.current?.getBoundingClientRect()
      if (!bounds) return
      const width = Math.min(336, window.innerWidth - 16)
      setPosition({ top: bounds.bottom + 8, left: Math.max(8, Math.min(bounds.right - width, window.innerWidth - width - 8)) })
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [open])
  useEffect(() => {
    if (!open) return
    panel.current?.focus()
    const outside = (event: PointerEvent): void => {
      if (!panel.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])
  const openDetail = (changeId?: string): void => {
    setOpen(false)
    trigger.current?.focus()
    props.onOpen(changeId)
  }
  return <div className="session-changes-control" data-window-no-drag
    onBlur={event => {
      const next = event.relatedTarget as Node | null
      if (next && !event.currentTarget.contains(next)) setOpen(false)
    }}
    onKeyDown={event => {
      if (open && event.key === 'Escape' && !event.nativeEvent.isComposing) {
        event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus()
      }
    }}>
    <button type="button" className="session-changes-trigger" ref={trigger} data-window-no-drag
      aria-label="会话改动" title="会话改动" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => setOpen(value => !value)}>
      <svg width="17" height="17" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" aria-hidden="true">
        <circle cx="3" cy="4" r="1.1" /><circle cx="3" cy="8" r="1.1" /><circle cx="3" cy="12" r="1.1" />
        <path d="M7 4h6M7 8h6M7 12h6" />
      </svg>
    </button>
    {open && <div id={id} className="session-changes-popover" ref={panel} role="dialog" aria-label="会话改动概览" tabIndex={-1}
      data-window-no-drag style={{ top: position.top, left: position.left }}>
      <div className="session-changes-caption"><span title={props.title}>{props.title || '当前会话'}</span>
        <button type="button" className="session-changes-close" aria-label="关闭会话改动" onClick={() => { setOpen(false); trigger.current?.focus() }}><Icon name="x" size={14} /></button>
      </div>
      <button type="button" className="session-changes-overview" onClick={() => openDetail()}>
        <Icon name="file" size={16} /><strong>会话改动</strong>
        {summary.stats ? <ChangeStats stats={summary.stats} /> : <span className="session-changes-count">{summary.activeCount} 个文件</span>}
      </button>
      {summary.files.length > 0
        ? <><p className="session-changes-summary">{summary.activeCount ? `累计涉及 ${summary.activeCount} 个文件` : '所有改动均已撤销'}{summary.revertedCount > 0 && summary.activeCount > 0 ? ` · ${summary.revertedCount} 个已撤销` : ''}</p>
          <div className="session-changes-files">{summary.files.slice(0, 3).map(file => <ChangedFileRow key={file.changeId} file={file} onOpen={openDetail} />)}</div></>
        : <p className="session-changes-empty">本会话还没有文件改动。</p>}
      <div className="session-changes-footer">
        <button type="button" onClick={() => openDetail()}><span>查看全部改动</span><Icon name="chevron-right" size={14} /></button>
        <button type="button" onClick={() => { setOpen(false); trigger.current?.focus(); props.onOpenHistory() }}><Icon name="clock" size={14} /><span>操作记录</span></button>
      </div>
    </div>}
  </div>
}
