import React, { useMemo, useState } from 'react'
import type { AuditSummary } from '../../../../shared/api'
import type { Issue } from '../../action-state'
import type { Phase } from '../../load-phase'
import { Icon } from '../../components/icons'
import { ErrorNote } from '../../error-note'
import {
  approvalLabel, buildOperationTimeline, compareHistoryTime, historyDate, historyDay, historyState, historyTime,
  matchesHistoryFilter, type HistoryEntry, type HistoryFilter, type HistoryState,
} from './operation-history'
import './operation-history.css'

const FILTERS: { id: HistoryFilter; label: string }[] = [
  { id: 'all', label: '全部' }, { id: 'files', label: '文件' },
  { id: 'approvals', label: '审批' }, { id: 'attention', label: '需关注' },
]
const PAGE_SIZE = 80

function StateLabel({ state }: { state: HistoryState }): React.JSX.Element {
  return <span className={`history-state is-${state.tone}`}><Icon name={state.icon} size={13} />{state.label}</span>
}

function RecordTime({ value, label = '' }: { value: string; label?: string }): React.JSX.Element {
  return <time dateTime={historyDate(value) ? value : undefined} title={`${label}${historyTime(value, true)}`}>{historyDate(value) ? historyTime(value) : '—'}</time>
}

function HistoryRow({ entry }: { entry: HistoryEntry }): React.JSX.Element {
  const notes = [...new Set([
    entry.state.note,
    ...entry.approvals.map(item => historyState(item.status, true).note),
  ].filter((note): note is string => Boolean(note)))]
  return <li className={`history-row is-${entry.state.tone}`} data-history-id={entry.id}>
    <div className="history-time"><RecordTime value={entry.createdAt} /></div>
    <span className="history-node" aria-hidden="true"><Icon name={entry.icon} size={15} /></span>
    <details className="history-record">
      <summary>
        <span className="history-record-heading">
          <span className="history-title">{entry.title}</span>
          <StateLabel state={entry.state} />
          <span className="history-chevron"><Icon name="chevron-right" size={13} /></span>
        </span>
        <span className="history-context">{entry.category}{entry.tool && <><span aria-hidden="true">·</span><code>{entry.tool.name}</code></>}</span>
        {entry.tool && entry.approvals.length > 0 && <span className="history-approvals">
          {entry.approvals.map(approval => <span className={`history-approval is-${historyState(approval.status, true).tone}`} key={approval.id}>
            <Icon name="shield" size={12} />
            <span>{approvalLabel(approval)}</span>
            <span className="history-approval-operation">{approval.operation === 'create' ? '新建文件' : '修改文件'}</span>
            <RecordTime value={approval.createdAt} label="申请时间：" />
          </span>)}
        </span>}
        {!entry.tool && <span className="history-orphan">{approvalLabel(entry.approvals[0])} · 对应工具记录未保留</span>}
        {notes.map(note => <span className="history-caution" key={note}><Icon name="alert" size={12} />{note}</span>)}
      </summary>
      <div className="history-detail">
        {entry.tool && <dl>
          <dt>工具状态</dt><dd>{historyState(entry.tool.status, false, entry.category === '变更申请').label}</dd>
          <dt>开始时间</dt><dd>{historyTime(entry.tool.createdAt, true)}</dd>
          <dt>工具名称</dt><dd><code>{entry.tool.name}</code></dd>
          <dt>工具记录</dt><dd><code>{entry.tool.id}</code></dd>
        </dl>}
        {entry.approvals.map(approval => <div className="history-approval-detail" key={approval.id}>
          <p><Icon name="shield" size={13} />{approval.operation === 'create' ? '新建文件审批' : '修改文件审批'}<StateLabel state={historyState(approval.status, true)} /></p>
          <dl>
            <dt>审批方式</dt><dd>{approval.status === 'pending' ? '等待决定' : approval.decidedBy === 'policy' ? '自动审批' : '人工审批'}</dd>
            <dt>申请时间</dt><dd>{historyTime(approval.createdAt, true)}</dd>
            <dt>审批记录</dt><dd><code>{approval.id}</code></dd>
            {!entry.tool && <><dt>关联工具</dt><dd><code>{approval.toolCallId}</code></dd></>}
          </dl>
        </div>)}
        <p className="history-detail-note">此记录仅保留动作和状态，未保存文件路径、参数及输出内容。</p>
      </div>
    </details>
  </li>
}

export function OperationHistory(props: {
  audit: AuditSummary | undefined
  phase: Phase
  canList: boolean
  error: Issue | null
  syncError: Issue | null
  canRetrySync: boolean
  onRetrySync: () => void
}): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<HistoryFilter>('all')
  const [newest, setNewest] = useState(false)
  const [limit, setLimit] = useState(PAGE_SIZE)
  const entries = useMemo(() => buildOperationTimeline(props.canList ? props.audit : undefined), [props.audit, props.canList])
  const counts = useMemo(() => Object.fromEntries(FILTERS.map(item => [item.id, entries.filter(entry => matchesHistoryFilter(entry, item.id)).length])), [entries])
  const filtered = useMemo(() => entries.filter(entry => matchesHistoryFilter(entry, filter) && entry.searchText.includes(query.trim().toLocaleLowerCase()))
    .sort((a, b) => compareHistoryTime(a, b, newest)), [entries, filter, query, newest])
  const groups = new Map<string, HistoryEntry[]>()
  for (const entry of filtered.slice(0, limit)) {
    const day = historyDay(entry.createdAt)
    const group = groups.get(day) ?? []
    group.push(entry)
    groups.set(day, group)
  }
  const hasFilter = filter !== 'all' || Boolean(query.trim())
  const reset = () => { setQuery(''); setFilter('all'); setLimit(PAGE_SIZE) }
  return <section className="operation-history" aria-label="历史审计摘要">
    <div className="operation-history-toolbar">
      <div className="history-overview">
        <div><span className="history-eyebrow">执行轨迹</span><p>{props.canList ? `${props.audit?.toolCalls.length ?? 0} 次工具调用 · ${props.audit?.approvals.length ?? 0} 次审批` : '操作记录暂不可用'}</p></div>
        {props.phase === 'loading' && entries.length > 0 ? <span className="history-updating" role="status">更新中…</span>
          : <span className="history-timezone"><Icon name="clock" size={12} />本地时间</span>}
      </div>
      {entries.length > 0 && <>
        <div className="history-controls">
          <label className="history-search"><Icon name="search" size={15} />
            <input type="search" aria-label="搜索操作记录" placeholder="搜索动作、状态或记录编号" value={query}
              onChange={event => { setQuery(event.target.value); setLimit(PAGE_SIZE) }} />
          </label>
          <button type="button" className="history-order" aria-label={newest ? '当前最新在前，切换为最早在前' : '当前最早在前，切换为最新在前'}
            onClick={() => { setNewest(value => !value); setLimit(PAGE_SIZE) }}>
            <Icon name={newest ? 'arrow-up' : 'arrow-down'} size={13} />{newest ? '最新在前' : '最早在前'}
          </button>
        </div>
        <div className="history-filters" role="group" aria-label="筛选操作记录">
          {FILTERS.map(item => <button type="button" key={item.id} aria-pressed={filter === item.id}
            className={item.id === 'attention' && counts.attention > 0 ? 'has-attention' : undefined}
            onClick={() => { setFilter(item.id); setLimit(PAGE_SIZE) }}>
            {item.id === 'attention' && <Icon name="alert" size={12} />}{item.label}<span>{counts[item.id]}</span>
          </button>)}
        </div>
      </>}
    </div>
    <div className="history-content">
      {props.syncError && <div className="audit-sync"><ErrorNote issue={props.syncError} />{props.canRetrySync && <button type="button" className="secondary" onClick={props.onRetrySync}>重试同步</button>}</div>}
      {props.error && <ErrorNote issue={props.error} />}
      {!entries.length ? <div className="history-empty" role="status">
        <Icon name={props.phase === 'error' ? 'alert' : 'clock'} size={24} />
        <p>{!props.canList ? '操作记录暂不可用。' : props.phase === 'loading' ? '正在加载操作记录…'
          : props.phase === 'error' ? '操作记录加载失败，请重新打开会话后重试。' : '暂无操作记录。'}</p>
        {props.canList && props.phase !== 'loading' && props.phase !== 'error' && <span>工具调用和审批发生后，会按时间显示在这里。</span>}
      </div> : <>
        {hasFilter && <div className="history-match" role="status"><span>找到 {filtered.length} 条操作</span><button type="button" onClick={reset}>清除筛选</button></div>}
        {!filtered.length && <div className="history-empty" role="status"><Icon name="search" size={24} /><p>没有匹配的操作</p><span>试试其他关键词，或清除筛选。</span></div>}
        {Array.from(groups, ([day, items]) => <section className="history-day" aria-label={day} key={day}>
          <h3><span>{day}</span><span className="history-day-rule" /></h3>
          <ol className="history-timeline">{items.map(entry => <HistoryRow entry={entry} key={entry.id} />)}</ol>
        </section>)}
        {filtered.length > limit && <button type="button" className="history-load-more" onClick={() => setLimit(value => value + PAGE_SIZE)}>显示更多操作 · 还有 {filtered.length - limit} 条</button>}
      </>}
    </div>
  </section>
}
