import React, { useEffect, useRef, useState } from 'react'
import { REASONING_EFFORT_LABELS, type ModelProfile, type ReasoningEffort } from '../../../../shared/api'
import { Icon } from '../../components/icons'

/** Slider steps exclude "auto": that state comes from the model profile default. */
export const EFFORT_STEPS: readonly ReasoningEffort[] = ['minimal', 'low', 'medium', 'high', 'xhigh']

const hostOf = (url: string): string => { try { const u = new URL(url); return u.host + u.pathname.replace(/\/$/, '') } catch { return url } }

export interface ReasoningEffortMenuProps {
  /** Effective effort: the session override, or the model profile's default. */
  effort: ReasoningEffort
  sessionKey: string | undefined
  modelLabel: string
  modelTitle: string
  profiles: ModelProfile[]
  activeProfileId: string
  disabled: boolean
  effortDisabled: boolean
  modelDisabled: boolean
  onChange: (effort: ReasoningEffort) => Promise<void>
  onChooseModel: (profileId: string) => Promise<void>
  onOpenSettings: () => void
}

type View = 'effort' | 'models' | null

/**
 * Unified model + effort pill, modelled on Codex's composer picker: the pill
 * opens the slider card, and the card's model row hops to the model list.
 * A native range keeps arrow/Home/End keyboard behaviour.
 */
export function ReasoningEffortMenu(props: ReasoningEffortMenuProps): React.JSX.Element {
  const [view, setView] = useState<View>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  useEffect(() => { setView(null) }, [props.sessionKey])
  useEffect(() => {
    if (!view) return
    const onPointerDown = (event: PointerEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setView(null)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [view])
  useEffect(() => {
    if (view === 'effort') cardRef.current?.querySelector<HTMLInputElement>('.effort-slider')?.focus()
    if (view === 'models') {
      const selected = menuRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')
      const first = menuRef.current?.querySelector<HTMLButtonElement>('[role="option"]')
      ;(selected ?? first)?.focus()
    }
  }, [view])

  const index = Math.max(0, EFFORT_STEPS.indexOf(props.effort))
  const fraction = index / (EFFORT_STEPS.length - 1)
  // At the left stop there is no exposed fill; a narrow pill would peek out
  // around the circular thumb. Other stops fill to the thumb centre.
  const fill = index === 0 ? '0%' : `calc(17px + (100% - 34px) * ${fraction})`
  const label = REASONING_EFFORT_LABELS[props.effort]
  function close(): void { setView(null); triggerRef.current?.focus() }
  function onCardKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Escape') { event.preventDefault(); close() }
    else if (event.key === 'Tab') setView(null)
  }
  function onModelMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Tab') { setView(null); return }
    if (event.key === 'Escape') { event.preventDefault(); close(); return }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const options = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? [])
    if (!options.length) return
    const current = Math.max(0, options.indexOf(document.activeElement as HTMLButtonElement))
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : event.key === 'ArrowDown' ? (current + 1) % options.length : (current - 1 + options.length) % options.length
    options[next]?.focus()
  }
  function choose(effort: ReasoningEffort): void {
    void props.onChange(effort)
  }
  async function chooseModel(profileId: string): Promise<void> {
    setView(null)
    await props.onChooseModel(profileId)
    triggerRef.current?.focus()
  }
  function openModelMenu(): void {
    if (!props.profiles.length) { setView(null); props.onOpenSettings(); return }
    setView('models')
  }
  return <div className="effort-picker" ref={rootRef}>
    {view === 'effort' && <div className="effort-card" ref={cardRef} role="group" aria-label="推理强度" onKeyDown={onCardKeyDown}>
      <div className="effort-card-level" aria-live="polite">{label}</div>
      <button type="button" className="effort-card-model" onClick={openModelMenu} disabled={props.modelDisabled}
        title="切换模型">{props.modelLabel}<Icon name="chevron-right" size={12} /></button>
      <div className="effort-slider-row">
        <div className={`effort-slider-wrap${props.effort === 'xhigh' ? ' is-max' : ''}`} style={{ '--effort-fill': fill } as React.CSSProperties}>
          {index > 0 && <span className="effort-flow" aria-hidden="true" />}
          {props.effort === 'xhigh' && <span className="effort-particles" aria-hidden="true">
            {Array.from({ length: 9 }, (_, i) => <span className="effort-particle" key={i} />)}
          </span>}
          <span className="effort-dots" aria-hidden="true">
            {EFFORT_STEPS.map((step, i) => <span key={step}
              className={`effort-dot ${props.effort !== 'auto' && i <= index ? 'filled' : ''}`}
              style={{ left: `calc(17px + (100% - 34px) * ${i / (EFFORT_STEPS.length - 1)})` }} />)}
          </span>
          <input className="effort-slider" type="range" min={0} max={EFFORT_STEPS.length - 1} step={1} value={index}
            disabled={props.effortDisabled}
            aria-label="推理强度" aria-valuetext={label}
            onChange={event => choose(EFFORT_STEPS[Number(event.target.value)])} />
        </div>
      </div>
    </div>}
    {view === 'models' && <div className="model-menu" role="listbox" aria-label="本会话使用的模型" ref={menuRef} onKeyDown={onModelMenuKeyDown}>
      <div className="model-menu-title">选择模型</div>
      {props.profiles.length ? props.profiles.map((item) => <button type="button" role="option" aria-selected={item.id === props.activeProfileId} className={`model-option ${item.id === props.activeProfileId ? 'selected' : ''}`} key={item.id} disabled={props.modelDisabled} title={`${item.name} · ${hostOf(item.baseURL)}`} onClick={() => void chooseModel(item.id)}><span className="model-option-name">{item.model}</span>{item.id === props.activeProfileId ? <span className="model-option-check"><Icon name="check" size={14} /></span> : !item.hasApiKey ? <span className="model-option-warn">缺少密钥</span> : null}</button>) : <p className="model-menu-empty">尚未配置模型，请在「模型设置」中添加。</p>}
    </div>}
    <button type="button" ref={triggerRef} className="effort-trigger" aria-expanded={view !== null} aria-haspopup="true"
      aria-label="模型与推理强度" title={props.modelTitle} disabled={props.disabled}
      onClick={() => { if (!props.profiles.length) { props.onOpenSettings(); return } setView(current => current ? null : 'effort') }}>
      <span className="effort-trigger-model">{props.modelLabel}</span>
      <span className="effort-trigger-effort">{label}</span>
      <Icon name="chevron" size={12} />
    </button>
  </div>
}
