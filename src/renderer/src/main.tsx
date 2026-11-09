import React, { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { ApprovalMode, AuditSummary, BranchInfo, KAgentApi, Message, ModelConfig, ModelProfile, ModelProfileInput, RunHistoryItem, Session, VerificationApprovalDecision, VerificationApprovalView } from '../../shared/api'
import type { ApprovalContent } from './approval-diff'
import { updateToolActivities, type ToolActivities } from './tool-activity'
import { updateExecutionResults, type ExecutionResults } from './execution-result'
import { advanceRunView, type RunView } from './run-view'
import { createAuditSyncController, handleAuditInvalidation } from './audit-refresh'
import { getDraft, updateDrafts, type Drafts } from './drafts'
import { matchesActiveRequest, type ActiveRequests } from './request-gate'
import { createMessageLoader } from './message-loader'
import { appendText, clearSettledTurn, confirmUser, dropTurn, markUserFailed, settleTurn, startTurn, visibleMessages, type LiveTurns } from './live-turn'
import { contentArrived, isAtBottom, jumpToLatest, scrollObserved, type FollowState } from './scroll-follow'
import { modelReadiness, validateProfileInput } from './model-readiness'
import { withPhase, phaseOf, type Phase, type Phases } from './load-phase'
import {
  actionKey, dropSessionErrors, errorView, isPending, issue, noErrors,
  setApprovalError, setGlobalError, setPending as markPending, setSessionError, setSettingsError,
  type ErrorBoard, type Issue, type Pending,
} from './action-state'
import { AppShell, type Approval } from './app/AppShell'
import { SettingsPage, type SettingsSection } from './features/settings/SettingsPage'
import { ModelSettingsSection } from './features/settings/ModelSettingsSection'
import { GeneralSection } from './features/settings/GeneralSection'
import { ShortcutsSection } from './features/settings/ShortcutsSection'
import { ArchiveSection } from './features/settings/ArchiveSection'
import { emptyRunEvents, applyLiveEvent, applySnapshot, sessionTimelines } from './state/run-events'
import { pruneMessageCache } from './state/session-cache'
import type { ApplyBackPreview, ChangeDiffPage, ManagedWorkspaceView, RevertOutcome, SessionChangeSummary, WorkspaceChanges } from '../../shared/api'
import type { RecoverySummary } from '../../shared/api'
import './tokens.css'
import './style.css'
import './extra.css'
import './settings.css'

type Bridge = Partial<KAgentApi>
declare global { interface Window { kagent?: Bridge } }
const api = window.kagent
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)
// The bridge wraps a main-process error in its own prefix; keep the original wording.
const ipcText = (error: unknown): string => {
  const text = errorText(error)
  const marker = 'Error: '
  const index = text.lastIndexOf(marker)
  return index >= 0 ? text.slice(index + marker.length) : text
}
// P1-4: every failure carries an instruction plus the raw cause, kept apart so
// the instruction is what the user reads and the cause stays available.
const failure = (text: string, cause: unknown): Issue => issue(text, errorText(cause))
const basenameOf = (value: string): string => value.split(/[\\/]/).filter(Boolean).pop() ?? value

function App(): React.JSX.Element {
  const [sessions, setSessions] = useState<Session[]>([])
  const [selectedId, setSelectedId] = useState<string>()
  const [messagesBySession, setMessagesBySession] = useState<Record<string, Message[]>>({})
  // Optimistic user message + in-flight assistant text, kept out of persisted history.
  const [liveBySession, setLiveBySession] = useState<LiveTurns>({})
  const [approvals, setApprovals] = useState<Record<string, Approval>>({})
  const [verificationApprovals, setVerificationApprovals] = useState<Record<string, VerificationApprovalView>>({})
  const [executionResults, setExecutionResults] = useState<ExecutionResults>({})
  const [runViews, setRunViews] = useState<Record<string, RunView>>({})
  const [runHistory, setRunHistory] = useState<Record<string, RunHistoryItem[]>>({})
  const [runHistoryErrors, setRunHistoryErrors] = useState<Record<string, string>>({})
  const [runTimelines, setRunTimelines] = useState(emptyRunEvents)
  const [sessionChanges, setSessionChanges] = useState<SessionChangeSummary[]>([])
  const [workspaceChanges, setWorkspaceChanges] = useState<WorkspaceChanges | null>(null)
  const [managedView, setManagedView] = useState<ManagedWorkspaceView | null>(null)
  const [managedPreview, setManagedPreview] = useState<ApplyBackPreview | null>(null)
  const [managedNotice, setManagedNotice] = useState<string | undefined>(undefined)
  const [managedBusy, setManagedBusy] = useState(false)
  const [revertOutcomes, setRevertOutcomes] = useState<Record<string, RevertOutcome>>({})
  const [recovery, setRecovery] = useState<RecoverySummary | null>(null)
  const [continueParent, setContinueParent] = useState<string | undefined>(undefined)
  const [toolActivities, setToolActivities] = useState<ToolActivities>({})
  const [contextAdjusted, setContextAdjusted] = useState<Record<string, boolean>>({})
  const [auditBySession, setAuditBySession] = useState<Record<string, AuditSummary>>({})
  const audit = selectedId ? auditBySession[selectedId] : undefined
  const [auditErrors, setAuditErrors] = useState<Record<string, Issue | null>>({})
  const [auditSyncError, setAuditSyncError] = useState<Issue | null>(null)
  const [auditSyncRetry, setAuditSyncRetry] = useState(0)
  const auditError = selectedId ? auditErrors[selectedId] ?? null : null
  const [running, setRunning] = useState<Record<string, boolean>>({})
  const activeRequests = useRef<ActiveRequests>({})
  const [drafts, dispatchDraft] = useReducer(updateDrafts, {})
  // Persisted-draft revisions per session; null means no stored draft yet.
  const persistedRevisions = useRef<Record<string, number | null>>({})
  const draftsRef = useRef<Drafts>({})
  draftsRef.current = drafts
  const draftSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const persistDraft = useCallback((sessionId: string, text: string): void => {
    if (!api?.saveDraft || !api?.loadDraft) return
    if (text.length > 64 * 1024) return
    if (draftSaveTimer.current) clearTimeout(draftSaveTimer.current)
    draftSaveTimer.current = setTimeout(() => {
      void api.saveDraft!({ sessionId, text, expectedRevision: persistedRevisions.current[sessionId] ?? null })
        .then(({ revision }) => { persistedRevisions.current[sessionId] = revision })
        .catch(() => { /* keep editing in memory; a conflict means another window saved later */ })
    }, 300)
  }, [])
  const sessionDraft = getDraft(drafts, selectedId ?? '')
  const draft = sessionDraft.text
  const [modelConfig, setModelConfig] = useState<ModelConfig | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [profileForm, setProfileForm] = useState({ name: '', baseURL: '', model: '' })
  const [profileKey, setProfileKey] = useState('')
  const [clearProfileKey, setClearProfileKey] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('models')
  // The version the about box reports.
  const [appVersion, setAppVersion] = useState('')
  // The event subscription is long-lived, so anything it calls must not close
  // over a stale settingsOpen; this ref always carries the current value.
  const settingsOpenRef = useRef(false)
  useEffect(() => { settingsOpenRef.current = settingsOpen }, [settingsOpen])
  const settingsOpenerRef = useRef<HTMLElement | null>(null)
  // Archived tasks live on this machine; the settings page lists them.
  const [archived, setArchived] = useState<Session[]>([])
  const [archivePhase, setArchivePhase] = useState<Phase>('loading')
  const [archiveError, setArchiveError] = useState('')
  const [archiveBusy, setArchiveBusy] = useState(false)
  // P1-2: one flag per action and one slot per surface. Nothing here is global:
  // a model test must not disable the composer, and a settings failure must not
  // be announced a second time behind the dialog.
  const [pending, setPending] = useState<Pending>({})
  const [errors, setErrors] = useState<ErrorBoard>(noErrors)
  const [readinessNudge, setReadinessNudge] = useState(false)
  const readinessRef = useRef<HTMLDivElement>(null)
  // P1-3: one polite live region announces outcomes that have no visible text
  // of their own. The sequence number re-announces an identical message.
  const [announcement, setAnnouncement] = useState({ text: '', seq: 0 })
  const announce = useCallback((text: string): void => setAnnouncement((current) => ({ text, seq: current.seq + 1 })), [])
  // Markdown links are copied, never opened: the renderer has no shell access
  // and a model-supplied URL should not reach the OS browser unexamined.
  const handleLinkCopied = useCallback((ok: boolean): void => {
    announce(ok ? '链接已复制，可粘贴到浏览器打开。' : '复制链接失败，请手动选择链接文本。')
  }, [announce])
  // Copying a reply is local-only: the text never leaves the app.
  const handleMessageCopied = useCallback((ok: boolean): void => {
    announce(ok ? '回复已复制到剪贴板。' : '复制失败，请手动选择文本。')
  }, [announce])
  const [notice, setNotice] = useState('')
  // P0-7: an empty list is not the same as "not loaded yet".
  const [projects, setProjects] = useState<Array<{ id: string; displayName: string }>>([])
  const [query, setQuery] = useState('')
  const [searchResults, setSearchResults] = useState<Session[] | null>(null)
  const [sessionsPhase, setSessionsPhase] = useState<Phase>('loading')
  const [modelsPhase, setModelsPhase] = useState<Phase>('loading')
  const [modelsError, setModelsError] = useState('')
  const [messagePhases, setMessagePhases] = useState<Phases>({})
  const [auditPhases, setAuditPhases] = useState<Phases>({})
  const [formErrors, setFormErrors] = useState<Record<string, string>>({})
  // P0-3: follow state lives in a ref so rAF never reads stale React state.
  const [follow, setFollow] = useState<FollowState>(jumpToLatest())
  const followRef = useRef<FollowState>(follow)
  const followRaf = useRef<number | null>(null)
  const conversationRef = useRef<HTMLDivElement>(null)
  const session = sessions.find((item) => item.id === selectedId)
  const messages = selectedId ? messagesBySession[selectedId] ?? [] : []
  const visible = visibleMessages(messages, liveBySession, selectedId ?? '')
  const approval = selectedId ? approvals[selectedId] : undefined
  const verificationApproval = selectedId ? verificationApprovals[selectedId] : undefined
  const runView = selectedId ? runViews[selectedId] : undefined
  const messageLoader = useRef(createMessageLoader<Message[]>(
    (id) => api!.listMessages!(id),
    (id, items) => {
      // Bounded cache: the current session is pinned, older ones fall off.
      setMessagesBySession(current => pruneMessageCache({ ...current, [id]: items }, id))
      // A fresh snapshot replaces the optimistic copies; unpersisted output stays.
      setLiveBySession((current) => clearSettledTurn(current, id, items))
      setMessagePhases((current) => withPhase(current, id, 'ready'))
    },
    (e, id) => { setMessagePhases((current) => withPhase(current, id, 'error')) }
  )).current
  const auditLoader = useRef(createMessageLoader<AuditSummary>(
    (id) => api!.listAudit!(id),
    (id, items) => { setAuditBySession((current) => ({ ...current, [id]: items })); setAuditErrors((current) => ({ ...current, [id]: null })); setAuditPhases((current) => withPhase(current, id, 'ready')) },
    (e, id) => { setAuditErrors((current) => ({ ...current, [id]: failure('加载历史摘要失败。请重试。', e) })); setAuditPhases((current) => withPhase(current, id, 'error')) }
  )).current
  const runHistoryLoader = useRef(createMessageLoader<RunHistoryItem[]>(
    (id) => api!.listRunHistory!(id),
    (id, items) => { setRunHistory(current => ({ ...current, [id]: items })); setRunHistoryErrors(current => ({ ...current, [id]: '' })) },
    (_error, id) => { setRunHistoryErrors(current => ({ ...current, [id]: '读取运行记录失败，请重试。' })) }
  )).current
  // Display-only state: load errors resolve to "no chip" rather than an error surface.
  const [branchBySession, setBranchBySession] = useState<Record<string, BranchInfo | null>>({})
  const branchLoader = useRef(createMessageLoader<BranchInfo | null>(
    (id) => api?.getSessionBranch ? api.getSessionBranch(id) : Promise.resolve(null),
    (id, info) => { setBranchBySession((current) => ({ ...current, [id]: info })) },
    () => {}
  )).current
  const clearApproval = (sessionId: string, proposalId?: string): void => setApprovals((current) => {
    if (!current[sessionId] || (proposalId && current[sessionId].id !== proposalId)) return current
    const next = { ...current }; delete next[sessionId]; return next
  })
  const connected = Boolean(api?.listSessions && api?.createSession && api?.sendMessage && api?.onEvent)
  const modelProfiles = modelConfig?.profiles ?? []
  const activeProfileId = session?.modelProfileId ?? modelConfig?.defaultProfileId ?? ''
  const activeProfile = modelProfiles.find((item) => item.id === activeProfileId)
  const editingProfile = editingId ? modelProfiles.find((item) => item.id === editingId) : undefined
  const keyPlaceholder = !editingId ? '新建配置请输入 API Key'
    : editingProfile?.keyStatus === 'unreadable' || editingProfile?.keyStatus === 'dormant' ? '重新输入密钥或勾选清除'
      : editingProfile?.hasApiKey ? '已保存；地址不变时留空保留' : '输入 API Key'
  const canBindWorkspace = Boolean(session && !session.workspace && api?.setSessionWorkspace)
    && !isPending(pending, actionKey.sessionBind(session?.id ?? '')) && !running[session?.id ?? '']
  const workspaceName = session?.workspace ? basenameOf(session.workspace) : '未绑定工作区'
  const branchInfo = session?.workspace ? branchBySession[session.id] : undefined
  const readiness = modelReadiness(modelProfiles, activeProfileId, modelsPhase === 'ready')
  const messagePhase = phaseOf(messagePhases, selectedId ?? '')
  const auditPhase = phaseOf(auditPhases, selectedId ?? '')
  // Each surface draws only its own slot; the dialog slot does not exist while
  // the dialog is closed, so a settings failure can never surface twice.
  const shown = errorView(errors, { sessionId: selectedId, hasApproval: Boolean(approval), settingsOpen })
  const savingProfile = isPending(pending, actionKey.settingsSave)
  const loadingSettings = isPending(pending, actionKey.settingsLoad)
  const profileLocked = savingProfile || loadingSettings
  // Approval submission is its own scope: it disables the two decision buttons
  // and nothing else — not the composer, not the model menu, not the settings.
  const decidingApproval = approval ? isPending(pending, actionKey.approvalDecide(approval.sessionId)) : false

  // P0-3: all layout reads/writes are coalesced into a single animation frame.
  function updateFollow(next: FollowState): void {
    if (next.following === followRef.current.following && next.hasNew === followRef.current.hasNew) return
    followRef.current = next
    setFollow(next)
  }
  function scrollToBottom(): void {
    if (followRaf.current !== null) return
    followRaf.current = requestAnimationFrame(() => {
      followRaf.current = null
      // A queued frame must not steal the scroll position back if the user
      // scrolled up between scheduling and this callback.
      if (!followRef.current.following) return
      const el = conversationRef.current
      if (el) el.scrollTop = el.scrollHeight
    })
  }
  function onConversationScroll(): void {
    const el = conversationRef.current
    if (el) updateFollow(scrollObserved(followRef.current, isAtBottom(el.scrollTop, el.scrollHeight, el.clientHeight)))
  }
  function goToLatest(): void {
    updateFollow(jumpToLatest())
    scrollToBottom()
  }
  // Debounced persistence of the composer draft for the selected session.
  useEffect(() => {
    if (!selectedId) return
    persistDraft(selectedId, getDraft(draftsRef.current, selectedId).text)
    return () => { if (draftSaveTimer.current) clearTimeout(draftSaveTimer.current) }
  }, [selectedId, draft, persistDraft])
  function loadMessages(id: string): void {
    if (!api?.listMessages) return
    setMessagePhases((current) => withPhase(current, id, 'loading'))
    void messageLoader.load(id)
  }
  function loadAudit(id: string): void {
    if (!api?.listAudit) return
    setAuditPhases((current) => withPhase(current, id, 'loading'))
    void auditLoader.load(id)
  }
  function loadRunHistory(id: string): void {
    if (api?.listRunHistory) void runHistoryLoader.load(id)
  }

  useEffect(() => {
    if (!api?.listModels) { setModelsPhase('error'); setModelsError('模型配置接口未接入，无法加载配置。'); return }
    let active = true
    setModelsPhase('loading')
    api.listModels().then((config) => { if (active) { setModelConfig(config); setModelsPhase('ready'); setModelsError('') } })
      .catch((e: unknown) => { if (active) { setModelsPhase('error'); setModelsError('读取模型配置失败，请重试。') } })
    return () => { active = false }
  }, [])

  useEffect(() => {
    let active = true
    if (!api?.listSessions) setSessionsPhase('error')
    else api.listSessions().then((items) => { if (active) { setSessions(items); setSelectedId((current) => current ?? items[0]?.id); setSessionsPhase('ready') } }).catch((e: unknown) => { if (active) { setSessionsPhase('error'); setErrors((current) => setGlobalError(current, failure('加载会话失败。请点击「重试加载会话」。', e))) } })
    // The version is only needed in the about box, so a failure stays quiet.
    api?.getAppVersion?.().then((version) => { if (active) setAppVersion(version) }).catch(() => { /* The box falls back to the name only. */ })
    let unsubscribe: (() => void) | undefined
    let auditSync: ReturnType<typeof createAuditSyncController> | undefined
    try { unsubscribe = api?.onEvent?.((event) => {
      // The application menu owns no session: it only asks the renderer to
      // repeat an action the user can also click in the window.
      if (event.type === 'menu_command') {
        const command = (event as { command?: unknown }).command
        if (command === 'new_session') void newSession()
        else if (command === 'open_settings') void openSettings()
        return
      }
      // This notification is not tied to the active renderer task.
      if (handleAuditInvalidation(event, (id) => { if (api?.listAudit) loadAudit(id) })) return
      // The timeline records every session's durable facts, live or in background.
      setRunTimelines(current => applyLiveEvent(current, event))
      // Revert approvals carry no requestId (user-initiated, outside any run);
      // they route per-session and must bypass the active-request gate.
      if ((event as { revert?: unknown }).revert === true && (event.type === 'approval' || event.type === 'approval_result')) {
        if (event.type === 'approval' && event.sessionId && event.proposal && typeof event.proposal === 'object') {
          const id = event.sessionId; const proposal = event.proposal as Omit<Approval, 'sessionId'>;
          setApprovals(current => ({ ...current, [id]: { ...proposal, sessionId: id } }));
        }
        if (event.type === 'approval_result' && event.sessionId && event.proposal && typeof event.proposal === 'object') {
          const proposal = event.proposal as { id?: unknown; status?: unknown; relativePath?: unknown };
          if (typeof proposal.id === 'string') {
            clearApproval(event.sessionId, proposal.id);
            setExecutionResults(current => updateExecutionResults(current, event));
          }
        }
        return;
      }
      // Never let an older task mutate the current request's UI.
      if (!matchesActiveRequest(activeRequests.current, event)) return
      if (event.sessionId && typeof event.requestId === 'string') {
        setRunViews(current => {
          const next = advanceRunView(current[event.sessionId], event)
          return next && next !== current[event.sessionId] ? { ...current, [event.sessionId]: next } : current
        })
      }
      if (event.type === 'context_compacted' && event.sessionId) {
        setContextAdjusted(current => ({ ...current, [event.sessionId!]: true }))
        announce('已整理较早的读取内容，完整工具结果仍保留在本地。')
      }
      // A failed turn belongs to the session that produced it, not to whatever
      // the user is looking at right now, and certainly not to the dialog.
      if (event.type === 'error' && typeof event.message === 'string') {
        const report = issue(event.message)
        const owner = typeof event.sessionId === 'string' ? event.sessionId : ''
        setErrors((current) => owner ? setSessionError(current, owner, report) : setGlobalError(current, report))
      }
      if (event.type === 'session' && event.session && typeof event.session === 'object') {
        const next = event.session as Session
        setSessions((items) => items.some((item) => item.id === next.id) ? items.map((item) => item.id === next.id ? next : item) : [next, ...items])
      }
      // Route by sessionId + requestId, never by the session currently on screen.
      // While the user reads another session, this task must keep accumulating.
      if (event.type === 'text' && typeof event.text === 'string' && typeof event.sessionId === 'string' && typeof event.requestId === 'string') {
        setLiveBySession((current) => appendText(current, event.sessionId as string, event.requestId as string, event.text as string))
      }
      if (event.type === 'approval' && event.sessionId && event.proposal && typeof event.proposal === 'object') {
        const id = event.sessionId; const proposal = event.proposal as Omit<Approval, 'sessionId'>
        setApprovals((current) => ({ ...current, [id]: { ...proposal, sessionId: id } }))
      }
      if (event.type === 'verification_approval' && event.sessionId && event.approval && typeof event.approval === 'object') {
        const next = event.approval as VerificationApprovalView
        if (typeof next.approvalId === 'string' && typeof next.proposalVersion === 'string')
          setVerificationApprovals(current => ({ ...current, [event.sessionId]: next }))
      }
      if (event.type === 'approval_result' && event.sessionId && event.proposal && typeof event.proposal === 'object') {
        const proposal = event.proposal as { id?: unknown; status?: unknown; error?: unknown; relativePath?: unknown }
        if (typeof proposal.id === 'string') {
          clearApproval(event.sessionId, proposal.id)
          setExecutionResults((current) => updateExecutionResults(current, event))
        }
      }
      if (event.type === 'tool_start' || event.type === 'awaiting_approval' || event.type === 'tool_result' || event.type === 'task_result') {
        setToolActivities((current) => updateToolActivities(current, event))
      }
      if (event.type === 'message_saved' && event.sessionId && typeof event.requestId === 'string') {
        dispatchDraft({ type: 'saved', sessionId: event.sessionId, requestId: event.requestId })
        persistDraft(event.sessionId, '')
        if (typeof event.messageId === 'string') setLiveBySession(current => confirmUser(current, event.sessionId, event.requestId as string, event.messageId as string))
        void refreshSessions()
        if (api?.getSessionBranch) void branchLoader.load(event.sessionId)
      }
      if (event.type === 'task_result' && event.sessionId && typeof event.requestId === 'string') {
        setPending(current => markPending(current, actionKey.taskStop(event.sessionId), false))
        dispatchDraft({ type: 'task_result', sessionId: event.sessionId, requestId: event.requestId })
        // Completed tasks are authoritative in the DB; failed/cancelled tasks
        // have no persisted assistant text, so keep it visible as unpersisted.
        setLiveBySession((current) => settleTurn(current, event.sessionId, event.requestId as string, event.status === 'completed'))
        delete activeRequests.current[event.sessionId]
        setExecutionResults((current) => updateExecutionResults(current, event))
        setRunning((items) => ({ ...items, [event.sessionId!]: false }))
        if (event.status !== 'completed') clearApproval(event.sessionId)
        setVerificationApprovals(current => { const next = { ...current }; delete next[event.sessionId]; return next })
        if (event.error || (event.status !== 'completed' && event.status !== 'cancelled')) {
          const owner = event.sessionId as string
          setErrors((current) => setSessionError(current, owner, issue(
            event.error && typeof event.error === 'object' && 'code' in event.error && event.error.code === 'context_limit'
              ? '当前会话容量不足。请新建会话并缩小任务或文件范围；之前的修改请以审批结果和实际文件为准。'
              : `任务结束：${String(event.status)}。请核对消息历史与实际文件后再重试。`,
            event.error ? JSON.stringify(event.error) : ''
          )))
        }
        if (api?.listMessages) loadMessages(event.sessionId)
        loadRunHistory(event.sessionId)
      }
    }) } catch (e) { setAuditSyncError(failure('订阅事件失败。历史摘要可能过期。', e)) }
    if (unsubscribe && api?.takeAuditInvalidations && api.listAudit && api.listSessions) {
      auditSync = createAuditSyncController(() => api.takeAuditInvalidations!(), () => api.listSessions!(), (id) => { loadAudit(id) }, (e) => setAuditSyncError(failure('同步历史摘要失败。历史摘要可能过期。', e)), () => setAuditSyncError(null))
      void auditSync.sync()
    } else if (!api?.onEvent || !api.takeAuditInvalidations || !api.listAudit || !api.listSessions) {
      setAuditSyncError(issue('历史摘要同步接口不可用，摘要可能过期。'))
    } else if (!unsubscribe) {
      setAuditSyncError(issue('事件订阅未建立，历史摘要可能过期。'))
    }
    return () => { active = false; auditSync?.cancel(); unsubscribe?.() }
    // Subscription is permanent: changing sessions must only change the view,
    // never tear down event delivery or re-read the session list.
  }, [auditSyncRetry])

  useEffect(() => {
    if (!api?.listProjects) return
    let active = true
    api.listProjects().then(items => { if (active) setProjects(items) }).catch(() => { /* display-only; retry on next meta change */ })
    return () => { active = false }
  }, [])
  const refreshProjects = useCallback((): void => {
    void api?.listProjects?.().then(items => setProjects(items)).catch(() => {})
  }, [])
  useEffect(() => {
    if (!selectedId) return
    // Each session opens at its latest output; do not carry a stale
    // "user scrolled up" state over from the previous session.
    followRef.current = jumpToLatest(); setFollow(jumpToLatest()); scrollToBottom()
    if (!api?.listMessages) return
    // A running session that was never opened still needs its history. The live
    // turn lives outside messagesBySession, so reloading cannot erase in-flight text.
    const loaded = messagesBySession[selectedId] !== undefined
    if (!activeRequests.current[selectedId] || !loaded) loadMessages(selectedId)
  }, [selectedId])
  useEffect(() => {
    if (selectedId && api?.listAudit) loadAudit(selectedId)
  }, [selectedId, running[selectedId ?? '']])
  useEffect(() => {
    if (selectedId) loadRunHistory(selectedId)
  }, [selectedId])
  // Reload each run's durable timeline; live entries are merged forward-only.
  useEffect(() => {
    if (!selectedId || !api?.readRunEvents || !api?.listRunHistory) return
    let active = true
    void (async () => {
      const history = await api!.listRunHistory!(selectedId).catch(() => [])
      for (const run of history) {
        try {
          const page = await api!.readRunEvents!({ sessionId: selectedId, runId: run.id })
          if (!active) return
          setRunTimelines(current => applySnapshot(current, selectedId, page.events))
        } catch { /* a failed page leaves history partial; retry on next switch */ }
      }
    })()
    return () => { active = false }
  }, [selectedId])
  // Task-ledger changes for the reviewed session.
  useEffect(() => {
    if (!selectedId || !api?.listSessionChanges) { setSessionChanges([]); return }
    let active = true
    void api.listSessionChanges!(selectedId).then(items => { if (active) setSessionChanges(items) }).catch(() => { if (active) setSessionChanges([]) })
    setWorkspaceChanges(null)
    setManagedView(null)
    setManagedPreview(null)
    setManagedNotice(undefined)
    setContinueParent(undefined)
    if (api?.loadDraft) {
      void api.loadDraft!(selectedId).then(draft => {
        if (!active) return
        persistedRevisions.current[selectedId] = draft ? draft.revision : null
        if (draft?.text) dispatchDraft({ type: 'restore', sessionId: selectedId, text: draft.text })
      }).catch(() => {})
    }
    if (api?.getRecoverySummary) {
      void api.getRecoverySummary!(selectedId).then(view => { if (active) setRecovery(view) }).catch(() => { if (active) setRecovery(null) })
    } else if (active) setRecovery(null)
    return () => { active = false }
  }, [selectedId])
  const loadWorkspaceChanges = useCallback((): void => {
    if (!selectedId || !api?.getWorkspaceChanges) return
    void api.getWorkspaceChanges!(selectedId).then(view => setWorkspaceChanges(view)).catch(() => setWorkspaceChanges({ available: false, reason: 'git-failed' }))
  }, [selectedId])
  // Managed worktree: the task works in an isolated tree, and applying back
  // goes through the normal approval card one file at a time.
  const loadManagedWorkspace = useCallback((): void => {
    if (!selectedId || !api?.getManagedWorkspace) return
    void api.getManagedWorkspace!(selectedId).then(view => setManagedView(view)).catch(() => setManagedView(null))
  }, [selectedId])
  const createManagedWorkspace = useCallback((): void => {
    if (!selectedId || !api?.createManagedWorkspace) return
    setManagedBusy(true)
    setManagedNotice(undefined)
    void api.createManagedWorkspace!(selectedId)
      .then(view => { setManagedView(view); setManagedNotice('受管工作区已创建，本任务的改动会发生在工作树中，审查后再应用回主目录。') })
      .catch((error: unknown) => setManagedNotice(ipcText(error)))
      .finally(() => setManagedBusy(false))
  }, [selectedId])
  const previewApplyBack = useCallback((): void => {
    if (!selectedId || !api?.previewApplyBack) return
    setManagedBusy(true)
    void api.previewApplyBack!(selectedId)
      .then(preview => {
        setManagedPreview(preview)
        setManagedNotice(!preview.available ? '当前没有可预览的应用回内容。'
          : preview.conflicts.length ? '主目录已经发生变化，本次不会应用任何改动；受管工作区会保留供你核对。'
            : preview.files.length ? '预览已生成；应用时每个文件都需要单独批准。' : '受管工作区没有可应用回主目录的改动。')
      })
      .catch((error: unknown) => setManagedNotice(ipcText(error)))
      .finally(() => setManagedBusy(false))
  }, [selectedId])
  const applyBack = useCallback((): void => {
    if (!selectedId || !api?.applyBack) return
    setManagedBusy(true)
    void api.applyBack!(selectedId)
      .then(outcome => { setManagedNotice(outcome.guidance); loadManagedWorkspace() })
      .catch((error: unknown) => setManagedNotice(ipcText(error)))
      .finally(() => setManagedBusy(false))
  }, [selectedId, loadManagedWorkspace])
  const archiveManagedWorkspace = useCallback((): void => {
    if (!selectedId || !api?.archiveManagedWorkspace) return
    setManagedBusy(true)
    void api.archiveManagedWorkspace!(selectedId)
      .then(view => { setManagedView(view); setManagedNotice('已归档。工作树、分支和文件都保留，只是不再作为进行中的任务显示。') })
      .catch((error: unknown) => setManagedNotice(ipcText(error)))
      .finally(() => setManagedBusy(false))
  }, [selectedId])
  const cleanupManagedWorkspace = useCallback((): void => {
    if (!selectedId || !api?.cleanupManagedWorkspace) return
    setManagedBusy(true)
    void api.cleanupManagedWorkspace!(selectedId)
      .then(result => {
        setManagedNotice(result.guidance)
        if (result.status === 'cleaned') { setManagedView(null); setManagedPreview(null) } else loadManagedWorkspace()
      })
      .catch((error: unknown) => setManagedNotice(ipcText(error)))
      .finally(() => setManagedBusy(false))
  }, [selectedId, loadManagedWorkspace])
  const onRevertOutcome = useCallback((changeId: string, outcome: RevertOutcome): void => {
    setRevertOutcomes(current => ({ ...current, [changeId]: outcome }))
    if (outcome.status === 'applied') {
      announce('撤销提案已应用；文件已恢复到修改前的内容。')
      if (selectedId && api?.listSessionChanges) void api.listSessionChanges!(selectedId).then(items => setSessionChanges(items)).catch(() => {})
    }
    if (outcome.status === 'rejected') announce('撤销提案已拒绝，文件未修改。')
  }, [selectedId, announce])
  // The branch chip refreshes on session switch, after binding (workspace dep), and at
  // each saved message below; deliberately no polling, matching the rest of the app.
  useEffect(() => {
    if (!selectedId || !session?.workspace || !api?.getSessionBranch) return
    void branchLoader.load(selectedId)
  }, [selectedId, session?.workspace, branchLoader])
  useEffect(() => { setReadinessNudge(false) }, [selectedId])
  useEffect(() => {
    const trimmed = query.trim()
    if (!trimmed || !api?.searchSessions) { setSearchResults(null); return }
    const timer = setTimeout(() => {
      void api.searchSessions!({ query: trimmed, scope: 'all' })
        .then(items => setSearchResults(items)).catch(() => setSearchResults([]))
    }, 250)
    return () => clearTimeout(timer)
  }, [query])
  useEffect(() => { if (readiness.kind === 'ready') setReadinessNudge(false) }, [readiness.kind])
  useEffect(() => () => { if (followRaf.current !== null) cancelAnimationFrame(followRaf.current) }, [])
  // P1-1: the settings page covers the workspace, so the app behind it goes
  // inert. Focus still has to be managed: it moves into the page when it
  // opens and returns to whatever opened it when the user goes back. If that
  // control is gone, focus is left alone rather than dropped on <body>.
  useEffect(() => {
    if (settingsOpen) return
    const trigger = settingsOpenerRef.current
    if (trigger && document.contains(trigger)) trigger.focus()
  }, [settingsOpen])
  // Streaming text changes this key on every delta; scrollToBottom coalesces
  // the resulting layout reads into one rAF instead of one read per token.
  const lastVisible = visible[visible.length - 1]
  const contentKey = `${selectedId ?? ''}|${visible.length}|${lastVisible?.content.length ?? 0}|${(toolActivities[selectedId ?? ''] ?? []).length}|${(executionResults[selectedId ?? ''] ?? []).length}|${approval ? 1 : 0}|${running[selectedId ?? ''] ? 1 : 0}`
  useEffect(() => {
    if (!session) return
    if (followRef.current.following) scrollToBottom()
    else updateFollow(contentArrived(followRef.current))
  }, [contentKey])
  function addSession(next: Session): void {
    setSessions((items) => [next, ...items.filter((item) => item.id !== next.id)]); setSelectedId(next.id)
  }
  async function newSession(): Promise<void> {
    if (!api?.createSession) return
    setPending((current) => markPending(current, actionKey.sessionCreate, true))
    setErrors((current) => setGlobalError(current, null))
    try { addSession(await api.createSession()); announce('已创建新会话。') }
    catch (e) { setErrors((current) => setGlobalError(current, failure('创建会话失败。请重试；若持续失败，请重启应用。', e))) }
    finally { setPending((current) => markPending(current, actionKey.sessionCreate, false)) }
  }
  async function bindWorkspace(): Promise<void> {
    if (!session || !api?.setSessionWorkspace) return
    const sessionId = session.id
    setPending((current) => markPending(current, actionKey.sessionBind(sessionId), true))
    setErrors((current) => setSessionError(current, sessionId, null))
    try {
      const updated = await api.setSessionWorkspace(sessionId)
      if (updated) {
        setSessions((items) => items.map((item) => item.id === updated.id ? updated : item))
        announce(updated.workspace ? `已绑定工作区：${basenameOf(updated.workspace)}` : '已绑定工作区。')
      }
    } catch (e) { setErrors((current) => setSessionError(current, sessionId, failure('选择工作区失败。请重新选择，并确认目录可读写。', e))) }
    finally { setPending((current) => markPending(current, actionKey.sessionBind(sessionId), false)) }
  }
  async function removeSession(item: Session): Promise<void> {
    if (!api?.deleteSession || !window.confirm(`删除会话“${item.title}”？`)) return
    const key = actionKey.sessionDelete(item.id)
    setPending((current) => markPending(current, key, true))
    setErrors((current) => setGlobalError(current, null))
    try {
      await api.deleteSession(item.id)
      setSessions((items) => items.filter((entry) => entry.id !== item.id))
      setLiveBySession((current) => dropTurn(current, item.id))
      const omit = <T,>(values: Record<string, T>): Record<string, T> => { const next = { ...values }; delete next[item.id]; return next }
      messageLoader.forget(item.id); auditLoader.forget(item.id); branchLoader.forget(item.id)
      delete activeRequests.current[item.id]
      setMessagesBySession(omit); setAuditBySession(omit); setAuditErrors(omit)
      setMessagePhases(omit); setAuditPhases(omit); setRunning(omit)
      setApprovals(omit); setToolActivities(omit); setExecutionResults(omit)
      setContextAdjusted(omit); setBranchBySession(omit)
      dispatchDraft({ type: 'drop', sessionId: item.id })
      setErrors((current) => dropSessionErrors(current, item.id))
      if (selectedId === item.id) setSelectedId(undefined)
      announce('会话已删除。')
    } catch (e) { setErrors((current) => setGlobalError(current, failure('删除会话失败。请重试。', e))) }
    finally { setPending((current) => markPending(current, key, false)) }
  }
  async function togglePin(session: Session): Promise<void> {
    if (!api?.updateSessionMeta) return
    try {
      const updated = await api.updateSessionMeta({ sessionId: session.id, pinned: !session.pinnedAt })
      setSessions(items => items.map(item => item.id === updated.id ? updated : item))
      refreshProjects()
    } catch (e) { setErrors((current) => setGlobalError(current, failure('置顶状态更新失败。请重试。', e))) }
  }
  async function toggleArchive(session: Session): Promise<void> {
    if (!api?.updateSessionMeta) return
    try {
      const updated = await api.updateSessionMeta({ sessionId: session.id, archived: !session.archivedAt })
      setSessions(items => items.map(item => item.id === updated.id ? updated : item))
      announce(updated.archivedAt ? '任务已归档，可在搜索中找到。' : '任务已取消归档。')
      refreshProjects()
    } catch (e) { setErrors((current) => setGlobalError(current, failure('归档状态更新失败。请重试。', e))) }
  }
  const startContinueRun = useCallback((runId: string): void => {
    setContinueParent(runId)
    announce('已进入继续模式：下一条发送的消息将关联该中断任务。')
  }, [announce])
  function editProfile(profile: ModelProfile): void {
    setEditingId(profile.id)
    setProfileForm({ name: profile.name, baseURL: profile.baseURL, model: profile.model })
    setProfileKey(''); setClearProfileKey(false); setNotice(''); setErrors((current) => setSettingsError(current, null)); setFormErrors({})
  }
  function newProfile(): void {
    setEditingId(null)
    setProfileForm({ name: '', baseURL: 'https://api.deepseek.com', model: 'deepseek-flash' })
    setProfileKey(''); setClearProfileKey(false); setNotice(''); setErrors((current) => setSettingsError(current, null)); setFormErrors({})
  }
  async function refreshSessions(): Promise<void> {
    if (!api?.listSessions) return
    setSessionsPhase('loading')
    try { setSessions(await api.listSessions()); setSessionsPhase('ready') }
    catch (e) { setSessionsPhase('error'); setErrors((current) => setGlobalError(current, failure('加载会话失败。请点击「重试加载会话」。', e))) }
  }
  async function openSettings(): Promise<void> {
    // Remember what opened the page so going back can return focus there. The
    // in-page retry button calls this again while open; keep the original.
    if (!settingsOpenRef.current) {
      const trigger = document.activeElement
      settingsOpenerRef.current = trigger instanceof HTMLElement ? trigger : null
    }
    // Every entry point opens the model section: it is what the composer link
    // and the application menu both promise. Other sections load on demand.
    setSettingsOpen(true); setSettingsSection('models'); setNotice(''); setErrors((current) => setSettingsError(current, null)); setFormErrors({})
    if (!api?.listModels) { setModelsPhase('error'); setModelsError('模型配置接口未接入，无法加载配置。'); return }
    setPending((current) => markPending(current, actionKey.settingsLoad, true)); setModelsPhase('loading')
    try {
      const config = await api.listModels()
      setModelConfig(config); setModelsPhase('ready'); setModelsError('')
      const first = config.profiles.find((item) => item.id === config.defaultProfileId) ?? config.profiles[0]
      if (first) editProfile(first); else newProfile()
    } catch (e) {
      setModelsPhase('error'); setModelsError('读取模型配置失败，请重试。')
      // The settings page has its own inline message for this; do not repeat it in the main panel.
      setErrors((current) => setSettingsError(current, failure('读取模型配置失败。请重试；若持续失败，请重启应用。', e)))
    } finally { setPending((current) => markPending(current, actionKey.settingsLoad, false)) }
  }
  function closeSettings(): void {
    setSettingsOpen(false)
  }
  function addModel(baseURL: string): void {
    // A second model on the same provider: the address is reused, the key is not.
    setEditingId(null)
    setProfileForm({ name: '', baseURL, model: '' })
    setProfileKey(''); setClearProfileKey(false); setNotice(''); setErrors((current) => setSettingsError(current, null)); setFormErrors({})
  }
  async function saveProfile(event: React.FormEvent): Promise<void> {
    event.preventDefault(); if (!api?.saveModel) return
    const issues = validateProfileInput(profileForm, {
      isNew: !editingId,
      hasApiKey: editingProfile?.hasApiKey ?? false,
      baseURLChanged: Boolean(editingProfile && editingProfile.baseURL !== profileForm.baseURL),
      keyProvided: Boolean(profileKey),
      clearKey: clearProfileKey,
      keyStatus: editingProfile?.keyStatus,
    })
    if (Object.keys(issues).length) { setFormErrors(issues); return }
    setFormErrors({})
    setPending((current) => markPending(current, actionKey.settingsSave, true))
    setErrors((current) => setSettingsError(current, null)); setNotice('')
    try {
      const input: ModelProfileInput = {
        ...(editingId ? { id: editingId } : {}),
        name: profileForm.name, baseURL: profileForm.baseURL, model: profileForm.model,
        ...(clearProfileKey ? { apiKey: '' } : profileKey ? { apiKey: profileKey } : {}),
      }
      const previous = new Set(modelProfiles.map((item) => item.id))
      const next = await api.saveModel(input)
      setModelConfig(next)
      const saved = editingId ? next.profiles.find((item) => item.id === editingId) : next.profiles.find((item) => !previous.has(item.id))
      if (saved) editProfile(saved); else newProfile()
      setNotice('模型配置已保存。')
    } catch (e) { setErrors((current) => setSettingsError(current, failure('保存配置失败。请检查填写内容后重试。', e))) }
    finally { setPending((current) => markPending(current, actionKey.settingsSave, false)) }
  }
  async function testProfile(profile: ModelProfile): Promise<void> {
    if (!api?.testModel) return
    const key = actionKey.settingsTest(profile.id)
    setPending((current) => markPending(current, key, true))
    setErrors((current) => setSettingsError(current, null)); setNotice('')
    try { await api.testModel(profile.id); setNotice(`“${profile.name}”连接测试成功。`) }
    catch (e) { setErrors((current) => setSettingsError(current, failure('连接测试失败。请检查 API 地址、模型名称与 API Key。', e))) }
    finally { setPending((current) => markPending(current, key, false)) }
  }
  async function setDefaultProfile(profile: ModelProfile): Promise<void> {
    if (!api?.setDefaultModel) return
    const key = actionKey.settingsDefault(profile.id)
    setPending((current) => markPending(current, key, true))
    setErrors((current) => setSettingsError(current, null)); setNotice('')
    try { setModelConfig(await api.setDefaultModel(profile.id)); setNotice(`已将“${profile.name}”设为新会话的默认模型；已有会话保持自己的选择。`) }
    catch (e) { setErrors((current) => setSettingsError(current, failure('设置默认模型失败。请重试。', e))) }
    finally { setPending((current) => markPending(current, key, false)) }
  }
  async function deleteProfile(profile: ModelProfile): Promise<void> {
    if (!api?.deleteModel) return
    if (!window.confirm(`删除模型配置“${profile.name}”？使用该配置的会话将改为使用默认模型。`)) return
    const key = actionKey.settingsDelete(profile.id)
    setPending((current) => markPending(current, key, true))
    setErrors((current) => setSettingsError(current, null)); setNotice('')
    try {
      const next = await api.deleteModel(profile.id)
      setModelConfig(next); await refreshSessions()
      const first = next.profiles.find((item) => item.id === next.defaultProfileId) ?? next.profiles[0]
      if (first) editProfile(first); else newProfile()
      setNotice('模型配置已删除。')
    } catch (e) { setErrors((current) => setSettingsError(current, failure('删除配置失败。请重试。', e))) }
    finally { setPending((current) => markPending(current, key, false)) }
  }
  async function loadArchived(): Promise<void> {
    if (!api?.listSessionsPage) { setArchivePhase('error'); setArchiveError('归档列表接口未接入。'); return }
    setArchivePhase('loading')
    try {
      const page = await api.listSessionsPage({ scope: 'archived', limit: 100 })
      setArchived(page.items); setArchivePhase('ready'); setArchiveError('')
    } catch (e) {
      setArchivePhase('error'); setArchiveError('归档列表加载失败，请重试。')
      setErrors((current) => setSettingsError(current, failure('加载归档任务失败。请重试。', e)))
    }
  }
  async function restoreArchived(item: Session): Promise<void> {
    if (!api?.updateSessionMeta) return
    setArchiveBusy(true)
    try {
      await api.updateSessionMeta({ sessionId: item.id, archived: false })
      await loadArchived(); await refreshSessions()
      announce(`已恢复“${item.title || '未命名会话'}”。`)
    } catch (e) { setErrors((current) => setSettingsError(current, failure('恢复归档任务失败。请重试。', e))) }
    finally { setArchiveBusy(false) }
  }
  async function deleteArchived(item: Session): Promise<void> {
    if (!api?.deleteSession) return
    if (!window.confirm(`永久删除“${item.title || '未命名会话'}”？该任务的消息与记录都会一起删除，无法恢复。`)) return
    setArchiveBusy(true)
    try {
      await api.deleteSession(item.id)
      await loadArchived(); await refreshSessions()
      announce(`已删除“${item.title || '未命名会话'}”。`)
    } catch (e) { setErrors((current) => setSettingsError(current, failure('删除归档任务失败。请重试。', e))) }
    finally { setArchiveBusy(false) }
  }
  async function changeSessionModel(profileId: string): Promise<void> {
    if (!session || !api?.setSessionModel || !profileId) return
    const sessionId = session.id
    setPending((current) => markPending(current, actionKey.sessionModel(sessionId), true))
    setErrors((current) => setSessionError(current, sessionId, null))
    try {
      const updated = await api.setSessionModel({ sessionId, profileId })
      setSessions((items) => items.map((item) => item.id === updated.id ? updated : item))
    } catch (e) { setErrors((current) => setSessionError(current, sessionId, failure('切换模型失败。请重新选择。', e))) }
    finally { setPending((current) => markPending(current, actionKey.sessionModel(sessionId), false)) }
  }
  async function changeSessionApprovalMode(mode: ApprovalMode): Promise<void> {
    if (!session || !api?.setSessionApprovalMode) return
    const sessionId = session.id
    setPending((current) => markPending(current, actionKey.sessionApprovalMode(sessionId), true))
    setErrors((current) => setSessionError(current, sessionId, null))
    try {
      const updated = await api.setSessionApprovalMode({ sessionId, mode })
      setSessions((items) => items.map((item) => item.id === updated.id ? updated : item))
      announce(mode === 'full' ? '已启用始终授权：本会话的 Agent 修改将直接写入。'
        : mode === 'smart' ? '已启用智能授权：低风险文件修改自动批准。' : '已切换为主动询问：每次修改都需批准。')
    } catch (e) { setErrors((current) => setSessionError(current, sessionId, failure('切换审批模式失败。请重试。', e))) }
    finally { setPending((current) => markPending(current, actionKey.sessionApprovalMode(sessionId), false)) }
  }
  async function send(event: React.FormEvent): Promise<void> {
    event.preventDefault(); const content = draft.trim()
    if (!session || !content || !api?.sendMessage || running[session.id] || activeRequests.current[session.id]) return
    if (sessionDraft.retryUncertain && !window.confirm('上次任务的消息保存状态未确认。请先检查消息历史和实际文件，避免重复执行。仍要发送吗？')) return
    // The readiness strip already explains what is missing and offers a fix;
    // focusing it is feedback enough and avoids saying the same thing twice.
    if (readiness.kind !== 'ready') { setReadinessNudge(true); readinessRef.current?.focus(); return }
    const original = draft; const clearedRevision = sessionDraft.revision + 1; const requestId = crypto.randomUUID()
    messageLoader.invalidate(session.id)
    activeRequests.current[session.id] = requestId
    setRunViews(current => ({ ...current, [session.id]: { requestId, phase: 'reading' } }))
    setContextAdjusted(current => ({ ...current, [session.id]: false }))
    setErrors((current) => setSessionError(current, session.id, null)); setRunning((items) => ({ ...items, [session.id]: true }));
    // Show the user's own message immediately, before the network or approval wait.
    setLiveBySession((current) => startTurn(current, session.id, requestId, content))
    dispatchDraft({ type: 'send', sessionId: session.id, original, clearedRevision, requestId })
    const parentRunId = continueParent
    setContinueParent(undefined)
    try { await api.sendMessage({ sessionId: session.id, content, requestId, parentRunId }) } catch (e) {
      if (activeRequests.current[session.id] !== requestId) return
      delete activeRequests.current[session.id]
      setRunning((items) => ({ ...items, [session.id]: false })); setLiveBySession((current) => markUserFailed(current, session.id, requestId)); dispatchDraft({ type: 'failed', sessionId: session.id, requestId })
      setErrors((current) => setSessionError(current, session.id, failure('发送失败。请检查网络与模型配置后重试；重发前先确认上次是否已执行。', e)))
    }
  }
  async function stop(): Promise<void> {
    if (!session || !api?.stopTask) return
    const key = actionKey.taskStop(session.id)
    setPending((current) => markPending(current, key, true))
    setErrors((current) => setSessionError(current, session.id, null))
    announce('已请求停止，正在等待任务结束；已开始的写入需要落定。')
    setRunViews(current => current[session.id] ? { ...current, [session.id]: { ...current[session.id], phase: 'stopping' } } : current)
    try { await api.stopTask(session.id) }
    catch (e) { setPending((current) => markPending(current, key, false)); setErrors((current) => setSessionError(current, session.id, failure('停止任务失败。请重试；任务可能仍在运行，请核对消息与文件。', e))) }
  }
  async function decide(approved: boolean): Promise<void> {
    if (!approval || !api?.respondToApproval) return
    const { id, sessionId } = approval
    const key = actionKey.approvalDecide(sessionId)
    setPending((current) => markPending(current, key, true))
    if (approved) setRunViews(current => current[sessionId] ? { ...current, [sessionId]: { ...current[sessionId], phase: 'applying' } } : current)
    setErrors((current) => setApprovalError(current, sessionId, null))
    try { await api.respondToApproval({ approvalId: id, proposalVersion: approval.proposalVersion,
      decision: approved ? 'approved' : 'rejected' }); clearApproval(sessionId, id); announce(approved ? '已提交批准，等待工具执行。' : '已拒绝，文件未修改。') }
    catch (e) { setRunViews(current => current[sessionId] ? { ...current, [sessionId]: { ...current[sessionId], phase: 'unknown' } } : current); setErrors((current) => setApprovalError(current, sessionId, failure('审批结果未确认。请先核对执行结果与实际文件，再决定是否重试。', e))) }
    finally { setPending((current) => markPending(current, key, false)) }
  }
  async function decideVerification(input: VerificationApprovalDecision): Promise<void> {
    if (!selectedId || !verificationApproval || !api?.respondToVerification) return
    const owner = selectedId
    await api.respondToVerification(input)
    setVerificationApprovals(current => {
      if (current[owner]?.approvalId !== input.approvalId) return current
      const next = { ...current }; delete next[owner]; return next
    })
    announce(input.decision === 'approved' ? '已提交验证授权，等待执行结果。' : '已拒绝本次验证。')
  }
  const run = session && !running[session.id] ? runHistory[session.id]?.[0] : undefined
  const onVerificationDecision = api?.respondToVerification ? decideVerification : undefined
  return <>
    <div className="sr-only" role="status" aria-live="polite" aria-atomic="true"><span key={announcement.seq}>{announcement.text}</span></div>
    <AppShell
    connected={connected}
    settingsOpen={settingsOpen}
    sessions={query.trim() && searchResults ? searchResults : sessions}
    projects={projects}
    query={query}
    selectedId={selectedId}
    sessionsPhase={sessionsPhase}
    pending={pending}
    canCreateSession={Boolean(api?.createSession)}
    canDeleteSession={Boolean(api?.deleteSession)}
    onSelectSession={setSelectedId}
    onQueryChange={setQuery}
    onPinSession={(session) => void togglePin(session)}
    onArchiveSession={(session) => void toggleArchive(session)}
    onNewSession={() => void newSession()}
    onDeleteSession={(item) => void removeSession(item)}
    onRetrySessions={() => void refreshSessions()}
    onOpenSettings={() => void openSettings()}
    session={session}
    runView={runView}
    shownGlobal={shown.global}
    onDismissGlobal={() => setErrors((current) => setGlobalError(current, null))}
    conversationRef={conversationRef}
    onConversationScroll={onConversationScroll}
    canListMessages={Boolean(api?.listMessages)}
    canListAudit={Boolean(api?.listAudit)}
    readLog={api?.readVerificationLog}
    run={run}
    runHistoryError={session ? runHistoryErrors[session.id] : undefined}
    executionItems={session ? executionResults[session.id] ?? [] : []}
    timelines={session ? sessionTimelines(runTimelines, session.id) : []}
    changes={sessionChanges}
    workspace={workspaceChanges}
    onExpandChange={(changeId) => api!.readChangeDiff!(selectedId ?? '', changeId)}
    onRevertChange={(changeId) => api!.proposeRevert!(selectedId ?? '', changeId)}
    onRevertOutcome={onRevertOutcome}
    onLoadWorkspace={loadWorkspaceChanges}
    managed={api?.getManagedWorkspace ? {
      view: managedView,
      preview: managedPreview,
      notice: managedNotice,
      busy: managedBusy,
      onLoad: loadManagedWorkspace,
      onCreate: createManagedWorkspace,
      onPreview: previewApplyBack,
      onApply: applyBack,
      onArchive: archiveManagedWorkspace,
      onCleanup: cleanupManagedWorkspace
    } : undefined}
    recovery={session ? recovery : null}
    onContinueRun={startContinueRun}
    visible={visible}
    messagePhase={messagePhase}
    contextAdjusted={Boolean(session && contextAdjusted[session.id])}
    toolItems={session ? toolActivities[session.id] ?? [] : []}
    audit={audit}
    auditPhase={auditPhase}
    auditError={auditError}
    auditSyncError={auditSyncError}
    canRetryAuditSync={Boolean(api?.onEvent && api.takeAuditInvalidations && api.listAudit && api.listSessions)}
    running={Boolean(session && running[session.id])}
    onCopyLink={handleLinkCopied}
    onCopyMessage={handleMessageCopied}
    onRetryMessages={() => { if (session) loadMessages(session.id) }}
    onRetryRunHistory={() => { if (session) loadRunHistory(session.id) }}
    onRetryAuditSync={() => setAuditSyncRetry((value) => value + 1)}
    approval={approval}
    shownApproval={shown.approval}
    decidingApproval={decidingApproval}
    canRespondApproval={Boolean(api?.respondToApproval)}
    onDecide={(approved) => void decide(approved)}
    verificationApproval={verificationApproval}
    onVerificationDecision={onVerificationDecision}
    draft={draft}
    sessionDraft={sessionDraft}
    readiness={readiness}
    readinessNudge={readinessNudge}
    readinessRef={readinessRef}
    follow={follow}
    branchInfo={branchInfo}
    workspaceName={workspaceName}
    modelProfiles={modelProfiles}
    activeProfile={activeProfile}
    activeProfileId={activeProfileId}
    shownSession={shown.session}
    canBindWorkspace={canBindWorkspace}
    canSendMessage={Boolean(api?.sendMessage)}
    canStop={Boolean(api?.stopTask)}
    canSetSessionModel={Boolean(api?.setSessionModel)}
    canSetApprovalMode={Boolean(api?.setSessionApprovalMode)}
    onDraftChange={(text) => { if (session) dispatchDraft({ type: 'edit', sessionId: session.id, text }) }}
    onRecoverDraft={(index) => { if (session) dispatchDraft({ type: 'recover', sessionId: session.id, index }) }}
    onSend={(event) => void send(event)}
    onStop={() => void stop()}
    onBindWorkspace={() => void bindWorkspace()}
    onGoToLatest={goToLatest}
    onDismissSessionError={() => setErrors((current) => setSessionError(current, selectedId ?? '', null))}
    onChangeSessionModel={(profileId) => changeSessionModel(profileId)}
    onChangeApprovalMode={(mode) => changeSessionApprovalMode(mode)}
  />
    {settingsOpen && <div className="settings-overlay">
      <SettingsPage section={settingsSection} onSectionChange={(section) => {
        setSettingsSection(section)
        if (section === 'archive') void loadArchived()
      }} onBack={closeSettings}>
        {settingsSection === 'models' && <ModelSettingsSection
          modelConfig={modelConfig} modelProfiles={modelProfiles} editingProfile={editingProfile} editingId={editingId}
          profileForm={profileForm} profileKey={profileKey} clearProfileKey={clearProfileKey} formErrors={formErrors}
          keyPlaceholder={keyPlaceholder} notice={notice} shownSettings={shown.settings} modelsPhase={modelsPhase}
          modelsError={modelsError} savingProfile={savingProfile} loadingSettings={loadingSettings} profileLocked={profileLocked}
          pending={pending} canListModels={Boolean(api?.listModels)} canSaveModel={Boolean(api?.saveModel)}
          canTestModel={Boolean(api?.testModel)} canSetDefaultModel={Boolean(api?.setDefaultModel)} canDeleteModel={Boolean(api?.deleteModel)}
          onEditProfile={editProfile} onNewProfile={newProfile} onAddModel={addModel} onFormChange={setProfileForm}
          onKeyChange={(key) => { setProfileKey(key); setClearProfileKey(false) }}
          onClearKeyToggle={(checked) => { setClearProfileKey(checked); if (checked) setProfileKey('') }}
          onSaveProfile={(event) => void saveProfile(event)}
          onTestProfile={(profile) => void testProfile(profile)}
          onSetDefaultProfile={(profile) => void setDefaultProfile(profile)}
          onDeleteProfile={(profile) => void deleteProfile(profile)}
          onDismissSettingsError={() => setErrors((current) => setSettingsError(current, null))}
          onRetryLoad={() => void openSettings()} />}
        {settingsSection === 'general' && <GeneralSection connected={connected} modelConfig={modelConfig} profileCount={modelProfiles.length} />}
        {settingsSection === 'shortcuts' && <ShortcutsSection version={appVersion}
          onWindowCommand={(command) => { void api?.runWindowCommand?.(command) }} />}
        {settingsSection === 'archive' && <ArchiveSection sessions={archived} phase={archivePhase} error={archiveError}
          busy={archiveBusy} onReload={() => void loadArchived()}
          onRestore={(item) => void restoreArchived(item)} onDelete={(item) => void deleteArchived(item)} />}
      </SettingsPage>
    </div>}
  </>
}
// Tests import App directly; the production bootstrap only runs when #root exists.
export { App };
const root = document.getElementById('root')
if (root) createRoot(root).render(<React.StrictMode><App /></React.StrictMode>)
