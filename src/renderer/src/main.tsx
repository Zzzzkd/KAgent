import React, { useEffect, useReducer, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { AuditSummary, KAgentApi, Message, Session } from '../../shared/api'
import { ApprovalDiff, ApprovalIdentity, type ApprovalContent } from './approval-diff'
import { ToolActivityList, updateToolActivities, type ToolActivities } from './tool-activity'
import { ExecutionResultList, updateExecutionResults, type ExecutionResults } from './execution-result'
import { canTestConnection, keyPlaceholder, settingsInput, SettingsSafetyNotice, type DisplaySettings } from './settings-safety'
import { auditStatus } from './audit-status'
import { createAuditSyncController, handleAuditInvalidation } from './audit-refresh'
import { getDraft, updateDrafts } from './drafts'
import { matchesActiveRequest, type ActiveRequests } from './request-gate'
import { createMessageLoader } from './message-loader'
import './style.css'
import './extra.css'

type Approval = ApprovalContent & { id: string; sessionId: string }
type Bridge = Partial<KAgentApi>
declare global { interface Window { kagent?: Bridge } }
const api = window.kagent
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

function App(): React.JSX.Element {
  const [sessions, setSessions] = useState<Session[]>([])
  const [selectedId, setSelectedId] = useState<string>()
  const [messagesBySession, setMessagesBySession] = useState<Record<string, Message[]>>({})
  const [approvals, setApprovals] = useState<Record<string, Approval>>({})
  const [executionResults, setExecutionResults] = useState<ExecutionResults>({})
  const [toolActivities, setToolActivities] = useState<ToolActivities>({})
  const [auditBySession, setAuditBySession] = useState<Record<string, AuditSummary>>({})
  const audit = selectedId ? auditBySession[selectedId] : undefined
  const [auditErrors, setAuditErrors] = useState<Record<string, string>>({})
  const [auditSyncError, setAuditSyncError] = useState('')
  const [auditSyncRetry, setAuditSyncRetry] = useState(0)
  const auditError = selectedId ? auditErrors[selectedId] ?? '' : ''
  const [running, setRunning] = useState<Record<string, boolean>>({})
  const activeRequests = useRef<ActiveRequests>({})
  const [drafts, dispatchDraft] = useReducer(updateDrafts, {})
  const sessionDraft = getDraft(drafts, selectedId ?? '')
  const draft = sessionDraft.text
  const [settings, setSettings] = useState<DisplaySettings>({ baseURL: '', model: '', hasApiKey: false, storageMode: 'memory-only' })
  const [savedSettings, setSavedSettings] = useState<DisplaySettings | null>(null)
  const [key, setKey] = useState('')
  const [clearKey, setClearKey] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const session = sessions.find((item) => item.id === selectedId)
  const messages = selectedId ? messagesBySession[selectedId] ?? [] : []
  const approval = selectedId ? approvals[selectedId] : undefined
  const messageLoader = useRef(createMessageLoader<Message[]>(
    (id) => api!.listMessages!(id),
    (id, items) => setMessagesBySession((current) => ({ ...current, [id]: items })),
    (e) => setError(`加载消息失败：${errorText(e)}`)
  )).current
  const auditLoader = useRef(createMessageLoader<AuditSummary>(
    (id) => api!.listAudit!(id),
    (id, items) => { setAuditBySession((current) => ({ ...current, [id]: items })); setAuditErrors((current) => ({ ...current, [id]: '' })) },
    (e, id) => setAuditErrors((current) => ({ ...current, [id]: `加载历史摘要失败：${errorText(e)}` }))
  )).current
  const clearApproval = (sessionId: string, proposalId?: string): void => setApprovals((current) => {
    if (!current[sessionId] || (proposalId && current[sessionId].id !== proposalId)) return current
    const next = { ...current }; delete next[sessionId]; return next
  })
  const connected = Boolean(api?.listSessions && api?.createSession && api?.sendMessage && api?.onEvent)

  useEffect(() => {
    let active = true
    api?.listSessions?.().then((items) => { if (active) { setSessions(items); setSelectedId((current) => current ?? items[0]?.id) } }).catch((e: unknown) => { if (active) setError(`加载会话失败：${errorText(e)}`) })
    let unsubscribe: (() => void) | undefined
    let auditSync: ReturnType<typeof createAuditSyncController> | undefined
    try { unsubscribe = api?.onEvent?.((event) => {
      // This notification is not tied to the active renderer task.
      if (handleAuditInvalidation(event, (id) => { if (api?.listAudit) void auditLoader.load(id) })) return
      // Never let an older task mutate the current request's UI.
      if (!matchesActiveRequest(activeRequests.current, event)) return
      if (event.type === 'error' && typeof event.message === 'string') setError(event.message)
      if (event.type === 'session' && event.session && typeof event.session === 'object') {
        const next = event.session as Session
        setSessions((items) => items.some((item) => item.id === next.id) ? items.map((item) => item.id === next.id ? next : item) : [next, ...items])
      }
      if (event.type === 'text' && event.sessionId === selectedId && typeof event.text === 'string') {
        const text = event.text
        const id = event.sessionId!
        setMessagesBySession((current) => {
          const items = current[id] ?? []; const last = items[items.length - 1]
          return { ...current, [id]: last?.id === 'streaming' ? [...items.slice(0, -1), { ...last, content: last.content + text }] : [...items, { id: 'streaming', sessionId: id, role: 'assistant', content: text, createdAt: '' }] }
        })
      }
      if (event.type === 'approval' && event.sessionId && event.proposal && typeof event.proposal === 'object') {
        const id = event.sessionId; const proposal = event.proposal as Omit<Approval, 'sessionId'>
        setApprovals((current) => ({ ...current, [id]: { ...proposal, sessionId: id } }))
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
      if (event.type === 'message_saved' && event.sessionId && typeof event.requestId === 'string') dispatchDraft({ type: 'saved', sessionId: event.sessionId, requestId: event.requestId })
      if (event.type === 'task_result' && event.sessionId && typeof event.requestId === 'string') {
        dispatchDraft({ type: 'task_result', sessionId: event.sessionId, requestId: event.requestId })
        delete activeRequests.current[event.sessionId]
        setExecutionResults((current) => updateExecutionResults(current, event))
        setRunning((items) => ({ ...items, [event.sessionId!]: false }))
        if (event.status !== 'completed') clearApproval(event.sessionId)
        if (event.error || (event.status !== 'completed' && event.status !== 'cancelled')) setError(`任务结束：${String(event.status)}${event.error ? ` ${JSON.stringify(event.error)}` : ''}。如需重试，请先检查消息历史和实际文件，避免重复执行。`)
        const id = event.sessionId
        if (api?.listMessages) void messageLoader.load(id)
      }
    }) } catch (e) { setAuditSyncError(`订阅事件失败：${errorText(e)}。历史摘要可能过期。`) }
    if (unsubscribe && api?.takeAuditInvalidations && api.listAudit && api.listSessions) {
      auditSync = createAuditSyncController(() => api.takeAuditInvalidations!(), () => api.listSessions!(), (id) => { void auditLoader.load(id) }, (e) => setAuditSyncError(`同步历史摘要失败：${errorText(e)}。历史摘要可能过期。`), () => setAuditSyncError(''))
      void auditSync.sync()
    } else if (!api?.onEvent || !api.takeAuditInvalidations || !api.listAudit || !api.listSessions) {
      setAuditSyncError('历史摘要同步接口不可用，摘要可能过期。')
    } else if (!unsubscribe) {
      setAuditSyncError('事件订阅未建立，历史摘要可能过期。')
    }
    return () => { active = false; auditSync?.cancel(); unsubscribe?.() }
  }, [selectedId, auditSyncRetry])

  useEffect(() => {
    if (selectedId && api?.listMessages && !activeRequests.current[selectedId]) void messageLoader.load(selectedId)
  }, [selectedId])
  useEffect(() => {
    if (selectedId && api?.listAudit) void auditLoader.load(selectedId)
  }, [selectedId, running[selectedId ?? '']])
  function addSession(next: Session): void {
    setSessions((items) => [next, ...items.filter((item) => item.id !== next.id)]); setSelectedId(next.id)
  }
  async function createWorkspaceSession(): Promise<void> {
    if (!api?.selectWorkspace || !api.createSession) return
    setBusy(true); setError('')
    try { const path = await api.selectWorkspace(); if (!path) return; addSession(await api.createSession('workspace')) } catch (e) { setError(`创建会话失败：${errorText(e)}`) } finally { setBusy(false) }
  }
  async function createChatSession(): Promise<void> {
    if (!api?.createSession) return
    setBusy(true); setError('')
    try { addSession(await api.createSession('chat')) } catch (e) { setError(`创建会话失败：${errorText(e)}`) } finally { setBusy(false) }
  }
  async function removeSession(item: Session): Promise<void> {
    if (!api?.deleteSession || !window.confirm(`删除会话“${item.title}”？`)) return
    setBusy(true); setError('')
    try { await api.deleteSession(item.id); setSessions((items) => items.filter((entry) => entry.id !== item.id)); if (selectedId === item.id) setSelectedId(undefined) } catch (e) { setError(`删除会话失败：${errorText(e)}`) } finally { setBusy(false) }
  }
  async function openSettings(): Promise<void> {
    setSettingsOpen(true); setNotice(''); setError(''); setKey(''); setClearKey(false); setSavedSettings(null)
    if (!api?.getSettings) return
    try { const loaded = await api.getSettings(); setSettings(loaded); setSavedSettings(loaded) } catch (e) { setError(`读取设置失败：${errorText(e)}`) }
  }
  async function saveSettings(event: React.FormEvent): Promise<void> {
    event.preventDefault(); if (!api?.saveSettings) return
    setBusy(true); setError(''); setNotice('')
    try { const input = settingsInput(savedSettings, settings, key, clearKey); const saved = await api.saveSettings(input); setSettings(saved); setSavedSettings(saved); setKey(''); setClearKey(false); setNotice('模型设置已保存。') } catch (e) { setError(`保存设置失败：${errorText(e)}`) } finally { setBusy(false) }
  }
  async function testConnection(): Promise<void> {
    if (!api?.testConnection || !canTestConnection(savedSettings)) return
    setBusy(true); setError(''); setNotice('')
    try { await api.testConnection(); setNotice('连接测试成功（使用已保存的设置）。') } catch (e) { setError(`连接测试失败：${errorText(e)}`) } finally { setBusy(false) }
  }
  async function send(event: React.FormEvent): Promise<void> {
    event.preventDefault(); const content = draft.trim()
    if (!session || !content || !api?.sendMessage || busy || running[session.id] || activeRequests.current[session.id]) return
    if (sessionDraft.retryUncertain && !window.confirm('上次任务的消息保存状态未确认。请先检查消息历史和实际文件，避免重复执行。仍要发送吗？')) return
    const original = draft; const clearedRevision = sessionDraft.revision + 1; const requestId = crypto.randomUUID()
    messageLoader.invalidate(session.id)
    activeRequests.current[session.id] = requestId
    setError(''); setRunning((items) => ({ ...items, [session.id]: true })); dispatchDraft({ type: 'send', sessionId: session.id, original, clearedRevision, requestId })
    try { await api.sendMessage({ sessionId: session.id, content, requestId }) } catch (e) {
      if (activeRequests.current[session.id] !== requestId) return
      delete activeRequests.current[session.id]
      setRunning((items) => ({ ...items, [session.id]: false })); dispatchDraft({ type: 'failed', sessionId: session.id, requestId }); setError(`发送失败：${errorText(e)}。如需重试，请先检查消息历史和实际文件，避免重复执行。`)
    }
  }
  async function stop(): Promise<void> {
    if (!session || !api?.stopTask) return
    setBusy(true); setError(''); try { await api.stopTask(session.id) } catch (e) { setError(`停止任务失败：${errorText(e)}`) } finally { setBusy(false) }
  }
  async function decide(approved: boolean): Promise<void> {
    if (!approval || !api?.respondToApproval) return
    setBusy(true); setError(''); try { await api.respondToApproval({ approvalId: approval.id, approved }); clearApproval(approval.sessionId, approval.id) } catch (e) { setError(`提交审批失败：${errorText(e)}`) } finally { setBusy(false) }
  }
  return <div className="app-shell"><aside className="sidebar"><div className="brand"><span className="brand-mark">K</span><div><strong>KAgent</strong><small>你的本地工作伙伴</small></div></div><button className="new-session" onClick={() => void createWorkspaceSession()} disabled={!api?.createSession || !api?.selectWorkspace || busy}><span>＋</span> 工作区会话</button><button className="new-session chat-session" onClick={() => void createChatSession()} disabled={!api?.createSession || busy}><span>＋</span> 纯聊天会话</button><div className="sidebar-heading">会话 <span>{sessions.length}</span></div><nav className="session-list" aria-label="会话列表">{sessions.length ? sessions.map((item) => <div className={`session-item ${selectedId === item.id ? 'selected' : ''}`} key={item.id}><button className="session-select" onClick={() => setSelectedId(item.id)}><span className="session-icon">▤</span><span className="truncate">{item.title || '未命名会话'}</span></button><button className="delete-session" aria-label={`删除 ${item.title}`} disabled={!api?.deleteSession || busy} onClick={() => void removeSession(item)}>×</button></div>) : <p className="empty-list">暂无会话</p>}</nav><div className="sidebar-bottom"><div className="connection"><span className={connected ? 'status-dot connected' : 'status-dot'} />{connected ? '主进程接口可用' : '主进程接口未接入'}</div><button className="settings-link" onClick={() => void openSettings()}><span>⚙</span> 模型设置 <span className="arrow">›</span></button></div></aside>
  <main className="main-panel"><header className="topbar"><div><div className="top-label">当前会话</div><h1>{session?.title || '开始使用 KAgent'}</h1></div><div className="header-actions"><span className="privacy">{session?.mode === 'chat' ? '◈ 纯聊天' : '◈ 本地工作区'}</span><span className="workspace-button" title={session?.mode === 'chat' ? '此会话不绑定工作区' : session?.workspace}>{session ? (session.mode === 'chat' ? '纯聊天 · 无工作区' : session.workspace) : '新建会话时选择会话类型'}</span></div></header>{!connected && <div className="integration-banner">接口尚未完整接入：会话、聊天和任务状态需要主进程支持。不可用的操作已禁用。</div>}{error && <div className="alert" role="alert"><span>{error}</span><button onClick={() => setError('')} aria-label="关闭错误">×</button></div>}
  <div className="conversation">{!session ? <div className="welcome"><div className="welcome-icon">✳</div><p className="eyebrow">KAGENT WORKSPACE</p><h2>有什么可以帮你？</h2><p>创建工作区会话来处理本地文件，或创建纯聊天会话直接对话（不绑定目录、不提供文件工具）。</p><p>使用时，你的消息及任务所需的工作区文件内容可能发送至所配置的模型服务；聊天记录保存在本地。请仅选择你愿意共享的工作区和内容。</p><div className="welcome-note"><span>◇</span><div><strong>你的工作，由你掌控</strong><p>文件修改需要审批。功能是否可用取决于主进程接入情况。</p></div></div></div> : <div className="message-column">{!api?.listMessages && <p className="help">消息历史接口尚未接入。</p>}<ExecutionResultList items={executionResults[session.id] ?? []} />{messages.length ? messages.map((message) => <article className={`message ${message.role}`} key={message.id}><div className="avatar">{message.role === 'user' ? '你' : message.role === 'assistant' ? 'K' : 'i'}</div><div className="message-body"><div className="message-label">{message.role === 'user' ? '你' : message.role === 'assistant' ? 'KAgent · 模型文本未验证' : message.role === 'tool' ? '工具记录' : '系统'}</div><div className="message-content">{message.content}</div></div></article>) : <div className="empty-conversation"><div className="welcome-icon small">✳</div><h2>准备好开始了吗？</h2><p>描述你的目标，KAgent 将在此显示会话内容。</p></div>}<ToolActivityList items={toolActivities[session.id] ?? []} /><section aria-label="历史审计摘要"><p className="message-label">历史审计摘要</p>{auditSyncError && <div role="alert">{auditSyncError}{api?.onEvent && api.takeAuditInvalidations && api.listAudit && api.listSessions && <button type="button" onClick={() => setAuditSyncRetry((value) => value + 1)}>重试同步</button>}</div>}<p className="help">此处仅显示工具和审批状态摘要，不包含文件路径、参数或文件内容。</p>{!api?.listAudit && <p className="help">历史摘要接口尚未接入。</p>}{auditError && <p role="alert">{auditError}</p>}{audit && !audit.toolCalls.length && !audit.approvals.length && <p className="help">暂无历史摘要。</p>}{audit?.toolCalls.map((item) => <div className="activity-result" key={`tool-${item.id}`}>工具 {item.name} · {auditStatus(item.status)} · {item.createdAt} · 工具记录 {item.id}</div>)}{audit?.approvals.map((item) => <div className="activity-result" key={`approval-${item.id}`}>审批 {item.operation === 'create' ? '新建（create）' : '修改（modify）'} · {auditStatus(item.status, true)} · {item.createdAt} · 工具记录 {item.toolCallId}</div>)}</section>{running[session.id] && <div className="working"><span className="running-dot" /> 任务进行中</div>}</div>}</div>
  {approval && approval.sessionId === selectedId && <section className="approval" aria-label="文件修改审批"><div className="approval-header"><div><span className="approval-tag">需要审批</span><strong>检查文件变更</strong><ApprovalIdentity proposal={approval} /></div><span>变更尚未批准</span></div><ApprovalDiff proposal={approval} /><div className="approval-actions"><button className="secondary" disabled={!api?.respondToApproval || busy} onClick={() => void decide(false)}>拒绝</button><button className="primary" disabled={!api?.respondToApproval || busy} onClick={() => void decide(true)}>批准变更</button></div></section>}
  <div className="composer-wrap">{session && sessionDraft.failed.map((original, index) => <div className="activity-result activity-failed" key={index}>发送失败的草稿（不会覆盖当前输入）：<pre className="activity-full">{original}</pre><button type="button" className="activity-expand" onClick={() => dispatchDraft({ type: 'recover', sessionId: session.id, index })}>加入当前草稿</button></div>)}<form className="composer" onSubmit={(event) => void send(event)}><textarea value={draft} onChange={(event) => { if (session) dispatchDraft({ type: 'edit', sessionId: session.id, text: event.target.value }) }} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(event) } }} disabled={!session || !api?.sendMessage} placeholder={session ? '描述你的任务…' : '请先创建或选择会话'} rows={2} aria-label="消息内容" /><div className="composer-footer"><span>{session ? (session.mode === 'chat' ? '纯聊天会话 · 无文件工具' : `工作区：${session.workspace}`) : '请先创建会话'}</span>{session && running[session.id] ? <button type="button" className="stop-button" onClick={() => void stop()} disabled={!api?.stopTask || busy}>■ 停止任务</button> : <button type="submit" className="send-button" disabled={!session || !api?.sendMessage || !draft.trim() || busy}>发送 ↑</button>}</div></form><p className="disclaimer">KAgent 可能会出错。请在批准前仔细检查文件变更。</p></div></main>
  {settingsOpen && <div className="modal-backdrop" onClick={() => setSettingsOpen(false)}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="settings-title" onClick={(event) => event.stopPropagation()}><div className="modal-title"><div><p className="eyebrow">PREFERENCES</p><h2 id="settings-title">模型设置</h2><p>配置用于对话的模型连接。</p></div><button className="close" onClick={() => setSettingsOpen(false)} aria-label="关闭设置">×</button></div>{(!api?.getSettings || !api?.saveSettings) && <div className="settings-warning">模型设置接口尚未完整接入，当前无法保存配置。</div>}{error && <div className="alert" role="alert">{error}</div>}<form onSubmit={(event) => void saveSettings(event)}><label>模型名称<input value={settings.model} onChange={(e) => setSettings({ ...settings, model: e.target.value })} placeholder="例如 deepseek-chat" disabled={busy || !api?.saveSettings} /></label><label>API 地址<input value={settings.baseURL} onChange={(e) => setSettings({ ...settings, baseURL: e.target.value })} placeholder="https://…" disabled={busy || !api?.saveSettings} /></label><label>API Key<input type="password" autoComplete="off" value={key} onChange={(e) => { setKey(e.target.value); setClearKey(false) }} placeholder={keyPlaceholder(settings)} disabled={busy || !api?.saveSettings} /></label><label><input type="checkbox" className="inline-check" checked={clearKey} onChange={(e) => { setClearKey(e.target.checked); if (e.target.checked) setKey('') }} />明确清除密钥</label><SettingsSafetyNotice settings={settings} />{notice && <p className="success">{notice}</p>}<div className="modal-actions"><button type="button" className="secondary" disabled={busy || !api?.testConnection || !canTestConnection(savedSettings)} onClick={() => void testConnection()}>测试已保存的连接</button><button type="button" className="secondary" onClick={() => setSettingsOpen(false)}>关闭</button><button className="primary" disabled={busy || !savedSettings || !api?.getSettings || !api?.saveSettings}>保存设置</button></div></form></section></div>}</div>
}
createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>)
