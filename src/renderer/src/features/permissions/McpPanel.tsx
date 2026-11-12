import React, { useEffect, useRef, useState } from 'react'
import type { KAgentApi } from '../../../../shared/api'
import type { ExternalCallView, McpServiceView, SessionMcpView } from '../../../../shared/mcp'
import './mcp.css'

type McpApi = Partial<Pick<KAgentApi, 'getMcpService' | 'testMcpService' | 'getSessionMcp' | 'setSessionMcp' | 'listExternalCalls' | 'respondExternalCall' | 'onEvent'>>
const labels: Record<ExternalCallView['status'], string> = {
  pending: '等待外发批准', approved: '查询中', rejected: '已拒绝 · 查询未发送', cancelled: '已取消',
  succeeded: '检索完成', failed: '检索失败', unknown: '远端结果未知 · 不会自动重试',
}

export function McpPanel({ api, sessionId }: { api?: McpApi; sessionId?: string }): React.JSX.Element {
  const [service, setService] = useState<McpServiceView>()
  const [selection, setSelection] = useState<SessionMcpView>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const generation = useRef(0)
  useEffect(() => {
    const token = ++generation.current
    setService(undefined); setSelection(undefined); setError(''); setBusy(false)
    if (!api?.getMcpService) return
    void Promise.all([api.getMcpService(), sessionId && api.getSessionMcp ? api.getSessionMcp(sessionId) : Promise.resolve(undefined)])
      .then(([next, selected]) => {
        if (token === generation.current) {
          setService(next)
          if (!selected || selected.sessionId === sessionId) setSelection(selected)
          else setError('会话配置归属不匹配，请重新打开。')
        }
      })
      .catch(() => { if (token === generation.current) setError('文档服务状态加载失败，请重新打开。') })
    return () => { generation.current++ }
  }, [api, sessionId])
  async function test(): Promise<void> {
    if (!api?.testMcpService || busy) return
    const token = generation.current; setBusy(true); setError('')
    try { const next = await api.testMcpService(); if (token === generation.current) setService(next) }
    catch { if (token === generation.current) { setService(undefined); setError('连接失败或工具定义已变化，请稍后重试。') } }
    finally { if (token === generation.current) setBusy(false) }
  }
  async function toggle(): Promise<void> {
    if (!api?.setSessionMcp || !sessionId || !selection || busy) return
    const token = generation.current; setBusy(true); setError('')
    try {
      const next = await api.setSessionMcp({ sessionId, enabled: !selection.enabled })
      if (token === generation.current && next.sessionId === sessionId) setSelection(next)
    } catch { if (token === generation.current) setError('会话配置未保存，请先测试连接后重试。') }
    finally { if (token === generation.current) setBusy(false) }
  }
  return <section className="mcp-panel" aria-label="文档服务">
    <h3>Microsoft Learn</h3>
    <p>只读文档搜索 · 无需密钥</p>
    <p className="mcp-endpoint">https://learn.microsoft.com/api/mcp</p>
    <p role="status">{service?.connected ? `连接已验证 · 服务 ${service.serverVersion}` : '连接尚未验证'}</p>
    <button type="button" disabled={!api?.testMcpService || busy} onClick={() => { void test() }}>{busy ? '处理中…' : '测试连接并查看工具'}</button>
    {service?.connected && <details><summary>可用工具</summary><p>microsoft_docs_search</p><p>参数：query（搜索词）</p><p>协议：{service.protocolVersion}</p></details>}
    {sessionId && <div className="mcp-session-control">
      <button type="button" disabled={!api?.setSessionMcp || !selection || busy || !selection.enabled && !service?.connected} onClick={() => { void toggle() }}>
        {selection?.enabled ? '停用本会话文档服务' : '为本会话启用文档服务'}
      </button>
      <p>启用从下一轮生效；停用立即取消挂起查询。每次外发都须确认搜索词。</p>
    </div>}
    {!sessionId && <p>在会话菜单中选择“文档服务”后，可为该会话启用。</p>}
    {error && <p role="alert">{error}</p>}
  </section>
}

/** Independent host events do not pass through model request-ID routing. */
export function ExternalCallsPanel({ api, sessionId, onPending }: { api?: McpApi; sessionId: string; onPending?: () => void }): React.JSX.Element | null {
  const [calls, setCalls] = useState<ExternalCallView[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const epoch = useRef(0)
  const onPendingRef = useRef(onPending)
  onPendingRef.current = onPending
  useEffect(() => {
    const token = ++epoch.current; let received = 0
    setCalls([]); setError(''); setBusy(null)
    if (!api?.listExternalCalls || !api.onEvent) return
    const unsubscribe = api.onEvent(event => {
      if (epoch.current !== token || event.type !== 'external_call' || event.sessionId !== sessionId) return
      const call = event.call as ExternalCallView | undefined
      if (!call || call.sessionId !== sessionId || typeof call.id !== 'string' || !Object.hasOwn(labels, call.status)) return
      received++
      setCalls(current => [call, ...current.filter(item => item.id !== call.id)].slice(0, 100))
      if (call.status === 'pending') onPendingRef.current?.()
    })
    void api.listExternalCalls(sessionId).then(next => {
      if (epoch.current === token && !received) {
        const selected = next.filter(call => call.sessionId === sessionId)
        setCalls(selected)
        if (selected.some(call => call.status === 'pending')) onPendingRef.current?.()
      }
    }).catch(() => { if (epoch.current === token) setError('文档查询记录加载失败。') })
    return () => { epoch.current++; unsubscribe() }
  }, [api, sessionId])
  async function decide(call: ExternalCallView, decision: 'approved' | 'rejected'): Promise<void> {
    if (!api?.respondExternalCall || busy || call.sessionId !== sessionId || call.status !== 'pending') return
    const token = epoch.current; setBusy(call.id); setError('')
    try { await api.respondExternalCall({ sessionId, id: call.id, version: call.version, decision }) }
    catch { if (epoch.current === token) setError('查询审批已变化，请重新打开会话查看。') }
    finally { if (epoch.current === token) setBusy(null) }
  }
  if (!calls.length && !error) return null
  const pending = calls.filter(call => call.status === 'pending' || call.status === 'approved')
  const history = calls.filter(call => call.status !== 'pending' && call.status !== 'approved')
  function card(call: ExternalCallView): React.JSX.Element {
    return <article key={call.id} className="external-call" data-external-call={call.id}>
      <strong>{call.serviceName} · {labels[call.status]}</strong>
      <p className="mcp-endpoint">{call.endpoint}</p><p>{call.toolName}</p>
      {call.query !== null ? <pre aria-label="外发搜索词">{call.query}</pre> : <p>搜索词正文未保留；历史仅记录批准与结果摘要。</p>}
      {call.guidance && <p>{call.guidance}</p>}
      {call.status === 'pending' && <div className="external-call-actions">
        <button type="button" disabled={busy !== null || !api?.respondExternalCall} onClick={() => { void decide(call, 'rejected') }}>拒绝外发</button>
        <button type="button" disabled={busy !== null || !api?.respondExternalCall} onClick={() => { void decide(call, 'approved') }}>批准本次查询</button>
      </div>}
    </article>
  }
  return <section className="external-calls" aria-label="文档查询" aria-live="polite">
    {pending.map(card)}
    {!!history.length && <details><summary>文档查询记录（{history.length}）</summary>{history.slice(0, 10).map(card)}</details>}
    {error && <p role="alert">{error}</p>}
  </section>
}
