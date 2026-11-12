import type { ChangeLineStats, SessionChangeSummary } from '../../../../shared/api'

export type ChangeScope = 'turn' | 'session'
export interface ChangedFile {
  path: string
  resourceLabel?: string
  changeId: string
  operation: 'create' | 'modify'
  reverted: boolean
  stats: ChangeLineStats | null
}

/** A file appears once. Statistics come from the backend's verified net diff,
 * never from adding together successive edits of the same file. */
export function summarizeChanges(changes: SessionChangeSummary[], scope: ChangeScope): {
  files: ChangedFile[]
  activeCount: number
  revertedCount: number
  stats: ChangeLineStats | null
} {
  const groups = new Map<string, SessionChangeSummary[]>()
  for (const change of changes) {
    if (change.status !== 'applied') continue
    const key = change.targetState === 'resolved' && change.targetId ? change.targetId : `legacy:${change.changeId}`
    const group = groups.get(key) ?? []
    group.push(change)
    groups.set(key, group)
  }
  const field = scope === 'turn' ? 'runFileStats' : 'sessionFileStats'
  const files = Array.from(groups.values(), (group): ChangedFile => {
    const ordered = [...group].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    const active = ordered.filter(change => !change.revertedAt)
    const representative = [...active].reverse().find(change => change[field] !== undefined)
    const latest = representative ?? active.at(-1) ?? ordered.at(-1)!
    return { path: latest.displayTarget ?? latest.relativePath, changeId: latest.changeId,
      ...(latest.resourceKind === 'directory' ? { resourceLabel: latest.resourceLabel ?? '额外目录' } : {}),
      operation: (active.length ? active : ordered).some(change => change.operation === 'create') ? 'create' : 'modify',
      reverted: active.length === 0, stats: representative?.[field] ?? null }
  })
  const active = files.filter(file => !file.reverted)
  const stats = active.length > 0 && active.every(file => file.stats !== null)
    ? active.reduce((sum, file) => ({ added: sum.added + file.stats!.added, removed: sum.removed + file.stats!.removed }), { added: 0, removed: 0 })
    : null
  return { files, activeCount: active.length, revertedCount: files.length - active.length, stats }
}
