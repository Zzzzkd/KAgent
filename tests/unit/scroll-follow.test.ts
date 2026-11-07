import { describe, expect, it } from 'vitest'
import { BOTTOM_THRESHOLD, contentArrived, isAtBottom, jumpToLatest, scrollObserved, type FollowState } from '../../src/renderer/src/scroll-follow'

describe('scroll following', () => {
  it('detects the bottom with a small slack and never above it', () => {
    expect(isAtBottom(100, 200, 100)).toBe(true)
    expect(isAtBottom(100 - BOTTOM_THRESHOLD, 200, 100)).toBe(true)
    expect(isAtBottom(100 - BOTTOM_THRESHOLD - 1, 200, 100)).toBe(false)
  })
  it('stops following when the user scrolls up', () => {
    const next = scrollObserved({ following: true, hasNew: false }, false)
    expect(next).toEqual({ following: false, hasNew: false })
  })
  it('resumes following and clears the badge when scrolled back down', () => {
    expect(scrollObserved({ following: false, hasNew: true }, true)).toEqual({ following: true, hasNew: false })
  })
  it('raises the new-content badge only while detached', () => {
    const detached: FollowState = { following: false, hasNew: false }
    expect(contentArrived({ following: true, hasNew: false })).toEqual({ following: true, hasNew: false })
    expect(contentArrived(detached)).toEqual({ following: false, hasNew: true })
    expect(contentArrived(contentArrived(detached))).toEqual({ following: false, hasNew: true })
  })
  it('jumpToLatest resets both flags', () => {
    expect(jumpToLatest()).toEqual({ following: true, hasNew: false })
  })
})
