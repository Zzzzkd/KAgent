import { describe, expect, it } from 'vitest'
import { createMessageLoader } from '../../src/renderer/src/message-loader'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

describe('message snapshot loading', () => {
  it('forgets deleted sessions without letting an old read replace a subsequent load', async () => {
    const old = deferred<string>(); const fresh = deferred<string>(); const applied: string[] = [];
    const queue = [old, fresh];
    const loader = createMessageLoader(() => queue.shift()!.promise, (_id, value) => applied.push(value), () => {});
    const first = loader.load('deleted');
    loader.forget('deleted');
    const second = loader.load('deleted');
    old.resolve('stale'); await first;
    expect(applied).toEqual([]);
    fresh.resolve('new'); await second;
    expect(applied).toEqual(['new']);
  })
  it('does not let completion A overwrite B after both have ended', async () => {
    const a = deferred<string[]>(); const b = deferred<string[]>()
    const queue = [a, b]; const applied: string[][] = []
    const loader = createMessageLoader(() => queue.shift()!.promise, (_id, messages) => applied.push(messages), () => {})
    const first = loader.load('session')
    loader.invalidate('session') // B starts
    const second = loader.load('session') // B ends
    b.resolve(['B']); await second
    a.resolve(['A']); await first
    expect(applied).toEqual([['B']])
  })
  it('invalidates an initial read when a task starts and ignores its stale rejection', async () => {
    const initial = deferred<string[]>(); const applied: string[][] = []; const errors: unknown[] = []
    const loader = createMessageLoader(() => initial.promise, (_id, messages) => applied.push(messages), (e) => errors.push(e))
    const pending = loader.load('session')
    loader.invalidate('session')
    initial.reject(new Error('old failure')); await pending
    expect(applied).toEqual([]); expect(errors).toEqual([])
  })
  it('isolates sessions and reports only current errors', async () => {
    const a = deferred<string>(); const b = deferred<string>(); const errors: unknown[] = []; const applied: string[] = []
    const loader = createMessageLoader((id) => id === 'a' ? a.promise : b.promise, (id, text) => applied.push(`${id}:${text}`), (error) => errors.push(error))
    const first = loader.load('a'); const second = loader.load('b')
    loader.invalidate('a')
    b.resolve('fresh'); a.resolve('old'); await Promise.all([first, second])
    expect(applied).toEqual(['b:fresh']); expect(errors).toEqual([])
  })
})
