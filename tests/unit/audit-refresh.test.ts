import { describe, expect, it } from 'vitest'
import { createMessageLoader } from '../../src/renderer/src/message-loader'
import { createAuditSyncController, handleAuditInvalidation, takeAuditInvalidations } from '../../src/renderer/src/audit-refresh'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

describe('audit refresh notifications', () => {
  it('reloads the notified session independently of request identity and ignores old snapshots', async () => {
    const initial = deferred<string>(); const refreshed = deferred<string>(); const other = deferred<string>()
    const loads: string[] = []; const applied: string[] = []; const pending: Promise<void>[] = []
    const loader = createMessageLoader((id) => { loads.push(id); return id === 'b' ? other.promise : loads.filter(x => x === 'a').length === 1 ? initial.promise : refreshed.promise }, (id, value) => applied.push(`${id}:${value}`), () => {})
    const first = loader.load('a')
    expect(handleAuditInvalidation({ type: 'audit_invalidated', sessionId: 'a' }, (id) => { pending.push(loader.load(id)) })).toBe(true)
    expect(handleAuditInvalidation({ type: 'audit_invalidated', sessionId: 'b' }, (id) => { pending.push(loader.load(id)) })).toBe(true)
    refreshed.resolve('settled'); other.resolve('other'); await Promise.all(pending)
    initial.resolve('stale'); await first
    expect(applied).toEqual(['a:settled', 'b:other'])
    expect(loads).toEqual(['a', 'a', 'b'])
  })
  it('handles a live event racing a duplicated handshake and discards stale reads', async () => {
    const handshake = deferred<{ sessionIds: string[]; all: boolean }>(); const eventRead = deferred<string>(); const handshakeRead = deferred<string>()
    const reads = [eventRead, handshakeRead]; const applied: string[] = []; const pending: Promise<void>[] = []
    const loader = createMessageLoader(() => reads.shift()!.promise, (_id, value) => applied.push(value), () => {})
    const load = (id: string) => { pending.push(loader.load(id)) }
    const handshakeTask = takeAuditInvalidations(() => handshake.promise, async () => [], load)
    handleAuditInvalidation({ type: 'audit_invalidated', sessionId: 'a' }, load)
    handshake.resolve({ sessionIds: ['a', 'a'], all: false }); await handshakeTask
    expect(pending).toHaveLength(2)
    handshakeRead.resolve('current'); await pending[1]
    eventRead.resolve('older'); await pending[0]
    expect(applied).toEqual(['current'])
  })
  it('refreshes all sessions on an overflow snapshot, deduplicating IDs', async () => {
    const loads: string[] = []
    await takeAuditInvalidations(async () => ({ sessionIds: ['a'], all: true }), async () => [{ id: 'a' }, { id: 'b' }], (id) => loads.push(id))
    expect(loads).toEqual(['a', 'b'])
  })
  it('ignores rejected or resolved snapshots after cleanup', async () => {
    const first = deferred<{ sessionIds: string[]; all: boolean }>(); const second = deferred<{ sessionIds: string[]; all: boolean }>()
    const queue = [first, second]; const errors: unknown[] = []; const loads: string[] = []
    const controller = createAuditSyncController(() => queue.shift()!.promise, async () => [], id => loads.push(id), error => errors.push(error), () => {})
    const staleReject = controller.sync(); controller.cancel(); first.reject(new Error('stale')); await staleReject
    const staleSuccess = controller.sync(); controller.cancel(); second.resolve({ sessionIds: ['a'], all: false }); await staleSuccess
    expect(errors).toEqual([]); expect(loads).toEqual([])
  })
  it('reports all-session lookup failures and retries safely without stale results', async () => {
    const oldList = deferred<{ id: string }[]>(); const newList = deferred<{ id: string }[]>()
    const lists = [oldList, newList]; const errors: unknown[] = []; const loads: string[] = []
    const controller = createAuditSyncController(async () => ({ sessionIds: ['a'], all: true }), () => lists.shift()!.promise, id => loads.push(id), error => errors.push(error), () => {})
    const old = controller.sync(); await Promise.resolve()
    const current = controller.sync(); await Promise.resolve()
    oldList.reject(new Error('stale')); newList.reject(new Error('current')); await Promise.all([old, current])
    expect(errors).toHaveLength(1); expect(loads).toEqual([])
    const retry = createAuditSyncController(async () => ({ sessionIds: ['a'], all: true }), async () => [{ id: 'a' }, { id: 'b' }], id => loads.push(id), error => errors.push(error), () => {})
    await retry.sync()
    expect(loads).toEqual(['a', 'b'])
  })
  it('ignores malformed invalidations and does not consume unrelated events', () => {
    const loads: string[] = []
    expect(handleAuditInvalidation({ type: 'audit_invalidated' }, (id) => loads.push(id))).toBe(true)
    expect(handleAuditInvalidation({ type: 'task_result', sessionId: 'a' }, (id) => loads.push(id))).toBe(false)
    expect(loads).toEqual([])
  })
})
