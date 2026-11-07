import React, { useState } from 'react'
import type { AppEvent, RunHistoryItem, VerificationApprovalDecision, VerificationApprovalView, VerificationLogPage, VerificationView } from '../../shared/api'
import { toneClass, type Tone } from './status-tone'

export type RunPhase = 'reading' | 'preparing_change' | 'approval' | 'applying' | 'verifying' | 'stopping'
  | 'completed' | 'failed' | 'conflict' | 'cancelled' | 'unknown'
export interface RunView { requestId: string; phase: RunPhase; final?: boolean; taskStatus?: string; changedFileCount?: number; verificationAttempts?: number }

/** Only host events or a local stop request change this view; model text cannot. */
export function advanceRunView(current: RunView | undefined, event: AppEvent): RunView | undefined {
  const requestId = typeof event.requestId === 'string' ? event.requestId : undefined
  if (!requestId) return current
  if (event.type === 'message_saved') return { requestId, phase: 'reading' }
  if (!current || current.requestId !== requestId || current.final) return current
  if (current.phase === 'stopping' && event.type !== 'run_summary' && event.type !== 'task_result') return current
  if (event.type === 'verification_approval') return { ...current, phase: 'approval' }
  if (event.type === 'verification_approval_result') return { ...current, phase: 'verifying' }
  if (event.type === 'awaiting_approval') return { ...current, phase: 'approval' }
  if (event.type === 'approval_result' && event.proposal && typeof event.proposal === 'object') {
    const status = (event.proposal as { status?: unknown }).status
    return { ...current, phase: status === 'conflict' ? 'conflict' : status === 'failed' || status === 'unknown' ? 'unknown' : 'reading' }
  }
  if (event.type === 'tool_start' && event.name === 'run_verification') return { ...current, phase: 'verifying' }
  if (event.type === 'tool_start' && (event.name === 'propose_file_change' || event.name === 'propose_file_patch'))
    return { ...current, phase: 'preparing_change' }
  if (event.type === 'tool_start') return { ...current, phase: 'reading' }
  if (event.type === 'tool_result' && event.name === 'run_verification') return { ...current, phase: 'reading' }
  if (event.type === 'run_summary') return { ...current,
    taskStatus: typeof event.taskStatus === 'string' ? event.taskStatus : undefined,
    changedFileCount: typeof event.changedFileCount === 'number' ? event.changedFileCount : undefined,
    verificationAttempts: typeof event.verificationAttempts === 'number' ? event.verificationAttempts : undefined }
  if (event.type === 'task_result') {
    const error = event.error && typeof event.error === 'object' ? event.error as { code?: unknown } : undefined
    return { ...current, final: true, phase: error?.code === 'outcome_unknown' ? 'unknown'
      : event.status === 'cancelled' ? 'cancelled' : event.status === 'completed' ? 'completed' : 'failed' }
  }
  return current
}

const phaseLabel: Record<RunPhase, string> = {
  reading: '正在查找和分析文件', preparing_change: '正在准备文件变更', approval: '等待你批准', applying: '正在应用变更',
  verifying: '正在运行验证', stopping: '正在停止，等待已开始的操作落定',
  completed: '本轮运行已结束', failed: '本轮运行失败', conflict: '文件发生冲突，等待后续处理',
  cancelled: '本轮已停止', unknown: '操作结果未知，请检查文件和记录',
}
const phaseTone: Record<RunPhase, Tone> = {
  reading: 'pending', preparing_change: 'pending', approval: 'pending', applying: 'pending', verifying: 'pending',
  stopping: 'warning', completed: 'neutral', failed: 'failure', conflict: 'failure',
  cancelled: 'neutral', unknown: 'unknown',
}
export function RunStatusBar({ view }: { view?: RunView }): React.JSX.Element | null {
  if (!view) return null
  return <div className={'run-status ' + toneClass(phaseTone[view.phase])} role="status" aria-live="polite">
    <strong>{phaseLabel[view.phase]}</strong>
    {view.taskStatus && <span>验证结论：{taskStatusLabel(view.taskStatus)}</span>}
  </div>
}

export function VerificationApprovalCard({ approval, onDecision }: {
  approval: VerificationApprovalView;
  onDecision?: (decision: VerificationApprovalDecision) => Promise<void>;
}): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function decide(decision: 'approved' | 'rejected', scope?: 'once' | 'run'): Promise<void> {
    if (!onDecision || busy) return
    setBusy(true); setError('')
    try { await onDecision({ approvalId: approval.approvalId, proposalVersion: approval.proposalVersion, decision, ...(scope && { scope }) }) }
    catch { setError('提交验证审批失败，请重试。') }
    finally { setBusy(false) }
  }
  return <section className="verification-approval approval" aria-label="验证命令审批">
    <div className="approval-body" role="region" aria-label="验证命令核对内容" tabIndex={0}>
      <div className="approval-header"><strong>运行测试前需要你批准</strong></div>
      <p>项目：<code>{approval.projectId}</code></p>
      <p>命令：<code>{approval.commandSummary}</code></p>
      <p>运行时：{approval.runtimeVersion} · 超时：{Math.ceil(approval.timeoutMs / 1000)} 秒</p>
      <p>网络：关闭 · 日志：本机私有存储，最多 10 MiB，保留 7 天</p>
      <p className="help">“本轮自动复测”只允许当前任务重复相同配置；配置变更会重新询问。</p>
      {error && <p role="alert">{error}</p>}
    </div>
    <div className="approval-actions">
      <button type="button" className="secondary" disabled={!onDecision || busy} onClick={() => void decide('rejected')}>拒绝</button>
      <button type="button" className="secondary" disabled={!onDecision || busy} onClick={() => void decide('approved', 'run')}>本轮自动复测</button>
      <button type="button" className="primary" disabled={!onDecision || busy} onClick={() => void decide('approved', 'once')}>批准一次</button>
    </div>
  </section>
}

function taskStatusLabel(status: string): string {
  const labels: Record<string, string> = { verified: '当时通过', unverified: '未验证', failed: '失败',
    stale: '结果已过期', unknown: '结果未知', cancelled: '已取消' }
  return labels[status] ?? '未记录'
}
function runStatusLabel(status: string): string {
  const labels: Record<string, string> = { queued: '排队中', running: '运行中', awaiting_approval: '等待审批',
    verifying: '验证中', cancelling: '停止中', completed: '已结束', failed: '失败',
    cancelled: '已停止', interrupted: '中断' }
  return labels[status] ?? '状态未知'
}
function verificationLabel(status: string): string {
  const labels: Record<string, string> = { passed: '当时通过，当前版本未核验', failed: '失败',
    stale: '结果已过期', unknown: '结果未知', environment_unavailable: '执行环境不可用',
    cancelled: '已取消', running: '执行中', not_run: '未运行' }
  return labels[status] ?? '状态未记录'
}
function verificationTone(status: string): Tone {
  if (status === 'failed') return 'failure'
  if (status === 'stale' || status === 'unknown' || status === 'environment_unavailable') return 'warning'
  if (status === 'running') return 'pending'
  return 'neutral'
}
const visibleLog = (value: string): string => value.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
  char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))

export function VerificationCard({ sessionId, runId, item, readLog }: {
  sessionId: string; runId: string; item: VerificationView;
  readLog?: (input: { sessionId: string; runId: string; verificationId: string; offset: number }) => Promise<VerificationLogPage>
}): React.JSX.Element {
  const [log, setLog] = useState('')
  const [offset, setOffset] = useState(0)
  const [total, setTotal] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  async function load(): Promise<void> {
    if (!readLog || loading || total !== null && offset >= total || offset >= 128 * 1024) return
    setLoading(true); setError('')
    try {
      const page = await readLog({ sessionId, runId, verificationId: item.id, offset })
      if (page.nextOffset < offset || page.nextOffset > page.totalBytes) throw new Error('Invalid log page')
      setLog(value => value + visibleLog(page.text))
      setOffset(page.nextOffset); setTotal(page.totalBytes)
    } catch { setError('日志读取失败或已过期，请核对验证记录。') }
    finally { setLoading(false) }
  }
  return <article className={'verification-card ' + toneClass(verificationTone(item.status))} aria-label="验证记录">
    <strong>{verificationLabel(item.status)}</strong>
    <div>命令：<code>{item.commandSummary ?? '历史未记录'}</code></div>
    <div>运行时：{item.runtimeVersion ?? '历史未记录'} · 退出码：{item.exitCode ?? '无'} · 耗时：{item.durationMs === null ? '未知' : item.durationMs + ' ms'}</div>
    <div>验证指纹：<code>{item.fingerprint.slice(0, 12)}</code> · {item.createdAt}</div>
    {item.truncated && <p className="help">日志已截断，后续输出未保存。</p>}
    {item.logAvailable && <button type="button" className="activity-expand" disabled={!readLog || loading || total !== null && offset >= total || offset >= 128 * 1024} onClick={() => void load()}>
      {loading ? '读取中…' : total === null ? '展开日志' : offset >= total ? '日志已全部加载' : offset >= 128 * 1024 ? '已显示前 128 KiB' : '加载下一段日志'}
    </button>}
    {error && <p role="alert" className="help">{error}</p>}
    {log && <pre className="verification-log" tabIndex={0}>{log}</pre>}
  </article>
}

export function RunOutcomeCard({ sessionId, run, readLog }: {
  sessionId: string; run?: RunHistoryItem; readLog?: Parameters<typeof VerificationCard>[0]['readLog']
}): React.JSX.Element | null {
  if (!run) return null
  return <section className="run-outcome" aria-label="本轮任务结果">
    <p className="message-label">本轮任务结果</p>
    <p>运行：{runStatusLabel(run.status)} · 修改文件：{run.changedFileCount ?? '历史未记录'} · 验证次数：{run.verificationAttempts ?? '历史未记录'} · 结论：{run.taskStatus ? taskStatusLabel(run.taskStatus) : '历史未记录'}</p>
    {run.verifications.map(item => <VerificationCard key={item.id} item={item} sessionId={sessionId} runId={run.id} readLog={readLog} />)}
    {!run.verifications.length && <p className="help">本轮没有验证记录；助手文字不能替代测试结果。</p>}
  </section>
}
