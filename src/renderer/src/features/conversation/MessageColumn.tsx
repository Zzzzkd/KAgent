import React from 'react'
import type { AuditSummary, FileAttachment, ImageAttachment, RunHistoryItem, Session, VerificationLogPage } from '../../../../shared/api'
import { ExecutionResultList } from '../../execution-result'
import { ToolActivityList } from '../../tool-activity'
import { Markdown } from '../../markdown-view'
import { MessageReasoning } from './MessageReasoning'
import { TurnActivity } from './TurnActivity'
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
import type { ManagedWorkspacePanel } from '../review/ReviewPanel'
import { ChangeCard } from '../review/ChangeCard'
import type { RunTimeline } from '../../state/run-events'
import type { ChangeDiffPage, RecoveryRunSummary, RecoverySummary, RevertOutcome, SessionChangeSummary, WorkspaceChanges } from '../../../../shared/api'
import type { FileOutputRecordInput, FileOutputView } from '../../../../shared/file-output'
import { OutputReceipts } from '../outputs/OutputReceipts'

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
  const datePart = `${date.getMonth() + 1}/${date.getDate()}`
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
  if (runs.length === 0 && timelines.length === 0) return {}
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

interface TurnChanges { runId: string; changes: SessionChangeSummary[] }

/** Use the same run identity for timelines and change evidence. An unassociated
 * record remains explicit instead of being attributed to the latest reply. */
function groupTurnChanges(changes: SessionChangeSummary[], timelines: Record<string, RunTimeline | undefined>): {
  byMessage: Record<string, TurnChanges>; unmatched: SessionChangeSummary[]
} {
  const messageByRunId = new Map(Object.entries(timelines)
    .filter((entry): entry is [string, RunTimeline] => Boolean(entry[1]))
    .map(([messageId, timeline]) => [timeline.runId, messageId]))
  const byMessage: Record<string, TurnChanges> = {}
  const unmatched: SessionChangeSummary[] = []
  const seen = new Set<string>()
  for (const change of changes) {
    if (change.status !== 'applied' || seen.has(change.changeId)) continue
    seen.add(change.changeId)
    const messageId = messageByRunId.get(change.runId)
    if (!messageId) {
      // This is only a subset of the conversation; a session-wide net count
      // could include edits already shown under other replies.
      unmatched.push({ ...change, sessionFileStats: null })
      continue
    }
    const turn = byMessage[messageId] ?? (byMessage[messageId] = { runId: change.runId, changes: [] })
    turn.changes.push(change)
  }
  return { byMessage, unmatched }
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

type ElapsedMessage = Pick<LiveView, 'state' | 'elapsedMs' | 'startedAt' | 'endedAt' | 'createdAt'>

function elapsedForMessage(message: ElapsedMessage, previousUserAt: string | undefined, now: number): number | null {
  if (message.elapsedMs !== undefined && Number.isFinite(message.elapsedMs)) return Math.max(0, message.elapsedMs)
  const startedAt = message.startedAt || previousUserAt
  if (!startedAt) return null
  const start = Date.parse(startedAt)
  if (!Number.isFinite(start)) return null
  const finishedAt = message.endedAt
    ? Date.parse(message.endedAt)
    : message.state === 'streaming' ? now : Date.parse(message.createdAt)
  if (!Number.isFinite(finishedAt)) return null
  return finishedAt >= start ? finishedAt - start : null
}

const MessageElapsed = React.memo(function MessageElapsed({ previousUserAt, ...message }: ElapsedMessage & { previousUserAt: string | undefined }): React.JSX.Element | null {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (message.state !== 'streaming') return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [message.state, message.startedAt])
  const elapsed = elapsedForMessage(message, previousUserAt, now)
  if (elapsed === null) return null
  const label = `用时 ${formatElapsed(elapsed)}`
  return <div className="message-elapsed" aria-label={label}><span>{label}</span></div>
})

export const CopyMessageButton = React.memo(function CopyMessageButton({ content, onCopy, label = '复制这条回复' }: { content: string; onCopy: (ok: boolean) => void; label?: string }): React.JSX.Element {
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
})

const MessageEditButton = React.memo(function MessageEditButton({ messageId, content, disabled, onBeginEdit }: {
  messageId: string
  content: string
  disabled: boolean
  onBeginEdit: (messageId: string, content: string, button: HTMLButtonElement) => void
}): React.JSX.Element {
  return <button type="button" className="message-action" aria-label="编辑这条消息" title="编辑这条消息"
    onClick={event => onBeginEdit(messageId, content, event.currentTarget)} disabled={disabled}><Icon name="edit" size={14} /></button>
})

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
  fileOutputs?: FileOutputView[]
  fileOutputsError?: string
  onRetryFileOutputs?: () => void
  onRevealFileOutput?: (input: FileOutputRecordInput) => Promise<void>
  onRestoreFileOutput?: (input: FileOutputRecordInput) => Promise<void>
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
  onResendMessage?: (content: string, images?: ImageAttachment[], files?: FileAttachment[]) => boolean | Promise<boolean>
  onRetryMessages: () => void
  onRetryRunHistory: () => void
  onRetryAuditSync: () => void
  onOpenHistory?: () => void
  onOpenReview?: (runId?: string, changeId?: string) => void
}

type MessageRowActions = Pick<MessageColumnProps,
  'readLog' | 'onCopyLink' | 'onCopyMessage' | 'onOpenFile' | 'onRevealFile' |
  'onOpenReview' | 'onContinueRun' | 'onRevealFileOutput' | 'onRestoreFileOutput'>

interface MessageEditor {
  text: string
  submitting: boolean
  fieldRef: React.RefObject<HTMLTextAreaElement>
  onChange: (text: string) => void
  onCancel: () => void
  onSubmit: (message: LiveView) => Promise<void>
}

interface MessageRowProps {
  message: LiveView
  sessionId: string
  workspace: string
  projectRoot: string | undefined
  previousUserAt: string | undefined
  running: boolean
  showRunTimelines: boolean | undefined
  canEdit: boolean
  editor: MessageEditor | undefined
  onBeginEdit: (messageId: string, content: string, button: HTMLButtonElement) => void
  actions: MessageRowActions
  changes: SessionChangeSummary[] | undefined
  timeline: RunTimeline | undefined
  run: RunHistoryItem | undefined
  outputs: FileOutputView[] | undefined
  recovery: RecoveryRunSummary[] | undefined
}

function sameItems<T>(previous: T[] | undefined, next: T[] | undefined): boolean {
  return previous === next || Boolean(previous && next && previous.length === next.length && previous.every((item, index) => item === next[index]))
}

function sameFields<T extends object>(previous: T, next: T): boolean {
  const keys = Object.keys(previous) as (keyof T)[]
  return keys.length === Object.keys(next).length && keys.every(key => Object.prototype.hasOwnProperty.call(next, key) && Object.is(previous[key], next[key]))
}

function sameMessage(previous: LiveView, next: LiveView): boolean {
  if (previous === next) return true
  const keys = Object.keys(previous) as (keyof LiveView)[]
  if (keys.length !== Object.keys(next).length) return false
  return keys.every(key => {
    if (!Object.prototype.hasOwnProperty.call(next, key)) return false
    if (key === 'images') return previous.images === next.images || Boolean(previous.images && next.images &&
      previous.images.length === next.images.length && previous.images.every((image, index) => sameFields(image, next.images![index])))
    if (key === 'files') return previous.files === next.files || Boolean(previous.files && next.files &&
      previous.files.length === next.files.length && previous.files.every((file, index) => sameFields(file, next.files![index])))
    return Object.is(previous[key], next[key])
  })
}

function sameTimeline(previous: RunTimeline | undefined, next: RunTimeline | undefined): boolean {
  if (previous === next) return true
  if (!previous || !next) return false
  const keys = Object.keys(previous) as (keyof RunTimeline)[]
  return keys.length === Object.keys(next).length && keys.every(key => Object.prototype.hasOwnProperty.call(next, key) && (key === 'entries'
    ? sameItems(previous.entries, next.entries) : Object.is(previous[key], next[key])))
}

/** History views are copied on every live delta. Compare their values while
 * keeping every evidence item, editor and action capability in the boundary. */
const MessageRow = React.memo(function MessageRow({ message, sessionId, workspace, projectRoot, previousUserAt,
  running, showRunTimelines, canEdit, editor, onBeginEdit, actions, changes, timeline, run, outputs, recovery }: MessageRowProps): React.JSX.Element {
  const time = formatMessageTime(message.createdAt)
  const assistant = message.role === 'assistant'
  const user = message.role === 'user'
  const editing = Boolean(editor)
  const elapsedData = message.elapsedMs !== undefined || Boolean(message.startedAt || previousUserAt || message.createdAt)
  const hasActivity = Boolean(changes || run?.verifications.length)
  const changing = running && (message.state === 'streaming' ||
    Boolean(hasActivity && ['queued', 'running', 'awaiting_approval', 'verifying', 'cancelling'].includes(timeline?.status ?? '')))
  const activity = hasActivity && <TurnActivity key={`${sessionId}:${timeline?.runId}`} changes={changes ?? []}
    verifications={run?.verifications} running={changing} projectRoot={projectRoot || workspace}
    onOpenFile={actions.onOpenFile} onOpenReview={actions.onOpenReview ? changeId => actions.onOpenReview?.(timeline?.runId, changeId) : undefined} />
  return <><article className={`message ${message.role} live-${message.state}${editing ? ' editing' : ''}`}
    data-prompt-id={user ? message.id : undefined}>
    <div className="message-body">
      <div className={assistant || !needsVisibleLabel(message) ? 'message-label sr-only' : 'message-label'}>{messageLabel(message)}</div>
      {assistant && elapsedData && <MessageElapsed state={message.state} elapsedMs={message.elapsedMs} startedAt={message.startedAt}
        endedAt={message.endedAt} createdAt={message.createdAt} previousUserAt={previousUserAt} />}
      {assistant && message.reasoning && <MessageReasoning text={message.reasoning}
        thinking={message.state === 'streaming' && !message.content} onCopyLink={actions.onCopyLink}
        projectRoot={projectRoot} onOpenFile={actions.onOpenFile} onRevealFile={actions.onRevealFile} />}
      {assistant && hasActivity && <div className="turn-change-evidence" data-run-id={timeline?.runId}>{activity}</div>}
      {user && !!message.images?.length && <div className="message-images">{message.images.map((image, index) => <img key={index} src={image.dataUrl} alt={image.name} />)}</div>}
      {!!message.files?.length && <div className="message-files">{message.files.map((file, index) => <details className="attachment-file-preview" key={`${file.name}-${index}`}><summary><Icon name="file" size={16} /><span className="truncate" title={file.name}>{file.name}</span></summary><pre>{file.content}</pre></details>)}</div>}
      {(message.content || assistant || editing) && <div className={`message-content${editing ? ' message-edit-content' : ''}`}>
        {assistant
          ? <Markdown key={sessionId} text={message.content} onCopyLink={actions.onCopyLink}
            projectRoot={projectRoot} onOpenFile={actions.onOpenFile} onRevealFile={actions.onRevealFile} />
          : editor
            ? <form className="message-edit" aria-busy={editor.submitting} onSubmit={event => { event.preventDefault(); void editor.onSubmit(message) }}>
              <textarea ref={editor.fieldRef} value={editor.text} readOnly={editor.submitting} onChange={event => editor.onChange(event.target.value)}
                onKeyDown={event => {
                  if (isImeComposing(event.nativeEvent)) return
                  if (event.key === 'Escape') { event.preventDefault(); editor.onCancel() }
                  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void editor.onSubmit(message) }
                }} rows={2} aria-label="编辑消息内容" />
              <div className="message-edit-actions">
                <button type="button" className="message-edit-cancel" aria-label="取消编辑" onClick={editor.onCancel}>取消</button>
                <button type="submit" className="message-edit-send" aria-label="发送编辑后的消息" title={running ? '当前任务结束后可发送' : '发送（Enter，Shift+Enter 换行）'} disabled={(!editor.text.trim() && !message.images?.length && !message.files?.length) || running || editor.submitting}>发送</button>
              </div>
            </form>
            : message.content}
      </div>}
      {assistant && message.state === 'unpersisted' && <p className="message-label">本次输出未保存到历史</p>}
      {!!outputs?.length && <OutputReceipts outputs={outputs} onReveal={actions.onRevealFileOutput} onRestore={actions.onRestoreFileOutput} />}
      {recovery?.map(run => <RecoveryNotice key={run.runId} run={run} onContinue={actions.onContinueRun} />)}
      {user && <div className="message-meta" hidden={editing}>
        {time && <time dateTime={message.createdAt}>{time}</time>}
        {message.state !== 'pending' && <MessageEditButton messageId={message.id} content={message.content} onBeginEdit={onBeginEdit} disabled={!canEdit} />}
        {!!message.content && <CopyMessageButton content={message.content} label="复制这条消息" onCopy={actions.onCopyMessage} />}
      </div>}
      {assistant && message.state === 'saved' && <div className="message-actions">
        <CopyMessageButton content={message.content} onCopy={actions.onCopyMessage} />
        {time && <time dateTime={message.createdAt}>{time}</time>}
      </div>}
      {showRunTimelines && <RunTimelineView timeline={timeline} run={run} sessionId={sessionId} readLog={actions.readLog} />}
    </div>
  </article>
  {user && hasActivity && <section className="message-turn-changes" aria-label="本轮操作" data-run-id={timeline?.runId}>{activity}</section>}</>
}, (previous, next) => {
  const keys = Object.keys(previous) as (keyof MessageRowProps)[]
  return keys.length === Object.keys(next).length && keys.every(key => {
    if (!Object.prototype.hasOwnProperty.call(next, key)) return false
    if (key === 'message') return sameMessage(previous.message, next.message)
    if (key === 'timeline') return sameTimeline(previous.timeline, next.timeline)
    if (key === 'changes') return sameItems(previous.changes, next.changes)
    if (key === 'outputs') return sameItems(previous.outputs, next.outputs)
    if (key === 'recovery') return sameItems(previous.recovery, next.recovery)
    return Object.is(previous[key], next[key])
  })
})

const useCommittedEffect = typeof window === 'undefined' ? React.useEffect : React.useLayoutEffect

/** Message flow and task evidence; session-wide controls live outside the stream. */
export function MessageColumn(props: MessageColumnProps): React.JSX.Element {
  const { session } = props
  // Parent render callbacks often change identity with each token. Only bridge
  // actions through the latest committed props; optional capabilities still
  // change the row props so controls appear and disable immediately.
  const actionsRef = React.useRef(props)
  useCommittedEffect(() => { actionsRef.current = props })
  const actions = React.useMemo<MessageRowActions>(() => ({
    onCopyLink: ok => actionsRef.current.onCopyLink(ok),
    onCopyMessage: ok => actionsRef.current.onCopyMessage(ok),
    onContinueRun: runId => actionsRef.current.onContinueRun(runId),
    onOpenFile: props.onOpenFile ? path => actionsRef.current.onOpenFile?.(path) : undefined,
    onRevealFile: props.onRevealFile ? path => actionsRef.current.onRevealFile?.(path) : undefined,
    onOpenReview: props.onOpenReview ? (runId, changeId) => actionsRef.current.onOpenReview?.(runId, changeId) : undefined,
    onRevealFileOutput: props.onRevealFileOutput ? async input => { await actionsRef.current.onRevealFileOutput?.(input) } : undefined,
    onRestoreFileOutput: props.onRestoreFileOutput ? async input => { await actionsRef.current.onRestoreFileOutput?.(input) } : undefined,
    readLog: props.readLog ? input => actionsRef.current.readLog!(input) : undefined,
  }), [Boolean(props.onOpenFile), Boolean(props.onRevealFile), Boolean(props.onOpenReview),
    Boolean(props.onRevealFileOutput), Boolean(props.onRestoreFileOutput), Boolean(props.readLog)])
  // Resolve the preceding prompt once. Searching backward inside every reply
  // makes each streaming delta quadratic when older messages lack timestamps.
  const previousUserTimes = React.useMemo(() => {
    let previousUserAt: string | undefined
    return props.visible.map(message => {
      const startedAt = previousUserAt
      if (message.role === 'user' && message.createdAt) previousUserAt = message.createdAt
      return startedAt
    })
  }, [props.visible])
  const runs = React.useMemo(() => {
    const history = props.runHistory ?? []
    return props.run && !history.some(run => run.id === props.run!.id) ? [...history, props.run] : history
  }, [props.runHistory, props.run])
  const runById = React.useMemo(() => new Map(runs.map(run => [run.id, run])), [runs])
  const timelinesByMessage = React.useMemo(
    () => timelineByMessage(props.visible, runs, props.timelines),
    [props.visible, runs, props.timelines]
  )
  const turnChanges = React.useMemo(
    () => groupTurnChanges(props.changes, timelinesByMessage),
    [props.changes, timelinesByMessage]
  )
  const recoveryMessages = React.useMemo(
    () => recoveryByMessage(props.visible, runs, props.recovery),
    [props.visible, runs, props.recovery]
  )
  const outputMessages = React.useMemo(() => {
    const byRun = new Map(Object.entries(timelinesByMessage).filter((entry): entry is [string, RunTimeline] => Boolean(entry[1]))
      .map(([messageId, timeline]) => [timeline.runId, messageId]))
    const byMessage: Record<string, FileOutputView[]> = {}
    const unmatched: FileOutputView[] = []
    for (const output of props.fileOutputs ?? []) {
      if (output.sessionId !== session?.id) continue
      const messageId = output.runId ? byRun.get(output.runId) : undefined
      if (messageId) (byMessage[messageId] ??= []).push(output)
      else unmatched.push(output)
    }
    return { byMessage, unmatched }
  }, [props.fileOutputs, timelinesByMessage, session?.id])
  const attachedRecoveryIds = React.useMemo(
    () => new Set(Object.values(recoveryMessages).flat().map(item => item.runId)),
    [recoveryMessages]
  )
  const [editingId, setEditingId] = React.useState<string | null>(null)
  const [editingText, setEditingText] = React.useState('')
  const [submittingEdit, setSubmittingEdit] = React.useState(false)
  const editingRef = React.useRef<HTMLTextAreaElement>(null)
  const editButtonRef = React.useRef<HTMLButtonElement | null>(null)
  const editRevision = React.useRef(0)
  const editSubmission = React.useRef<object | null>(null)
  const currentSessionId = React.useRef(session?.id)
  currentSessionId.current = session?.id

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
    editRevision.current++
    editSubmission.current = null
    editButtonRef.current = null
    setEditingId(null)
    setEditingText('')
    setSubmittingEdit(false)
    return () => { editRevision.current++; editSubmission.current = null }
  }, [session?.id])

  const beginEdit = React.useCallback((messageId: string, content: string, button: HTMLButtonElement): void => {
    editRevision.current++
    editButtonRef.current = button
    setEditingId(messageId)
    setEditingText(content)
  }, [])

  function cancelEdit(): void {
    editRevision.current++
    editSubmission.current = null
    setSubmittingEdit(false)
    setEditingId(null)
    setEditingText('')
  }

  async function submitEdit(message: LiveView): Promise<void> {
    const content = editingText.trim()
    if ((!content && !message.images?.length && !message.files?.length) || !props.onResendMessage || props.running || editSubmission.current) return
    const submission = {}
    const revision = editRevision.current
    const owner = session?.id
    editSubmission.current = submission
    setSubmittingEdit(true)
    try {
      const accepted = await props.onResendMessage(content, message.images, message.files)
      // A confirmation can outlive this edit or its session. Only close the
      // editor that initiated it, after the caller actually starts the send.
      if (accepted && editSubmission.current === submission && editRevision.current === revision && currentSessionId.current === owner) cancelEdit()
    } catch {
      // The caller owns send errors; keep the user's edit available to retry.
    } finally {
      if (editSubmission.current === submission) {
        editSubmission.current = null
        setSubmittingEdit(false)
      }
    }
  }

  return !session
    ? <div className="welcome">
      <div className="welcome-icon">✳</div>
      <p className="eyebrow">KAGENT WORKSPACE</p>
      <h2>有什么可以帮你？</h2>
    </div>
    : <div className="message-column">
      {!props.canListMessages && <p className="help">消息历史接口尚未接入。</p>}
      {props.visible.length
        // Keep one session-keyed host so a history switch is reconciled as one
        // subtree while the host remains layout-neutral via display: contents.
        ? <div className="message-list" key={session.id}>{props.visible.map((message, index) => {
          const user = message.role === 'user'
          const editing = user && editingId === message.id
          const timeline = timelinesByMessage[message.id]
          return <MessageRow key={message.id} message={message} sessionId={session.id} workspace={session.workspace}
            projectRoot={props.projectRoot} previousUserAt={previousUserTimes[index]} running={props.running}
            showRunTimelines={props.showRunTimelines} canEdit={Boolean(props.onResendMessage) && (editingId === null || editing)}
            editor={editing ? { text: editingText, submitting: submittingEdit, fieldRef: editingRef,
              onChange: setEditingText, onCancel: cancelEdit, onSubmit: submitEdit } : undefined}
            onBeginEdit={beginEdit} actions={actions} changes={turnChanges.byMessage[message.id]?.changes}
            timeline={timeline} run={timeline?.runId ? runById.get(timeline.runId) : undefined}
            outputs={outputMessages.byMessage[message.id]} recovery={recoveryMessages[message.id]} />
        })}
          </div>
        : props.messagePhase === 'loading'
          ? <p className="help">正在加载消息…</p>
          : props.messagePhase === 'error'
            ? <div className="alert" role="alert"><div className="alert-body"><p>消息加载失败。请点击「重试」；若持续失败，请重新打开该会话。</p></div><button type="button" className="alert-action" onClick={props.onRetryMessages} aria-label="重试加载消息">重试</button></div>
            : <div className="empty-conversation"><div className="welcome-icon small">✳</div><h2>准备好开始了吗？</h2></div>}
      {props.recovery?.runs.filter(item => !attachedRecoveryIds.has(item.runId)).map(run => <RecoveryNotice key={run.runId} run={run} onContinue={props.onContinueRun} />)}
      {outputMessages.unmatched.length > 0 && <OutputReceipts outputs={outputMessages.unmatched}
        onReveal={props.onRevealFileOutput} onRestore={props.onRestoreFileOutput} />}
      {props.fileOutputsError && <div className="alert" role="alert">{props.fileOutputsError}
        {props.onRetryFileOutputs && <button type="button" onClick={props.onRetryFileOutputs}>重试</button>}
      </div>}
      {props.runHistoryError && <div className="alert" role="alert">{props.runHistoryError}<button type="button" onClick={props.onRetryRunHistory}>重试</button></div>}
      {!!props.executionItems.length && <details className="tech message-tech"><summary>技术详情 · 执行结果</summary>
        <ExecutionResultList items={props.executionItems} />
      </details>}
      <>{props.contextAdjusted && <p className="help context-notice" role="status">已整理本次任务较早的读取内容；完整工具结果仍可在本地展开。</p>}<ToolActivityList items={props.toolItems} /></>
      {turnChanges.unmatched.length > 0 && <section className="message-unattached-changes" aria-label="未关联回复的改动">
        <p className="help">未关联回复的改动</p>
        <ChangeCard key={session.id} changes={turnChanges.unmatched} scope="session"
          onOpen={changeId => props.onOpenReview?.(undefined, changeId)} />
      </section>}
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
