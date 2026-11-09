import React, { useEffect, useRef, useState } from 'react'
import type { Session, VerificationApprovalDecision, VerificationApprovalView, RunHistoryItem } from '../../../shared/api'
import { ApprovalDiff, ApprovalIdentity, type ApprovalContent } from '../approval-diff'
import { RunStatusBar, VerificationApprovalCard, type RunView } from '../run-view'
import { ErrorNote } from '../error-note'
import { Icon } from '../components/icons'
import { cycleRegion } from '../a11y/regions'
import { type Issue } from '../action-state'
import { AppSidebar, type ProjectSummary } from '../features/navigation/AppSidebar'
import { SessionMenu } from '../features/navigation/SessionMenu'
import { MessageColumn } from '../features/conversation/MessageColumn'
import { Composer } from '../features/conversation/Composer'
import { type Pending } from '../action-state'
import type { Phase } from '../load-phase'
import type { AuditSummary, ModelProfile } from '../../../shared/api'
import type { FollowState } from '../scroll-follow'
import type { SessionDraft } from '../drafts'
import type { Readiness } from '../model-readiness'
import type { ExecutionResults } from '../execution-result'
import type { ToolActivities } from '../tool-activity'
import type { LiveView } from '../live-turn'
import type { RunTimeline } from '../state/run-events'
import type { ChangeDiffPage, RecoverySummary, RevertOutcome, SessionChangeSummary, WorkspaceChanges } from '../../../shared/api'

export type Approval = ApprovalContent & { id: string; sessionId: string; proposalVersion: string }

export interface AppShellProps {
  connected: boolean
  /** True while the settings page covers the workspace: the shell goes inert. */
  settingsOpen: boolean
  // Sidebar
  sessions: Session[]
  projects: ProjectSummary[]
  query: string
  selectedId: string | undefined
  sessionsPhase: Phase
  pending: Pending
  canCreateSession: boolean
  canDeleteSession: boolean
  onSelectSession: (id: string) => void
  onQueryChange: (query: string) => void
  onPinSession: (session: Session) => void
  onArchiveSession: (session: Session) => void
  onNewSession: () => void
  onDeleteSession: (session: Session) => void
  onRetrySessions: () => void
  onOpenSettings: () => void
  // Main header
  session: Session | undefined
  runView: RunView | undefined
  shownGlobal: Issue | null
  onDismissGlobal: () => void
  // Conversation
  conversationRef: React.RefObject<HTMLDivElement | null>
  onConversationScroll: () => void
  canListMessages: boolean
  canListAudit: boolean
  readLog: ((input: { sessionId: string; runId: string; verificationId: string; offset: number }) => Promise<import('../../../shared/api').VerificationLogPage>) | undefined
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
  managed?: import('../features/review/ReviewPanel').ManagedWorkspacePanel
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
  // Approval
  approval: Approval | undefined
  shownApproval: Issue | null
  decidingApproval: boolean
  canRespondApproval: boolean
  onDecide: (approved: boolean) => void
  // Verification approval
  verificationApproval: VerificationApprovalView | undefined
  onVerificationDecision: ((input: VerificationApprovalDecision) => Promise<void>) | undefined
  // Composer
  draft: string
  sessionDraft: SessionDraft
  readiness: Readiness
  readinessNudge: boolean
  readinessRef: React.RefObject<HTMLDivElement | null>
  follow: FollowState
  branchInfo: import('../../../shared/api').BranchInfo | null | undefined
  workspaceName: string
  modelProfiles: ModelProfile[]
  activeProfile: ModelProfile | undefined
  activeProfileId: string
  shownSession: Issue | null
  canBindWorkspace: boolean
  canSendMessage: boolean
  canStop: boolean
  canSetSessionModel: boolean
  canSetApprovalMode: boolean
  onDraftChange: (text: string) => void
  onRecoverDraft: (index: number) => void
  onSend: (event: React.FormEvent) => void
  onStop: () => void
  onBindWorkspace: () => void
  onGoToLatest: () => void
  onDismissSessionError: () => void
  onChangeSessionModel: (profileId: string) => Promise<void>
  onChangeApprovalMode: (mode: import('../../../shared/api').ApprovalMode) => Promise<void>
}

/** Layout and region routing only: every region renders facts passed down by App. */
export function AppShell(props: AppShellProps): React.JSX.Element {
  const { session } = props
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const shellRef = useRef<HTMLDivElement>(null)
  const title = session?.title || '开始使用 KAgent'
  // The settings page covers the workspace. The shell stays mounted so the
  // entry that opened it survives, but it goes inert: neither the keyboard nor
  // the mouse may reach what is behind the page.
  useEffect(() => {
    const shell = shellRef.current
    if (!shell) return
    if (props.settingsOpen) shell.setAttribute('inert', '')
    else shell.removeAttribute('inert')
  }, [props.settingsOpen])
  return <>
    <div className="app-shell" ref={shellRef} aria-hidden={props.settingsOpen ? 'true' : undefined} onKeyDown={event => {
      if (event.key !== 'F6') return
      event.preventDefault()
      const regions = [
        document.querySelector<HTMLElement>('.session-list'),
        props.conversationRef.current,
        document.querySelector<HTMLElement>('textarea[aria-label="消息内容"]'),
        document.querySelector<HTMLElement>('.approval-body'),
      ].filter((region): region is HTMLElement => Boolean(region) && !region!.closest('[hidden]'))
      const target = cycleRegion(regions, document.activeElement, event.shiftKey)
      target?.focus()
    }}>
      <AppSidebar sessions={props.sessions} projects={props.projects} query={props.query}
        selectedId={props.selectedId} sessionsPhase={props.sessionsPhase} pending={props.pending}
        connected={props.connected} canCreate={props.canCreateSession} canDelete={props.canDeleteSession}
        collapsed={sidebarCollapsed} onToggleCollapsed={() => setSidebarCollapsed(current => !current)}
        onSelect={props.onSelectSession} onNew={props.onNewSession} onDelete={props.onDeleteSession}
        onRetrySessions={props.onRetrySessions} onOpenSettings={props.onOpenSettings}
        onQueryChange={props.onQueryChange} onPin={props.onPinSession} onArchive={props.onArchiveSession} />
      <main className="main-panel">
        <header className="topbar" data-window-drag>
          <div className="topbar-title" data-window-no-drag>
            <button type="button" className="title-button" aria-haspopup="listbox" aria-expanded={menuOpen}
              title={title} onClick={() => setMenuOpen(current => !current)}>
              <span className="topbar-title-text">{title}</span>
              <span className="title-caret"><Icon name="chevron" size={13} /></span>
            </button>
            {menuOpen && <SessionMenu sessions={props.sessions.filter(item => !item.archivedAt)}
              selectedId={props.selectedId} onSelect={props.onSelectSession} onClose={() => setMenuOpen(false)} />}
          </div>
          <div className="header-actions" data-window-no-drag><span className={`privacy${session?.workspace && session.approvalMode === 'full' ? ' privacy-warning' : ''}`}>{session ? (session.workspace
            ? session.approvalMode === 'full' ? '◈ 工作区文件 · 始终授权（自动写入）'
              : session.approvalMode === 'smart' ? '◈ 工作区文件 · 智能授权' : '◈ 工作区文件 · 修改需审批'
            : '◈ 未绑定工作区 · 无文件工具') : '◈ 记录保存在本机'}</span></div>
        </header>
        <RunStatusBar view={props.runView} />
        {!props.connected && <div className="integration-banner" role="status"><span>应用未完全就绪：部分操作不可用。请重启 KAgent 后重试。</span><details className="tech"><summary>技术详情</summary><code>本地服务接口未连接：会话、消息与事件订阅不可用。</code></details></div>}
        {props.shownGlobal && <ErrorNote issue={props.shownGlobal} onDismiss={props.onDismissGlobal} />}
        <div className="conversation" ref={props.conversationRef as React.RefObject<HTMLDivElement>} onScroll={props.onConversationScroll} tabIndex={-1} aria-label="对话内容">
          <MessageColumn session={session} canListMessages={props.canListMessages} canListAudit={props.canListAudit}
            readLog={props.readLog} run={props.run} runHistoryError={props.runHistoryError} executionItems={props.executionItems}
            timelines={props.timelines}
            changes={props.changes} workspace={props.workspace}
            onExpandChange={props.onExpandChange} onRevertChange={props.onRevertChange}
            onRevertOutcome={props.onRevertOutcome} onLoadWorkspace={props.onLoadWorkspace} managed={props.managed}
            recovery={props.recovery} onContinueRun={props.onContinueRun}
            visible={props.visible} messagePhase={props.messagePhase} contextAdjusted={props.contextAdjusted}
            toolItems={props.toolItems} audit={props.audit} auditPhase={props.auditPhase} auditError={props.auditError}
            auditSyncError={props.auditSyncError} canRetryAuditSync={props.canRetryAuditSync} running={props.running}
            onCopyLink={props.onCopyLink} onCopyMessage={props.onCopyMessage}
            onRetryMessages={props.onRetryMessages} onRetryRunHistory={props.onRetryRunHistory}
            onRetryAuditSync={props.onRetryAuditSync} />
        </div>
        {props.approval && props.approval.sessionId === props.selectedId && <section className="approval" aria-label="文件修改审批">
          <div className="approval-body" role="region" aria-label="审批核对内容" tabIndex={0}>
            <div className="approval-header"><div><span className="approval-tag">需要审批</span><strong>检查文件变更</strong><ApprovalIdentity proposal={props.approval} /></div><span>变更尚未批准</span></div>
            <ApprovalDiff key={props.approval.id} proposal={props.approval} />
          </div>
          {props.shownApproval && <div className="approval-feedback"><ErrorNote issue={props.shownApproval} className="approval-error" /></div>}
          <div className="approval-actions">
            {props.decidingApproval && <span className="approval-pending" role="status">正在提交审批…</span>}
            <button className="secondary" disabled={!props.canRespondApproval || props.decidingApproval} aria-busy={props.decidingApproval} onClick={() => props.onDecide(false)}>拒绝</button>
            <button className="primary" disabled={!props.canRespondApproval || props.decidingApproval} aria-busy={props.decidingApproval} onClick={() => props.onDecide(true)}>批准变更</button>
          </div>
        </section>}
        {props.verificationApproval && <VerificationApprovalCard key={props.verificationApproval.approvalId} approval={props.verificationApproval} onDecision={props.onVerificationDecision} />}
        <Composer session={session} draft={props.draft} sessionDraft={props.sessionDraft} readiness={props.readiness}
          readinessNudge={props.readinessNudge} readinessRef={props.readinessRef} follow={props.follow} pending={props.pending}
          running={props.running} branchInfo={props.branchInfo} workspaceName={props.workspaceName}
          modelProfiles={props.modelProfiles} activeProfile={props.activeProfile} activeProfileId={props.activeProfileId}
          shownSession={props.shownSession} canBindWorkspace={props.canBindWorkspace} canSendMessage={props.canSendMessage}
          canStop={props.canStop} canSetSessionModel={props.canSetSessionModel}
          approvalMode={props.session?.approvalMode ?? 'ask'} canSetApprovalMode={props.canSetApprovalMode}
          onDraftChange={props.onDraftChange}
          onRecoverDraft={props.onRecoverDraft} onSend={props.onSend} onStop={props.onStop} onBindWorkspace={props.onBindWorkspace}
          onGoToLatest={props.onGoToLatest} onDismissSessionError={props.onDismissSessionError}
          onOpenSettings={props.onOpenSettings} onChangeSessionModel={props.onChangeSessionModel}
          onChangeApprovalMode={props.onChangeApprovalMode} />
      </main>
    </div>
  </>
}
