/**
 * Loading / ready / error phases (P0-7). An empty array is not the same thing
 * as "not loaded yet"; rendering "nothing here" during the first request hides
 * real failures behind a misleading empty state.
 */
export type Phase = 'loading' | 'ready' | 'error'
export type Phases = Record<string, Phase>

export function phaseOf(phases: Phases, key: string): Phase {
  return phases[key] ?? 'loading'
}

export function withPhase(phases: Phases, key: string, phase: Phase): Phases {
  return phases[key] === phase ? phases : { ...phases, [key]: phase }
}

export interface PhaseTexts { loading: string; empty: string; error: string }

/** Returns the hint to show, or null when real content should be rendered. */
export function phaseHint(phase: Phase, isEmpty: boolean, texts: PhaseTexts): string | null {
  if (phase === 'loading') return texts.loading
  if (phase === 'error') return texts.error
  return isEmpty ? texts.empty : null
}
