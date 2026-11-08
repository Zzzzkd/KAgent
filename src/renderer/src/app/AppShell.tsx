import React from 'react'
import type { Session, VerificationApprovalDecision, VerificationApprovalView, RunHistoryItem } from '../../../shared/api'
import { ApprovalDiff, ApprovalIdentity, type ApprovalContent } from '../approval-diff'
import { RunStatusBar, VerificationApprovalCard, type RunView } from '../run-view'
import { ErrorNote } from '../error-note'
import { cycleRegion } from '../a11y/regions'
import { type Issue } from '../action-state'
import { SessionSidebar, type ProjectSummary } from '../features/projects/SessionSidebar'
import { MessageColumn } from '../features/conversation/MessageColumn'
import { Composer } from '../features/conversation/Composer'
import { ModelSettings } from '../features/settings/ModelSettings'
import { type Pending } from '../action-state'
import type { Phase } from '../load-phase'
import type { AuditSummary, ModelConfig, ModelProfile } from '../../../shared/api'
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
  announcement: { text: string; seq: number }
  connected: boolean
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
  onDraftChange: (text: string) => void
  onRecoverDraft: (index: number) => void
  onSend: (event: React.FormEvent) => void
  onStop: () => void
  onBindWorkspace: () => void
  onGoToLatest: () => void
  onDismissSessionError: () => void
  onChangeSessionModel: (profileId: string) => Promise<void>
  // Settings modal
  settingsOpen: boolean
  settingsDialogRef: React.Ref<HTMLElement>
  editingProfile: ModelProfile | undefined
  modelConfig: ModelConfig | null
  editingId: string | null
  profileForm: { name: string; baseURL: string; model: string }
  profileKey: string
  clearProfileKey: boolean
  formErrors: Record<string, string>
  keyPlaceholder: string
  notice: string
  shownSettings: Issue | null
  modelsPhase: Phase
  modelsError: string
  savingProfile: boolean
  loadingSettings: boolean
  profileLocked: boolean
  canListModels: boolean
  canSaveModel: boolean
  canTestModel: boolean
  canSetDefaultModel: boolean
  canDeleteModel: boolean
  onEditProfile: (profile: ModelProfile) => void
  onNewProfile: () => void
  onFormChange: (form: { name: string; baseURL: string; model: string }) => void
  onKeyChange: (key: string) => void
  onClearKeyToggle: (checked: boolean) => void
  onSaveProfile: (event: React.FormEvent) => void
  onTestProfile: () => void
  onSetDefaultProfile: () => void
  onDeleteProfile: () => void
  onDismissSettingsError: () => void
  onRetryLoadSettings: () => void
  onCloseSettings: () => void
}

/** Layout and region routing only: every region renders facts passed down by App. */
export function AppShell(props: AppShellProps): React.JSX.Element {
  const { session } = props
  return <>
    <div className="sr-only" role="status" aria-live="polite" aria-atomic="true"><span key={props.announcement.seq}>{props.announcement.text}</span></div>
    <div className="app-shell" onKeyDown={event => {
      if (event.key !== 'F6') return
      event.preventDefault()
      const regions = [
        document.querySelector<HTMLElement>('.session-list'),
        props.conversationRef.current,
        document.querySelector<HTMLElement>('textarea[aria-label="消息内容"]'),
        document.querySelector<HTMLElement>('.approval-body'),
      ].filter((region): region is HTMLElement => Boolean(region))
      const target = cycleRegion(regions, document.activeElement, event.shiftKey)
      target?.focus()
    }}>
      <SessionSidebar sessions={props.sessions} projects={props.projects} query={props.query}
        selectedId={props.selectedId} sessionsPhase={props.sessionsPhase}
        pending={props.pending} canCreate={props.canCreateSession} canDelete={props.canDeleteSession}
        onSelect={props.onSelectSession} onNew={props.onNewSession} onDelete={props.onDeleteSession}
        onRetrySessions={props.onRetrySessions} onOpenSettings={props.onOpenSettings}
        onQueryChange={props.onQueryChange} onPin={props.onPinSession} onArchive={props.onArchiveSession} />
      <main className="main-panel">
        <header className="topbar">
          <div><div className="top-label">当前会话</div><h1 title={session?.title || '开始使用 KAgent'}>{session?.title || '开始使用 KAgent'}</h1></div>
          <div className="header-actions"><span className="privacy">{session ? (session.workspace ? '◈ 工作区文件 · 修改需审批' : '◈ 未绑定工作区 · 无文件工具') : '◈ 记录保存在本机'}</span></div>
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
            onCopyLink={props.onCopyLink} onRetryMessages={props.onRetryMessages} onRetryRunHistory={props.onRetryRunHistory}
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
          canStop={props.canStop} canSetSessionModel={props.canSetSessionModel} onDraftChange={props.onDraftChange}
          onRecoverDraft={props.onRecoverDraft} onSend={props.onSend} onStop={props.onStop} onBindWorkspace={props.onBindWorkspace}
          onGoToLatest={props.onGoToLatest} onDismissSessionError={props.onDismissSessionError}
          onOpenSettings={props.onOpenSettings} onChangeSessionModel={props.onChangeSessionModel} />
      </main>
      {props.settingsOpen && <ModelSettings dialogRef={props.settingsDialogRef} editingProfile={props.editingProfile}
        modelConfig={props.modelConfig} modelProfiles={props.modelProfiles} editingId={props.editingId}
        profileForm={props.profileForm} profileKey={props.profileKey} clearProfileKey={props.clearProfileKey}
        formErrors={props.formErrors} keyPlaceholder={props.keyPlaceholder} notice={props.notice}
        shownSettings={props.shownSettings} modelsPhase={props.modelsPhase} modelsError={props.modelsError}
        savingProfile={props.savingProfile} loadingSettings={props.loadingSettings} profileLocked={props.profileLocked}
        pending={props.pending} canListModels={props.canListModels} canSaveModel={props.canSaveModel}
        canTestModel={props.canTestModel} canSetDefaultModel={props.canSetDefaultModel} canDeleteModel={props.canDeleteModel}
        onEditProfile={props.onEditProfile} onNewProfile={props.onNewProfile} onFormChange={props.onFormChange}
        onKeyChange={props.onKeyChange} onClearKeyToggle={props.onClearKeyToggle} onSave={props.onSaveProfile}
        onTest={props.onTestProfile} onSetDefault={props.onSetDefaultProfile} onDelete={props.onDeleteProfile}
        onDismissSettingsError={props.onDismissSettingsError} onRetryLoad={props.onRetryLoadSettings}
        onClose={props.onCloseSettings} />}
    </div>
  </>
}
