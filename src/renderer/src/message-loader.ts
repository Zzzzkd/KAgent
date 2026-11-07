// Per-session generations invalidate stale snapshots when a task starts or a
// newer read begins, including initial reads and reads that resolve out of order.
export function createMessageLoader<T>(
  read: (sessionId: string) => Promise<T>,
  apply: (sessionId: string, value: T) => void,
  report: (error: unknown, sessionId: string) => void
): { load: (sessionId: string) => Promise<void>; invalidate: (sessionId: string) => void; forget: (sessionId: string) => void } {
  const generations = new Map<string, symbol>()
  const invalidate = (sessionId: string): void => { generations.set(sessionId, Symbol()) }
  const forget = (sessionId: string): void => { generations.delete(sessionId) }
  const load = async (sessionId: string): Promise<void> => {
    invalidate(sessionId)
    const generation = generations.get(sessionId)
    try {
      const value = await read(sessionId)
      if (generations.get(sessionId) === generation) apply(sessionId, value)
    } catch (error) {
      if (generations.get(sessionId) === generation) report(error, sessionId)
    }
  }
  return { load, invalidate, forget }
}
