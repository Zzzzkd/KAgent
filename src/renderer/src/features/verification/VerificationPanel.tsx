import React, { useEffect, useState } from 'react'
import type { VerificationLogPage, VerificationView } from '../../../../shared/api'

const statusBadge = (status: string): { label: string; tone: string } => {
  switch (status) {
    case 'passed': return { label: '通过', tone: 'ok' };
    case 'failed': return { label: '失败', tone: 'bad' };
    case 'stale': return { label: '对应旧版本，需要重新验证', tone: 'warn' };
    case 'running': return { label: '运行中', tone: 'warn' };
    case 'environment_unavailable': return { label: '环境不可用', tone: 'bad' };
    case 'cancelled': return { label: '已取消', tone: 'neutral' };
    default: return { label: '未知结果', tone: 'bad' };
  }
}

/** Paged, searchable log viewer. Pages append; search filters loaded lines only
 * and says so — it never claims to have searched unloaded portions. */
function LogViewer(props: {
  sessionId: string; runId: string; verification: VerificationView;
  readLog: (input: { sessionId: string; runId: string; verificationId: string; offset: number }) => Promise<VerificationLogPage>;
}): React.JSX.Element {
  const [pages, setPages] = useState<VerificationLogPage[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const loadedBytes = pages.reduce((sum, page) => sum + page.text.length, 0)
  const totalBytes = pages[0]?.totalBytes ?? 0
  const exhausted = pages.length > 0 && pages.at(-1)!.nextOffset === -1
  const loadPage = async (offset: number): Promise<void> => {
    setLoading(true); setError(null)
    try {
      const page = await props.readLog({ sessionId: props.sessionId, runId: props.runId, verificationId: props.verification.id, offset })
      setPages(current => [...current, page])
    } catch { setError('日志读取失败，请重试。') } finally { setLoading(false) }
  }
  // First page loads on mount; the rest follow the explicit 加载更多 action.
  useEffect(() => { void loadPage(0) /* eslint-disable-line react-hooks/exhaustive-deps */ }, [])
  const full = pages.map(page => page.text).join('')
  const needle = filter.trim()
  const visible = needle ? full.split('\n').filter(line => line.includes(needle)) : null
  const copy = async (): Promise<void> => {
    try { await navigator.clipboard.writeText(visible ? visible.join('\n') : full) } catch { /* clipboard may be denied; no false success */ }
  }
  return <div className="verification-log">
    <div className="verification-log-tools">
      <input type="search" value={filter} placeholder="在已加载的日志中查找…" aria-label="查找日志"
        onChange={event => setFilter(event.target.value)} />
      <button type="button" onClick={() => void copy()}>复制已加载</button>
    </div>
    {error && <div className="alert" role="alert">{error}<button type="button" onClick={() => void loadPage(pages.length ? pages.at(-1)!.nextOffset : 0)}>重试</button></div>}
    {visible
      ? (visible.length
        ? <pre className="activity-full">{visible.join('\n')}</pre>
        : <p className="help">已加载内容中没有匹配行。</p>)
      : <pre className="activity-full">{full}</pre>}
    {needle && <p className="help">仅搜索已加载的 {loadedBytes} 字符；完整日志共 {totalBytes} 字符。</p>}
    {!exhausted && <button type="button" className="empty-retry" disabled={loading} aria-busy={loading}
      onClick={() => void loadPage(pages.length ? pages.at(-1)!.nextOffset : 0)}>
      {loading ? '加载中…' : loadedBytes ? '加载更多' : '展开日志'}</button>}
    {exhausted && totalBytes > 0 && <p className="help">已加载全部 {totalBytes} 字符。</p>}
  </div>
}

function VerificationCard(props: {
  sessionId: string; runId: string | undefined; verification: VerificationView;
  readLog: ((input: { sessionId: string; runId: string; verificationId: string; offset: number }) => Promise<VerificationLogPage>) | undefined;
}): React.JSX.Element {
  const { verification } = props
  const badge = statusBadge(verification.status)
  const canReadLog = Boolean(props.readLog && verification.logAvailable && props.runId)
  const [open, setOpen] = useState(false)
  return <div className={`activity-result tone-${badge.tone}`}>
    <details open={open} onToggle={event => setOpen((event.target as HTMLDetailsElement).open)}>
      <summary>
        <strong>{verification.commandSummary || '验证运行'}</strong> · {badge.label}
        {verification.exitCode !== null && (verification.exitCode === 0
          ? ' · 命令成功退出'
          : ` · 退出码 ${verification.exitCode}`)}
        {verification.durationMs !== null && ` · ${(verification.durationMs / 1000).toFixed(1)}s`}
        {verification.truncated && ' · 日志已截断（保留前 10MiB）'}
        {` · 验证版本 ${verification.fingerprint.slice(0, 8)}`}
      </summary>
      {verification.status === 'stale' && <p className="help">测试过的代码后来已变化；此结果只对应旧版本，需要重新验证。</p>}
      {canReadLog && open
        ? <LogViewer sessionId={props.sessionId} runId={props.runId!} verification={verification} readLog={props.readLog!} />
        : <p className="help">{verification.logAvailable ? '展开以查看日志。' : '日志正文已过期或不可用；事实元数据仍在本页。'}</p>}
    </details>
  </div>
}

export interface VerificationPanelProps {
  sessionId: string
  runId: string | undefined
  verifications: VerificationView[]
  readLog: ((input: { sessionId: string; runId: string; verificationId: string; offset: number }) => Promise<VerificationLogPage>) | undefined
}

/** Command cards with facts: readable action name, exit code, duration,
 * fingerprint, truncation and staleness. No invented "all tests passed". */
export function VerificationPanel(props: VerificationPanelProps): React.JSX.Element | null {
  if (!props.verifications.length) return null
  return <section className="verification-panel" aria-label="验证记录">
    <div className="sidebar-heading">验证 <span>{props.verifications.length}</span></div>
    {props.verifications.map(verification => <VerificationCard key={verification.id}
      sessionId={props.sessionId} runId={props.runId} verification={verification} readLog={props.readLog} />)}
  </section>
}
