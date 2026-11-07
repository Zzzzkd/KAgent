import { describe, expect, it } from 'vitest'
import { approvalTone, auditTone, taskTone, toneClass, toolTone } from '../../src/renderer/src/status-tone'

describe('status tone mapping', () => {
  it('never paints a failure, cancellation or unknown result as success', () => {
    for (const status of ['failed', 'conflict', 'cancelled', 'unknown', 'surprise']) {
      expect(auditTone(status)).not.toBe('success')
    }
    expect(auditTone('approved')).toBe('success')
    expect(auditTone('failed')).toBe('failure')
    expect(auditTone('unknown')).toBe('unknown')
  })
  it('treats a deliberate rejection as a neutral outcome', () => {
    expect(approvalTone('rejected')).toBe('neutral')
    expect(approvalTone('approved')).toBe('success')
    expect(approvalTone('conflict')).toBe('failure')
  })
  it('does not claim success for a completed task', () => {
    expect(taskTone('completed')).toBe('neutral')
    expect(taskTone('failed')).toBe('failure')
    expect(taskTone('cancelled')).toBe('neutral')
    expect(taskTone('')).toBe('unknown')
  })
  it('separates tool success, failure, omission and pending states', () => {
    expect(toolTone('completed')).toBe('success')
    expect(toolTone('failed')).toBe('failure')
    expect(toolTone('completed_output_omitted')).toBe('neutral')
    expect(toolTone('running')).toBe('pending')
    expect(toolTone('unknown')).toBe('unknown')
  })
  it('renders a single stable class name', () => {
    expect(toneClass('failure')).toBe('tone-failure')
    expect(toneClass('neutral')).toBe('tone-neutral')
  })
})
