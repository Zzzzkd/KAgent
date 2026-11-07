import { describe, expect, it } from 'vitest'
import { phaseHint, phaseOf, withPhase, type Phases } from '../../src/renderer/src/load-phase'

const texts = { loading: '正在加载…', empty: '暂无内容', error: '加载失败' }

describe('load phases', () => {
  it('treats an unknown key as loading, never as an empty result', () => {
    expect(phaseOf({}, 'a')).toBe('loading')
    expect(phaseHint(phaseOf({}, 'a'), true, texts)).toBe('正在加载…')
  })
  it('updates immutably without allocating for an unchanged phase', () => {
    const initial: Phases = { a: 'ready' }
    expect(withPhase(initial, 'a', 'ready')).toBe(initial)
    expect(withPhase(initial, 'a', 'error')).toEqual({ a: 'error' })
    expect(withPhase(initial, 'b', 'loading')).toEqual({ a: 'ready', b: 'loading' })
  })
  it('shows the empty hint only when ready and truly empty', () => {
    expect(phaseHint('ready', true, texts)).toBe('暂无内容')
    expect(phaseHint('ready', false, texts)).toBeNull()
  })
  it('surfaces errors instead of silently falling back to the empty state', () => {
    expect(phaseHint('error', false, texts)).toBe('加载失败')
    expect(phaseHint('error', true, texts)).toBe('加载失败')
  })
})
