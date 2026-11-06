import type { AppEvent } from '../../shared/api'

// Audit invalidations come from the host, not from an active request.
export function handleAuditInvalidation(event: AppEvent, load: (id: string) => void): boolean {
  if (event.type !== 'audit_invalidated') return false
  if (typeof event.sessionId === 'string' && event.sessionId) load(event.sessionId)
  return true
}

// Handle repeated snapshots idempotently using the shared generation loader.
export async function takeAuditInvalidations(take: () => Promise<{ sessionIds: string[]; all: boolean }>, listSessions: () => Promise<{ id: string }[]>, load: (id: string) => void, isActive: () => boolean = () => true): Promise<void> {
  const snapshot = await take()
  if (!isActive()) return
  const ids = snapshot.all ? [...snapshot.sessionIds, ...(await listSessions()).map((session) => session.id)] : snapshot.sessionIds
  if (!isActive()) return
  for (const id of new Set(ids)) if (isActive() && typeof id === 'string' && id) load(id)
}

export function createAuditSyncController(
  take: () => Promise<{ sessionIds: string[]; all: boolean }>, list: () => Promise<{ id: string }[]>,
  load: (id: string) => void, report: (error: unknown) => void, clear: () => void
): { sync: () => Promise<void>; cancel: () => void } {
  let generation = 0
  return {
    cancel: () => { generation++ },
    sync: async () => {
      const current = ++generation
      clear()
      try { await takeAuditInvalidations(take, list, load, () => generation === current) }
      catch (error) { if (generation === current) report(error) }
    }
  }
}
