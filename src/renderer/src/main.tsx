import React, { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { ApprovalMode, AuditSummary, BranchInfo, FileAttachment, ImageAttachment, KAgentApi, Message, ModelConfig, ModelProfile, ModelProfileInput, RunHistoryItem, Session, VerificationApprovalDecision, VerificationApprovalView } from '../../shared/api'
import type { ApprovalContent } from './approval-diff'
import { updateToolActivities, type ToolActivities } from './tool-activity'
import { updateExecutionResults, type ExecutionResults } from './execution-result'
import { advanceRunView, type RunView } from './run-view'
import { createAuditSyncController, handleAuditInvalidation } from './audit-refresh'
import { getDraft, updateDrafts, type Drafts } from './drafts'
import { matchesActiveRequest, type ActiveRequests } from './request-gate'
import { createMessageLoader } from './message-loader'
import { readImage } from './image-input'
import { readTextFile } from './file-input'
import { IMAGE_TYPES, MAX_ATTACHMENTS, validateFiles } from '../../shared/attachments'
import { appendReasoning, appendText, clearSettledTurn, confirmUser, dropTurn, markUserFailed, settleTurn, startTurn, visibleMessages, type LiveTurns } from './live-turn'
import { contentArrived, isAtBottom, jumpToLatest, scrollObserved, type FollowState } from './scroll-follow'
import { modelReadiness, validateProfileInput } from './model-readiness'
import { withPhase, phaseOf, type Phase, type Phases } from './load-phase'
import {
  actionKey, dropSessionErrors, errorView, isPending, issue, noErrors,
  setApprovalError, setGlobalError, setPending as markPending, setSessionError, setSettingsError,
  type ErrorBoard, type Issue, type Pending,
} from './action-state'
import { AppShell, type Approval } from './app/AppShell'
import { ToastProvider, useToast, type ToastTone } from './components/ToastProvider'
import { ConfirmProvider, useConfirm } from './components/ConfirmProvider'
import { SettingsPage, type SettingsSection } from './features/settings/SettingsPage'
import { AppearanceSection } from './features/settings/AppearanceSection'
import { applyTheme, useAppearance } from './appearance'
import { ModelSettingsSection, type ProfileForm } from './features/settings/ModelSettingsSection'
import { GeneralSection } from './features/settings/GeneralSection'
import { ShortcutsSection } from './features/settings/ShortcutsSection'
import { HelpSection } from './features/settings/HelpSection'
import { ArchiveSection } from './features/settings/ArchiveSection'
import { SkillsSection } from './features/settings/SkillsSection'
import { McpPanel } from './features/permissions/McpPanel'
import { emptyRunEvents, applyLiveEvent, applySnapshot, sessionTimelines } from './state/run-events'
import { pruneMessageCache } from './state/session-cache'
import type { ApplyBackPreview, ChangeDiffPage, ManagedWorkspaceView, ReasoningEffort, RevertOutcome, SessionChangeSummary, WorkspaceChanges } from '../../shared/api'
import type { RecoverySummary } from '../../shared/api'
import type { FileOutputActionInput, FileOutputRecordInput, FileOutputView } from '../../shared/file-output'
import type { DirectoryScopeView, GrantDirectoryInput, NarrowDirectoryInput } from '../../shared/directory-scopes'
import './tokens.css'
import './style.css'
import './extra.css'
import './settings.css'
import './wallpaper.css'
import './toast.css'
import './confirm.css'
import './image-preview.css'
import './features/review/review.css'
import './features/outputs/output.css'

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
const NEW_CONVERSATION = 'new-conversation'

function App(): React.JSX.Element {
  return <ToastProvider><ConfirmProvider><AppContent /></ConfirmProvider></ToastProvider>
}

function AppContent(): React.JSX.Element {
  const { notify } = useToast()
  const confirm = useConfirm()
  const appearance = useAppearance(api)
  const [sessions, setSessions] = useState<Session[]>([])
  const [selectedId, setSelectedId] = useState<string>()
  const [draftProjectId, setDraftProjectId] = useState<string>()
  const [draftWorkspace, setDraftWorkspace] = useState<import('../../shared/api').DraftWorkspaceSelection>()
  const [draftModelId, setDraftModelId] = useState<string>()
  const [draftEffort, setDraftEffort] = useState<ReasoningEffort | null>(null)
  const [draftApprovalMode, setDraftApprovalMode] = useState<ApprovalMode>('ask')
  const creatingSession = useRef(false)
  const selectingWorkspace = useRef(false)
  const navigationRevision = useRef(0)
  const initialSelectionAllowed = useRef(true)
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
  const [changesBySession, setChangesBySession] = useState<Record<string, SessionChangeSummary[]>>({})
  const [directoryScopesBySession, setDirectoryScopesBySession] = useState<Record<string, DirectoryScopeView[]>>({})
  const [directoryScopePhases, setDirectoryScopePhases] = useState<Phases>({})
  const [directoryScopeErrors, setDirectoryScopeErrors] = useState<Record<string, string>>({})
  const directoryScopeLoads = useRef<Record<string, number>>({})
  const directoryScopeMutations = useRef<Record<string, number>>({})
  const receiveDirectoryScope = useCallback((scope: DirectoryScopeView): void => {
    directoryScopeMutations.current[scope.sessionId] = (directoryScopeMutations.current[scope.sessionId] ?? 0) + 1
    setDirectoryScopesBySession(current => {
      const items = current[scope.sessionId] ?? []
      const existing = items.find(item => item.scopeId === scope.scopeId)
      if (existing && existing.revision > scope.revision) return current
      return { ...current, [scope.sessionId]: existing
        ? items.map(item => item.scopeId === scope.scopeId ? scope : item) : [...items, scope] }
    })
    setDirectoryScopePhases(current => withPhase(current, scope.sessionId, 'ready'))
  }, [])
  const loadDirectoryScopes = useCallback((sessionId: string): void => {
    if (!api?.listDirectoryScopes) {
      setDirectoryScopeErrors(current => ({ ...current, [sessionId]: '目录授权接口未接入，请更新应用后重试。' }))
      setDirectoryScopePhases(current => withPhase(current, sessionId, 'error'))
      return
    }
    const load = directoryScopeLoads.current[sessionId] = (directoryScopeLoads.current[sessionId] ?? 0) + 1
    const mutation = directoryScopeMutations.current[sessionId] ?? 0
    setDirectoryScopePhases(current => withPhase(current, sessionId, 'loading'))
    void api.listDirectoryScopes(sessionId).then(items => {
      if (directoryScopeLoads.current[sessionId] !== load) return
      setDirectoryScopesBySession(current => {
        const next = new Map(items.filter(item => item.sessionId === sessionId).map(item => [item.scopeId, item]))
        for (const item of current[sessionId] ?? []) {
          const received = next.get(item.scopeId)
          if ((received && item.revision > received.revision)
            || (directoryScopeMutations.current[sessionId] !== mutation && (!received || item.revision >= received.revision))) next.set(item.scopeId, item)
        }
        return { ...current, [sessionId]: [...next.values()] }
      })
      setDirectoryScopeErrors(current => ({ ...current, [sessionId]: '' }))
      setDirectoryScopePhases(current => withPhase(current, sessionId, 'ready'))
    }).catch(() => {
      if (directoryScopeLoads.current[sessionId] !== load) return
      setDirectoryScopeErrors(current => ({ ...current, [sessionId]: '目录授权加载失败，请刷新后重试。' }))
      setDirectoryScopePhases(current => withPhase(current, sessionId, 'error'))
    })
  }, [])
  const [fileOutputsBySession, setFileOutputsBySession] = useState<Record<string, FileOutputView[]>>({})
  const [fileOutputErrors, setFileOutputErrors] = useState<Record<string, string>>({})
  const fileOutputRevisions = useRef<Record<string, number>>({})
  const fileOutputLoads = useRef<Record<string, number>>({})
  const receiveFileOutput = useCallback((output: FileOutputView): void => {
    const key = `${output.sessionId}:${output.pendingOutputId}`
    fileOutputRevisions.current[key] = (fileOutputRevisions.current[key] ?? 0) + 1
    setFileOutputsBySession(current => {
      const items = current[output.sessionId] ?? []
      return { ...current, [output.sessionId]: items.some(item => item.pendingOutputId === output.pendingOutputId)
        ? items.map(item => item.pendingOutputId === output.pendingOutputId ? output : item) : [...items, output] }
    })
  }, [])
  const loadFileOutputs = useCallback((sessionId: string): void => {
    if (!api?.listFileOutputs) return
    const load = fileOutputLoads.current[sessionId] = (fileOutputLoads.current[sessionId] ?? 0) + 1
    const baseline = { ...fileOutputRevisions.current }
    void api.listFileOutputs(sessionId).then(items => {
      if (fileOutputLoads.current[sessionId] !== load) return
      setFileOutputsBySession(current => {
        const merged = new Map(items.filter(item => item.sessionId === sessionId).map(item => [item.pendingOutputId, item]))
        for (const item of current[sessionId] ?? []) {
          const key = `${sessionId}:${item.pendingOutputId}`
          // A history response cannot roll back a live event or action received during its load.
          if (!merged.has(item.pendingOutputId) || fileOutputRevisions.current[key] !== baseline[key]) merged.set(item.pendingOutputId, item)
        }
        return { ...current, [sessionId]: [...merged.values()] }
      })
      setFileOutputErrors(current => ({ ...current, [sessionId]: '' }))
    }).catch(() => {
      if (fileOutputLoads.current[sessionId] === load)
        setFileOutputErrors(current => ({ ...current, [sessionId]: '文件输出记录加载失败，请重试。' }))
    })
  }, [])
  const [changeRevisions, setChangeRevisions] = useState<Record<string, number>>({})
  const [workspaceChanges, setWorkspaceChanges] = useState<WorkspaceChanges | null>(null)
  const [managedView, setManagedView] = useState<ManagedWorkspaceView | null>(null)
  const [managedPreview, setManagedPreview] = useState<ApplyBackPreview | null>(null)
  const [managedNotice, setManagedNotice] = useState<string | undefined>(undefined)
  const [managedBusy, setManagedBusy] = useState(false)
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
  const composerKey = selectedId ?? NEW_CONVERSATION
  const sessionDraft = getDraft(drafts, composerKey)
  const draft = sessionDraft.text
  const [modelConfig, setModelConfig] = useState<ModelConfig | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [profileForm, setProfileForm] = useState<ProfileForm>({ name: '', baseURL: '', model: '', reasoningEffort: 'auto', effortFormat: 'flat' })
  const [profileKey, setProfileKey] = useState('')
  const [clearProfileKey, setClearProfileKey] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const revealExternalApproval = useCallback(() => setSettingsOpen(false), [])
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('models')
  const [showRunTimelines, setShowRunTimelines] = useState(false)
  const [runTimelinePreferenceError, setRunTimelinePreferenceError] = useState('')
  const timelinePreferenceRevision = useRef(0)
  const timelinePreferenceSave = useRef(Promise.resolve())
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
  // Keep one stable notification entry point for event subscriptions and actions.
  const announce = useCallback((text: string, tone: ToastTone = 'success'): void => notify(text, { tone }), [notify])
  useEffect(() => {
    if (!api?.getPreference) return
    let active = true
    const revision = timelinePreferenceRevision.current
    void api.getPreference('ui.show-run-timelines').then(value => {
      if (active && revision === timelinePreferenceRevision.current) setShowRunTimelines(value === true)
    }).catch(() => { /* default remains off when the preference is unavailable */ })
    return () => { active = false }
  }, [])
  const changeShowRunTimelines = useCallback((value: boolean): void => {
    const revision = ++timelinePreferenceRevision.current
    setShowRunTimelines(value)
    setRunTimelinePreferenceError('')
    if (!api?.setPreference) {
      setRunTimelinePreferenceError('设置仅在本次使用中生效，当前版本无法保存此偏好。')
      return
    }
    // Keep rapid toggles in order so the last visible choice is the last one saved.
    timelinePreferenceSave.current = timelinePreferenceSave.current
      .then(() => api.setPreference!('ui.show-run-timelines', value))
      .catch(() => {
        if (revision === timelinePreferenceRevision.current)
          setRunTimelinePreferenceError('偏好保存失败，设置仅在本次使用中生效。请重新切换以重试。')
      })
  }, [])
  // Markdown links are copied, never opened: the renderer has no shell access
  // and a model-supplied URL should not reach the OS browser unexamined.
  const handleLinkCopied = useCallback((ok: boolean): void => {
    announce(ok ? '链接已复制，可粘贴到浏览器打开。' : '复制链接失败，请手动选择链接文本。', ok ? 'success' : 'error')
  }, [announce])
  // Copying a reply is local-only: the text never leaves the app.
  const handleMessageCopied = useCallback((ok: boolean): void => {
    announce(ok ? '消息已复制到剪贴板。' : '复制失败，请手动选择文本。', ok ? 'success' : 'error')
  }, [announce])
  // P0-7: an empty list is not the same as "not loaded yet".
  const [projects, setProjects] = useState<Array<{ id: string; displayName: string; canonicalRoot?: string }>>([])
  const [hiddenProjectIds, setHiddenProjectIds] = useState<string[]>([])
  const [hiddenProjectsReady, setHiddenProjectsReady] = useState(false)
  const [hiddenProjectsBusy, setHiddenProjectsBusy] = useState(false)
  const hiddenProjectsRef = useRef<string[]>([])
  const hiddenProjectsSave = useRef<Promise<void>>(Promise.resolve())
  useEffect(() => {
    if (!api?.getPreference || !api.setPreference) return
    let active = true
    void api.getPreference('ui.hidden-projects').then(value => {
      if (!active) return
      const ids = Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
      hiddenProjectsRef.current = ids; setHiddenProjectIds(ids); setHiddenProjectsReady(true)
    }).catch(() => { if (active) announce('无法读取项目列表设置，请重试。', 'error') })
    return () => { active = false }
  }, [announce])
  async function saveHiddenProjects(change: (ids: string[]) => string[]): Promise<void> {
    const save = hiddenProjectsSave.current.then(async () => {
      const ids = change(hiddenProjectsRef.current)
      await api!.setPreference!('ui.hidden-projects', ids)
      hiddenProjectsRef.current = ids
      setHiddenProjectIds(ids)
    })
    hiddenProjectsSave.current = save.catch(() => {})
    await save
  }
  const [query, setQuery] = useState('')
  const [imagesBySession, setImagesBySession] = useState<Record<string, import('../../shared/api').ImageAttachment[]>>({})
  const imagesBySessionRef = useRef(imagesBySession)
  const sentImages = useRef<Record<string, { requestId: string; images: ImageAttachment[]; files: FileAttachment[] }>>({})
  const [filesBySession, setFilesBySession] = useState<Record<string, FileAttachment[]>>({})
  const filesBySessionRef = useRef(filesBySession)
  const readingFiles = useRef(new Set<string>())
  const [readingFilesBySession, setReadingFilesBySession] = useState<Record<string, boolean>>({})
  function updateFiles(owner: string, update: (files: FileAttachment[]) => FileAttachment[]): void {
    const next = { ...filesBySessionRef.current, [owner]: update(filesBySessionRef.current[owner] ?? []) }
    filesBySessionRef.current = next
    setFilesBySession(next)
  }
  function updateImages(owner: string, update: (images: import('../../shared/api').ImageAttachment[]) => import('../../shared/api').ImageAttachment[]): void {
    const next = { ...imagesBySessionRef.current, [owner]: update(imagesBySessionRef.current[owner] ?? []) }
    imagesBySessionRef.current = next
    setImagesBySession(next)
  }
  const [searchResults, setSearchResults] = useState<Session[] | null>(null)
  const [searchFailed, setSearchFailed] = useState(false)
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
  const images = imagesBySession[composerKey] ?? []
  const files = filesBySession[composerKey] ?? []
  async function addFiles(selectedFiles: File[]): Promise<void> {
    if (!api?.sendMessage || (!session && creatingSession.current) || !selectedFiles.length || readingFiles.current.has(composerKey)) return
    initialSelectionAllowed.current = false
    const owner = composerKey
    const count = () => (imagesBySessionRef.current[owner]?.length ?? 0) + (filesBySessionRef.current[owner]?.length ?? 0)
    if (count() + selectedFiles.length > MAX_ATTACHMENTS) { setErrors(current => setSessionError(current, owner, issue('一次最多添加 4 个附件。'))); return }
    readingFiles.current.add(owner)
    setReadingFilesBySession(current => ({ ...current, [owner]: true }))
    try {
      const loaded = await Promise.all(selectedFiles.map(async file => {
        if (!(IMAGE_TYPES as readonly string[]).includes(file.type)) return readTextFile(file)
        if (!file.size || file.size > 10 * 1024 * 1024) throw new Error('图片须非空且不超过 10 MB。')
        try { return await readImage(file) } catch { throw new Error('读取图片失败，请重试。') }
      }))
      const newImages = loaded.filter((item): item is ImageAttachment => 'dataUrl' in item)
      const newFiles = loaded.filter((item): item is FileAttachment => 'content' in item)
      if (count() + loaded.length > MAX_ATTACHMENTS) throw new Error('一次最多添加 4 个附件。')
      validateFiles([...(filesBySessionRef.current[owner] ?? []), ...newFiles])
      updateImages(owner, existing => [...existing, ...newImages])
      updateFiles(owner, existing => [...existing, ...newFiles])
      setErrors(current => setSessionError(current, owner, null))
    } catch (error) { setErrors(current => setSessionError(current, owner, issue((error as Error).message))) }
    finally {
      readingFiles.current.delete(owner)
      setReadingFilesBySession(current => ({ ...current, [owner]: false }))
    }
  }
  const messages = selectedId ? messagesBySession[selectedId] ?? [] : []
  const liveTurn = selectedId ? liveBySession[selectedId] : undefined
  const visible = React.useMemo(
    () => visibleMessages(messages, liveTurn ? { [selectedId!]: liveTurn } : {}, selectedId ?? ''),
    [messages, liveTurn, selectedId]
  )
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
  const activeProfileId = (session ? session.modelProfileId : draftModelId) ?? modelConfig?.defaultProfileId ?? ''
  const activeProfile = modelProfiles.find((item) => item.id === activeProfileId)
  // A session override wins; otherwise the profile default applies. "auto"
  // is an explicit override that suppresses the request parameter entirely.
  const effectiveEffort: ReasoningEffort = (session ? session.reasoningEffort : draftEffort) ?? activeProfile?.reasoningEffort ?? 'auto'
  const editingProfile = editingId ? modelProfiles.find((item) => item.id === editingId) : undefined
  const keyPlaceholder = !editingId ? '输入 API Key'
    : editingProfile?.keyStatus === 'unreadable' || editingProfile?.keyStatus === 'dormant' ? '重新输入 API Key'
      : editingProfile?.baseURL !== profileForm.baseURL ? '地址已更改，请重新输入 API Key'
        : editingProfile?.hasApiKey ? '已保存，留空保留' : '输入 API Key'
  const composerWorkspace = session?.workspace ?? draftWorkspace?.workspace ?? projects.find(item => item.id === draftProjectId)?.canonicalRoot ?? ''
  const canBindWorkspace = !composerWorkspace && Boolean(session ? api?.setSessionWorkspace : api?.selectDraftWorkspace)
    && !isPending(pending, actionKey.sessionBind(composerKey)) && !running[composerKey] && !creatingSession.current
  const workspaceName = composerWorkspace ? basenameOf(composerWorkspace) : '未绑定工作区'
  const branchInfo = session?.workspace ? branchBySession[session.id] : undefined
  const readiness = modelReadiness(modelProfiles, activeProfileId, modelsPhase === 'ready')
  // A confirmation leaves the renderer responsive; recheck the send context
  // after the user decides instead of using the state captured when it opened.
  const sendContext = useRef({ sessions, selectedId, modelConfig, modelsPhase, running })
  sendContext.current = { sessions, selectedId, modelConfig, modelsPhase, running }
  const messagePhase = phaseOf(messagePhases, selectedId ?? '')
  const auditPhase = phaseOf(auditPhases, selectedId ?? '')
  // Each surface draws only its own slot; the dialog slot does not exist while
  // the dialog is closed, so a settings failure can never surface twice.
  const shown = errorView(errors, { sessionId: composerKey, hasApproval: Boolean(approval), settingsOpen })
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
  // Jumping to an older prompt is an explicit "I am reading history": do not
  // let the next streamed token pull the view back to the bottom.
  const pauseFollow = useCallback((): void => {
    const next = { following: false, hasNew: false }
    if (next.following === followRef.current.following && next.hasNew === followRef.current.hasNew) return
    followRef.current = next
    setFollow(next)
  }, [])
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
    else api.listSessions().then((items) => { if (active) { setSessions(current => [...current.filter(item => !items.some(loaded => loaded.id === item.id)), ...items]); if (initialSelectionAllowed.current) setSelectedId((current) => current ?? items[0]?.id); setSessionsPhase('ready') } }).catch((e: unknown) => { if (active) { setSessionsPhase('error'); setErrors((current) => setGlobalError(current, failure('加载会话失败。请点击「重试加载会话」。', e))) } })
    // The version is only needed in the about box, so a failure stays quiet.
    api?.getAppVersion?.().then((version) => { if (active) setAppVersion(version) }).catch(() => { /* The box falls back to the name only. */ })
    let unsubscribe: (() => void) | undefined
    let auditSync: ReturnType<typeof createAuditSyncController> | undefined
    try { unsubscribe = api?.onEvent?.((event) => {
      // The application menu owns no session: it only asks the renderer to
      // repeat an action the user can also click in the window.
      if (event.type === 'menu_command') {
        // Electron menu shortcuts arrive before DOM keyboard handlers and
        // must not replace the page underneath an unanswered confirmation.
        if (document.querySelector('dialog[open]')) return
        const command = (event as { command?: unknown }).command
        if (command === 'new_session') void newSession()
        else if (command === 'open_settings') void openSettings()
        return
      }
      if (event.type === 'directory_scopes_changed' && event.sessionId) {
        loadDirectoryScopes(event.sessionId)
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
      if (event.type === 'file_output' && event.output && typeof event.output === 'object') {
        receiveFileOutput(event.output as FileOutputView)
        return
      }
      if (event.sessionId && typeof event.requestId === 'string') {
        setRunViews(current => {
          const next = advanceRunView(current[event.sessionId], event)
          return next && next !== current[event.sessionId] ? { ...current, [event.sessionId]: next } : current
        })
      }
      if (event.type === 'context_compacted' && event.sessionId) {
        setContextAdjusted(current => ({ ...current, [event.sessionId!]: true }))
        announce('已整理较早的读取内容，完整工具结果仍保留在本地。', 'info')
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
      if (event.type === 'reasoning' && typeof event.text === 'string' && typeof event.sessionId === 'string' && typeof event.requestId === 'string') {
        setLiveBySession((current) => appendReasoning(current, event.sessionId as string, event.requestId as string, event.text as string))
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
          setChangeRevisions(current => ({ ...current, [event.sessionId]: (current[event.sessionId] ?? 0) + 1 }))
        }
      }
      if (event.type === 'tool_start' || event.type === 'awaiting_approval' || event.type === 'tool_result' || event.type === 'task_result') {
        setToolActivities((current) => updateToolActivities(current, event))
      }
      if (event.type === 'message_saved' && event.sessionId && typeof event.requestId === 'string') {
        const sent = sentImages.current[event.sessionId]
        if (sent?.requestId === event.requestId) {
          updateImages(event.sessionId, current => current.filter(image => !sent.images.includes(image)))
          updateFiles(event.sessionId, current => current.filter(file => !sent.files.includes(file)))
          delete sentImages.current[event.sessionId]
        }
        const draftPending = getDraft(draftsRef.current, event.sessionId).pending
        dispatchDraft({ type: 'saved', sessionId: event.sessionId, requestId: event.requestId })
        if (draftPending?.requestId === event.requestId)
          persistDraft(event.sessionId, getDraft(draftsRef.current, event.sessionId).text)
        if (typeof event.messageId === 'string') setLiveBySession(current => confirmUser(current, event.sessionId, event.requestId as string, event.messageId as string))
        void refreshSessions()
        if (api?.getSessionBranch) void branchLoader.load(event.sessionId)
      }
      if (event.type === 'task_result' && event.sessionId && typeof event.requestId === 'string') {
        if (sentImages.current[event.sessionId]?.requestId === event.requestId) delete sentImages.current[event.sessionId]
        setChangeRevisions(current => ({ ...current, [event.sessionId]: (current[event.sessionId] ?? 0) + 1 }))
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
  useEffect(() => {
    if (selectedId) loadFileOutputs(selectedId)
  }, [selectedId, running[selectedId ?? '']])
  useEffect(() => {
    if (selectedId) loadDirectoryScopes(selectedId)
  }, [selectedId, running[selectedId ?? ''], session?.workspace, session?.archivedAt])
  // Reload each run's durable timeline; live entries are merged forward-only.
  useEffect(() => {
    if (!selectedId || !showRunTimelines || !api?.readRunEvents) return
    const history = runHistory[selectedId]
    if (!history) return
    let active = true
    void (async () => {
      for (const run of history) {
        try {
          let afterSeq = 0
          while (active) {
            const page = await api!.readRunEvents!({ sessionId: selectedId, runId: run.id, afterSeq, limit: 100 })
            if (!active) return
            setRunTimelines(current => applySnapshot(current, selectedId, page.events))
            if (page.events.length < 100 || page.lastSeq <= afterSeq) break
            afterSeq = page.lastSeq
          }
        } catch { /* a failed page leaves history partial; retry on next switch */ }
      }
    })()
    return () => { active = false }
  }, [selectedId, showRunTimelines, runHistory[selectedId ?? '']])
  // Refresh the task ledger after each approval and when a run ends. The
  // session key keeps an in-flight response from appearing in another task.
  useEffect(() => {
    if (!selectedId || !api?.listSessionChanges) return
    let active = true
    void api.listSessionChanges(selectedId).then(items => {
      if (active) setChangesBySession(current => ({ ...current, [selectedId]: items }))
    }).catch(() => { /* Keep the last known ledger on a transient failure. */ })
    return () => { active = false }
  }, [selectedId, changeRevisions[selectedId ?? '']])
  // Session-scoped auxiliary views and draft.
  useEffect(() => {
    let active = true
    setWorkspaceChanges(null)
    setManagedView(null)
    setManagedPreview(null)
    setManagedNotice(undefined)
    setContinueParent(undefined)
    setRecovery(null)
    if (!selectedId) return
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
    if (outcome.status === 'applied') {
      announce('撤销提案已应用；文件已恢复到修改前的内容。')
      if (selectedId) setChangeRevisions(current => ({ ...current, [selectedId]: (current[selectedId] ?? 0) + 1 }))
    }
    if (outcome.status === 'rejected') announce('撤销提案已拒绝，文件未修改。')
    if ('guidance' in outcome) announce(outcome.guidance, 'warning')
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
    setSearchResults(null)
    setSearchFailed(false)
    if (!trimmed) return
    if (!api?.searchSessions) { setSearchFailed(true); return }
    let active = true
    const timer = setTimeout(() => {
      void api.searchSessions!({ query: trimmed, scope: 'all' })
        .then(items => { if (active) setSearchResults(items) }).catch(() => { if (active) setSearchFailed(true) })
    }, 250)
    return () => { active = false; clearTimeout(timer) }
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
  function newSession(projectId?: string): void {
    if (!api?.createSession || creatingSession.current || selectingWorkspace.current) return
    initialSelectionAllowed.current = false
    navigationRevision.current++
    setDraftProjectId(projectId)
    setDraftWorkspace(undefined)
    setDraftApprovalMode('ask')
    setSelectedId(undefined)
    setQuery('')
    setErrors((current) => setGlobalError(current, null))
    requestAnimationFrame(() => conversationRef.current?.closest('main')?.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息内容"]')?.focus())
  }
  async function bindWorkspace(): Promise<void> {
    if (!session) {
      if (!api?.selectDraftWorkspace || creatingSession.current || selectingWorkspace.current || composerWorkspace) return
      selectingWorkspace.current = true
      initialSelectionAllowed.current = false
      setPending(current => markPending(current, actionKey.sessionBind(NEW_CONVERSATION), true))
      setErrors(current => setSessionError(current, NEW_CONVERSATION, null))
      try {
        const selected = await api.selectDraftWorkspace()
        if (selected) { setDraftWorkspace(selected); setDraftProjectId(undefined) }
      } catch (error) { setErrors(current => setSessionError(current, NEW_CONVERSATION, failure('选择工作区失败。请重新选择，并确认目录可读写。', error))) }
      finally {
        selectingWorkspace.current = false
        setPending(current => markPending(current, actionKey.sessionBind(NEW_CONVERSATION), false))
      }
      return
    }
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
    if (!api?.deleteSession || !await confirm({
      title: '删除会话？',
      description: `“${item.title || '未命名会话'}”的消息与记录将被永久删除，无法恢复。`,
      confirmLabel: '删除会话', tone: 'danger', icon: 'trash',
    })) return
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
      setFileOutputsBySession(omit); setFileOutputErrors(omit)
      setDirectoryScopesBySession(omit); setDirectoryScopePhases(omit); setDirectoryScopeErrors(omit)
      directoryScopeLoads.current[item.id] = (directoryScopeLoads.current[item.id] ?? 0) + 1
      fileOutputLoads.current[item.id] = (fileOutputLoads.current[item.id] ?? 0) + 1
      setContextAdjusted(omit); setBranchBySession(omit)
      dispatchDraft({ type: 'drop', sessionId: item.id })
      setErrors((current) => dropSessionErrors(current, item.id))
      setSelectedId(current => current === item.id ? undefined : current)
      announce('会话已删除。')
    } catch { announce('删除会话失败，请重试。', 'error') }
    finally { setPending((current) => markPending(current, key, false)) }
  }
  async function togglePin(session: Session): Promise<void> {
    if (!api?.updateSessionMeta) return
    try {
      const updated = await api.updateSessionMeta({ sessionId: session.id, pinned: !session.pinnedAt })
      setSessions(items => items.map(item => item.id === updated.id ? updated : item))
      refreshProjects()
    } catch { announce('置顶状态更新失败，请重试。', 'error') }
  }
  async function renameSession(item: Session, title: string): Promise<void> {
    if (!api?.updateSessionMeta) throw new Error('重命名功能不可用。')
    const updated = await api.updateSessionMeta({ sessionId: item.id, title })
    setSessions(items => items.map(entry => entry.id === updated.id ? updated : entry))
    setSearchResults(items => items?.map(entry => entry.id === updated.id ? updated : entry) ?? null)
    announce('任务已重命名。')
  }
  async function renameProject(projectId: string, displayName: string): Promise<void> {
    if (!api?.updateProjectName) throw new Error('编辑项目功能不可用。')
    await api.updateProjectName({ projectId, displayName })
    setProjects(items => items.map(item => item.id === projectId ? { ...item, displayName } : item))
    announce('项目已重命名。')
  }
  async function removeProject(projectId: string): Promise<void> {
    const project = projects.find(item => item.id === projectId)
    if (!project || !hiddenProjectsReady || hiddenProjectsBusy || !await confirm({
      title: '删除项目？', description: `“${project.displayName}”将从项目列表移除，任务会保留在任务列表，磁盘上的文件不会删除。`,
      confirmLabel: '删除项目', tone: 'danger', icon: 'trash',
    })) return
    setHiddenProjectsBusy(true)
    try {
      await saveHiddenProjects(ids => [...new Set([...ids, projectId])])
      announce('项目已从列表移除，任务仍然保留。')
    } catch { announce('项目移除失败，请重试。', 'error') }
    finally { setHiddenProjectsBusy(false) }
  }
  async function openSessionProject(item: Session): Promise<void> {
    if (!api?.openSessionProject) return
    try { await api.openSessionProject(item.id) }
    catch { announce('无法打开项目，请确认目录仍然存在。', 'error') }
  }
  const revealProjectFile = useCallback(async (input: import('../../shared/api').ProjectFileInput): Promise<void> => {
    if (!api?.revealProjectFile) return
    try { await api.revealProjectFile(input) }
    catch { announce('无法打开此文件，文件可能已移动或无法访问。', 'error') }
  }, [announce])
  async function toggleArchive(session: Session): Promise<void> {
    if (!api?.updateSessionMeta) return
    try {
      const updated = await api.updateSessionMeta({ sessionId: session.id, archived: !session.archivedAt })
      setSessions(items => items.map(item => item.id === updated.id ? updated : item))
      announce(updated.archivedAt ? '任务已归档，可在搜索中找到。' : '任务已取消归档。')
      refreshProjects()
    } catch { announce('归档状态更新失败，请重试。', 'error') }
  }
  const startContinueRun = useCallback((runId: string): void => {
    setContinueParent(runId)
    announce('已进入继续模式：下一条发送的消息将关联该中断任务。', 'info')
  }, [announce])
  function editProfile(profile: ModelProfile): void {
    setEditingId(profile.id)
    setProfileForm({ name: profile.name, baseURL: profile.baseURL, model: profile.model,
      reasoningEffort: profile.reasoningEffort ?? 'auto', effortFormat: profile.effortFormat ?? 'flat' })
    setProfileKey(''); setClearProfileKey(false); setErrors((current) => setSettingsError(current, null)); setFormErrors({})
  }
  function newProfile(): void {
    setEditingId(null)
    setProfileForm({ name: '', baseURL: 'https://api.deepseek.com', model: 'deepseek-flash', reasoningEffort: 'auto', effortFormat: 'flat' })
    setProfileKey(''); setClearProfileKey(false); setErrors((current) => setSettingsError(current, null)); setFormErrors({})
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
    setSettingsOpen(true); setSettingsSection('models'); setErrors((current) => setSettingsError(current, null)); setFormErrors({})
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
  async function quickSaveProfile(input: ModelProfileInput): Promise<void> {
    if (!api?.saveModel) throw new Error('不可保存')
    const previous = new Set(modelProfiles.map(item => item.id))
    const next = await api.saveModel(input)
    setModelConfig(next)
    const saved = next.profiles.find(item => !previous.has(item.id))
    if (saved) editProfile(saved)
    announce('模型配置已保存。')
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
    setErrors((current) => setSettingsError(current, null))
    try {
      const input: ModelProfileInput = {
        ...(editingId ? { id: editingId } : {}),
        name: profileForm.name, baseURL: profileForm.baseURL, model: profileForm.model,
        reasoningEffort: profileForm.reasoningEffort, effortFormat: profileForm.effortFormat,
        ...(clearProfileKey ? { apiKey: '' } : profileKey ? { apiKey: profileKey } : {}),
      }
      const previous = new Set(modelProfiles.map((item) => item.id))
      const next = await api.saveModel(input)
      setModelConfig(next)
      const saved = editingId ? next.profiles.find((item) => item.id === editingId) : next.profiles.find((item) => !previous.has(item.id))
      if (saved) editProfile(saved); else newProfile()
      announce('模型配置已保存。')
    } catch { announce('保存配置失败，请检查填写内容后重试。', 'error') }
    finally { setPending((current) => markPending(current, actionKey.settingsSave, false)) }
  }
  async function testProfile(profile: ModelProfile): Promise<void> {
    if (!api?.testModel) return
    const key = actionKey.settingsTest(profile.id)
    setPending((current) => markPending(current, key, true))
    setErrors((current) => setSettingsError(current, null))
    try { await api.testModel(profile.id); announce(`“${profile.name}”连接测试成功。`) }
    catch { announce(`“${profile.name}”连接测试失败，请检查地址、模型和密钥。`, 'error') }
    finally { setPending((current) => markPending(current, key, false)) }
  }
  async function setDefaultProfile(profile: ModelProfile): Promise<void> {
    if (!api?.setDefaultModel) return
    const key = actionKey.settingsDefault(profile.id)
    setPending((current) => markPending(current, key, true))
    setErrors((current) => setSettingsError(current, null))
    try { setModelConfig(await api.setDefaultModel(profile.id)); announce('已设为新会话的默认模型。') }
    catch { announce('设置默认模型失败，请重试。', 'error') }
    finally { setPending((current) => markPending(current, key, false)) }
  }
  async function deleteProfile(profile: ModelProfile): Promise<void> {
    if (!api?.deleteModel) return
    if (!await confirm({
      title: '删除模型配置？',
      description: `删除“${profile.name}”后，使用该配置的会话将改为使用默认模型。`,
      confirmLabel: '删除模型', tone: 'danger', icon: 'trash',
    })) return
    const key = actionKey.settingsDelete(profile.id)
    setPending((current) => markPending(current, key, true))
    setErrors((current) => setSettingsError(current, null))
    try {
      const next = await api.deleteModel(profile.id)
      setModelConfig(next); await refreshSessions()
      const first = next.profiles.find((item) => item.id === next.defaultProfileId) ?? next.profiles[0]
      if (first) editProfile(first); else newProfile()
      announce('模型配置已删除。')
    } catch { announce('删除配置失败，请重试。', 'error') }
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
    } catch { announce('恢复归档任务失败，请重试。', 'error') }
    finally { setArchiveBusy(false) }
  }
  async function deleteArchived(item: Session): Promise<void> {
    if (!api?.deleteSession) return
    if (!await confirm({
      title: '永久删除归档任务？',
      description: `“${item.title || '未命名会话'}”的消息与记录将被永久删除，无法恢复。`,
      confirmLabel: '永久删除', tone: 'danger', icon: 'trash',
    })) return
    setArchiveBusy(true)
    try {
      await api.deleteSession(item.id)
      await loadArchived(); await refreshSessions()
      announce(`已删除“${item.title || '未命名会话'}”。`)
    } catch { announce('删除归档任务失败，请重试。', 'error') }
    finally { setArchiveBusy(false) }
  }
  async function changeSessionModel(profileId: string): Promise<void> {
    if (!session && profileId && !creatingSession.current) { initialSelectionAllowed.current = false; setDraftModelId(profileId); return }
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
  async function changeSessionEffort(effort: ReasoningEffort | null): Promise<void> {
    if (!session && !creatingSession.current) { initialSelectionAllowed.current = false; setDraftEffort(effort); return }
    if (!session || !api?.setSessionEffort) return
    const sessionId = session.id
    setPending((current) => markPending(current, actionKey.sessionEffort(sessionId), true))
    setErrors((current) => setSessionError(current, sessionId, null))
    try {
      const updated = await api.setSessionEffort({ sessionId, effort })
      setSessions((items) => items.map((item) => item.id === updated.id ? updated : item))
    } catch (e) { setErrors((current) => setSessionError(current, sessionId, failure('调整推理强度失败，请重试。', e))) }
    finally { setPending((current) => markPending(current, actionKey.sessionEffort(sessionId), false)) }
  }
  async function changeSessionApprovalMode(mode: ApprovalMode): Promise<void> {
    if (!session && composerWorkspace && !creatingSession.current) { setDraftApprovalMode(mode); return }
    if (!session || !api?.setSessionApprovalMode) return
    const sessionId = session.id
    setPending((current) => markPending(current, actionKey.sessionApprovalMode(sessionId), true))
    setErrors((current) => setSessionError(current, sessionId, null))
    try {
      const updated = await api.setSessionApprovalMode({ sessionId, mode })
      setSessions((items) => items.map((item) => item.id === updated.id ? updated : item))
      announce(mode === 'full' ? '已启用完全访问：本会话的 Agent 修改将直接写入。'
        : mode === 'smart' ? '已启用智能授权：低风险文件修改自动批准。' : '已切换为主动询问：每次修改都需批准。')
    } catch (e) { setErrors((current) => setSessionError(current, sessionId, failure('切换审批模式失败。请重试。', e))) }
    finally { setPending((current) => markPending(current, actionKey.sessionApprovalMode(sessionId), false)) }
  }
  async function sendContent(rawContent: string, outgoingImages: ImageAttachment[], clearComposer: boolean, outgoingFiles: FileAttachment[] = [], target = session, sourceDraft = sessionDraft): Promise<boolean> {
    const session = target
    const content = rawContent.trim()
    if (!session || (!content && !outgoingImages.length && !outgoingFiles.length) || !api?.sendMessage || running[session.id] || activeRequests.current[session.id] || readingFiles.current.has(session.id)) return false
    if (sourceDraft.retryUncertain) {
      const navigation = navigationRevision.current
      if (!await confirm({
        title: '仍要发送这条消息？',
        description: '上次任务的消息保存状态尚未确认。请先检查消息历史和实际文件，避免重复执行。',
        confirmLabel: '仍要发送', icon: 'alert',
      })) return false
      const current = sendContext.current
      const currentSession = current.sessions.find(item => item.id === session.id)
      if (navigationRevision.current !== navigation || current.selectedId !== session.id || !currentSession
        || current.running[session.id] || activeRequests.current[session.id] || readingFiles.current.has(session.id)
        || getDraft(draftsRef.current, session.id).revision !== sourceDraft.revision) return false
      const currentReadiness = modelReadiness(current.modelConfig?.profiles ?? [],
        currentSession.modelProfileId ?? current.modelConfig?.defaultProfileId ?? '', current.modelsPhase === 'ready')
      if (currentReadiness.kind !== 'ready') { setReadinessNudge(true); readinessRef.current?.focus(); return false }
    }
    // The readiness strip already explains what is missing and offers a fix;
    // focusing it is feedback enough and avoids saying the same thing twice.
    if (readiness.kind !== 'ready') { setReadinessNudge(true); readinessRef.current?.focus(); return false }
    const original = rawContent; const clearedRevision = sourceDraft.revision + 1; const requestId = crypto.randomUUID()
    messageLoader.invalidate(session.id)
    activeRequests.current[session.id] = requestId
    setRunViews(current => ({ ...current, [session.id]: { requestId, phase: 'reading' } }))
    setContextAdjusted(current => ({ ...current, [session.id]: false }))
    setErrors((current) => setSessionError(current, session.id, null)); setRunning((items) => ({ ...items, [session.id]: true }));
    // Show the user's own message immediately, before the network or approval wait.
    setLiveBySession((current) => startTurn(current, session.id, requestId, content, outgoingImages, outgoingFiles))
    if (clearComposer) sentImages.current[session.id] = { requestId, images: outgoingImages, files: outgoingFiles }
    if (clearComposer) dispatchDraft({ type: 'send', sessionId: session.id, original, clearedRevision, requestId })
    const parentRunId = selectedId === session.id ? continueParent : undefined
    if (selectedId === session.id) setContinueParent(undefined)
    void (async () => {
      try { await api.sendMessage!({ sessionId: session.id, content, requestId, parentRunId, ...(outgoingImages.length ? { images: outgoingImages } : {}), ...(outgoingFiles.length ? { files: outgoingFiles } : {}) }) } catch (e) {
        if (activeRequests.current[session.id] !== requestId) return
        delete activeRequests.current[session.id]
        delete sentImages.current[session.id]
        setRunning((items) => ({ ...items, [session.id]: false }))
        setLiveBySession((current) => markUserFailed(current, session.id, requestId))
        if (clearComposer) dispatchDraft({ type: 'failed', sessionId: session.id, requestId })
        setErrors((current) => setSessionError(current, session.id, failure('发送失败。请检查网络与模型配置后重试；重发前先确认上次是否已执行。', e)))
      }
    })()
    return true
  }
  function send(event: React.FormEvent): void {
    event.preventDefault()
    if (session) { void sendContent(draft, images, true, files); return }
    if (!api?.createSession || !api?.sendMessage || creatingSession.current || selectingWorkspace.current || readingFiles.current.has(NEW_CONVERSATION)
      || (!draft.trim() && !images.length && !files.length)) return
    if (readiness.kind !== 'ready') { setReadinessNudge(true); readinessRef.current?.focus(); return }
    creatingSession.current = true
    initialSelectionAllowed.current = false
    const navigation = navigationRevision.current
    setPending(current => markPending(current, actionKey.sessionCreate, true))
    setErrors(current => setSessionError(current, NEW_CONVERSATION, null))
    void (async () => {
      let created: Session | undefined
      try {
        created = draftWorkspace
          ? await api.createSession!(undefined, draftWorkspace.selectionId)
          : await api.createSession!(draftProjectId)
        // Move the complete draft before sending so failure recovery and saved
        // events belong to the real session from the very first message.
        dispatchDraft({ type: 'move', sessionId: NEW_CONVERSATION, toSessionId: created.id })
        updateImages(created.id, () => images)
        updateFiles(created.id, () => files)
        updateImages(NEW_CONVERSATION, () => [])
        updateFiles(NEW_CONVERSATION, () => [])
        setMessagesBySession(current => ({ ...current, [created!.id]: [] }))
        setMessagePhases(current => withPhase(current, created!.id, 'ready'))
        // Settings responses can omit project metadata; keep the creation
        // context while applying only the setting that was changed.
        if (draftModelId && api.setSessionModel) {
          const updated = await api.setSessionModel({ sessionId: created.id, profileId: draftModelId })
          created = { ...created, modelProfileId: updated.modelProfileId, updatedAt: updated.updatedAt }
        }
        if (draftEffort !== null && api.setSessionEffort) {
          const updated = await api.setSessionEffort({ sessionId: created.id, effort: draftEffort })
          created = { ...created, reasoningEffort: updated.reasoningEffort, updatedAt: updated.updatedAt }
        }
        if (draftApprovalMode !== 'ask' && api.setSessionApprovalMode) {
          const updated = await api.setSessionApprovalMode({ sessionId: created.id, mode: draftApprovalMode })
          created = { ...created, approvalMode: updated.approvalMode, updatedAt: updated.updatedAt }
        }
        await sendContent(draft, images, true, files, created, sessionDraft)
      } catch (error) {
        setErrors(current => setSessionError(current, created?.id ?? NEW_CONVERSATION,
          failure(created ? '应用会话设置失败，消息尚未发送。请检查模型与审批设置后重试。' : '创建会话失败，草稿已保留，请重试。', error)))
      } finally {
        if (created) {
          const next = created
          if (next.projectId && hiddenProjectsRef.current.includes(next.projectId) && hiddenProjectsReady)
            void saveHiddenProjects(ids => ids.filter(id => id !== next.projectId)).catch(() => announce('无法恢复项目列表，请重试。', 'error'))
          setSessions(items => items.some(item => item.id === next.id) ? items : [next, ...items])
          if (navigationRevision.current === navigation) setSelectedId(next.id)
          setDraftProjectId(undefined); setDraftWorkspace(undefined); setDraftModelId(undefined); setDraftEffort(null); setDraftApprovalMode('ask')
          refreshProjects()
        }
        creatingSession.current = false
        setPending(current => markPending(current, actionKey.sessionCreate, false))
      }
    })()
  }
  function resendMessage(content: string, outgoingImages?: ImageAttachment[], outgoingFiles?: FileAttachment[]): Promise<boolean> {
    return sendContent(content, outgoingImages ?? [], false, outgoingFiles ?? [])
  }
  async function stop(): Promise<void> {
    if (!session || !api?.stopTask) return
    const key = actionKey.taskStop(session.id)
    setPending((current) => markPending(current, key, true))
    setErrors((current) => setSessionError(current, session.id, null))
    announce('已请求停止，正在等待任务结束。', 'info')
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
  async function actFileOutput(input: FileOutputActionInput): Promise<void> {
    if (!api?.actFileOutput) throw new Error('File output action unavailable')
    const key = `${input.sessionId}:${input.pendingOutputId}`
    const revision = fileOutputRevisions.current[key]
    const next = await api.actFileOutput(input)
    if (next.sessionId !== input.sessionId || next.pendingOutputId !== input.pendingOutputId)
      throw new Error('File output response identity mismatch')
    // Live events are newer than the invocation's response when they arrived while it was pending.
    if (fileOutputRevisions.current[key] === revision) receiveFileOutput(next)
    if (['applied', 'rejected', 'cancelled', 'conflict', 'failed', 'unknown'].includes(next.state)) loadFileOutputs(input.sessionId)
  }
  async function grantDirectory(input: GrantDirectoryInput): Promise<DirectoryScopeView | null> {
    if (!api?.grantDirectory) throw new Error('Directory grants are unavailable')
    const next = await api.grantDirectory(input)
    if (!next) return null
    if (next.sessionId !== input.sessionId || next.kind !== 'user_directory' || next.access !== input.access || next.state !== 'active')
      throw new Error('Directory grant response identity mismatch')
    receiveDirectoryScope(next)
    return next
  }
  async function narrowDirectory(input: NarrowDirectoryInput): Promise<DirectoryScopeView> {
    if (!api?.narrowDirectory) throw new Error('Directory changes are unavailable')
    try {
      const next = await api.narrowDirectory(input)
      if (next.sessionId !== input.sessionId || next.scopeId !== input.scopeId || next.revision <= input.expectedRevision
        || next.kind !== 'user_directory' || (input.action === 'revoke' ? next.state !== 'revoked' : next.access !== 'read'))
        throw new Error('Directory change response identity mismatch')
      receiveDirectoryScope(next)
      return next
    } catch (error) { loadDirectoryScopes(input.sessionId); throw error }
  }
  async function restoreFileOutput(input: FileOutputRecordInput): Promise<void> {
    if (!api?.requestOutputRestore) throw new Error('File output restore unavailable')
    const next = await api.requestOutputRestore(input)
    if (next.sessionId !== input.sessionId || next.runId !== null)
      throw new Error('File output restore response identity mismatch')
    receiveFileOutput(next)
    loadFileOutputs(input.sessionId)
  }
  const run = session && !running[session.id] ? runHistory[session.id]?.[0] : undefined
  const onVerificationDecision = api?.respondToVerification ? decideVerification : undefined
  return <>
    <AppShell
    connected={connected}
    settingsOpen={settingsOpen}
    sessions={sessions}
    searchResults={searchResults}
    searchFailed={searchFailed}
    projects={projects}
    hiddenProjectIds={hiddenProjectIds}
    query={query}
    selectedId={selectedId}
    sessionsPhase={sessionsPhase}
    pending={pending}
    canCreateSession={Boolean(api?.createSession)}
    canDeleteSession={Boolean(api?.deleteSession)}
    runningSessions={running}
    onSelectSession={id => { initialSelectionAllowed.current = false; navigationRevision.current++; setSelectedId(id) }}
    onQueryChange={setQuery}
    onPinSession={(session) => void togglePin(session)}
    onArchiveSession={(session) => void toggleArchive(session)}
    onNewSession={() => void newSession()}
    onNewProjectSession={(projectId) => void newSession(projectId)}
    onRenameProject={api?.updateProjectName ? renameProject : undefined}
    onDeleteProject={hiddenProjectsReady && !hiddenProjectsBusy ? projectId => void removeProject(projectId) : undefined}
    onDeleteSession={(item) => void removeSession(item)}
    onRetrySessions={() => void refreshSessions()}
    onOpenSettings={() => void openSettings()}
    session={session}
    draftContext={{ workspace: composerWorkspace, approvalMode: draftApprovalMode }}
    canRenameSession={Boolean(api?.updateSessionMeta)}
    canOpenSessionProject={Boolean(api?.openSessionProject && (session?.workspace || session?.projectId))}
    canOpenAnyProject={Boolean(api?.openSessionProject)}
    onRenameSession={renameSession}
    onOpenSessionProject={item => void openSessionProject(item)}
    onListProjectFiles={api?.listProjectFiles}
    onReadProjectFile={api?.readProjectFile}
    onRevealProjectFile={api?.revealProjectFile ? revealProjectFile : undefined}
    runView={runView}
    shownGlobal={shown.global}
    onDismissGlobal={() => setErrors((current) => setGlobalError(current, null))}
    conversationRef={conversationRef}
    onConversationScroll={onConversationScroll}
    onJumpToPrompt={pauseFollow}
    canListMessages={Boolean(api?.listMessages)}
    canListAudit={Boolean(api?.listAudit)}
    readLog={api?.readVerificationLog}
    run={run}
    runHistory={session ? runHistory[session.id] ?? [] : []}
    runHistoryError={session ? runHistoryErrors[session.id] : undefined}
    executionItems={session ? executionResults[session.id] ?? [] : []}
    timelines={session ? sessionTimelines(runTimelines, session.id) : []}
    showRunTimelines={showRunTimelines}
    changes={changesBySession[selectedId ?? ''] ?? []}
    directoryScopes={directoryScopesBySession[selectedId ?? ''] ?? []}
    directoryScopesPhase={phaseOf(directoryScopePhases, selectedId ?? '')}
    directoryScopesError={directoryScopeErrors[selectedId ?? '']}
    onRetryDirectoryScopes={api?.listDirectoryScopes ? () => { if (selectedId) loadDirectoryScopes(selectedId) } : undefined}
    onGrantDirectory={api?.grantDirectory ? grantDirectory : undefined}
    onNarrowDirectory={api?.narrowDirectory ? narrowDirectory : undefined}
    skillsApi={api}
    extensionApi={api}
    onExternalCallPending={revealExternalApproval}
    fileOutputs={fileOutputsBySession[selectedId ?? ''] ?? []}
    fileOutputsError={fileOutputErrors[selectedId ?? '']}
    onRetryFileOutputs={() => { if (selectedId) loadFileOutputs(selectedId) }}
    onFileOutputAction={api?.actFileOutput ? actFileOutput : undefined}
    onRevealFileOutput={api?.revealFileOutput}
    onRestoreFileOutput={api?.requestOutputRestore ? restoreFileOutput : undefined}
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
    onResendMessage={(content, outgoingImages, outgoingFiles) => resendMessage(content, outgoingImages, outgoingFiles)}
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
    images={images}
    files={files}
    addingFiles={Boolean(readingFilesBySession[composerKey])}
    onAddFiles={files => void addFiles(files)}
    onRemoveImage={index => { if (session || !creatingSession.current) updateImages(composerKey, current => current.filter((_, i) => i !== index)) }}
    onRemoveFile={index => { if (session || !creatingSession.current) updateFiles(composerKey, current => current.filter((_, i) => i !== index)) }}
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
    canSendMessage={Boolean(api?.sendMessage && (session || api?.createSession))}
    canStop={Boolean(api?.stopTask)}
    canSetSessionModel={Boolean(api?.setSessionModel)}
    effectiveEffort={effectiveEffort}
    canSetSessionEffort={Boolean(api?.setSessionEffort)}
    canSetApprovalMode={Boolean(api?.setSessionApprovalMode)}
    onDraftChange={(text) => { if (session || !creatingSession.current) { initialSelectionAllowed.current = false; dispatchDraft({ type: 'edit', sessionId: composerKey, text }) } }}
    onRecoverDraft={(index) => { if (session) dispatchDraft({ type: 'recover', sessionId: session.id, index }) }}
    onSend={(event) => void send(event)}
    onStop={() => void stop()}
    onBindWorkspace={() => void bindWorkspace()}
    onGoToLatest={goToLatest}
    onDismissSessionError={() => setErrors((current) => setSessionError(current, composerKey, null))}
    onChangeSessionModel={(profileId) => changeSessionModel(profileId)}
    onChangeEffort={(effort) => changeSessionEffort(effort)}
    onChangeApprovalMode={(mode) => changeSessionApprovalMode(mode)}
  />
    {settingsOpen && <div className="settings-overlay">
      {/* The unchanged workspace header behind this page is inert, so it
          cannot start a window drag. This invisible strip keeps the title bar
          draggable without painting anything over it. */}
      <div className="titlebar-drag-strip" data-window-drag aria-hidden="true" />
      <SettingsPage section={settingsSection} onSectionChange={(section) => {
        setSettingsSection(section)
        if (section === 'archive') void loadArchived()
      }} onBack={closeSettings}>
        {settingsSection === 'models' && <ModelSettingsSection
          modelConfig={modelConfig} modelProfiles={modelProfiles} editingProfile={editingProfile} editingId={editingId}
          profileForm={profileForm} profileKey={profileKey} clearProfileKey={clearProfileKey} formErrors={formErrors}
          keyPlaceholder={keyPlaceholder} shownSettings={shown.settings} modelsPhase={modelsPhase}
          modelsError={modelsError} savingProfile={savingProfile} loadingSettings={loadingSettings} profileLocked={profileLocked}
          pending={pending} canListModels={Boolean(api?.listModels)} canSaveModel={Boolean(api?.saveModel)}
          canTestModel={Boolean(api?.testModel)} canSetDefaultModel={Boolean(api?.setDefaultModel)} canDeleteModel={Boolean(api?.deleteModel)}
          onEditProfile={editProfile} onQuickSave={quickSaveProfile} onFormChange={setProfileForm}
          onKeyChange={(key) => { setProfileKey(key); setClearProfileKey(false) }}
          onClearKeyToggle={(checked) => { setClearProfileKey(checked); if (checked) setProfileKey('') }}
          onSaveProfile={(event) => void saveProfile(event)}
          onTestProfile={(profile) => void testProfile(profile)}
          onSetDefaultProfile={(profile) => void setDefaultProfile(profile)}
          onDeleteProfile={(profile) => void deleteProfile(profile)}
          onDismissSettingsError={() => setErrors((current) => setSettingsError(current, null))}
          onRetryLoad={() => void openSettings()} />}
        {settingsSection === 'general' && <GeneralSection connected={connected} modelConfig={modelConfig} profileCount={modelProfiles.length}
          showRunTimelines={showRunTimelines} onShowRunTimelinesChange={changeShowRunTimelines}
          runTimelinePreferenceError={runTimelinePreferenceError} />}
        {settingsSection === 'appearance' && <AppearanceSection theme={appearance.theme} onThemeChange={appearance.setTheme}
          wallpaper={appearance.wallpaper} onWallpaperChange={appearance.setWallpaper} error={appearance.error} />}
        {settingsSection === 'shortcuts' && <ShortcutsSection version={appVersion}
          onWindowCommand={(command) => { void api?.runWindowCommand?.(command) }} />}
        {settingsSection === 'help' && <HelpSection />}
        {settingsSection === 'skills' && <SkillsSection api={api} sessions={sessions} initialSessionId={session?.id} />}
        {settingsSection === 'mcp' && <section className="settings-section" aria-label="文档服务设置"><header className="settings-head"><h1>文档服务</h1></header><div className="settings-card"><McpPanel api={api} /></div></section>}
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
if (root) {
  applyTheme('system')
  createRoot(root).render(<React.StrictMode><App /></React.StrictMode>)
}
