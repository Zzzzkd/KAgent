/**
 * Scroll-following state machine (P0-3). Kept as pure transitions so the
 * "stick to bottom unless the user scrolled up" contract can be unit tested.
 * Layout reads/writes live in main.tsx and are coalesced into one rAF frame.
 */
export interface FollowState { following: boolean; hasNew: boolean }

/** A few pixels of slack keeps fractional zoom/scaling from cancelling follow. */
export const BOTTOM_THRESHOLD = 48

export function isAtBottom(scrollTop: number, scrollHeight: number, clientHeight: number, threshold = BOTTOM_THRESHOLD): boolean {
  return scrollHeight - scrollTop - clientHeight <= threshold
}

/** A user scroll back to the bottom resumes following and clears the badge. */
export function scrollObserved(state: FollowState, atBottom: boolean): FollowState {
  if (atBottom) return { following: true, hasNew: false }
  if (!state.following && !state.hasNew) return state
  return { following: false, hasNew: false }
}

/** New content only raises a badge while the user is reading older output. */
export function contentArrived(state: FollowState): FollowState {
  if (state.following || state.hasNew) return state
  return { following: false, hasNew: true }
}

export function jumpToLatest(): FollowState {
  return { following: true, hasNew: false }
}
