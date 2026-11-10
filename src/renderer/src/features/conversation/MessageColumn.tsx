import React from 'react'
import type { AuditSummary, FileAttachment, ImageAttachment, RunHistoryItem, Session, VerificationLogPage } from '../../../../shared/api'
import { ExecutionResultList } from '../../execution-result'
import { ToolActivityList } from '../../tool-activity'
import { Markdown } from '../../markdown-view'
import { ErrorNote } from '../../error-note'
import { Icon } from '../../components/icons'
import { copyText } from '../../clipboard'
import { type Issue } from '../../action-state'
import { phaseHint, type Phase } from '../../load-phase'
import { isImeComposing } from '../../a11y/regions'
import type { ExecutionResults } from '../../execution-result'
import type { ToolActivities } from '../../tool-activity'
import type { LiveView } from '../../live-turn'
import { RunTimelineView } from '../runs/RunTimeline'
import { ReviewPanel, type ManagedWorkspacePanel } from '../review/ReviewPanel'
import type { RunTimeline } from '../../state/run-events'
import type { ChangeDiffPage, RecoveryRunSummary, RecoverySummary, RevertOutcome, SessionChangeSummary, WorkspaceChanges } from '../../../../shared/api'

export function messageLabel(message: LiveView): string {
  if (message.role === 'user') return message.state === 'failed' ? '你 · 发送失败' : message.state === 'pending' ? '你 · 正在发送' : '你'
  if (message.role === 'assistant') return message.state === 'streaming' ? 'KAgent · 正在回复'
    : message.state === 'unpersisted' ? 'KAgent · 本次输出未保存到历史' : 'KAgent'
  return message.role === 'tool' ? '工具记录' : '系统'
}

/** Live non-assistant rows retain their visible status labels. */
function needsVisibleLabel(message: LiveView): boolean {
  return message.state !== 'saved'
}

function clockTime(value: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function formatMessageTime(value: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const datePart = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  return `${datePart} ${clockTime(value)}`
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 1) return '<1秒'
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  if (!minutes) return `${seconds}秒`
  if (!remainder) return `${minutes}分钟`
  return `${minutes}分钟 ${remainder}秒`
}

/** Match each visible turn with the run that produced it. Messages do not
 * persist a run id, so keep matching inside each run's own time window. The
 * next run also bounds interrupted records whose end timestamp is unavailable. */
function messageByRun(messages: LiveView[], runs: RunHistoryItem[]): Record<string, string | undefined> {
  const available = [...runs].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))
  const result: Record<string, string | undefined> = {}
  const usedMessages = new Set<string>()

  const candidates = messages.filter(message => message.role === 'assistant' || message.role === 'user')
  for (let runIndex = 0; runIndex < available.length; runIndex += 1) {
    const run = available[runIndex]
    const start = Date.parse(run.startedAt)
    const recordedEnd = run.endedAt ? Date.parse(run.endedAt) : Number.NaN
    const nextStart = runIndex + 1 < available.length ? Date.parse(available[runIndex + 1].startedAt) : Number.NaN
    // A missing end is common for interrupted records. Bound it by the next
    // run's start so a later answer cannot be attributed to the old run.
    const end = Number.isFinite(recordedEnd) ? recordedEnd : nextStart
    const inRunWindow = (message: LiveView): boolean => {
      const value = Date.parse(message.startedAt ?? message.createdAt)
      if (!Number.isFinite(value) || !Number.isFinite(start)) return false
      if (value < start) return false
      return !Number.isFinite(end) || (Number.isFinite(recordedEnd) ? value <= end : value < end)
    }
    // A successful run normally has an assistant row created at completion.
    // Prefer that row so the timeline appears below the answer it produced.
    let message = candidates.find(item => item.role === 'assistant' && item.requestId === run.requestId && !usedMessages.has(item.id))
      ?? candidates.find(item => item.role === 'assistant' && !item.requestId && !usedMessages.has(item.id) && inRunWindow(item))
    // Failed, cancelled, or approval-blocked runs may have no assistant text;
    // attach their evidence to the user prompt that started the run instead.
    if (!message) message = candidates.find(item => item.role === 'user' && item.requestId === run.requestId && !usedMessages.has(item.id))
      ?? candidates.find(item => item.role === 'user' && !item.requestId && !usedMessages.has(item.id) && inRunWindow(item))
    if (message) {
      usedMessages.add(message.id)
      result[run.id] = message.id
    }
  }

  return result
}

/** Return the timeline attached to each assistant reply (or failed user turn). */
export function timelineByMessage(messages: LiveView[], runs: RunHistoryItem[], timelines: RunTimeline[]): Record<string, RunTimeline | undefined> {
  const messageRuns = messageByRun(messages, runs)
  const timelineByRun = new Map(timelines.map(timeline => [timeline.runId, timeline]))
  for (const run of runs) {
    if (!timelineByRun.has(run.id)) timelineByRun.set(run.id, {
      runId: run.id, requestId: run.requestId, lastSeq: 0, status: run.status as RunTimeline['status'], entries: [],
    })
  }
  const result: Record<string, RunTimeline | undefined> = {}
  for (const [runId, messageId] of Object.entries(messageRuns)) {
    const timeline = timelineByRun.get(runId)
    if (messageId && timeline) result[messageId] = timeline
  }
  // The durable list can lag the stream. Request identity still attaches live
  // facts to the right turn even when the timeline status is not known yet.
  const mappedRunIds = new Set(Object.keys(messageRuns))
  for (const timeline of timelines) {
    if (mappedRunIds.has(timeline.runId) || !timeline.requestId) continue
    const message = messages.find(item => item.role === 'assistant' && item.requestId === timeline.requestId && !result[item.id])
      ?? messages.find(item => item.role === 'user' && item.requestId === timeline.requestId && !result[item.id])
    if (message) result[message.id] = timeline
  }
  return result
}

function recoveryByMessage(messages: LiveView[], runs: RunHistoryItem[], recovery: RecoverySummary | null): Record<string, RecoveryRunSummary[]> {
  if (!recovery?.runs.length) return {}
  const messageRuns = messageByRun(messages, runs)
  const result: Record<string, RecoveryRunSummary[]> = {}
  for (const item of recovery.runs) {
    const messageId = messageRuns[item.runId]
    if (!messageId) continue
    result[messageId] = [...(result[messageId] ?? []), item]
  }
  return result
}

function RecoveryNotice({ run, onContinue }: { run: RecoveryRunSummary; onContinue: (runId: string) => void }): React.JSX.Element {
  return <details className="message-recovery tech">
    <summary>运行未完成 · 核对与继续</summary>
    <strong>上次运行未完成（{run.status === 'interrupted' ? '已中断' : '失败'}）。</strong>
    {run.changes.length > 0 && <div>{run.changes.map(change => <div key={change.changeId}>{change.relativePath}：
      {change.check === 'matches-after' ? '与写后一致（已应用）' : change.check === 'matches-before' ? '与写前一致（未应用）' : change.check === 'other' ? '存在其他改动' : '无法核对'}</div>)}</div>}
    {run.voidedApprovals > 0 && <div>作废审批 {run.voidedApprovals} 项，不会自动重放。</div>}
    {run.unknownVerifications > 0 && <div>未知验证结果 {run.unknownVerifications} 项。</div>}
    <button type="button" onClick={() => onContinue(run.runId)}>核对后继续</button>
    <span className="help"> 下一条发送的消息将关联该中断任务。</span>
  </details>
}

function elapsedForMessage(message: LiveView, index: number, messages: LiveView[], now: number): number | null {
  if (message.role !== 'assistant') return null
  if (message.elapsedMs !== undefined && Number.isFinite(message.elapsedMs)) return Math.max(0, message.elapsedMs)
  let startedAt = message.startedAt
  if (!startedAt) {
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
      if (messages[cursor].role === 'user' && messages[cursor].createdAt) {
        startedAt = messages[cursor].createdAt
        break
      }
    }
  }
  if (!startedAt) return null
  const start = Date.parse(startedAt)
  if (!Number.isFinite(start)) return null
  const finishedAt = message.endedAt
    ? Date.parse(message.endedAt)
    : message.state === 'streaming' ? now : Date.parse(message.createdAt)
  if (!Number.isFinite(finishedAt)) return null
  return finishedAt >= start ? finishedAt - start : null
}

function MessageElapsed({ message, index, messages }: { message: LiveView; index: number; messages: LiveView[] }): React.JSX.Element | null {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (message.state !== 'streaming') return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [message.state, message.startedAt])
  const elapsed = elapsedForMessage(message, index, messages, now)
  if (elapsed === null) return null
  const label = `用时 ${formatElapsed(elapsed)}`
  return <div className="message-elapsed" aria-label={label}><span>{label}</span></div>
}

export function CopyMessageButton({ content, onCopy, label = '复制这条回复' }: { content: string; onCopy: (ok: boolean) => void; label?: string }): React.JSX.Element {
  const [copied, setCopied] = React.useState(false)
  const timer = React.useRef<ReturnType<typeof setTimeout>>()
  const mounted = React.useRef(false)

  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      clearTimeout(timer.current)
    }
  }, [])

  const copy = async (): Promise<void> => {
    const ok = await copyText(content)
    onCopy(ok)
    if (!mounted.current || !ok) return
    clearTimeout(timer.current)
    setCopied(true)
    timer.current = setTimeout(() => setCopied(false), 2000)
  }

  const actionLabel = copied ? '已复制' : label
  return <button type="button" className={`message-action${copied ? ' copied' : ''}`} aria-label={actionLabel} title={actionLabel}
    onClick={() => { void copy() }}><Icon name={copied ? 'check' : 'copy'} size={14} /></button>
}

export interface MessageColumnProps {
  session: Session | undefined
  canListMessages: boolean
  canListAudit: boolean
  readLog: ((input: { sessionId: string; runId: string; verificationId: string; offset: number }) => Promise<VerificationLogPage>) | undefined
  run: RunHistoryItem | undefined
  runHistory?: RunHistoryItem[]
  runHistoryError: string | undefined
  executionItems: ExecutionResults[string]
  timelines: RunTimeline[]
  showRunTimelines?: boolean
  changes: SessionChangeSummary[]
  workspace: WorkspaceChanges | null
  onExpandChange: (changeId: string) => Promise<ChangeDiffPage>
  onRevertChange: (changeId: string) => Promise<RevertOutcome>
  onRevertOutcome: (changeId: string, outcome: RevertOutcome) => void
  onLoadWorkspace: () => void
  managed?: ManagedWorkspacePanel
  recovery: RecoverySummary | null
  onContinueRun: (runId: string) => void
  visible: LiveView[]
  messagePhase: Phase
  contextAdjusted: boolean
  toolItems: ToolActivities[string]
  audit: AuditSummary | undefined
  auditPhase: Phase
  auditError: Issue | null
  auditSyncError: Issue | null
  canRetryAuditSync: boolean
  running: boolean
  onCopyLink: (ok: boolean) => void
  projectRoot?: string
  onOpenFile?: (path: string) => void
  onRevealFile?: (path: string) => void
  onCopyMessage: (ok: boolean) => void
  onResendMessage?: (content: string, images?: ImageAttachment[], files?: FileAttachment[]) => boolean
  onRetryMessages: () => void
  onRetryRunHistory: () => void
  onRetryAuditSync: () => void
  onOpenHistory?: () => void
}

/** Message flow and task evidence; session-wide controls live outside the stream. */
export function MessageColumn(props: MessageColumnProps): React.JSX.Element {
  const { session } = props
  const timelinesByMessage = React.useMemo(
    () => props.showRunTimelines ? timelineByMessage(props.visible, props.runHistory ?? [], props.timelines) : {},
    [props.showRunTimelines, props.visible, props.runHistory, props.timelines]
  )
  const recoveryMessages = React.useMemo(
    () => recoveryByMessage(props.visible, props.runHistory ?? [], props.recovery),
    [props.visible, props.runHistory, props.recovery]
  )
  const attachedRecoveryIds = React.useMemo(
    () => new Set(Object.values(recoveryMessages).flat().map(item => item.runId)),
    [recoveryMessages]
  )
  const [editingId, setEditingId] = React.useState<string | null>(null)
  const [editingText, setEditingText] = React.useState('')
  const editingRef = React.useRef<HTMLTextAreaElement>(null)
  const editButtonRef = React.useRef<HTMLButtonElement | null>(null)

  React.useEffect(() => {
    if (editingId) {
      editingRef.current?.focus()
      editingRef.current?.select()
    } else editButtonRef.current?.focus({ preventScroll: true })
  }, [editingId])

  React.useEffect(() => {
    const field = editingRef.current
    if (!editingId || !field) return
    field.style.height = 'auto'
    field.style.height = `${field.scrollHeight}px`
  }, [editingId, editingText])

  React.useEffect(() => {
    editButtonRef.current = null
    setEditingId(null)
    setEditingText('')
  }, [session?.id])

  function beginEdit(message: LiveView, button: HTMLButtonElement): void {
    editButtonRef.current = button
    setEditingId(message.id)
    setEditingText(message.content)
  }

  function cancelEdit(): void {
    setEditingId(null)
    setEditingText('')
  }

  function submitEdit(message: LiveView): void {
    const content = editingText.trim()
    if ((!content && !message.images?.length && !message.files?.length) || !props.onResendMessage || props.running) return
    if (props.onResendMessage(content, message.images, message.files)) cancelEdit()
  }

  return !session
    ? <div className="welcome">
      <div className="welcome-icon">✳</div>
      <p className="eyebrow">KAGENT WORKSPACE</p>
      <h2>有什么可以帮你？</h2>
      <p>新建会话即可开始对话，也可通过输入框的「＋」添加附件；需要读写工作区文件时，再为当前会话选择工作区。未绑定工作区的会话没有任何文件工具，不会自行读取本地文件。</p>
      <p>使用时，你的消息及任务所需的工作区文件内容可能发送至所配置的模型服务；聊天记录保存在本地。请仅选择你愿意共享的工作区和内容。</p>
      <div className="welcome-note"><span>◇</span><div><strong>你的工作，由你掌控</strong><p>绑定工作区后才启用文件工具；默认每次修改都需你批准，也可显式切换为智能授权或完全访问。</p></div></div>
    </div>
    : <div className="message-column">
      {!props.canListMessages && <p className="help">消息历史接口尚未接入。</p>}
      {props.visible.length
        ? <>{props.visible.map((message, index) => {
          const time = formatMessageTime(message.createdAt)
          const assistant = message.role === 'assistant'
          const user = message.role === 'user'
          const editing = user && editingId === message.id
          return <article className={`message ${message.role} live-${message.state}${editing ? ' editing' : ''}`} key={message.id}
            data-prompt-id={user ? message.id : undefined}>
            <div className="message-body">
              <div className={assistant || !needsVisibleLabel(message) ? 'message-label sr-only' : 'message-label'}>{messageLabel(message)}</div>
              {assistant && <MessageElapsed message={message} index={index} messages={props.visible} />}
              {assistant && message.reasoning && <details className="message-reasoning" open>
                <summary>{message.state === 'streaming' && !message.content ? '正在思考' : '思考过程'}</summary>
                <div className="message-reasoning-content">{message.reasoning}</div>
              </details>}
              {user && !!message.images?.length && <div className="message-images">{message.images.map((image, index) => <img key={index} src={image.dataUrl} alt={image.name} />)}</div>}
              {!!message.files?.length && <div className="message-files">{message.files.map((file, index) => <details className="attachment-file-preview" key={`${file.name}-${index}`}><summary><Icon name="file" size={16} /><span className="truncate" title={file.name}>{file.name}</span></summary><pre>{file.content}</pre></details>)}</div>}
              {(message.content || assistant || editing) && <div className={`message-content${editing ? ' message-edit-content' : ''}`}>
                {assistant
                  ? <Markdown key={session?.id} text={message.content} onCopyLink={props.onCopyLink}
                    projectRoot={props.projectRoot} onOpenFile={props.onOpenFile} onRevealFile={props.onRevealFile} />
                  : editing
                    ? <form className="message-edit" onSubmit={event => { event.preventDefault(); submitEdit(message) }}>
                      <textarea ref={editingRef} value={editingText} onChange={event => setEditingText(event.target.value)}
                        onKeyDown={event => {
                          if (isImeComposing(event.nativeEvent)) return
                          if (event.key === 'Escape') { event.preventDefault(); cancelEdit() }
                          if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submitEdit(message) }
                        }} rows={2} aria-label="编辑消息内容" />
                      <div className="message-edit-actions">
                        <button type="button" className="message-edit-cancel" aria-label="取消编辑" onClick={cancelEdit}>取消</button>
                        <button type="submit" className="message-edit-send" aria-label="发送编辑后的消息" title={props.running ? '当前任务结束后可发送' : '发送（Enter，Shift+Enter 换行）'} disabled={(!editingText.trim() && !message.images?.length && !message.files?.length) || props.running}>发送</button>
                      </div>
                    </form>
                    : message.content}
              </div>}
              {assistant && message.state === 'unpersisted' && <p className="message-label">本次输出未保存到历史</p>}
              {(recoveryMessages[message.id] ?? []).map(run => <RecoveryNotice key={run.runId} run={run} onContinue={props.onContinueRun} />)}
              {user && <div className="message-meta" hidden={editing}>
                {time && <time dateTime={message.createdAt}>{time}</time>}
                {message.state !== 'pending' && <button type="button" className="message-action" aria-label="编辑这条消息" title="编辑这条消息" onClick={event => beginEdit(message, event.currentTarget)} disabled={!props.onResendMessage || (editingId !== null && !editing)}><Icon name="edit" size={14} /></button>}
                {!!message.content && <CopyMessageButton content={message.content} label="复制这条消息" onCopy={props.onCopyMessage} />}
              </div>}
              {assistant && message.state === 'saved' && <div className="message-actions">
                <CopyMessageButton content={message.content} onCopy={props.onCopyMessage} />
                {time && <time dateTime={message.createdAt}>{time}</time>}
              </div>}
              {props.showRunTimelines && <RunTimelineView timeline={timelinesByMessage[message.id]}
                run={props.runHistory?.find(run => run.id === timelinesByMessage[message.id]?.runId)}
                sessionId={session.id} readLog={props.readLog} />}
            </div>
          </article>
        })}
          </>
        : props.messagePhase === 'loading'
          ? <p className="help">正在加载消息…</p>
          : props.messagePhase === 'error'
            ? <div className="alert" role="alert"><div className="alert-body"><p>消息加载失败。请点击「重试」；若持续失败，请重新打开该会话。</p></div><button type="button" className="alert-action" onClick={props.onRetryMessages} aria-label="重试加载消息">重试</button></div>
            : <div className="empty-conversation"><div className="welcome-icon small">✳</div><h2>准备好开始了吗？</h2><p>描述你的目标，KAgent 将在此显示会话内容。</p></div>}
      {props.recovery?.runs.filter(item => !attachedRecoveryIds.has(item.runId)).map(run => <RecoveryNotice key={run.runId} run={run} onContinue={props.onContinueRun} />)}
      {props.runHistoryError && <div className="alert" role="alert">{props.runHistoryError}<button type="button" onClick={props.onRetryRunHistory}>重试</button></div>}
      {!!props.executionItems.length && <details className="tech message-tech"><summary>技术详情 · 执行结果</summary>
        <ExecutionResultList items={props.executionItems} />
      </details>}
      <>{props.contextAdjusted && <p className="help context-notice" role="status">已整理本次任务较早的读取内容；完整工具结果仍可在本地展开。</p>}<ToolActivityList items={props.toolItems} /></>
      {/* The review ledger follows the conversation, like the file cards of the
          reference app: the answer first, then the evidence to check. */}
      <ReviewPanel key={session.id} sessionId={session.id} hasWorkspace={Boolean(session.workspace)} running={props.running} changes={props.changes}
        workspace={props.workspace} onExpandChange={props.onExpandChange} onRevert={props.onRevertChange}
        onOutcome={props.onRevertOutcome} onLoadWorkspace={props.onLoadWorkspace} managed={props.managed} />
      {(props.auditSyncError || props.auditError) && <section aria-label="操作记录异常">
        {props.auditSyncError && <div className="audit-sync"><ErrorNote issue={props.auditSyncError} />{props.canRetryAuditSync && <button type="button" className="empty-retry" onClick={props.onRetryAuditSync}>重试同步</button>}</div>}
        {props.auditError && <ErrorNote issue={props.auditError} />}
        {props.onOpenHistory && <button type="button" className="secondary small" onClick={props.onOpenHistory}>查看操作记录</button>}
      </section>}
      {!props.auditSyncError && !props.auditError && (props.run?.status === 'failed' || props.run?.status === 'interrupted') && props.onOpenHistory &&
        <button type="button" className="secondary small" onClick={props.onOpenHistory}>查看操作记录</button>}
      {props.running && <div className="working"><span className="running-dot" /> 任务进行中</div>}
    </div>
}
