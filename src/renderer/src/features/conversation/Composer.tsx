import React, { useEffect, useId, useRef, useState } from 'react'
import { type ApprovalMode, type BranchInfo, type ImageAttachment, type ModelProfile, type ReasoningEffort, type Session } from '../../../../shared/api'
import { Icon } from '../../components/icons'
import { ImagePreviewDialog } from '../../components/ImagePreviewDialog'
import { ApprovalModeMenu } from './ApprovalModeMenu'
import { ReasoningEffortMenu } from './ReasoningEffortMenu'
import { ErrorNote } from '../../error-note'
import { type Issue } from '../../action-state'
import { actionKey, isPending, type Pending } from '../../action-state'
import type { FollowState } from '../../scroll-follow'
import type { SessionDraft } from '../../drafts'
import type { Readiness } from '../../model-readiness'
import { isImeComposing } from '../../a11y/regions'
import { FILE_ACCEPT } from '../../../../shared/attachments'

export interface ComposerProps {
  variant?: 'conversation' | 'welcome'
  session: Session | undefined
  draft: string
  images: import('../../../../shared/api').ImageAttachment[]
  files: import('../../../../shared/api').FileAttachment[]
  addingFiles: boolean
  onAddFiles: (files: File[]) => void
  onRemoveImage: (index: number) => void
  onRemoveFile: (index: number) => void
  sessionDraft: SessionDraft
  readiness: Readiness
  readinessNudge: boolean
  readinessRef: React.RefObject<HTMLDivElement | null>
  follow: FollowState
  pending: Pending
  running: boolean
  branchInfo: BranchInfo | null | undefined
  workspaceName: string
  draftWorkspace?: string
  modelProfiles: ModelProfile[]
  activeProfile: ModelProfile | undefined
  activeProfileId: string
  shownSession: Issue | null
  canBindWorkspace: boolean
  canSendMessage: boolean
  canStop: boolean
  canSetSessionModel: boolean
  /** Effective effort (session override, else the active profile default). */
  effectiveEffort: ReasoningEffort
  canSetSessionEffort: boolean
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
  onChangeEffort: (effort: ReasoningEffort | null) => Promise<void>
  onChangeApprovalMode: (mode: ApprovalMode) => Promise<void>
}

/** Input area: jump button, readiness strip, failed drafts, composer form, model menu. */
export function Composer(props: ComposerProps): React.JSX.Element {
  const { session } = props
  const fileInput = useRef<HTMLInputElement>(null)
  const addTrigger = useRef<HTMLButtonElement>(null)
  const addMenu = useRef<HTMLDivElement>(null)
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const [imagePreview, setImagePreview] = useState<{ image: ImageAttachment; sessionId: string | undefined; trigger: HTMLButtonElement } | null>(null)
  const shownImagePreview = imagePreview && imagePreview.sessionId === session?.id && props.images.includes(imagePreview.image) ? imagePreview : null
  const previewIndex = shownImagePreview ? props.images.indexOf(shownImagePreview.image) : -1
  const addMenuId = useId()
  const creating = !session && isPending(props.pending, actionKey.sessionCreate)
  const canAddFiles = props.canSendMessage && !props.addingFiles && !creating
  const binding = isPending(props.pending, actionKey.sessionBind(session?.id ?? 'new-conversation'))
  const workspace = session?.workspace ?? props.draftWorkspace
  const welcome = props.variant === 'welcome'
  const workspaceContext = <>
    {workspace
      ? <span className="context-chip" title={workspace}><Icon name="folder" size={14} /><span className="truncate">{props.workspaceName}</span></span>
      : <button type="button" className="context-chip context-chip-action" onClick={() => props.onBindWorkspace()} disabled={!props.canBindWorkspace} aria-busy={binding} title="绑定后文件内容可能发送至当前模型服务；默认每次修改都需要批准"><Icon name="folder" size={14} /><span>{binding ? '绑定中…' : '未绑定工作区'}</span></button>}
    {props.branchInfo && <span className="context-chip" title={props.branchInfo.detached ? `分离 HEAD · ${props.branchInfo.name}` : `当前分支：${props.branchInfo.name}`}><Icon name="branch" size={14} /><span className="truncate">{props.branchInfo.name}</span></span>}
  </>

  useEffect(() => { setAddMenuOpen(false) }, [session?.id, canAddFiles])
  useEffect(() => {
    if (imagePreview && (imagePreview.sessionId !== session?.id || !props.images.includes(imagePreview.image))) setImagePreview(null)
  }, [imagePreview, props.images, session?.id])
  useEffect(() => {
    if (!addMenuOpen) return
    addMenu.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
    const dismiss = (event: PointerEvent): void => {
      const target = event.target as Node
      if (!addMenu.current?.contains(target) && !addTrigger.current?.contains(target)) setAddMenuOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [addMenuOpen])

  function closeAddMenu(): void {
    setAddMenuOpen(false)
    addTrigger.current?.focus()
  }

  return <div className={`composer-wrap${welcome ? ' composer-wrap--welcome' : ''}`}>
    {!welcome && !props.follow.following && <button type="button" className="jump-latest" onClick={props.onGoToLatest}
      aria-label="回到最新" title={props.follow.hasNew ? '有新内容 · 回到最新' : '回到最新'}><Icon name="arrow-down" size={16} /></button>}
    {props.shownSession && <ErrorNote issue={props.shownSession} className="composer-alert" onDismiss={props.onDismissSessionError} />}
    {props.readiness.kind !== 'ready' && <div ref={props.readinessRef as React.RefObject<HTMLDivElement>} tabIndex={-1} className={`composer-readiness${props.readinessNudge ? ' nudge' : ''}`} role="status">
      <div className="composer-readiness-body">
        <span className="composer-readiness-icon"><Icon name="cube" size={18} /></span>
        <div className="composer-readiness-copy">
          {props.readiness.kind === 'no-profiles' && <strong className="composer-readiness-title">连接模型，开始对话</strong>}
          <span className="composer-readiness-description">{props.readiness.kind === 'no-profiles' ? '添加模型服务并填写密钥。' : props.readiness.message}</span>
        </div>
      </div>
      <button type="button" className="composer-readiness-action" onClick={props.onOpenSettings}>去配置模型<Icon name="chevron-right" size={14} /></button>
    </div>}
    {session && props.sessionDraft.failed.map((original, index) => <div className="activity-result tone-failure" key={index}>发送失败的草稿（不会覆盖当前输入）：<pre className="activity-full">{original}</pre><button type="button" className="activity-expand" onClick={() => props.onRecoverDraft(index)}>加入当前草稿</button></div>)}
    {session && props.running && props.draft.trim() && <p className="help" role="status">当前任务正在运行，这条草稿尚未发送；任务结束后由你决定是否发送。</p>}
    <form className="composer" onSubmit={(event) => props.onSend(event)} onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault() }} onDrop={event => { if (event.dataTransfer.files.length) { event.preventDefault(); props.onAddFiles(Array.from(event.dataTransfer.files)) } }}>
      {addMenuOpen && canAddFiles && <div className="composer-add-menu" ref={addMenu} id={addMenuId} role="menu" aria-label="添加"
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null) && event.relatedTarget !== addTrigger.current) setAddMenuOpen(false) }}
        onKeyDown={event => {
          if (isImeComposing(event.nativeEvent)) return
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeAddMenu() }
          else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
            event.preventDefault(); addMenu.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
          }
        }}>
        <div className="composer-add-menu-title" aria-hidden="true">添加</div>
        <button type="button" className="composer-add-menu-item" role="menuitem" title="添加图片、文本或代码文件" onClick={() => {
          closeAddMenu(); fileInput.current?.click()
        }}><Icon name="paperclip" size={18} /><span>附件</span></button>
      </div>}
      <input key={session?.id ?? 'no-session'} ref={fileInput} type="file" multiple accept={FILE_ACCEPT} hidden aria-label="选择附件" disabled={!canAddFiles}
        onChange={event => { const files = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ''; props.onAddFiles(files) }} />
      {!!props.files.length && <div className="composer-files" aria-label="待发送文件">{props.files.map((file, index) => <div className="attachment-file" key={`${file.name}-${index}`}>
        <Icon name="file" size={18} /><span className="attachment-file-info"><span className="truncate" title={file.name}>{file.name}</span><small>文本文件 · {Math.max(1, Math.ceil(new TextEncoder().encode(file.content).byteLength / 1024))} KB</small></span>
        <button type="button" aria-label={`移除文件 ${file.name}`} onClick={() => props.onRemoveFile(index)}><Icon name="x" size={14} /></button>
      </div>)}</div>}
      {props.addingFiles && <p className="composer-image-note" role="status">正在添加文件…</p>}
      {!!props.images.length && <div className="composer-images">{props.images.map((image, index) => <div className="composer-image" key={`${image.name}-${index}`}>
        <button type="button" className="composer-image-preview" aria-label={`预览图片 ${image.name}`} title={`预览 ${image.name}`}
          onClick={event => setImagePreview({ image, sessionId: session?.id, trigger: event.currentTarget })}><img src={image.dataUrl} alt={image.name} /></button>
        <button type="button" className="composer-image-remove" aria-label={`移除图片 ${image.name}`} title="移除图片" onClick={() => props.onRemoveImage(index)}><Icon name="x" size={12} /></button>
      </div>)}</div>}
      <textarea value={props.draft} onChange={(event) => props.onDraftChange(event.target.value)} onPaste={event => { const files = Array.from(event.clipboardData.files); if (files.length) { if (!event.clipboardData.getData('text/plain')) event.preventDefault(); props.onAddFiles(files) } }} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !isImeComposing(event.nativeEvent)) { event.preventDefault(); props.onSend(event) } }} disabled={!props.canSendMessage || creating} placeholder="问任何问题" rows={2} aria-label="消息内容" />
      <div className="composer-footer">
        <div className="composer-tools">
          <button type="button" className={`composer-add${addMenuOpen ? ' active' : ''}`} ref={addTrigger} onClick={() => setAddMenuOpen(open => !open)}
            onKeyDown={event => { if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setAddMenuOpen(true) } else if (event.key === 'Escape') closeAddMenu() }}
            disabled={!canAddFiles} aria-label="添加文件" aria-haspopup="menu" aria-expanded={addMenuOpen} aria-controls={addMenuOpen ? addMenuId : undefined} title="添加"><Icon name="plus" size={18} /></button>
          {!welcome && workspaceContext}
          <ApprovalModeMenu key={session?.id ?? 'no-session'} mode={props.approvalMode} disabled={!workspace || !props.canSetApprovalMode || creating}
            pending={isPending(props.pending, actionKey.sessionApprovalMode(session?.id ?? ''))}
            onChange={props.onChangeApprovalMode} />
        </div>
        <div className="composer-actions">
          <ReasoningEffortMenu effort={props.effectiveEffort}
            sessionKey={props.session?.id}
            modelLabel={props.activeProfile?.model ?? (props.modelProfiles.length ? '选择模型…' : '尚未配置模型')}
            modelTitle={props.activeProfile ? `${props.activeProfile.name} · ${props.activeProfile.model}` : '模型与推理强度'}
            profiles={props.modelProfiles} activeProfileId={props.activeProfileId}
            disabled={!props.canSendMessage || creating}
            effortDisabled={!props.canSetSessionEffort}
            modelDisabled={isPending(props.pending, actionKey.sessionModel(session?.id ?? '')) || (props.modelProfiles.length > 0 && !props.canSetSessionModel)}
            onChange={effort => props.onChangeEffort(effort)}
            onChooseModel={props.onChangeSessionModel} onOpenSettings={props.onOpenSettings} />
          {session && props.running
            ? <button type="button" className="composer-send stop" onClick={props.onStop} disabled={!props.canStop || isPending(props.pending, actionKey.taskStop(session.id))} aria-busy={isPending(props.pending, actionKey.taskStop(session.id))} aria-label="停止任务" title={isPending(props.pending, actionKey.taskStop(session.id)) ? '正在停止…' : '停止任务'}><Icon name="stop" size={16} /></button>
            : <button type="submit" className="composer-send" disabled={!props.canSendMessage || creating || binding || props.addingFiles || (!props.draft.trim() && !props.images.length && !props.files.length)} aria-busy={creating} aria-label="发送消息" title="发送（Enter，Shift+Enter 换行）"><Icon name="arrow-up" size={18} /></button>}
        </div>
      </div>
    </form>
    {welcome && <div className="composer-workspace-row" role="group" aria-label="会话工作区">{workspaceContext}</div>}
    {shownImagePreview && <ImagePreviewDialog image={shownImagePreview.image} returnFocus={shownImagePreview.trigger} onClose={() => setImagePreview(null)}
      imageIndex={previewIndex} imageCount={props.images.length}
      onPrevious={previewIndex > 0 ? () => setImagePreview({ ...shownImagePreview, image: props.images[previewIndex - 1] }) : undefined}
      onNext={previewIndex < props.images.length - 1 ? () => setImagePreview({ ...shownImagePreview, image: props.images[previewIndex + 1] }) : undefined} />}
  </div>
}
