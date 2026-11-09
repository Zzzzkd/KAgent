import React, { useEffect, useRef, useState } from 'react'
import type { ApprovalMode, BranchInfo, ModelProfile, Session } from '../../../../shared/api'
import { Icon } from '../../components/icons'
import { ApprovalModeMenu } from './ApprovalModeMenu'
import { ErrorNote } from '../../error-note'
import { type Issue } from '../../action-state'
import { actionKey, isPending, type Pending } from '../../action-state'
import type { FollowState } from '../../scroll-follow'
import type { SessionDraft } from '../../drafts'
import type { Readiness } from '../../model-readiness'
import { isImeComposing } from '../../a11y/regions'

const hostOf = (url: string): string => { try { const u = new URL(url); return u.host + u.pathname.replace(/\/$/, '') } catch { return url } }

export interface ComposerProps {
  session: Session | undefined
  draft: string
  sessionDraft: SessionDraft
  readiness: Readiness
  readinessNudge: boolean
  readinessRef: React.RefObject<HTMLDivElement | null>
  follow: FollowState
  pending: Pending
  running: boolean
  branchInfo: BranchInfo | null | undefined
  workspaceName: string
  modelProfiles: ModelProfile[]
  activeProfile: ModelProfile | undefined
  activeProfileId: string
  shownSession: Issue | null
  canBindWorkspace: boolean
  canSendMessage: boolean
  canStop: boolean
  canSetSessionModel: boolean
  approvalMode: ApprovalMode
  canSetApprovalMode: boolean
  onDraftChange: (text: string) => void
  onRecoverDraft: (index: number) => void
  onSend: (event: React.FormEvent) => void
  onStop: () => void
  onBindWorkspace: () => void
  onGoToLatest: () => void
  onDismissSessionError: () => void
  onOpenSettings: () => void
  onChangeSessionModel: (profileId: string) => Promise<void>
  onChangeApprovalMode: (mode: ApprovalMode) => Promise<void>
}

/** Input area: jump button, readiness strip, failed drafts, composer form, model menu. */
export function Composer(props: ComposerProps): React.JSX.Element {
  const { session } = props
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  const modelTriggerRef = useRef<HTMLButtonElement>(null)
  const modelMenuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // Switching sessions closes the model menu; the readiness nudge stays in App.
    setModelMenuOpen(false)
  }, [props.session?.id])
  useEffect(() => {
    if (!modelMenuOpen) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node
      if (!modelMenuRef.current?.contains(target) && !modelTriggerRef.current?.contains(target)) setModelMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [modelMenuOpen])
  useEffect(() => {
    if (!modelMenuOpen) return
    const options = modelMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]')
    const selected = modelMenuRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')
    const first = selected ?? options?.[0]
    first?.focus()
  }, [modelMenuOpen])
  function onModelMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Tab') { setModelMenuOpen(false); return }
    if (event.key === 'Escape') {
      event.preventDefault(); setModelMenuOpen(false); modelTriggerRef.current?.focus(); return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const options = Array.from(modelMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? [])
    if (!options.length) return
    const current = Math.max(0, options.indexOf(document.activeElement as HTMLButtonElement))
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : event.key === 'ArrowDown' ? (current + 1) % options.length : (current - 1 + options.length) % options.length
    options[next]?.focus()
  }
  async function chooseModel(profileId: string): Promise<void> {
    setModelMenuOpen(false)
    await props.onChangeSessionModel(profileId)
    modelTriggerRef.current?.focus()
  }
  const binding = isPending(props.pending, actionKey.sessionBind(session?.id ?? ''))
  return <div className="composer-wrap">
    {!props.follow.following && <button type="button" className="jump-latest" onClick={props.onGoToLatest}>{props.follow.hasNew ? '↓ 有新内容 · 回到最新' : '↓ 回到最新'}</button>}
    {props.shownSession && <ErrorNote issue={props.shownSession} className="composer-alert" onDismiss={props.onDismissSessionError} />}
    {props.readiness.kind !== 'ready' && <div ref={props.readinessRef as React.RefObject<HTMLDivElement>} tabIndex={-1} className={`composer-readiness${props.readinessNudge ? ' nudge' : ''}`} role="status"><span>{props.readiness.message}</span><button type="button" onClick={props.onOpenSettings}>去配置模型</button></div>}
    {session && props.sessionDraft.failed.map((original, index) => <div className="activity-result tone-failure" key={index}>发送失败的草稿（不会覆盖当前输入）：<pre className="activity-full">{original}</pre><button type="button" className="activity-expand" onClick={() => props.onRecoverDraft(index)}>加入当前草稿</button></div>)}
    {session && props.running && props.draft.trim() && <p className="help" role="status">当前任务正在运行，这条草稿尚未发送；任务结束后由你决定是否发送。</p>}
    {session?.workspace && props.approvalMode === 'full' && <div className="approval-warning" role="status">
      <Icon name="alert" size={15} />
      <span>始终授权已开启：本会话的 Agent 修改将直接写入工作区。</span>
      <button type="button" onClick={() => void props.onChangeApprovalMode('ask')} disabled={!props.canSetApprovalMode || isPending(props.pending, actionKey.sessionApprovalMode(session.id))}>改回主动询问</button>
    </div>}
    <form className="composer" onSubmit={(event) => props.onSend(event)}>
      <textarea value={props.draft} onChange={(event) => props.onDraftChange(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !isImeComposing(event.nativeEvent)) { event.preventDefault(); props.onSend(event) } }} disabled={!session || !props.canSendMessage} placeholder={session ? '问任何问题' : '请先新建会话或选择已有会话'} rows={2} aria-label="消息内容" />
      <div className="composer-footer">
        <div className="composer-tools">
          <button type="button" className="composer-add" onClick={() => props.onBindWorkspace()} disabled={!props.canBindWorkspace} aria-label="添加工作区" title={session?.workspace ? `已绑定：${session.workspace}` : '添加工作区（一次性绑定）'}><Icon name="plus" size={16} /></button>
          {session?.workspace
            ? <span className="context-chip" title={session.workspace}><Icon name="folder" size={14} /><span className="truncate">{props.workspaceName}</span></span>
            : <button type="button" className="context-chip context-chip-action" onClick={() => props.onBindWorkspace()} disabled={!props.canBindWorkspace} aria-busy={binding} title="绑定后文件内容可能发送至当前模型服务；默认每次修改都需要批准"><Icon name="folder" size={14} /><span>{binding ? '绑定中…' : '未绑定工作区'}</span></button>}
          {props.branchInfo && <span className="context-chip" title={props.branchInfo.detached ? `分离 HEAD · ${props.branchInfo.name}` : `当前分支：${props.branchInfo.name}`}><Icon name="branch" size={14} /><span className="truncate">{props.branchInfo.name}</span></span>}
          <ApprovalModeMenu mode={props.approvalMode} disabled={!session?.workspace || !props.canSetApprovalMode}
            pending={isPending(props.pending, actionKey.sessionApprovalMode(session?.id ?? ''))}
            onChange={props.onChangeApprovalMode} />
        </div>
        <div className="composer-actions">
          <div className="composer-model">
            <button type="button" ref={modelTriggerRef} className="model-trigger" aria-label="本会话使用的模型" aria-haspopup="listbox" aria-expanded={modelMenuOpen} onClick={() => { if (!props.modelProfiles.length) { props.onOpenSettings(); return } setModelMenuOpen((open) => !open) }} disabled={!session || isPending(props.pending, actionKey.sessionModel(session?.id ?? '')) || (props.modelProfiles.length > 0 && !props.canSetSessionModel)} title={props.activeProfile ? `${props.activeProfile.name} · ${props.activeProfile.model}` : '本会话使用的模型'}>
              <span className="model-trigger-label">{props.activeProfile ? `${props.activeProfile.name} · ${props.activeProfile.model}` : props.modelProfiles.length ? '选择模型…' : '尚未配置模型'}</span>
              <Icon name="chevron" size={13} />
            </button>
            {modelMenuOpen && <div className="model-menu" role="listbox" aria-label="本会话使用的模型" ref={modelMenuRef} onKeyDown={onModelMenuKeyDown}>
              {props.modelProfiles.length ? props.modelProfiles.map((item) => <button type="button" role="option" aria-selected={item.id === props.activeProfileId} className={`model-option ${item.id === props.activeProfileId ? 'selected' : ''}`} key={item.id} onClick={() => void chooseModel(item.id)}><span className="model-option-main"><strong>{item.name}</strong><small>{item.model} · {hostOf(item.baseURL)}</small></span>{item.id === props.activeProfileId ? <span className="model-option-check"><Icon name="check" /></span> : !item.hasApiKey ? <span className="model-option-warn">缺少密钥</span> : null}</button>) : <p className="model-menu-empty">尚未配置模型，请在「模型设置」中添加。</p>}
            </div>}
          </div>
          {session && props.running
            ? <button type="button" className="composer-send stop" onClick={props.onStop} disabled={!props.canStop || isPending(props.pending, actionKey.taskStop(session.id))} aria-busy={isPending(props.pending, actionKey.taskStop(session.id))} aria-label="停止任务" title={isPending(props.pending, actionKey.taskStop(session.id)) ? '正在停止…' : '停止任务'}><Icon name="stop" /></button>
            : <button type="submit" className="composer-send" disabled={!session || !props.canSendMessage || !props.draft.trim()} aria-label="发送消息" title="发送（Enter，Shift+Enter 换行）"><Icon name="arrow-up" size={16} /></button>}
        </div>
      </div>
    </form>
    <p className="composer-disclaimer">内容由 AI 生成，请仔细核实；默认每次文件修改都需批准，可在输入区切换审批模式。</p>
  </div>
}
