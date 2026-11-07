import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ExecutionResultList, updateExecutionResults, type ExecutionResults } from '../../src/renderer/src/execution-result'

describe('execution results UI', () => {
  it('retains escaped recovery instructions after cancellation', () => {
    let state: ExecutionResults = {};
    state = updateExecutionResults(state, { type: 'approval_result', sessionId: 'a', proposal: { id: '1', status: 'failed', relativePath: 'file.txt', recoveryPath: 'C:/<private>/original.json' } });
    state = updateExecutionResults(state, { type: 'task_result', sessionId: 'a', status: 'cancelled' });
    const html = renderToStaticMarkup(<ExecutionResultList items={state.a} />);
    expect(html).toContain('原件恢复副本');
    expect(html).toContain('&lt;private&gt;');
    expect(html).not.toContain('<private>');
  })
  it('keeps rejection and conflict visible even after model text and task completion', () => {
    let state: ExecutionResults = {}
    state = updateExecutionResults(state, { type: 'approval_result', sessionId: 'a', proposal: { id: '1', relativePath: 'x.txt', status: 'rejected' } })
    state = updateExecutionResults(state, { type: 'approval_result', sessionId: 'a', proposal: { id: '2', relativePath: 'y.txt', status: 'conflict' } })
    state = updateExecutionResults(state, { type: 'text', sessionId: 'a', text: '全部完成' })
    state = updateExecutionResults(state, { type: 'task_result', sessionId: 'a', status: 'completed' })
    const html = renderToStaticMarkup(<ExecutionResultList items={state.a} />)
    expect(html).toContain('已拒绝，未修改文件')
    expect(html).toContain('发生冲突，未应用')
    expect(html).toContain('不证明用户目标已完成')
    expect(html).not.toContain('全部完成')
  })
  it('maps outcomes to distinct tones instead of a shared success stripe', () => {
    let state: ExecutionResults = {}
    for (const [id, status] of [['1', 'rejected'], ['2', 'conflict'], ['3', 'failed'], ['4', 'approved']]) {
      state = updateExecutionResults(state, { type: 'approval_result', sessionId: 'a', proposal: { id, status, relativePath: id } })
    }
    state = updateExecutionResults(state, { type: 'task_result', sessionId: 'a', status: 'completed' })
    const html = renderToStaticMarkup(<ExecutionResultList items={state.a} />)
    expect(html).toContain('tone-neutral')
    expect(html).toContain('tone-failure')
    expect(html).toContain('tone-success')
    // A completed run is reported neutrally, never as proof of success.
    expect(html).not.toContain('tone-success">任务运行结束')
    expect(html).not.toContain('activity-failed')
  })
  it('preserves real write outcomes through cancellation and warns about partial writes', () => {
    let state: ExecutionResults = {}
    for (const [id, status] of [['1', 'approved'], ['2', 'failed'], ['3', 'cancelled']]) {
      state = updateExecutionResults(state, { type: 'approval_result', sessionId: 'a', proposal: { id, status, relativePath: id } })
    }
    state = updateExecutionResults(state, { type: 'task_result', sessionId: 'a', status: 'cancelled' })
    const html = renderToStaticMarkup(<ExecutionResultList items={state.a} />)
    expect(html).toContain('已批准并应用')
    expect(html).toContain('可能已部分写入')
    expect(html).toContain('是否有写入请检查实际文件')
    expect(html).toContain('取消前的操作可能已生效')
  })
  it('isolates sessions, treats unknown states conservatively and escapes paths', () => {
    let state: ExecutionResults = {}
    state = updateExecutionResults(state, { type: 'approval_result', sessionId: 'a', proposal: { id: '1', status: 'surprise', relativePath: '<script>' } })
    state = updateExecutionResults(state, { type: 'approval_result', sessionId: 'a', proposal: { id: '2', status: 'approved', relativePath: 'a\u202eb' } })
    expect(renderToStaticMarkup(<ExecutionResultList items={state.a} />)).toContain('a\\u202eb')
    expect(renderToStaticMarkup(<ExecutionResultList items={state.a} />)).toContain('<bdi dir="auto">')
    expect(renderToStaticMarkup(<ExecutionResultList items={state.a} />)).not.toContain('\u202e')
    state = updateExecutionResults(state, { type: 'task_result', sessionId: 'b', status: 'failed' })
    expect(renderToStaticMarkup(<ExecutionResultList items={state.a} />)).toContain('&lt;script&gt;')
    expect(renderToStaticMarkup(<ExecutionResultList items={state.a} />)).toContain('结果未知')
    expect(renderToStaticMarkup(<ExecutionResultList items={state.b} />)).toContain('任务运行失败')
    expect(updateExecutionResults(state, { type: 'approval_result', sessionId: 'a', proposal: {} })).toBe(state)
  })
})
