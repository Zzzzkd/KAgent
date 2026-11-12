import type { AuditApproval, AuditSummary, AuditToolCall } from '../../../../shared/api'
import type { IconName } from '../../components/icons'

export type HistoryFilter = 'all' | 'files' | 'approvals' | 'attention'
type HistoryTone = 'neutral' | 'success' | 'pending' | 'warning' | 'failure'
export interface HistoryState { label: string; tone: HistoryTone; icon: IconName; note?: string }
export interface HistoryEntry {
  id: string
  createdAt: string
  title: string
  category: string
  icon: IconName
  fileOperation: boolean
  tool?: AuditToolCall
  approvals: AuditApproval[]
  state: HistoryState
  needsAttention: boolean
  searchText: string
}

const TOOLS: Record<string, { title: string; category: string; icon: IconName; fileOperation: boolean }> = {
  list_files: { title: '浏览文件目录', category: '读取', icon: 'folder', fileOperation: true },
  read_file: { title: '读取文件', category: '读取', icon: 'file', fileOperation: true },
  search_files: { title: '搜索文件', category: '搜索', icon: 'search', fileOperation: true },
  propose_file_change: { title: '提交文件变更', category: '变更申请', icon: 'edit', fileOperation: true },
  propose_file_patch: { title: '提交文件补丁', category: '变更申请', icon: 'edit', fileOperation: true },
  run_verification: { title: '运行项目验证', category: '验证', icon: 'terminal', fileOperation: false },
}

export function historyState(status: string, approval = false, proposal = false): HistoryState {
  switch (status) {
    case 'succeeded': return { label: proposal ? '已处理' : '已完成', tone: 'success', icon: 'check' }
    case 'approved': return { label: '已批准', tone: 'success', icon: 'check' }
    case 'started': return { label: '进行中', tone: 'pending', icon: 'clock' }
    case 'pending': return { label: '待审批', tone: 'pending', icon: 'clock' }
    case 'rejected': return { label: '已拒绝', tone: 'neutral', icon: 'x' }
    case 'cancelled': return { label: '已取消', tone: 'neutral', icon: 'stop',
      ...(approval ? { note: '请检查实际文件及其他审批结果。' } : {}) }
    case 'conflict': return { label: '存在冲突', tone: 'failure', icon: 'alert', note: '文件状态发生变化，请检查实际文件。' }
    case 'failed': return { label: '失败', tone: 'failure', icon: 'alert',
      ...(approval ? { note: '可能已部分写入，请检查实际文件。' } : {}) }
    default: return { label: '结果不明', tone: 'warning', icon: 'alert', note: '上次中断，结果不明，请检查文件。' }
  }
}

export function approvalLabel(item: AuditApproval): string {
  if (item.status === 'pending') return '等待审批'
  const actor = item.decidedBy === 'policy' ? '自动' : '人工'
  if (item.status === 'approved') return `${actor}批准`
  if (item.status === 'rejected') return `${actor}拒绝`
  return `${actor}审批 · ${historyState(item.status, true).label}`
}

export function historyDate(value: string): Date | null {
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date : null
}

// Keep missing/corrupt timestamps visible, after dated facts in either direction.
export function compareHistoryTime(a: { createdAt: string }, b: { createdAt: string }, newest = false): number {
  const left = historyDate(a.createdAt)?.getTime()
  const right = historyDate(b.createdAt)?.getTime()
  if (left === undefined) return right === undefined ? 0 : 1
  if (right === undefined) return -1
  return (left - right) * (newest ? -1 : 1)
}

export function historyDay(value: string): string {
  const date = historyDate(value)
  return date ? `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日` : '时间未记录'
}

export function historyTime(value: string, full = false): string {
  const date = historyDate(value)
  if (!date) return '时间未记录'
  return full
    ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'long', hourCycle: 'h23' }).format(date)
    : new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(date)
}

export function buildOperationTimeline(audit: AuditSummary | undefined): HistoryEntry[] {
  if (!audit) return []
  const byTool = new Map<string, AuditApproval[]>()
  // Scope the join by session as well as ID, so an unrelated approval can never attach.
  const keyOf = (sessionId: string, id: string) => JSON.stringify([sessionId, id])
  const tools = new Set(audit.toolCalls.map(tool => keyOf(tool.sessionId, tool.id)))
  const orphans: AuditApproval[] = []
  for (const approval of audit.approvals) {
    const key = keyOf(approval.sessionId, approval.toolCallId)
    if (!tools.has(key)) { orphans.push(approval); continue }
    const group = byTool.get(key) ?? []
    group.push(approval)
    byTool.set(key, group)
  }
  function entry(tool: AuditToolCall | undefined, approvals: AuditApproval[]): HistoryEntry {
    approvals.sort(compareHistoryTime)
    const first = tool ?? approvals[0]
    const descriptor = tool ? (Object.hasOwn(TOOLS, tool.name) ? TOOLS[tool.name] : { title: tool.name, category: '工具调用', icon: 'cube' as const, fileOperation: false })
      : { title: approvals[0].operation === 'create' ? '审批新建文件' : '审批修改文件', category: '审批', icon: 'shield' as const, fileOperation: true }
    const proposal = tool?.name === 'propose_file_change' || tool?.name === 'propose_file_patch'
    const states = [...(tool ? [historyState(tool.status, false, proposal)] : []), ...approvals.map(item => historyState(item.status, true))]
    // A successful tool response doesn't imply that its proposal was approved or written.
    const priority: Record<HistoryTone, number> = { failure: 5, warning: 4, pending: 3, neutral: 2, success: 1 }
    const state = states.reduce((chosen, current) => priority[current.tone] > priority[chosen.tone] ? current : chosen)
    const needsAttention = states.some(item => ['failure', 'warning', 'pending'].includes(item.tone) || Boolean(item.note))
    return {
      id: `${tool ? 'tool' : 'approval'}-${first.id}`, createdAt: first.createdAt, ...descriptor,
      tool, approvals, state, needsAttention,
      searchText: [descriptor.title, descriptor.category, tool?.name, tool?.id, tool?.status, first.createdAt,
        historyDay(first.createdAt), historyTime(first.createdAt), ...states.flatMap(item => [item.label, item.note]),
        ...approvals.flatMap(item => [item.id, item.toolCallId, item.status, approvalLabel(item), item.operation === 'create' ? '新建文件' : '修改文件'])]
        .filter(Boolean).join(' ').toLocaleLowerCase(),
    }
  }
  return [
    ...audit.toolCalls.map(tool => entry(tool, byTool.get(keyOf(tool.sessionId, tool.id)) ?? [])),
    ...orphans.map(approval => entry(undefined, [approval])),
  ].sort(compareHistoryTime)
}

export function matchesHistoryFilter(entry: HistoryEntry, filter: HistoryFilter): boolean {
  if (filter === 'files') return entry.fileOperation
  if (filter === 'approvals') return entry.approvals.length > 0
  if (filter === 'attention') return entry.needsAttention
  return true
}
