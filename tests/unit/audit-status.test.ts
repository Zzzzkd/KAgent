import { describe, expect, it } from 'vitest'
import { auditStatus } from '../../src/renderer/src/audit-status'

describe('audit status display', () => {
  it('shows unknown outcomes for both tools and approvals without claiming a write did not occur', () => {
    expect(auditStatus('unknown')).toBe('上次中断，结果不明，请检查文件')
    expect(auditStatus('unknown', true)).toBe('上次中断，结果不明，请检查文件')
    expect(auditStatus('failed', true)).toContain('可能已部分写入')
    expect(auditStatus('cancelled', true)).toContain('请检查实际文件')
    expect(auditStatus('succeeded')).toBe('succeeded')
  })
})
