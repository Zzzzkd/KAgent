import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { Session, VerificationApprovalDecision, VerificationApprovalView, RunHistoryItem } from '../../../shared/api'
import { ApprovalDiff, ApprovalIdentity, type ApprovalContent } from '../approval-diff'
import { RunStatusBar, VerificationApprovalCard, type RunView } from '../run-view'
import { ErrorNote } from '../error-note'
import { Icon } from '../components/icons'
import { PanelResizeHandle } from '../components/PanelResizeHandle'
import { SIDE_PANEL_MIN_WIDTH, SIDEBAR_MIN_WIDTH, usePanelWidths } from './panel-widths'
import { cycleRegion } from '../a11y/regions'
import { type Issue } from '../action-state'
import { AppSidebar, type ProjectSummary } from '../features/navigation/AppSidebar'
import { SessionMenu } from '../features/navigation/SessionMenu'
import { ProjectExplorer } from '../features/navigation/ProjectExplorer'
import { MessageColumn } from '../features/conversation/MessageColumn'
import { PromptRail } from '../features/conversation/PromptRail'
import { Composer } from '../features/conversation/Composer'
import { NewConversationHeader, NewConversationSuggestions } from '../features/conversation/NewConversation'
import { SessionActions } from '../features/conversation/SessionActions'
import { OperationHistory, SessionDetailsDialog } from '../features/conversation/SessionDetailsDialog'
import { ReviewPanel } from '../features/review/ReviewPanel'
import { SessionChangesButton } from '../features/review/SessionChangesButton'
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
import type { FileOutputActionInput, FileOutputRecordInput, FileOutputView } from '../../../shared/file-output'
import type { DirectoryScopeView, GrantDirectoryInput, NarrowDirectoryInput } from '../../../shared/directory-scopes'
import { isPendingFileOutput, OutputSaveCard } from '../features/outputs/OutputSaveCard'
import { DirectoryScopesPanel } from '../features/permissions/DirectoryScopesPanel'
import { SkillsSection, type SkillsSectionProps } from '../features/settings/SkillsSection'
import { ExternalCallsPanel, McpPanel } from '../features/permissions/McpPanel'

export type Approval = ApprovalContent & { id: string; sessionId: string; proposalVersion: string }

export interface AppShellProps {
  connected: boolean
  /** True while the settings page covers the workspace: the shell goes inert. */
  settingsOpen: boolean
  // Sidebar
  sessions: Session[]
  searchResults: Session[] | null
  searchFailed: boolean
  projects: ProjectSummary[]
  hiddenProjectIds?: string[]
  query: string
  selectedId: string | undefined
  sessionsPhase: Phase
  pending: Pending
  canCreateSession: boolean
  canDeleteSession: boolean
  /** Sessions currently streaming a reply; the sidebar shows a grey ring. */
  runningSessions: Record<string, boolean>
  onSelectSession: (id: string) => void
  onQueryChange: (query: string) => void
  onPinSession: (session: Session) => void
  onArchiveSession: (session: Session) => void
  onNewSession: () => void
  onNewProjectSession?: (projectId: string) => void
  onRenameProject?: (projectId: string, displayName: string) => Promise<void>
  onDeleteProject?: (projectId: string) => void
  onDeleteSession: (session: Session) => void
  onRetrySessions: () => void
  onOpenSettings: () => void
  // Main header
  session: Session | undefined
  draftContext?: Pick<Session, 'workspace' | 'approvalMode'>
  canRenameSession: boolean
  canOpenSessionProject: boolean
  canOpenAnyProject?: boolean
  onRenameSession: (session: Session, title: string) => Promise<void>
  onOpenSessionProject: (session: Session) => void
  onListProjectFiles?: import('../../../shared/api').KAgentApi['listProjectFiles']
  onReadProjectFile?: import('../../../shared/api').KAgentApi['readProjectFile']
  onRevealProjectFile?: import('../../../shared/api').KAgentApi['revealProjectFile']
  directoryScopes?: DirectoryScopeView[]
  directoryScopesPhase?: Phase
  directoryScopesError?: string
  onRetryDirectoryScopes?: () => void
  onGrantDirectory?: (input: GrantDirectoryInput) => Promise<DirectoryScopeView | null>
  onNarrowDirectory?: (input: NarrowDirectoryInput) => Promise<DirectoryScopeView>
  skillsApi?: SkillsSectionProps['api']
  extensionApi?: Partial<import('../../../shared/api').KAgentApi>
  onExternalCallPending?: () => void
  runView: RunView | undefined
  shownGlobal: Issue | null
  onDismissGlobal: () => void
  // Conversation
  conversationRef: React.RefObject<HTMLDivElement | null>
  onConversationScroll: () => void
  /** Pause stick-to-bottom when the prompt rail jumps to an older message. */
  onJumpToPrompt?: () => void
  canListMessages: boolean
  canListAudit: boolean
  readLog: ((input: { sessionId: string; runId: string; verificationId: string; offset: number }) => Promise<import('../../../shared/api').VerificationLogPage>) | undefined
  run: RunHistoryItem | undefined
  runHistory: RunHistoryItem[]
  runHistoryError: string | undefined
  executionItems: ExecutionResults[string]
  timelines: RunTimeline[]
  showRunTimelines: boolean
  changes: SessionChangeSummary[]
  fileOutputs?: FileOutputView[]
  fileOutputsError?: string
  onRetryFileOutputs?: () => void
  onFileOutputAction?: (input: FileOutputActionInput) => Promise<void>
  onRevealFileOutput?: (input: FileOutputRecordInput) => Promise<void>
  onRestoreFileOutput?: (input: FileOutputRecordInput) => Promise<void>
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
  onResendMessage: (content: string, images?: import('../../../shared/api').ImageAttachment[], files?: import('../../../shared/api').FileAttachment[]) => boolean | Promise<boolean>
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
  images: import('../../../shared/api').ImageAttachment[]
  files: import('../../../shared/api').FileAttachment[]
  addingFiles: boolean
  onAddFiles: (files: File[]) => void
  onRemoveImage: (index: number) => void
  onRemoveFile: (index: number) => void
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
  effectiveEffort: import('../../../shared/api').ReasoningEffort
  canSetSessionEffort: boolean
  canSetApprovalMode: boolean
  onDraftChange: (text: string) => void
  onRecoverDraft: (index: number) => void
  onSend: (event: React.FormEvent) => void
  onStop: () => void
  onBindWorkspace: () => void
  onGoToLatest: () => void
  onDismissSessionError: () => void
  onChangeSessionModel: (profileId: string) => Promise<void>
  onChangeEffort: (effort: import('../../../shared/api').ReasoningEffort | null) => Promise<void>
  onChangeApprovalMode: (mode: import('../../../shared/api').ApprovalMode) => Promise<void>
}

/** Layout and region routing only: every region renders facts passed down by App. */
export function AppShell(props: AppShellProps): React.JSX.Element {
  const { session } = props
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [sidePanelOpen, setSidePanelOpen] = useState(false)
  const [revealTreeRevision, setRevealTreeRevision] = useState(0)
  const panels = usePanelWidths(sidebarCollapsed, sidePanelOpen)
  const sidePanelTrigger = useRef<HTMLButtonElement>(null)
  const closeSidePanel = (): void => { setSidePanelOpen(false); sidePanelTrigger.current?.focus() }
  const project = props.projects.find(item => item.id === session?.projectId)
  const projectRoot = session?.workspace || project?.canonicalRoot || ''
  const projectName = project?.displayName || projectRoot.split(/[\\/]/).filter(Boolean).at(-1) || '项目文件'
  const projectSession = (projectId: string): Session | undefined =>
    (session?.projectId === projectId ? session : undefined)
    ?? props.sessions.find(item => item.projectId === projectId && !item.archivedAt)
  const openProjectFiles = (projectId: string): void => {
    const target = projectSession(projectId)
    if (!target) return
    if (target.id !== session?.id) props.onSelectSession(target.id)
    setSidePanelOpen(true)
    setRevealTreeRevision(value => value + 1)
  }
  const [openFile, setOpenFile] = useState<{ sessionId: string; path: string; revision: number } | null>(null)
  const openProjectFile = useCallback((path: string): void => {
    if (!session) return
    setOpenFile(current => ({ sessionId: session.id, path, revision: (current?.revision ?? 0) + 1 }))
    setSidePanelOpen(true)
  }, [session?.id])
  const revealProjectFile = useCallback((path: string): void => {
    if (session) void props.onRevealProjectFile?.({ sessionId: session.id, path })
  }, [session?.id, props.onRevealProjectFile])
  useEffect(() => { setOpenFile(null) }, [session?.id, projectRoot])
  const [details, setDetails] = useState<{ sessionId: string; kind: 'review' | 'history' | 'directories' | 'skills' | 'mcp'; runId?: string; changeId?: string } | null>(null)
  const pendingCallback = useRef(props.onExternalCallPending)
  pendingCallback.current = props.onExternalCallPending
  const revealExternalCall = useCallback(() => { setDetails(null); pendingCallback.current?.() }, [])
  const detailsOpen = Boolean(session && details?.sessionId === session.id && !props.settingsOpen)
  const openDetails = (kind: 'review' | 'history' | 'directories' | 'skills' | 'mcp', runId?: string, changeId?: string): void => {
    if (session) setDetails({ sessionId: session.id, kind, runId, changeId })
  }
  useEffect(() => { setDetails(null) }, [session?.id, props.settingsOpen])
  // An arriving approval must be reachable even while someone is reading history.
  useEffect(() => {
    if (props.approval || props.verificationApproval || props.fileOutputs?.some(isPendingFileOutput)) setDetails(null)
  }, [props.approval?.id, props.verificationApproval?.approvalId, props.fileOutputs])
  const shellRef = useRef<HTMLDivElement>(null)
  const mainRef = useRef<HTMLElement>(null)
  // Wait for history before treating a session as new; preserve any run,
  // recovery or error evidence even when it has no persisted message yet.
  const newConversation = !session || Boolean(props.canListMessages && props.messagePhase === 'ready'
    && !props.visible.length && !props.running && !props.run && !props.runView && !props.runHistory.length
    && !props.toolItems.length && !props.executionItems.length && !props.timelines.length && !props.changes.length
    && !props.fileOutputs?.length && !props.fileOutputsError
    && !props.recovery?.runs.length && !props.approval && !props.verificationApproval
    && !props.contextAdjusted && !props.runHistoryError && !props.auditError && !props.auditSyncError)
  const chooseSuggestion = (prompt: string): void => {
    props.onDraftChange(props.draft.trim() ? `${props.draft}\n\n${prompt}` : prompt)
    mainRef.current?.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus()
  }
  // Automatic folding only moves focus if its control was removed, so the
  // composer and any open search dialog keep their current focus.
  const sidebarFocus = useRef<HTMLElement | null>(null)
  const toggledSidebar = useRef(false)

  useEffect(() => {
    const main = mainRef.current
    const composer = main?.querySelector<HTMLElement>('.composer-wrap')
    if (!main || !composer) return
    const update = (): void => { main.style.setProperty('--composer-overlay-height', `${composer.offsetHeight}px`) }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(composer)
    return () => observer.disconnect()
  }, [])

  const toggleSidebar = useCallback(() => {
    toggledSidebar.current = true
    if (panels.sidebarHidden) {
      if (panels.compact && sidePanelOpen) setSidePanelOpen(false)
      setSidebarCollapsed(false)
    } else setSidebarCollapsed(true)
  }, [panels.sidebarHidden, panels.compact, sidePanelOpen])

  // The fold button disappears together with the sidebar. Hand focus to the
  // control that replaces it (and back again on expand) rather than dropping
  // it on <body>.
  useEffect(() => {
    const removedFocus = panels.sidebarHidden && sidebarFocus.current
      && !sidebarFocus.current.isConnected && document.activeElement === document.body
    if (!toggledSidebar.current && !removedFocus) return
    const selector = panels.sidebarHidden
      ? '.sidebar-reopen'
      : '.sidebar .rail-button[aria-label="折叠侧栏"]'
    shellRef.current?.querySelector<HTMLButtonElement>(selector)?.focus()
    toggledSidebar.current = false
  }, [panels.sidebarHidden])

  // With the sidebar gone there is no on-screen fold button left, so the same
  // action is reachable from the keyboard and listed in Settings > Shortcuts.
  useEffect(() => {
    if (props.settingsOpen) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
      if (event.key.toLowerCase() !== 'b') return
      event.preventDefault()
      toggleSidebar()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [props.settingsOpen, toggleSidebar])

  // The settings page covers the workspace. The shell stays mounted so the
  // entry that opened it survives, but it goes inert: neither the keyboard nor
  // the mouse may reach what is behind the page.
  useEffect(() => {
    const shell = shellRef.current
    if (!shell) return
    if (props.settingsOpen || detailsOpen) shell.setAttribute('inert', '')
    else shell.removeAttribute('inert')
  }, [props.settingsOpen, detailsOpen])
  return <>
    <div className="app-shell" ref={shellRef} aria-hidden={props.settingsOpen || detailsOpen ? 'true' : undefined}
    onFocusCapture={event => {
      sidebarFocus.current = event.target.closest('.sidebar, .panel-resize-handle-left') ? event.target : null
    }} onKeyDown={event => {
      if (event.key !== 'F6') return
      event.preventDefault()
      const regions = [
        document.querySelector<HTMLElement>('.session-list'),
        props.conversationRef.current,
        document.querySelector<HTMLElement>('textarea[aria-label="消息内容"]'),
        document.querySelector<HTMLElement>('.approval-body'),
        document.querySelector<HTMLElement>('.output-save-body'),
        document.querySelector<HTMLElement>('.explorer-tree [role="treeitem"][tabindex="0"]'),
      ].filter((region): region is HTMLElement => Boolean(region) && !region!.closest('[hidden]'))
      const target = cycleRegion(regions, document.activeElement, event.shiftKey)
      target?.focus()
    }}>
      <AppSidebar sessions={props.sessions} searchResults={props.searchResults} searchFailed={props.searchFailed} projects={props.projects.filter(item => !props.hiddenProjectIds?.includes(item.id))} query={props.query}
        selectedId={props.selectedId} sessionsPhase={props.sessionsPhase} pending={props.pending}
        connected={props.connected} canCreate={props.canCreateSession} canDelete={props.canDeleteSession}
        runningSessions={props.runningSessions}
        collapsed={panels.sidebarHidden} onToggleCollapsed={toggleSidebar}
        onSelect={props.onSelectSession} onNew={props.onNewSession} onDelete={props.onDeleteSession}
        onNewProject={props.onNewProjectSession}
        onRenameSession={props.canRenameSession ? props.onRenameSession : undefined}
        onOpenProjectFiles={props.onListProjectFiles ? openProjectFiles : undefined}
        onOpenProject={props.canOpenAnyProject ? projectId => { const target = projectSession(projectId); if (target) props.onOpenSessionProject(target) } : undefined}
        onRenameProject={props.onRenameProject} canRenameProject={Boolean(props.onRenameProject)} onDeleteProject={props.onDeleteProject}
        onRetrySessions={props.onRetrySessions} onOpenSettings={props.onOpenSettings}
        onQueryChange={props.onQueryChange} onPin={props.onPinSession} onArchive={props.onArchiveSession} />
      {!panels.sidebarHidden && !props.settingsOpen && !detailsOpen && <PanelResizeHandle side="left"
        width={panels.sidebar} min={SIDEBAR_MIN_WIDTH} max={panels.sidebarMax} onResize={panels.resizeSidebar} />}
      {/* Sits in the gutter beside the sidebar, outside the scrolling
          conversation, so it stays vertically centred while messages move.
          With a folded sidebar the gutter starts at the window edge. */}
      <PromptRail messages={props.visible} scrollRef={props.conversationRef}
        sessionKey={props.selectedId} onJump={props.onJumpToPrompt} />
      <main className="main-panel" ref={mainRef}>
        <header className="topbar" data-window-drag>
          {panels.sidebarHidden && <div className="topbar-brand">
            <span className="brand-mark" role="img" aria-label="KAgent" />
            <button type="button" className="sidebar-reopen"
              aria-label="展开侧栏" aria-pressed="true" aria-keyshortcuts="Control+B Meta+B"
              title="展开侧栏 (Ctrl+B)" onClick={toggleSidebar}><Icon name="panel" size={16} /></button>
          </div>}
          {!props.settingsOpen && <div className="topbar-title" data-window-no-drag>
            {session ? <SessionMenu key={`${session.id}:${props.settingsOpen}`} session={session}
              canRename={props.canRenameSession} canOpenProject={props.canOpenSessionProject}
              onRename={title => props.onRenameSession(session, title)} onOpenProject={() => props.onOpenSessionProject(session)} />
              : <span className="title-button topbar-title-text">新会话</span>}
            {session && <SessionActions key={session.id} onOpenHistory={() => openDetails('history')}
              onOpenDirectories={() => openDetails('directories')} onOpenSkills={() => openDetails('skills')} onOpenMcp={() => openDetails('mcp')} />}
          </div>}
          <div className="topbar-actions" data-window-no-drag>
          {session && !props.settingsOpen && <SessionChangesButton
            key={`${session.id}:${props.approval?.id ?? ''}:${props.verificationApproval?.approvalId ?? ''}`}
            sessionId={session.id} title={session.title} changes={props.changes}
            onOpen={changeId => openDetails('review', undefined, changeId)} onOpenHistory={() => openDetails('history')} />}
          <button type="button" className="side-panel-toggle" ref={sidePanelTrigger} data-window-no-drag
            aria-label={sidePanelOpen ? '收起侧面板' : '打开侧面板'} aria-expanded={sidePanelOpen} aria-controls="project-explorer"
            title={sidePanelOpen ? '收起侧面板' : '打开侧面板'} onClick={() => setSidePanelOpen(current => !current)}>
            <Icon name="panel-right" size={16} />
          </button>
          </div>
        </header>
        <div className="workspace-content">
        <div className={`conversation-panel${newConversation ? ' conversation-panel--new' : ''}`}>
        <RunStatusBar view={props.runView} />
        {!props.connected && <div className="integration-banner" role="status"><span>应用未完全就绪：部分操作不可用。请重启 KAgent 后重试。</span><details className="tech"><summary>技术详情</summary><code>本地服务接口未连接：会话、消息与事件订阅不可用。</code></details></div>}
        {props.shownGlobal && <ErrorNote issue={props.shownGlobal} onDismiss={props.onDismissGlobal} />}
        <div className="conversation" ref={props.conversationRef as React.RefObject<HTMLDivElement>} onScroll={props.onConversationScroll} tabIndex={-1} aria-label="对话内容">
          {newConversation ? <NewConversationHeader sessionKey={session?.id ?? 'new-conversation'} /> : <MessageColumn session={session} canListMessages={props.canListMessages} canListAudit={props.canListAudit}
            readLog={props.readLog} run={props.run} runHistory={props.runHistory} runHistoryError={props.runHistoryError} executionItems={props.executionItems}
            timelines={props.timelines} showRunTimelines={props.showRunTimelines}
            changes={props.changes} workspace={props.workspace}
            fileOutputs={props.fileOutputs} fileOutputsError={props.fileOutputsError} onRetryFileOutputs={props.onRetryFileOutputs}
            onRevealFileOutput={props.onRevealFileOutput} onRestoreFileOutput={props.onRestoreFileOutput}
            onExpandChange={props.onExpandChange} onRevertChange={props.onRevertChange}
            onRevertOutcome={props.onRevertOutcome} onLoadWorkspace={props.onLoadWorkspace} managed={props.managed}
            recovery={props.recovery} onContinueRun={props.onContinueRun}
            visible={props.visible} messagePhase={props.messagePhase} contextAdjusted={props.contextAdjusted}
            toolItems={props.toolItems} audit={props.audit} auditPhase={props.auditPhase} auditError={props.auditError}
            auditSyncError={props.auditSyncError} canRetryAuditSync={props.canRetryAuditSync} running={props.running}
            onCopyLink={props.onCopyLink} onCopyMessage={props.onCopyMessage}
            projectRoot={projectRoot}
            onOpenFile={!props.settingsOpen && !detailsOpen && (projectRoot || session?.projectId) && props.onReadProjectFile ? openProjectFile : undefined}
            onRevealFile={props.onRevealProjectFile ? revealProjectFile : undefined}
            onResendMessage={props.onResendMessage}
            onRetryMessages={props.onRetryMessages} onRetryRunHistory={props.onRetryRunHistory}
            onRetryAuditSync={props.onRetryAuditSync} onOpenHistory={() => openDetails('history')}
            onOpenReview={(runId, changeId) => openDetails('review', runId, changeId)} />}
        </div>
        {session && <ExternalCallsPanel key={session.id} api={props.extensionApi} sessionId={session.id} onPending={revealExternalCall} />}
        {props.fileOutputs?.some(isPendingFileOutput) && <div className="output-save-stack">
          {props.fileOutputs.filter(output => output.sessionId === props.selectedId && isPendingFileOutput(output)).map(output =>
            <OutputSaveCard key={output.pendingOutputId} output={output} onAction={props.onFileOutputAction} />)}
        </div>}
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
        <Composer variant={newConversation ? 'welcome' : 'conversation'} session={session} draft={props.draft} images={props.images} files={props.files} addingFiles={props.addingFiles} onAddFiles={props.onAddFiles} onRemoveImage={props.onRemoveImage} onRemoveFile={props.onRemoveFile} sessionDraft={props.sessionDraft} readiness={props.readiness}
          readinessNudge={props.readinessNudge} readinessRef={props.readinessRef} follow={props.follow} pending={props.pending}
          running={props.running} branchInfo={props.branchInfo} workspaceName={props.workspaceName} draftWorkspace={props.draftContext?.workspace}
          modelProfiles={props.modelProfiles} activeProfile={props.activeProfile} activeProfileId={props.activeProfileId}
          shownSession={props.shownSession} canBindWorkspace={props.canBindWorkspace} canSendMessage={props.canSendMessage}
          canStop={props.canStop} canSetSessionModel={props.canSetSessionModel}
          effectiveEffort={props.effectiveEffort}
          canSetSessionEffort={props.canSetSessionEffort}
          approvalMode={props.session?.approvalMode ?? props.draftContext?.approvalMode ?? 'ask'} canSetApprovalMode={props.canSetApprovalMode}
          onDraftChange={props.onDraftChange}
          onRecoverDraft={props.onRecoverDraft} onSend={props.onSend} onStop={props.onStop} onBindWorkspace={props.onBindWorkspace}
          onGoToLatest={props.onGoToLatest} onDismissSessionError={props.onDismissSessionError}
          onOpenSettings={props.onOpenSettings} onChangeSessionModel={props.onChangeSessionModel}
          onChangeEffort={props.onChangeEffort} onChangeApprovalMode={props.onChangeApprovalMode} />
        {newConversation && <NewConversationSuggestions onChoose={chooseSuggestion}
          disabled={!props.canSendMessage} hasWorkspace={Boolean(session?.workspace || props.draftContext?.workspace)} />}
        </div>
        {sidePanelOpen && <ProjectExplorer key={`${session?.id}:${projectRoot}`} sessionId={session?.id} projectName={projectName} revealTreeRevision={revealTreeRevision}
          resizeHandle={!props.settingsOpen && !detailsOpen && <PanelResizeHandle side="right"
            width={panels.sidePanel} min={SIDE_PANEL_MIN_WIDTH} max={panels.sidePanelMax} onResize={panels.resizeSidePanel} />}
          hasProject={Boolean(projectRoot || session?.projectId)} onList={props.onListProjectFiles} onRead={props.onReadProjectFile} onClose={closeSidePanel}
          openFile={openFile?.sessionId === session?.id ? openFile : null} />}
        </div>
      </main>
    </div>
    {detailsOpen && session && <SessionDetailsDialog key={`${session.id}-${details!.kind}-${details!.runId ?? ''}-${details!.changeId ?? ''}`}
      title={details!.kind === 'review' ? details!.runId ? '本轮改动' : '查看改动' : details!.kind === 'directories' ? '目录授权' : details!.kind === 'skills' ? '本地技能' : details!.kind === 'mcp' ? '文档服务' : '操作记录'} onClose={() => setDetails(null)}>
      {details!.kind === 'review'
        ? <ReviewPanel sessionId={session.id} hasWorkspace={Boolean(session.workspace)} running={props.running} full
          scopeRunId={details!.runId} selectedChangeId={details!.changeId}
          changes={props.changes} workspace={props.workspace} onExpandChange={props.onExpandChange}
          onRevert={props.onRevertChange}
          onOutcome={props.onRevertOutcome} onLoadWorkspace={props.onLoadWorkspace}
          managed={props.managed} />
        : details!.kind === 'directories' ? <DirectoryScopesPanel sessionId={session.id} scopes={props.directoryScopes ?? []}
          phase={props.directoryScopesPhase ?? 'loading'} error={props.directoryScopesError}
          onRetry={props.onRetryDirectoryScopes} onGrant={props.onGrantDirectory} onNarrow={props.onNarrowDirectory} />
        : details!.kind === 'skills' ? <SkillsSection api={props.skillsApi} sessions={[session]} initialSessionId={session.id} sessionOnly />
        : details!.kind === 'mcp' ? <McpPanel api={props.extensionApi} sessionId={session.id} />
        : <OperationHistory audit={props.audit} phase={props.auditPhase} canList={props.canListAudit}
          error={props.auditError} syncError={props.auditSyncError} canRetrySync={props.canRetryAuditSync}
          onRetrySync={props.onRetryAuditSync} />}
    </SessionDetailsDialog>}
  </>
}
