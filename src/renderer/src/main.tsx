import React, { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { AuditSummary, BranchInfo, KAgentApi, Message, ModelConfig, ModelProfile, ModelProfileInput, RunHistoryItem, Session, VerificationApprovalDecision, VerificationApprovalView } from '../../shared/api'
import { ApprovalDiff, ApprovalIdentity, type ApprovalContent } from './approval-diff'
import { ToolActivityList, updateToolActivities, type ToolActivities } from './tool-activity'
import { ExecutionResultList, updateExecutionResults, type ExecutionResults } from './execution-result'
import { RunOutcomeCard, RunStatusBar, VerificationApprovalCard, advanceRunView, type RunView } from './run-view'
import { auditStatus } from './audit-status'
import { createAuditSyncController, handleAuditInvalidation } from './audit-refresh'
import { getDraft, updateDrafts } from './drafts'
import { matchesActiveRequest, type ActiveRequests } from './request-gate'
import { createMessageLoader } from './message-loader'
import { appendText, clearSettledTurn, confirmUser, dropTurn, markUserFailed, settleTurn, startTurn, visibleMessages, type LiveTurns, type LiveView } from './live-turn'
import { Markdown } from './markdown-view'
import { contentArrived, isAtBottom, jumpToLatest, scrollObserved, type FollowState } from './scroll-follow'
import { modelReadiness, validateProfileInput } from './model-readiness'
import { phaseHint, phaseOf, withPhase, type Phase, type Phases } from './load-phase'
import { auditTone, toneClass } from './status-tone'
import { FOCUSABLE_SELECTOR, isDismissKey, isTabKey, tabTarget } from './dialog-focus'
import {
  actionKey, dropSessionErrors, errorView, isPending, issue, noErrors, pendingLabel,
  setApprovalError, setGlobalError, setPending as markPending, setSessionError, setSettingsError,
  type ErrorBoard, type Issue, type Pending,
} from './action-state'
import { ErrorNote } from './error-note'
import './tokens.css'
import './style.css'
import './extra.css'

type Approval = ApprovalContent & { id: string; sessionId: string; proposalVersion: string }
type Bridge = Partial<KAgentApi>
declare global { interface Window { kagent?: Bridge } }
const api = window.kagent
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)
// P1-4: every failure carries an instruction plus the raw cause, kept apart so
// the instruction is what the user reads and the cause stays available.
const failure = (text: string, cause: unknown): Issue => issue(text, errorText(cause))
const hostOf = (url: string): string => { try { const u = new URL(url); return u.host + u.pathname.replace(/\/$/, '') } catch { return url } }
const basenameOf = (value: string): string => value.split(/[\\/]/).filter(Boolean).pop() ?? value
const keyLabel = (profile: ModelProfile): string => profile.keyStatus === 'unreadable' ? '密钥不可读'
  : profile.keyStatus === 'dormant' ? '密钥暂不可用' : profile.hasApiKey ? '已设密钥' : '缺少密钥'
const messageLabel = (message: LiveView): string => {
  if (message.role === 'user') return message.state === 'failed' ? '你 · 发送失败' : message.state === 'pending' ? '你 · 正在发送' : '你'
  if (message.role === 'assistant') return message.state === 'streaming' ? 'KAgent · 正在回复'
    : message.state === 'unpersisted' ? 'KAgent · 本次输出未保存到历史' : 'KAgent'
  return message.role === 'tool' ? '工具记录' : '系统'
}

/* Inline SVG icons: no icon package, no font request (renderer CSP is 'self'). */
type IconName = 'folder' | 'branch' | 'message' | 'plus' | 'shield' | 'chevron' | 'check' | 'arrow-up' | 'stop'
const iconShapes: Record<IconName, React.ReactNode> = {
  folder: <path d="M2 4.6a1.5 1.5 0 0 1 1.5-1.5h2.7l1.4 1.6h5.4A1.5 1.5 0 0 1 14.5 6.2v6.1a1.5 1.5 0 0 1-1.5 1.5H3.5A1.5 1.5 0 0 1 2 12.3z" />,
  branch: <><circle cx="4.5" cy="3.6" r="1.7" /><circle cx="4.5" cy="12.4" r="1.7" /><circle cx="11.5" cy="3.6" r="1.7" /><path d="M4.5 5.3v5.4M11.5 5.3v1.2a3.2 3.2 0 0 1-3.2 3.2H6.2" /></>,
  message: <path d="M13.4 9.6a1.5 1.5 0 0 1-1.5 1.5H6.5L3 13.6V4.5A1.5 1.5 0 0 1 4.5 3h7.4a1.5 1.5 0 0 1 1.5 1.5z" />,
  plus: <path d="M8 3.2v9.6M3.2 8h9.6" />,
  shield: <><path d="M8 1.9 13.1 3.7v4c0 3.1-2 5.4-5.1 6.4-3.1-1-5.1-3.3-5.1-6.4v-4z" /><path d="m6 8 1.5 1.5L10.2 6.8" /></>,
  chevron: <path d="m4.2 6.2 3.8 3.8 3.8-3.8" />,
  check: <path d="m3.2 8.4 3.2 3.2 6.4-6.4" />,
  'arrow-up': <path d="M8 12.6V3.6M4.4 7.2 8 3.6l3.6 3.6" />,
  stop: <rect x="4.6" y="4.6" width="6.8" height="6.8" rx="1.2" />,
}

function Icon({ name, size = 14 }: { name: IconName; size?: number }): React.JSX.Element {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{iconShapes[name]}</svg>
}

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
  const sessionDraft = getDraft(drafts, selectedId ?? '')
  const draft = sessionDraft.text
  const [modelConfig, setModelConfig] = useState<ModelConfig | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [profileForm, setProfileForm] = useState({ name: '', baseURL: '', model: '' })
  const [profileKey, setProfileKey] = useState('')
  const [clearProfileKey, setClearProfileKey] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const settingsDialogRef = useRef<HTMLElement>(null)
  const settingsOpenerRef = useRef<HTMLElement | null>(null)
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
  const [notice, setNotice] = useState('')
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  const modelTriggerRef = useRef<HTMLButtonElement>(null)
  const modelMenuRef = useRef<HTMLDivElement>(null)
  // P0-7: an empty list is not the same as "not loaded yet".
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
      setMessagesBySession((current) => ({ ...current, [id]: items }))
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
    let unsubscribe: (() => void) | undefined
    let auditSync: ReturnType<typeof createAuditSyncController> | undefined
    try { unsubscribe = api?.onEvent?.((event) => {
      // This notification is not tied to the active renderer task.
      if (handleAuditInvalidation(event, (id) => { if (api?.listAudit) loadAudit(id) })) return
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
  // The branch chip refreshes on session switch, after binding (workspace dep), and at
  // each saved message below; deliberately no polling, matching the rest of the app.
  useEffect(() => {
    if (!selectedId || !session?.workspace || !api?.getSessionBranch) return
    void branchLoader.load(selectedId)
  }, [selectedId, session?.workspace, branchLoader])
  useEffect(() => { setModelMenuOpen(false); setReadinessNudge(false) }, [selectedId])
  useEffect(() => { if (readiness.kind === 'ready') setReadinessNudge(false) }, [readiness.kind])
  useEffect(() => () => { if (followRaf.current !== null) cancelAnimationFrame(followRaf.current) }, [])
  // P1-1: the settings sheet behaves like a real dialog — focus moves inside,
  // Tab stays inside, Escape closes, and the rest of the app is inert so
  // neither the keyboard nor the mouse can reach it. On close focus returns to
  // whatever opened the dialog; if that control is gone, focus is left alone
  // rather than dropped on <body>.
  useLayoutEffect(() => {
    if (!settingsOpen) return
    const dialog = settingsDialogRef.current
    if (!dialog) return
    // Narrowed copy: the hoisted key handler below is not narrowed by `dialog`.
    const panel: HTMLElement = dialog
    const backdrop = dialog.parentElement
    const siblings = backdrop?.parentElement
      ? (Array.from(backdrop.parentElement.children).filter((node) => node !== backdrop) as HTMLElement[])
      : []
    for (const node of siblings) node.setAttribute('inert', '')

    const focusables = (): HTMLElement[] => Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
      .filter((node) => !node.hasAttribute('disabled') && node.tabIndex !== -1)
    const first = focusables()[0]
    ;(first ?? panel).focus()

    function onKeyDown(event: KeyboardEvent): void {
      if (isDismissKey(event.key, event.isComposing)) {
        event.preventDefault()
        setSettingsOpen(false)
        return
      }
      if (!isTabKey(event.key)) return
      const items = focusables()
      const next = tabTarget(items.indexOf(document.activeElement as HTMLElement), items.length, event.shiftKey)
      // Always handle Tab: letting it through would move focus into the inert
      // background and strand the dialog open but unreachable.
      event.preventDefault()
      if (next === null) panel.focus()
      else items[next]?.focus()
    }
    // A pending action disables the button that was just clicked, and Chromium
    // blurs a disabled control to <body>. The trap has to survive that: listen
    // on the document (capture, so nothing inside can swallow Escape) and pull
    // focus back whenever it lands outside the panel.
    function onFocusIn(event: FocusEvent): void {
      if (panel.contains(event.target as Node)) return
      panel.focus()
    }
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('focusin', onFocusIn, true)

    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
      for (const node of siblings) node.removeAttribute('inert')
      const trigger = settingsOpenerRef.current
      if (trigger && document.contains(trigger)) trigger.focus()
    }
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
    // Remember what opened the dialog so closing can return focus there. The
    // in-dialog retry button calls this again while open; keep the original.
    if (!settingsOpen) {
      const trigger = document.activeElement
      settingsOpenerRef.current = trigger instanceof HTMLElement ? trigger : null
    }
    setSettingsOpen(true); setNotice(''); setErrors((current) => setSettingsError(current, null)); setFormErrors({})
    if (!api?.listModels) { setModelsPhase('error'); setModelsError('模型配置接口未接入，无法加载配置。'); return }
    setPending((current) => markPending(current, actionKey.settingsLoad, true)); setModelsPhase('loading')
    try {
      const config = await api.listModels()
      setModelConfig(config); setModelsPhase('ready'); setModelsError('')
      const first = config.profiles.find((item) => item.id === config.defaultProfileId) ?? config.profiles[0]
      if (first) editProfile(first); else newProfile()
    } catch (e) {
      setModelsPhase('error'); setModelsError('读取模型配置失败，请重试。')
      // The dialog has its own inline message for this; do not repeat it in the main panel.
      setErrors((current) => setSettingsError(current, failure('读取模型配置失败。请重试；若持续失败，请重启应用。', e)))
    } finally { setPending((current) => markPending(current, actionKey.settingsLoad, false)) }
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
  async function testProfile(): Promise<void> {
    if (!api?.testModel || !editingProfile) return
    const key = actionKey.settingsTest(editingProfile.id)
    setPending((current) => markPending(current, key, true))
    setErrors((current) => setSettingsError(current, null)); setNotice('')
    try { await api.testModel(editingProfile.id); setNotice(`“${editingProfile.name}”连接测试成功。`) }
    catch (e) { setErrors((current) => setSettingsError(current, failure('连接测试失败。请检查 API 地址、模型名称与 API Key。', e))) }
    finally { setPending((current) => markPending(current, key, false)) }
  }
  async function setDefaultProfile(): Promise<void> {
    if (!api?.setDefaultModel || !editingProfile) return
    const key = actionKey.settingsDefault(editingProfile.id)
    setPending((current) => markPending(current, key, true))
    setErrors((current) => setSettingsError(current, null)); setNotice('')
    try { setModelConfig(await api.setDefaultModel(editingProfile.id)); setNotice(`已将“${editingProfile.name}”设为新会话的默认模型；已有会话保持自己的选择。`) }
    catch (e) { setErrors((current) => setSettingsError(current, failure('设置默认模型失败。请重试。', e))) }
    finally { setPending((current) => markPending(current, key, false)) }
  }
  async function deleteProfile(): Promise<void> {
    if (!api?.deleteModel || !editingProfile) return
    if (!window.confirm(`删除模型配置“${editingProfile.name}”？使用该配置的会话将改为使用默认模型。`)) return
    const key = actionKey.settingsDelete(editingProfile.id)
    setPending((current) => markPending(current, key, true))
    setErrors((current) => setSettingsError(current, null)); setNotice('')
    try {
      const next = await api.deleteModel(editingProfile.id)
      setModelConfig(next); await refreshSessions()
      const first = next.profiles.find((item) => item.id === next.defaultProfileId) ?? next.profiles[0]
      if (first) editProfile(first); else newProfile()
      setNotice('模型配置已删除。')
    } catch (e) { setErrors((current) => setSettingsError(current, failure('删除配置失败。请重试。', e))) }
    finally { setPending((current) => markPending(current, key, false)) }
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
    await changeSessionModel(profileId)
    modelTriggerRef.current?.focus()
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
    try { await api.sendMessage({ sessionId: session.id, content, requestId }) } catch (e) {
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
  return <><div className="sr-only" role="status" aria-live="polite" aria-atomic="true"><span key={announcement.seq}>{announcement.text}</span></div><div className="app-shell"><aside className="sidebar"><div className="brand"><span className="brand-mark">K</span><div><strong>KAgent</strong><small>你的本地工作伙伴</small></div></div><button className="new-session" onClick={() => void newSession()} disabled={!api?.createSession || isPending(pending, actionKey.sessionCreate)} aria-busy={isPending(pending, actionKey.sessionCreate)}><span>＋</span> {pendingLabel(pending, actionKey.sessionCreate, '新建会话', '创建中…')}</button><div className="sidebar-heading">会话 <span>{sessions.length}</span></div><nav className="session-list" aria-label="会话列表">{sessions.length ? sessions.map((item) => <div className={`session-item ${selectedId === item.id ? 'selected' : ''}`} key={item.id}><button className="session-select" onClick={() => setSelectedId(item.id)} title={item.title || '未命名会话'}><span className="session-icon">▤</span><span className="truncate">{item.title || '未命名会话'}</span></button><button className="delete-session" aria-label={`删除 ${item.title}`} disabled={!api?.deleteSession || isPending(pending, actionKey.sessionDelete(item.id))} onClick={() => void removeSession(item)}>×</button></div>) : <p className="empty-list">{phaseHint(sessionsPhase, true, { loading: '正在加载会话…', empty: '暂无会话', error: '会话加载失败' })}</p>}{sessionsPhase === 'error' && <button type="button" className="empty-retry" onClick={() => void refreshSessions()}>重试加载会话</button>}</nav><div className="sidebar-bottom"><button className="settings-link" onClick={() => void openSettings()}><span>⚙</span> 模型设置 <span className="arrow">›</span></button></div></aside>
  <main className="main-panel"><header className="topbar"><div><div className="top-label">当前会话</div><h1 title={session?.title || '开始使用 KAgent'}>{session?.title || '开始使用 KAgent'}</h1></div><div className="header-actions"><span className="privacy">{session ? (session.workspace ? '◈ 工作区文件 · 修改需审批' : '◈ 未绑定工作区 · 无文件工具') : '◈ 记录保存在本机'}</span></div></header><RunStatusBar view={runView} />{!connected && <div className="integration-banner" role="status"><span>应用未完全就绪：部分操作不可用。请重启 KAgent 后重试。</span><details className="tech"><summary>技术详情</summary><code>本地服务接口未连接：会话、消息与事件订阅不可用。</code></details></div>}{shown.global && <ErrorNote issue={shown.global} onDismiss={() => setErrors((current) => setGlobalError(current, null))} />}
  <div className="conversation" ref={conversationRef} onScroll={onConversationScroll}>{!session ? <div className="welcome"><div className="welcome-icon">✳</div><p className="eyebrow">KAGENT WORKSPACE</p><h2>有什么可以帮你？</h2><p>新建会话即可开始对话；需要读写本地文件时，再为当前会话选择工作区。未绑定工作区的会话没有任何文件工具，也不会读取本地文件。</p><p>使用时，你的消息及任务所需的工作区文件内容可能发送至所配置的模型服务；聊天记录保存在本地。请仅选择你愿意共享的工作区和内容。</p><div className="welcome-note"><span>◇</span><div><strong>你的工作，由你掌控</strong><p>绑定工作区后才启用文件工具；文件修改始终需要你逐次批准。</p></div></div></div> : <div className="message-column">{!api?.listMessages && <p className="help">消息历史接口尚未接入。</p>}<RunOutcomeCard sessionId={session.id} run={running[session.id] ? undefined : runHistory[session.id]?.[0]} readLog={api?.readVerificationLog} />{runHistoryErrors[session.id] && <div className="alert" role="alert">{runHistoryErrors[session.id]}<button type="button" onClick={() => loadRunHistory(session.id)}>重试</button></div>}<ExecutionResultList items={executionResults[session.id] ?? []} />{visible.length ? <>{visible.map((message) => <article className={`message ${message.role} live-${message.state}`} key={message.id}><div className="avatar">{message.role === 'user' ? '你' : message.role === 'assistant' ? 'K' : 'i'}</div><div className="message-body"><div className="message-label">{messageLabel(message)}</div><div className="message-content">{message.role === 'assistant' ? <Markdown text={message.content} onCopyLink={handleLinkCopied} /> : message.content}</div></div></article>)}<details className="tech message-tech"><summary>技术详情 · 模型文本</summary><p className="help">助手文本由模型生成，未经执行验证；工具调用与审批结果来自执行事件。本页的工具记录与执行结果只保留本次打开期间，重启后以审计记录为准。</p></details></> : messagePhase === 'loading' ? <p className="help">正在加载消息…</p> : messagePhase === 'error' ? <div className="alert" role="alert"><div className="alert-body"><p>消息加载失败。请点击「重试」；若持续失败，请重新打开该会话。</p></div><button type="button" className="alert-action" onClick={() => loadMessages(session.id)} aria-label="重试加载消息">重试</button></div> : <div className="empty-conversation"><div className="welcome-icon small">✳</div><h2>准备好开始了吗？</h2><p>描述你的目标，KAgent 将在此显示会话内容。</p></div>}<>{contextAdjusted[session.id] && <p className="help context-notice" role="status">已整理本次任务较早的读取内容；完整工具结果仍可在本地展开。</p>}<ToolActivityList items={toolActivities[session.id] ?? []} /></><section aria-label="历史审计摘要">{auditSyncError && <div className="audit-sync"><ErrorNote issue={auditSyncError} />{api?.onEvent && api.takeAuditInvalidations && api.listAudit && api.listSessions && <button type="button" className="empty-retry" onClick={() => setAuditSyncRetry((value) => value + 1)}>重试同步</button>}</div>}{auditError && <ErrorNote issue={auditError} />}<details className="tech audit-tech"><summary>技术详情 · 审计记录{(audit?.toolCalls.length ?? 0) + (audit?.approvals.length ?? 0) > 0 ? `（${(audit?.toolCalls.length ?? 0) + (audit?.approvals.length ?? 0)} 项）` : ''}</summary><p className="help">只记录工具与审批状态，不含文件路径、参数或内容。记录 ID 供排查使用。</p>{!api?.listAudit && <p className="help">历史摘要接口尚未接入。</p>}{!audit?.toolCalls.length && !audit?.approvals.length && <p className="help">{auditPhase === 'loading' ? '正在加载审计记录…' : auditPhase === 'error' ? '审计记录加载失败' : '暂无审计记录。'}</p>}{audit?.toolCalls.map((item) => <div className={`activity-result ${toneClass(auditTone(item.status))}`} key={`tool-${item.id}`}>工具 {item.name} · {auditStatus(item.status)} · {item.createdAt} · 记录 {item.id}</div>)}{audit?.approvals.map((item) => <div className={`activity-result ${toneClass(auditTone(item.status))}`} key={`approval-${item.id}`}>审批 {item.operation === 'create' ? '新建（create）' : '修改（modify）'} · {auditStatus(item.status, true)} · {item.createdAt} · 审批记录 {item.id} · 工具记录 {item.toolCallId}</div>)}</details></section>{running[session.id] && <div className="working"><span className="running-dot" /> 任务进行中</div>}</div>}</div>
  {approval && approval.sessionId === selectedId && <section className="approval" aria-label="文件修改审批"><div className="approval-body" role="region" aria-label="审批核对内容" tabIndex={0}><div className="approval-header"><div><span className="approval-tag">需要审批</span><strong>检查文件变更</strong><ApprovalIdentity proposal={approval} /></div><span>变更尚未批准</span></div><ApprovalDiff key={approval.id} proposal={approval} /></div>{shown.approval && <div className="approval-feedback"><ErrorNote issue={shown.approval} className="approval-error" /></div>}<div className="approval-actions">{decidingApproval && <span className="approval-pending" role="status">正在提交审批…</span>}<button className="secondary" disabled={!api?.respondToApproval || decidingApproval} aria-busy={decidingApproval} onClick={() => void decide(false)}>拒绝</button><button className="primary" disabled={!api?.respondToApproval || decidingApproval} aria-busy={decidingApproval} onClick={() => void decide(true)}>批准变更</button></div></section>}
  {verificationApproval && <VerificationApprovalCard key={verificationApproval.approvalId} approval={verificationApproval} onDecision={api?.respondToVerification ? decideVerification : undefined} />}
  <div className="composer-wrap">
    {!follow.following && <button type="button" className="jump-latest" onClick={goToLatest}>{follow.hasNew ? '↓ 有新内容 · 回到最新' : '↓ 回到最新'}</button>}
    {shown.session && <ErrorNote issue={shown.session} className="composer-alert" onDismiss={() => setErrors((current) => setSessionError(current, selectedId ?? '', null))} />}
    {readiness.kind !== 'ready' && <div ref={readinessRef} tabIndex={-1} className={`composer-readiness${readinessNudge ? ' nudge' : ''}`} role="status"><span>{readiness.message}</span><button type="button" onClick={() => void openSettings()}>去配置模型</button></div>}
    {session && sessionDraft.failed.map((original, index) => <div className="activity-result tone-failure" key={index}>发送失败的草稿（不会覆盖当前输入）：<pre className="activity-full">{original}</pre><button type="button" className="activity-expand" onClick={() => dispatchDraft({ type: 'recover', sessionId: session.id, index })}>加入当前草稿</button></div>)}
    <form className="composer" onSubmit={(event) => void send(event)}>
      <div className="composer-context">
        {session?.workspace
          ? <span className="context-chip" title={session.workspace}><Icon name="folder" /><span className="truncate">{workspaceName}</span></span>
          : <button type="button" className="context-chip context-chip-action" onClick={() => void bindWorkspace()} disabled={!canBindWorkspace} aria-busy={isPending(pending, actionKey.sessionBind(session?.id ?? ''))} title="绑定后文件内容可能发送至当前模型服务；修改需逐次审批"><Icon name="folder" /><span>{isPending(pending, actionKey.sessionBind(session?.id ?? '')) ? '绑定中…' : '未绑定工作区'}</span></button>}
        {branchInfo && <span className="context-chip" title={branchInfo.detached ? `分离 HEAD · ${branchInfo.name}` : `当前分支：${branchInfo.name}`}><Icon name="branch" /><span className="truncate">{branchInfo.name}</span></span>}
        <span className="context-chip" title="当前会话"><Icon name="message" /><span className="truncate">{session?.title || '开始新会话'}</span></span>
      </div>
      <textarea value={draft} onChange={(event) => { if (session) dispatchDraft({ type: 'edit', sessionId: session.id, text: event.target.value }) }} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(event) } }} disabled={!session || !api?.sendMessage} placeholder={session ? '描述你的任务…' : '请先新建会话或选择已有会话'} rows={2} aria-label="消息内容" />
      <div className="composer-footer">
        <div className="composer-tools">
          <button type="button" className="composer-add" onClick={() => void bindWorkspace()} disabled={!canBindWorkspace} aria-label="添加工作区" title={session?.workspace ? `已绑定：${session.workspace}` : '添加工作区（一次性绑定）'}><Icon name="plus" size={16} /></button>
          <span className="permission-chip" title="文件修改始终需要你逐次批准；未绑定工作区时没有任何文件工具"><Icon name="shield" />修改需审批</span>
        </div>
          <div className="composer-actions">
            <div className="composer-model">
              <button type="button" ref={modelTriggerRef} className="model-trigger" aria-label="本会话使用的模型" aria-haspopup="listbox" aria-expanded={modelMenuOpen} onClick={() => { if (!modelProfiles.length) { void openSettings(); return } setModelMenuOpen((open) => !open) }} disabled={!session || isPending(pending, actionKey.sessionModel(session?.id ?? '')) || (!!modelProfiles.length && !api?.setSessionModel)} title={activeProfile ? `${activeProfile.name} · ${activeProfile.model}` : '本会话使用的模型'}>
                <span className="model-trigger-label">{activeProfile ? `${activeProfile.name} · ${activeProfile.model}` : modelProfiles.length ? '选择模型…' : '尚未配置模型'}</span>
                <Icon name="chevron" />
              </button>
              {modelMenuOpen && <div className="model-menu" role="listbox" aria-label="本会话使用的模型" ref={modelMenuRef} onKeyDown={onModelMenuKeyDown}>
                {modelProfiles.length ? modelProfiles.map((item) => <button type="button" role="option" aria-selected={item.id === activeProfileId} className={`model-option ${item.id === activeProfileId ? 'selected' : ''}`} key={item.id} onClick={() => void chooseModel(item.id)}><span className="model-option-main"><strong>{item.name}</strong><small>{item.model} · {hostOf(item.baseURL)}</small></span>{item.id === activeProfileId ? <span className="model-option-check"><Icon name="check" /></span> : !item.hasApiKey ? <span className="model-option-warn">缺少密钥</span> : null}</button>) : <p className="model-menu-empty">尚未配置模型，请在「模型设置」中添加。</p>}
              </div>}
            </div>
          {session && running[session.id]
            ? <button type="button" className="composer-send stop" onClick={() => void stop()} disabled={!api?.stopTask || isPending(pending, actionKey.taskStop(session.id))} aria-busy={isPending(pending, actionKey.taskStop(session.id))} aria-label="停止任务" title={isPending(pending, actionKey.taskStop(session.id)) ? '正在停止…' : '停止任务'}><Icon name="stop" /></button>
            : <button type="submit" className="composer-send" disabled={!session || !api?.sendMessage || !draft.trim()} aria-label="发送消息" title="发送（Enter，Shift+Enter 换行）"><Icon name="arrow-up" size={16} /></button>}
        </div>
      </div>
    </form>
  </div></main>
  {settingsOpen && <div className="modal-backdrop" onClick={() => setSettingsOpen(false)}><section ref={settingsDialogRef} tabIndex={-1} className="modal models-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title" onClick={(event) => event.stopPropagation()}><div className="modal-title"><div><p className="eyebrow">PREFERENCES</p><h2 id="settings-title">模型设置</h2><p>可配置多个模型服务，并在每个会话中单独选择。</p></div><button className="close" onClick={() => setSettingsOpen(false)} aria-label="关闭设置">×</button></div><div className="modal-body">{(!api?.listModels || !api?.saveModel) && <div className="settings-warning">模型设置接口尚未完整接入，当前无法保存配置。</div>}{modelConfig?.configStatus === 'corrupt' && <div className="settings-warning" role="alert">模型配置文件损坏，已禁止连接。保存任一配置即可重建；损坏文件会先备份，备份可能包含敏感数据，请妥善保护。</div>}{modelConfig?.configStatus === 'fresh' && <p className="help">首次使用：若已有旧的单模型配置，会自动导入为第一项。新建配置需要填写 API Key。</p>}{shown.settings && <ErrorNote issue={shown.settings} className="modal-alert" onDismiss={() => setErrors((current) => setSettingsError(current, null))} />}<div className="model-section-head"><h3>已保存的配置 <span>{modelProfiles.length}</span></h3><button type="button" className="secondary small" onClick={newProfile} disabled={profileLocked || !api?.saveModel}>＋ 新建配置</button>{modelsPhase === 'error' && <button type="button" className="secondary small" onClick={() => void openSettings()} disabled={loadingSettings}>{loadingSettings ? '加载中…' : '重试加载'}</button>}</div><div className="model-list">{modelProfiles.length ? modelProfiles.map((item) => <button type="button" className={`model-item ${editingId === item.id ? 'selected' : ''}`} key={item.id} onClick={() => editProfile(item)} disabled={savingProfile}><span className="model-item-main"><strong>{item.name}</strong><small>{item.model} · {hostOf(item.baseURL)}</small></span><span className="model-item-flags">{item.id === modelConfig?.defaultProfileId && <span className="model-badge">默认</span>}<span className={item.hasApiKey && item.keyStatus === 'available' ? 'model-key ok' : 'model-key missing'}>{keyLabel(item)}</span></span></button>) : <p className="empty-list">{phaseHint(modelsPhase, true, { loading: '正在加载模型配置…', empty: '暂无模型配置，请先新建。', error: modelsError || '模型配置加载失败' })}</p>}</div><form id="model-profile-form" onSubmit={(event) => void saveProfile(event)}><h3 className="model-form-title">{editingId ? '编辑配置' : '新建配置'}</h3><label>配置名称<input value={profileForm.name} onChange={(e) => setProfileForm({ ...profileForm, name: e.target.value })} placeholder="例如 DeepSeek 官方" disabled={savingProfile || !api?.saveModel} aria-invalid={Boolean(formErrors.name)} />{formErrors.name && <span className="field-error" role="alert">{formErrors.name}</span>}</label><label>API 地址<input value={profileForm.baseURL} onChange={(e) => setProfileForm({ ...profileForm, baseURL: e.target.value })} placeholder="https://…" disabled={savingProfile || !api?.saveModel} aria-invalid={Boolean(formErrors.baseURL)} />{formErrors.baseURL && <span className="field-error" role="alert">{formErrors.baseURL}</span>}</label><label>模型名称<input value={profileForm.model} onChange={(e) => setProfileForm({ ...profileForm, model: e.target.value })} placeholder="例如 deepseek-flash" disabled={savingProfile || !api?.saveModel} aria-invalid={Boolean(formErrors.model)} />{formErrors.model && <span className="field-error" role="alert">{formErrors.model}</span>}</label><label>API Key<input type="password" autoComplete="off" value={profileKey} onChange={(e) => { setProfileKey(e.target.value); setClearProfileKey(false) }} placeholder={keyPlaceholder} disabled={savingProfile || !api?.saveModel} aria-invalid={Boolean(formErrors.apiKey)} />{formErrors.apiKey && <span className="field-error" role="alert">{formErrors.apiKey}</span>}</label><label className="check-label"><input type="checkbox" className="inline-check" checked={clearProfileKey} onChange={(e) => { setClearProfileKey(e.target.checked); if (e.target.checked) setProfileKey('') }} />明确清除密钥</label><p className="help">密钥按配置独立加密存于本机，不会发送到界面。更改 API 地址须重新输入或明确清除密钥；仅改名或模型名不需要。存储方式：{modelConfig?.storageMode === 'encrypted' ? '系统加密' : '仅内存'}。</p>{notice && <p className="success" role="status">{notice}</p>}<div className="model-actions"><button type="button" className="secondary" disabled={savingProfile || !editingProfile || !api?.testModel || isPending(pending, actionKey.settingsTest(editingProfile.id))} onClick={() => void testProfile()}>{pendingLabel(pending, actionKey.settingsTest(editingProfile?.id ?? ''), '测试此配置', '测试中…')}</button><button type="button" className="secondary" disabled={savingProfile || !editingProfile || !api?.setDefaultModel || isPending(pending, actionKey.settingsDefault(editingProfile.id))} onClick={() => void setDefaultProfile()}>{pendingLabel(pending, actionKey.settingsDefault(editingProfile?.id ?? ''), '设为默认', '设置中…')}</button><button type="button" className="text-danger" disabled={savingProfile || !editingProfile || !api?.deleteModel || isPending(pending, actionKey.settingsDelete(editingProfile.id))} onClick={() => void deleteProfile()}>{pendingLabel(pending, actionKey.settingsDelete(editingProfile?.id ?? ''), '删除', '删除中…')}</button></div></form></div><div className="modal-actions"><button type="button" className="secondary" onClick={() => setSettingsOpen(false)}>关闭</button><button type="submit" form="model-profile-form" className="primary" disabled={savingProfile || !api?.saveModel} aria-busy={savingProfile}>{pendingLabel(pending, actionKey.settingsSave, '保存配置', '保存中…')}</button></div></section></div>}</div></>
}
createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>)
