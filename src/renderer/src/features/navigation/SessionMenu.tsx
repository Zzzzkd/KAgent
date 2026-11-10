import React, { useEffect, useId, useRef, useState } from 'react'
import type { Session } from '../../../../shared/api'
import { Icon } from '../../components/icons'
import { isImeComposing } from '../../a11y/regions'

export interface SessionMenuProps {
  session: Session
  canRename: boolean
  canOpenProject: boolean
  onRename: (title: string) => Promise<void>
  onOpenProject: () => void
}

/** The title controls the current task; switching tasks belongs to the sidebar. */
export function SessionMenu(props: SessionMenuProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [name, setName] = useState(props.session.title)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const submitting = useRef(false)
  const menuId = useId()
  const title = props.session.title || '未命名任务'
  useEffect(() => {
    if (!open) return
    menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    const onPointerDown = (event: PointerEvent): void => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open])
  useEffect(() => {
    if (renaming) { input.current?.focus(); input.current?.select() }
  }, [renaming])
  function closeMenu(): void { setOpen(false); trigger.current?.focus() }
  function finishRename(): void { setRenaming(false); setError(''); queueMicrotask(() => trigger.current?.focus()) }
  async function saveName(event: React.FormEvent): Promise<void> {
    event.preventDefault()
    const next = name.trim()
    if (submitting.current || !next || next.length > 200) return
    if (next === props.session.title) { finishRename(); return }
    submitting.current = true
    setSaving(true); setError('')
    try { await props.onRename(next); finishRename() }
    catch { setError('重命名失败，请重试。'); queueMicrotask(() => input.current?.focus()) }
    finally { submitting.current = false; setSaving(false) }
  }
  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (isImeComposing(event.nativeEvent)) return
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMenu(); return }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const options = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])
    if (!options.length) return
    const current = Math.max(0, options.indexOf(document.activeElement as HTMLButtonElement))
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : event.key === 'ArrowDown' ? (current + 1) % options.length : (current - 1 + options.length) % options.length
    options[next]?.focus()
  }
  return <div className="session-title-menu" ref={root}>
    {renaming ? <form className="session-rename" onSubmit={event => void saveName(event)} onKeyDown={event => {
      if (isImeComposing(event.nativeEvent)) { if (event.key === 'Enter') event.preventDefault(); return }
      if (event.key === 'Escape' && !saving) { event.preventDefault(); event.stopPropagation(); finishRename() }
    }}>
      <input ref={input} aria-label="任务名称" maxLength={200} value={name} disabled={saving}
        onChange={event => { setName(event.target.value); setError('') }} />
      <button type="submit" className="session-rename-action" aria-label="保存任务名称" title="保存任务名称"
        disabled={saving || !name.trim()} aria-busy={saving}><Icon name="check" size={16} /></button>
      <button type="button" className="session-rename-action" aria-label="取消重命名" title="取消重命名"
        disabled={saving} onClick={finishRename}><Icon name="x" size={16} /></button>
      {error && <span className="session-rename-error" role="alert">{error}</span>}
    </form> : <button type="button" className="title-button" ref={trigger} aria-haspopup="menu" aria-expanded={open}
      aria-controls={open ? menuId : undefined} title={title} onClick={() => setOpen(value => !value)}
      onKeyDown={event => {
        if (isImeComposing(event.nativeEvent)) return
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setOpen(true) }
        else if (event.key === 'Escape') closeMenu()
      }}>
      <span className="topbar-title-text">{title}</span><span className="title-caret"><Icon name="chevron" size={13} /></span>
    </button>}
    {open && <div className="session-menu session-task-menu" id={menuId} role="menu" aria-label="任务操作" ref={menuRef} onKeyDown={onKeyDown}
      onBlur={event => { if (!root.current?.contains(event.relatedTarget as Node | null)) setOpen(false) }}>
      <button type="button" className="session-menu-item" role="menuitem" disabled={!props.canRename} onClick={() => {
        setOpen(false); setName(props.session.title); setError(''); setRenaming(true)
      }}><Icon name="edit" size={16} /><span>重命名任务</span></button>
      <button type="button" className="session-menu-item" role="menuitem" disabled={!props.canOpenProject}
        title={props.canOpenProject ? '打开当前任务所属的项目目录' : '当前任务尚未绑定项目，或打开目录功能不可用'} onClick={() => {
          closeMenu(); props.onOpenProject()
        }}><Icon name="folder-open" size={16} /><span>在资源管理器中打开项目</span></button>
    </div>}
  </div>
}
