import React, { useRef, useState } from 'react'
import type { DirectoryScopeView, GrantDirectoryInput, NarrowDirectoryInput } from '../../../../shared/directory-scopes'
import type { Phase } from '../../load-phase'
import { Icon } from '../../components/icons'
import './directory-scopes.css'

export interface DirectoryScopesPanelProps {
  sessionId: string
  scopes: DirectoryScopeView[]
  phase: Phase
  error?: string
  onRetry?: () => void
  onGrant?: (input: GrantDirectoryInput) => Promise<DirectoryScopeView | null>
  onNarrow?: (input: NarrowDirectoryInput) => Promise<DirectoryScopeView>
}

const STATE_TEXT = { active: '有效', revoked: '已撤销', expired: '已失效' }

/** The renderer chooses access; only the native picker supplies a directory. */
export function DirectoryScopesPanel(props: DirectoryScopesPanelProps): React.JSX.Element {
  const [access, setAccess] = useState<GrantDirectoryInput['access']>('read')
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const [feedback, setFeedback] = useState('')
  const [failed, setFailed] = useState(false)
  const scopes = props.scopes.filter(scope => scope.sessionId === props.sessionId)
  const perform = async (operation: () => Promise<string>): Promise<void> => {
    if (submitting.current) return
    submitting.current = true
    setBusy(true); setFeedback(''); setFailed(false)
    try { setFeedback(await operation()) }
    catch { setFailed(true); setFeedback('目录授权操作未完成，请刷新列表后重试。') }
    finally { submitting.current = false; setBusy(false) }
  }
  const grant = (): void => {
    if (!props.onGrant) return
    const input: GrantDirectoryInput = { sessionId: props.sessionId, access }
    void perform(async () => (await props.onGrant!(input)) ? '目录已授权，将从下一轮任务使用。' : '已取消目录选择。')
  }
  const narrow = (scope: DirectoryScopeView, action: NarrowDirectoryInput['action']): void => {
    if (!props.onNarrow) return
    const input: NarrowDirectoryInput = { sessionId: props.sessionId, scopeId: scope.scopeId,
      expectedRevision: scope.revision, action }
    void perform(async () => {
      await props.onNarrow!(input)
      return action === 'downgrade' ? '已降为只读，后续写入立即受限。' : '目录授权已撤销。'
    })
  }
  const row = (scope: DirectoryScopeView): React.JSX.Element => <li className="directory-scope" key={scope.scopeId} data-scope-id={scope.scopeId}>
    <div className="directory-scope-heading"><Icon name="folder" size={16} /><strong><bdi>{scope.displayRoot}</bdi></strong></div>
    <p className="directory-scope-meta"><span>{scope.access === 'read' ? '只读' : '读写'}</span><span>{STATE_TEXT[scope.state]}</span>
      <span>{scope.validity === 'project' ? '随项目绑定保留' : '本次应用运行有效'}</span></p>
    {scope.exclusions.length > 0 && <details className="directory-scope-exclusions"><summary>排除位置（{scope.exclusions.length}）</summary>
      <ul>{scope.exclusions.map((item, index) => <li key={`${index}:${item}`}><bdi>{item}</bdi></li>)}</ul></details>}
    {scope.kind === 'user_directory' && scope.state === 'active' && <div className="directory-scope-actions">
      {scope.access === 'read_write' && <button type="button" className="secondary small" disabled={busy || !props.onNarrow || props.phase !== 'ready'}
        onClick={() => narrow(scope, 'downgrade')}>降为只读</button>}
      <button type="button" className="secondary small" disabled={busy || !props.onNarrow || props.phase !== 'ready'}
        onClick={() => narrow(scope, 'revoke')}>撤销授权</button>
    </div>}
  </li>
  const primary = scopes.filter(scope => scope.kind === 'workspace')
  const extra = scopes.filter(scope => scope.kind === 'user_directory')
  return <section className="directory-scopes-panel" aria-label="会话目录授权" aria-busy={busy}>
    <p className="directory-scope-note">权限仅属于当前会话。新增目录及扩大权限从下一轮任务生效；降权或撤销立即阻止尚未开始的操作，已经开始的写入可能完成。</p>
    <p className="directory-scope-note">额外目录不改变当前项目、Git 工作区或验证范围。系统关键目录和应用私有数据始终排除。</p>
    {props.phase === 'loading' && <p role="status">正在加载目录授权…</p>}
    {props.error && <div role="alert">{props.error}{props.onRetry && <button type="button" className="secondary small" disabled={busy} onClick={props.onRetry}>刷新目录授权</button>}</div>}
    <h3>当前项目</h3>
    {primary.length ? <ul className="directory-scope-list">{primary.map(row)}</ul>
      : props.phase === 'ready' && <p className="directory-scope-empty">此会话未绑定项目。</p>}
    <h3>额外授权目录</h3>
    {extra.length ? <ul className="directory-scope-list">{extra.map(row)}</ul>
      : props.phase === 'ready' && <p className="directory-scope-empty">还没有额外目录授权。</p>}
    <div className="directory-scope-add">
      <label>新增目录权限<select aria-label="新增目录权限" value={access} disabled={busy || !props.onGrant}
        onChange={event => setAccess(event.target.value as GrantDirectoryInput['access'])}>
        <option value="read">只读</option><option value="read_write">读写</option>
      </select></label>
      <p id="directory-grant-help">选择并确认目录后，按所选权限授权本会话。本次应用运行有效，重启后需重新授权。</p>
      <button type="button" className="primary" disabled={busy || !props.onGrant || props.phase !== 'ready'}
        aria-describedby="directory-grant-help" onClick={grant}>选择目录并授权{access === 'read' ? '只读' : '读写'}…</button>
      {!props.onGrant && <p>此版本暂不支持新增目录授权。</p>}
    </div>
    {feedback && <p className={failed ? 'directory-scope-error' : 'directory-scope-feedback'} role={failed ? 'alert' : 'status'}>{feedback}</p>}
  </section>
}
