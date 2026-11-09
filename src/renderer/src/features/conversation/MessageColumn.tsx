import React from 'react'
import type { AuditSummary, RunHistoryItem, Session, VerificationLogPage } from '../../../../shared/api'
import { ExecutionResultList } from '../../execution-result'
import { ToolActivityList } from '../../tool-activity'
import { RunOutcomeCard } from '../../run-view'
import { Markdown } from '../../markdown-view'
import { ErrorNote } from '../../error-note'
import { Icon } from '../../components/icons'
import { copyText } from '../../clipboard'
import { type Issue } from '../../action-state'
import { auditStatus } from '../../audit-status'
import { auditTone, toneClass } from '../../status-tone'
import { phaseHint, type Phase } from '../../load-phase'
import type { ExecutionResults } from '../../execution-result'
import type { ToolActivities } from '../../tool-activity'
import type { LiveView } from '../../live-turn'
import { RunTimelineView } from '../runs/RunTimeline'
import { VerificationPanel } from '../verification/VerificationPanel'
import { ReviewPanel, type ManagedWorkspacePanel } from '../review/ReviewPanel'
import type { RunTimeline } from '../../state/run-events'
import type { ChangeDiffPage, RecoverySummary, RevertOutcome, SessionChangeSummary, WorkspaceChanges } from '../../../../shared/api'

export function messageLabel(message: LiveView): string {
  if (message.role === 'user') return message.state === 'failed' ? '你 · 发送失败' : message.state === 'pending' ? '你 · 正在发送' : '你'
  if (message.role === 'assistant') return message.state === 'streaming' ? 'KAgent · 正在回复'
    : message.state === 'unpersisted' ? 'KAgent · 本次输出未保存到历史' : 'KAgent'
  return message.role === 'tool' ? '工具记录' : '系统'
}

/** A settled turn needs no visible speaker line; only live states are announced. */
function needsVisibleLabel(message: LiveView): boolean {
  return message.state !== 'saved'
}

function clockTime(value: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export interface MessageColumnProps {
  session: Session | undefined
  canListMessages: boolean
  canListAudit: boolean
  readLog: ((input: { sessionId: string; runId: string; verificationId: string; offset: number }) => Promise<VerificationLogPage>) | undefined
  run: RunHistoryItem | undefined
  runHistoryError: string | undefined
  executionItems: ExecutionResults[string]
  timelines: RunTimeline[]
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
  onCopyMessage: (ok: boolean) => void
  onRetryMessages: () => void
  onRetryRunHistory: () => void
  onRetryAuditSync: () => void
}

/** Center column: welcome (no session), the message flow, tool activity and the audit summary. */
export function MessageColumn(props: MessageColumnProps): React.JSX.Element {
  const { session } = props
  return !session
    ? <div className="welcome">
      <div className="welcome-icon">✳</div>
      <p className="eyebrow">KAGENT WORKSPACE</p>
      <h2>有什么可以帮你？</h2>
      <p>新建会话即可开始对话；需要读写本地文件时，再为当前会话选择工作区。未绑定工作区的会话没有任何文件工具，也不会读取本地文件。</p>
      <p>使用时，你的消息及任务所需的工作区文件内容可能发送至所配置的模型服务；聊天记录保存在本地。请仅选择你愿意共享的工作区和内容。</p>
      <div className="welcome-note"><span>◇</span><div><strong>你的工作，由你掌控</strong><p>绑定工作区后才启用文件工具；默认每次修改都需你批准，也可显式切换为智能授权或始终授权。</p></div></div>
    </div>
    : <div className="message-column">
      {props.recovery && props.recovery.runs.length > 0 && <div className="banner" role="status">
        {props.recovery.runs.map(run => <div key={run.runId}>
          <strong>上次运行未完成（{run.status === 'interrupted' ? '已中断' : '失败'}）。</strong>
          {run.changes.length > 0 && <div>{run.changes.map(change => <div key={change.changeId}>{change.relativePath}：
            {change.check === 'matches-after' ? '与写后一致（已应用）' : change.check === 'matches-before' ? '与写前一致（未应用）' : change.check === 'other' ? '存在其他改动' : '无法核对'}</div>)}</div>}
          {run.voidedApprovals > 0 && <div>作废审批 {run.voidedApprovals} 项，不会自动重放。</div>}
          {run.unknownVerifications > 0 && <div>未知验证结果 {run.unknownVerifications} 项。</div>}
          <button type="button" onClick={() => props.onContinueRun(run.runId)}>核对后继续</button>
          <span className="help"> 下一条发送的消息将关联该中断任务。</span>
        </div>)}
      </div>}
      {!props.canListMessages && <p className="help">消息历史接口尚未接入。</p>}
      <RunOutcomeCard sessionId={session.id} run={props.running ? undefined : props.run} readLog={props.readLog} />
      {props.runHistoryError && <div className="alert" role="alert">{props.runHistoryError}<button type="button" onClick={props.onRetryRunHistory}>重试</button></div>}
      <ExecutionResultList items={props.executionItems} />
      <RunTimelineView timelines={props.timelines} />
      <VerificationPanel sessionId={session.id} runId={props.run?.id} verifications={props.run?.verifications ?? []} readLog={props.readLog} />
      {props.visible.length
        ? <>{props.visible.map((message) => <article className={`message ${message.role} live-${message.state}`} key={message.id}>
          <div className="message-body">
            <div className={needsVisibleLabel(message) ? 'message-label' : 'message-label sr-only'}>{messageLabel(message)}</div>
            <div className="message-content">{message.role === 'assistant' ? <Markdown text={message.content} onCopyLink={props.onCopyLink} /> : message.content}</div>
            {message.role === 'assistant' && message.state === 'saved' && <div className="message-actions">
              <button type="button" className="message-action" aria-label="复制这条回复" title="复制这条回复"
                onClick={() => { void copyText(message.content).then(props.onCopyMessage) }}><Icon name="copy" size={14} /></button>
              {clockTime(message.createdAt) && <time className="message-time" dateTime={message.createdAt}>{clockTime(message.createdAt)}</time>}
            </div>}
          </div>
        </article>)}
          <details className="tech message-tech"><summary>技术详情 · 模型文本</summary><p className="help">助手文本由模型生成，未经执行验证；工具调用与审批结果来自执行事件。本页的工具记录与执行结果只保留本次打开期间，重启后以审计记录为准。</p></details></>
        : props.messagePhase === 'loading'
          ? <p className="help">正在加载消息…</p>
          : props.messagePhase === 'error'
            ? <div className="alert" role="alert"><div className="alert-body"><p>消息加载失败。请点击「重试」；若持续失败，请重新打开该会话。</p></div><button type="button" className="alert-action" onClick={props.onRetryMessages} aria-label="重试加载消息">重试</button></div>
            : <div className="empty-conversation"><div className="welcome-icon small">✳</div><h2>准备好开始了吗？</h2><p>描述你的目标，KAgent 将在此显示会话内容。</p></div>}
      <>{props.contextAdjusted && <p className="help context-notice" role="status">已整理本次任务较早的读取内容；完整工具结果仍可在本地展开。</p>}<ToolActivityList items={props.toolItems} /></>
      {/* The review ledger follows the conversation, like the file cards of the
          reference app: the answer first, then the evidence to check. */}
      <ReviewPanel sessionId={session.id} hasWorkspace={Boolean(session.workspace)} changes={props.changes}
        workspace={props.workspace} onExpandChange={props.onExpandChange} onRevert={props.onRevertChange}
        onOutcome={props.onRevertOutcome} onLoadWorkspace={props.onLoadWorkspace} managed={props.managed} />
      <section aria-label="历史审计摘要">
        {props.auditSyncError && <div className="audit-sync"><ErrorNote issue={props.auditSyncError} />{props.canRetryAuditSync && <button type="button" className="empty-retry" onClick={props.onRetryAuditSync}>重试同步</button>}</div>}
        {props.auditError && <ErrorNote issue={props.auditError} />}
        <details className="tech audit-tech"><summary>技术详情 · 审计记录{(props.audit?.toolCalls.length ?? 0) + (props.audit?.approvals.length ?? 0) > 0 ? `（${(props.audit?.toolCalls.length ?? 0) + (props.audit?.approvals.length ?? 0)} 项）` : ''}</summary>
          <p className="help">只记录工具与审批状态，不含文件路径、参数或内容。记录 ID 供排查使用。</p>
          {!props.canListAudit && <p className="help">历史摘要接口尚未接入。</p>}          {!props.audit?.toolCalls.length && !props.audit?.approvals.length && <p className="help">{props.auditPhase === 'loading' ? '正在加载审计记录…' : props.auditPhase === 'error' ? '审计记录加载失败' : '暂无审计记录。'}</p>}
          {props.audit?.toolCalls.map((item) => <div className={`activity-result ${toneClass(auditTone(item.status))}`} key={`tool-${item.id}`}>工具 {item.name} · {auditStatus(item.status)} · {item.createdAt} · 记录 {item.id}</div>)}
          {props.audit?.approvals.map((item) => <div className={`activity-result ${toneClass(auditTone(item.status))}`} key={`approval-${item.id}`}>审批 {item.operation === 'create' ? '新建（create）' : '修改（modify）'} · {auditStatus(item.status, true)} · 决定来源 {item.decidedBy === 'policy' ? '自动' : '人工'} · {item.createdAt} · 审批记录 {item.id} · 工具记录 {item.toolCallId}</div>)}
        </details>
      </section>
      {props.running && <div className="working"><span className="running-dot" /> 任务进行中</div>}
    </div>
}
