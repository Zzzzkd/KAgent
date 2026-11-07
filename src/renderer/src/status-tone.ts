/**
 * One status -> tone mapping shared by audit rows, tool activity and execution
 * results (P0-5). The neutral default is deliberate: an unknown outcome must
 * never inherit the green "success" stripe.
 */
export type Tone = 'success' | 'failure' | 'warning' | 'pending' | 'neutral' | 'unknown'

export function toneClass(tone: Tone): string {
  return `tone-${tone}`
}

const SUCCESS = new Set(['approved', 'succeeded', 'completed', 'success'])
const FAILURE = new Set(['failed', 'conflict', 'error'])
const NEUTRAL_USER = new Set(['rejected', 'cancelled'])
const PENDING = new Set(['pending', 'applying', 'running', 'awaiting_approval', 'in_progress'])

export function auditTone(status: string): Tone {
  if (SUCCESS.has(status)) return 'success'
  if (FAILURE.has(status)) return 'failure'
  if (NEUTRAL_USER.has(status)) return 'neutral'
  if (PENDING.has(status)) return 'pending'
  return 'unknown'
}

export function toolTone(status: string): Tone {
  if (status === 'completed') return 'success'
  if (status === 'failed') return 'failure'
  if (status === 'completed_output_omitted') return 'neutral'
  if (PENDING.has(status)) return 'pending'
  return 'unknown'
}

export function approvalTone(status: string): Tone {
  if (status === 'approved') return 'success'
  if (status === 'failed' || status === 'conflict') return 'failure'
  // A deliberate "no" is a normal outcome, not an incident.
  if (NEUTRAL_USER.has(status)) return 'neutral'
  if (PENDING.has(status)) return 'pending'
  return 'unknown'
}

/** A completed run is not proof that the user's goal was achieved. */
export function taskTone(status: string): Tone {
  if (status === 'completed' || status === 'cancelled') return 'neutral'
  if (status === 'failed') return 'failure'
  return 'unknown'
}
