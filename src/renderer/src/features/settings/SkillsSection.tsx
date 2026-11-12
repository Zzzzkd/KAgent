import React, { useEffect, useId, useRef, useState } from 'react'
import type { KAgentApi, Session, SessionSkillSelection, SkillContent, SkillSummary } from '../../../../shared/api'
import './skills.css'

type SkillApi = Partial<Pick<KAgentApi, 'listSkills' | 'importSkill' | 'readSkill' | 'getSessionSkills' | 'setSessionSkill'>>
export interface SkillsSectionProps { api?: SkillApi; sessions: Session[]; initialSessionId?: string | null; sessionOnly?: boolean }
const errorMessage = (error: unknown): string => error instanceof Error ? error.message : '操作失败，请重试。'

export function SkillsSection({ api, sessions, initialSessionId, sessionOnly = false }: SkillsSectionProps): React.JSX.Element {
  const instance = useId()
  const [sessionId, setSessionId] = useState(initialSessionId ?? '')
  const [skills, setSkills] = useState<SkillSummary[]>([])
  const [selection, setSelection] = useState<SessionSkillSelection | null>(null)
  const [content, setContent] = useState<SkillContent | null>(null)
  const [previewId, setPreviewId] = useState<string | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [previewRevision, setPreviewRevision] = useState(0)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const generation = useRef(0)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const activeSession = sessions.find(item => item.id === sessionId && !item.archivedAt)
  const owner = activeSession?.id ?? ''
  useEffect(() => {
    const ticket = ++generation.current
    setLoading(true); setSelection(null); setError('')
    if (!api?.listSkills || !api.getSessionSkills) { setLoading(false); setError('本地技能服务不可用，请重启后重试。'); return }
    void Promise.all([api.listSkills(), owner ? api.getSessionSkills(owner) : Promise.resolve(null)]).then(([items, selected]) => {
      if (ticket !== generation.current) return
      if (selected && selected.sessionId !== owner) throw new Error('会话技能响应不匹配，请重新加载。')
      setSkills(items); setSelection(selected)
    }).catch(reason => { if (ticket === generation.current) setError(errorMessage(reason)) })
      .finally(() => { if (ticket === generation.current) setLoading(false) })
    return () => { if (generation.current === ticket) generation.current++ }
  }, [api, owner, revision])
  useEffect(() => {
    let current = true; setContent(null); setPreviewError(''); setPreviewLoading(Boolean(previewId))
    if (!previewId) return
    if (!api?.readSkill) { setPreviewLoading(false); setPreviewError('技能内容读取接口不可用，请重启后重试。'); return }
    void api.readSkill(previewId).then(value => {
      if (!current) return
      if (value.id !== previewId) throw new Error('技能内容响应不匹配，请重新查看。')
      setContent(value)
    }).catch(reason => { if (current) setPreviewError(errorMessage(reason)) })
      .finally(() => { if (current) setPreviewLoading(false) })
    return () => { current = false }
  }, [api, previewId, previewRevision])
  async function importPackage(): Promise<void> {
    if (!api?.importSkill || busy) return
    setBusy(true); setError('')
    try {
      const imported = await api.importSkill()
      if (mounted.current && imported) setRevision(value => value + 1)
    } catch (reason) { if (mounted.current) setError(errorMessage(reason)) }
    finally { if (mounted.current) setBusy(false) }
  }
  async function toggle(skill: SkillSummary): Promise<void> {
    if (!api?.setSessionSkill || !owner || busy || loading || selection?.sessionId !== owner) return
    const ticket = generation.current
    setBusy(true); setError('')
    try {
      const next = await api.setSessionSkill({ sessionId: owner, skillId: skill.id, enabled: !selection.skillIds.includes(skill.id) })
      if (ticket === generation.current && mounted.current) {
        if (next.sessionId !== owner) throw new Error('会话技能响应不匹配，请重新加载。')
        setSelection(next)
      }
    } catch (reason) { if (ticket === generation.current && mounted.current) setError(errorMessage(reason)) }
    finally { if (mounted.current) setBusy(false) }
  }
  return <section className="settings-section skills-section" aria-labelledby={`${instance}-title`}>
    <header className="settings-head"><div className="settings-head-text"><h1 id={`${instance}-title`}>本地技能</h1>
      <p>导入说明和参考文本，在指定会话中显式启用。启停从下一轮运行生效。</p></div>
      {!sessionOnly && <button type="button" className="settings-button" disabled={busy || !api?.importSkill} onClick={() => void importPackage()}>导入技能目录</button>}
    </header>
    <div className="settings-card">{!sessionOnly && <><label className="skill-session-label" htmlFor={`${instance}-session`}>选择应用技能的会话</label>
      <select id={`${instance}-session`} value={owner} disabled={busy} onChange={event => setSessionId(event.target.value)}>
        <option value="">选择会话</option>
        {sessions.filter(item => !item.archivedAt).map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select></>}
      <p className="settings-fact-help">{owner ? `当前：${activeSession?.title}。未选中的技能正文不会进入模型上下文。` : '先选择会话，再启用需要的技能。'}</p>
      <p className="settings-fact-help">技能仅提供文本资料；不能授予工具、目录或网络权限，也不执行脚本。导入保存受管副本，之后不会读取原目录。</p>
    </div>
    {error && <p role="alert">{error}</p>}
    <div aria-live="polite">{loading && <p>正在加载技能…</p>}</div>
    {skills.map(skill => <article className="settings-card skill-card" key={skill.id}>
      <div className="skill-card-head"><div><h2 className="settings-subtitle">{skill.name}</h2><p>{skill.description}</p>
        <p className="settings-fact-help">{skill.source === 'builtin' ? '内置样例' : '本地导入 · 受管副本'} · 版本 {skill.version} · {skill.fileCount} 个文件 · {skill.totalBytes} 字节</p></div>
        <button type="button" role="switch" aria-label={`在所选会话启用${skill.name}`}
          aria-checked={selection?.sessionId === owner && selection.skillIds.includes(skill.id)}
          disabled={!owner || busy || loading || !selection || !api?.setSessionSkill} className="settings-button" onClick={() => void toggle(skill)}>
          {selection?.sessionId === owner && selection.skillIds.includes(skill.id) ? '已启用' : '未启用'}
        </button></div>
      <p className="skill-hash">SHA-256 {skill.contentHash}</p>
      <button type="button" className="settings-button" disabled={!api?.readSkill} aria-expanded={previewId === skill.id} onClick={() => { setError(''); setPreviewId(previewId === skill.id ? null : skill.id) }}>
        {previewId === skill.id ? '收起内容' : '查看内容'}<span className="sr-only">：{skill.name}</span></button>
      {previewId === skill.id && <div className="skill-preview" aria-label={`${skill.name}的内容`}>
        {previewLoading && <p role="status">正在读取受管内容…</p>}
        {previewError && <div><p role="alert">{previewError}</p><button type="button" className="settings-button"
          disabled={!api?.readSkill || previewLoading} onClick={() => setPreviewRevision(value => value + 1)}>重试读取内容</button></div>}
        {content && <><h3>SKILL.md 正文</h3><pre>{content.body}</pre>
          {content.references.map(ref => <div key={ref.path}><h3>{ref.path}</h3><pre>{ref.content}</pre></div>)}</>}
      </div>}
    </article>)}
    <p className="settings-fact-help">仅接受根目录 SKILL.md 和包内 UTF-8 .md / .txt。元数据限 name、description、version。单文件 24 KiB、单包 64 KiB / 16 文件；每会话最多 4 项、合计 128 KiB。链接、脚本、未知字段、重名包和超限内容会被拒绝。</p>
    <button type="button" className="settings-button" disabled={busy || loading} onClick={() => { setRevision(value => value + 1); setPreviewRevision(value => value + 1) }}>重新加载技能</button>
  </section>
}
