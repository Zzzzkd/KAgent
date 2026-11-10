import React, { useEffect, useRef, useState } from 'react'
import type { ApprovalMode } from '../../../../shared/api'
import { Icon } from '../../components/icons'
import fullAccessIcon from '../../assets/full-access.svg'

interface ModeOption { mode: ApprovalMode; label: string }

export const APPROVAL_MODES: readonly ModeOption[] = [
  { mode: 'ask', label: '主动询问' },
  { mode: 'smart', label: '智能授权' },
  { mode: 'full', label: '完全访问' },
]

export interface ApprovalModeMenuProps {
  mode: ApprovalMode
  disabled: boolean
  pending: boolean
  onChange: (mode: ApprovalMode) => Promise<void>
}

/** Composer-scoped mode menu. The confirmation is deliberately inline: the
 *  renderer never opens a global modal from a permission control. */
export function ApprovalModeMenu(props: ApprovalModeMenuProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const optionRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const current = APPROVAL_MODES.find(item => item.mode === props.mode) ?? APPROVAL_MODES[0]

  useEffect(() => {
    setOpen(false)
    setConfirming(false)
  }, [props.mode])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node
      if (!menuRef.current?.contains(target) && !triggerRef.current?.contains(target)) close(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open])

  useEffect(() => {
    if (!open || confirming) return
    const selected = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]')
    const first = selected ?? menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]')
    first?.focus()
  }, [open, confirming])

  useEffect(() => {
    if (confirming) cancelRef.current?.focus()
  }, [confirming])

  function close(refocus: boolean): void {
    setOpen(false)
    setConfirming(false)
    if (refocus) triggerRef.current?.focus()
  }

  function choose(mode: ApprovalMode): void {
    if (mode === props.mode) { close(true); return }
    if (mode === 'full') { setConfirming(true); return }
    close(true)
    void props.onChange(mode)
  }

  function onMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Escape') {
      event.preventDefault()
      if (confirming) { setConfirming(false); optionRefs.current.full?.focus() }
      else close(true)
      return
    }
    if (confirming || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const options = APPROVAL_MODES.map(item => optionRefs.current[item.mode]).filter((item): item is HTMLButtonElement => Boolean(item))
    if (!options.length) return
    const currentIndex = Math.max(0, options.indexOf(document.activeElement as HTMLButtonElement))
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : event.key === 'ArrowDown' ? (currentIndex + 1) % options.length : (currentIndex - 1 + options.length) % options.length
    options[next]?.focus()
  }

  const disabledReason = props.disabled ? '绑定工作区后可用' : undefined
  return <div className="approval-mode">
    <button type="button" ref={triggerRef} className={`permission-chip permission-trigger${props.mode === 'full' ? ' permission-warning' : ''}`}
      aria-label="本会话的审批模式" aria-haspopup="menu" aria-expanded={open}
      title={disabledReason} disabled={props.disabled || props.pending}
      onClick={() => { setOpen(value => !value); setConfirming(false) }}>
      {props.mode === 'full'
        ? <img src={fullAccessIcon} width={14} height={14} alt="" aria-hidden="true" />
        : <Icon name="shield" size={14} />}
      <span>{props.pending ? '切换中…' : current.label}</span>
      <Icon name="chevron" size={12} />
    </button>
    {open && <div className="approval-menu" role="menu" aria-label="本会话的审批模式" ref={menuRef} onKeyDown={onMenuKeyDown}>
      {APPROVAL_MODES.map(item => <button type="button" key={item.mode} ref={node => { optionRefs.current[item.mode] = node }}
        role="menuitemradio" aria-checked={item.mode === props.mode} aria-label={item.label}
        className={`approval-option${item.mode === props.mode ? ' selected' : ''}${item.mode === 'full' ? ' warning' : ''}`}
        onClick={() => choose(item.mode)}>
        {item.mode === 'full'
          ? <img src={fullAccessIcon} width={15} height={15} alt="" aria-hidden="true" />
          : <Icon name="shield" size={15} />}
        <span className="approval-option-main"><strong>{item.label}</strong></span>
        {item.mode === props.mode && <span className="approval-option-check"><Icon name="check" size={14} /></span>}
      </button>)}
      {confirming && <div className="approval-confirm" role="alertdialog" aria-label="确认启用完全访问" aria-modal="false">
        <strong>本会话启用完全访问？</strong>
        <p>Agent 的每次文件修改和测试运行都会直接执行。错误修改仍可能损坏文件；路径边界、原件恢复副本与审计不能代替你检查内容。此模式不授予工作区外访问、任意命令或网络权限。</p>
        <div className="approval-confirm-actions">
          <button type="button" className="secondary" ref={cancelRef} onClick={() => { setConfirming(false); optionRefs.current.full?.focus() }}>取消</button>
          <button type="button" className="danger" onClick={() => { close(true); void props.onChange('full') }}>启用完全访问</button>
        </div>
      </div>}
    </div>}
  </div>
}
