// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppEvent, KAgentApi, ModelConfig, Session } from '../../src/shared/api'
import type { FileOutputActionInput, FileOutputView } from '../../src/shared/file-output'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const mounted: Root[] = []
afterEach(async () => {
  for (const root of mounted.splice(0)) await act(async () => root.unmount())
  document.body.replaceChildren()
  delete (window as { kagent?: unknown }).kagent
  vi.resetModules()
})
const session = (id: string, mode: Session['approvalMode'] = 'ask'): Session => ({ id, title: `任务 ${id}`, workspace: '',
  mode: 'chat', createdAt: '2026-11-11T00:00:00Z', updatedAt: '2026-11-11T00:00:00Z', approvalMode: mode })
const config: ModelConfig = { profiles: [{ id: 'profile', name: 'Test', baseURL: 'https://example.test', model: 'test',
  hasApiKey: true, keyStatus: 'available' }], defaultProfileId: 'profile', storageMode: 'memory-only', configStatus: 'valid' }
const output = (overrides: Partial<FileOutputView> = {}): FileOutputView => ({ pendingOutputId: 'out-1', outputRecordId: 'out-1',
  sessionId: 's1', runId: 'r1', version: 'a'.repeat(64), state: 'awaiting_location', basename: 'report.txt',
  description: '报告', content: 'new report\n', canRestore: false, ...overrides })
async function settle(): Promise<void> {
  await act(async () => { for (let index = 0; index < 3; index += 1) await Promise.resolve() })
}
async function mountApp(overrides: Partial<KAgentApi> = {}) {
  let emit: (event: AppEvent) => void = () => {}
  const api = {
    listSessions: vi.fn(async () => [session('s1'), session('s2')]),
    createSession: vi.fn(async () => session('s3')),
    listMessages: vi.fn(async () => []), listAudit: vi.fn(async () => ({ toolCalls: [], approvals: [] })),
    listRunHistory: vi.fn(async () => []), listModels: vi.fn(async () => config),
    sendMessage: vi.fn(async () => {}), stopTask: vi.fn(async () => {}),
    listProjects: vi.fn(async () => []), listSessionChanges: vi.fn(async () => []),
    getRecoverySummary: vi.fn(async () => ({ runs: [] })),
    takeAuditInvalidations: vi.fn(async () => ({ sessionIds: [], all: false })),
    listFileOutputs: vi.fn(async () => []), actFileOutput: vi.fn(async () => output()),
    revealFileOutput: vi.fn(async () => {}), requestOutputRestore: vi.fn(async () => output()),
    onEvent: vi.fn((callback: (event: AppEvent) => void) => { emit = callback; return () => {} }),
    ...overrides,
  } as unknown as KAgentApi
  ;(window as { kagent?: unknown }).kagent = api
  const { App } = await import('../../src/renderer/src/main')
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  mounted.push(root)
  act(() => root.render(<App />))
  await settle()
  return { host, emit, api: api as unknown as Record<string, ReturnType<typeof vi.fn>> }
}
function button(host: HTMLElement, text: string): HTMLButtonElement {
  const found = [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === text)
  if (!found) throw new Error(`Missing button: ${text}`)
  return found
}
async function startTask(host: HTMLElement, api: Record<string, ReturnType<typeof vi.fn>>): Promise<string> {
  const textarea = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息内容"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '生成报告')
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await act(async () => { host.querySelector('form.composer')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })) })
  return api.sendMessage.mock.calls[0][0].requestId
}
function fileEvent(view: FileOutputView, requestId?: string): AppEvent {
  return { type: 'file_output', sessionId: view.sessionId, ...(requestId ? { requestId } : {}), output: view } as AppEvent
}

describe('file output bridge and session routing', () => {
  it('prepares a desktop destination and waits for explicit final confirmation before saving', async () => {
    const initial = output()
    const prepared = output({ state: 'awaiting_approval', version: 'b'.repeat(64), displayTarget: 'C:/Desktop/report.txt', operation: 'create', before: null })
    const applied = output({ ...prepared, state: 'applied', content: null })
    const actFileOutput = vi.fn(async (input: FileOutputActionInput) => input.action === 'desktop' ? prepared : applied)
    const listFileOutputs = vi.fn().mockResolvedValueOnce([initial]).mockResolvedValue([applied])
    const { host } = await mountApp({ listFileOutputs, actFileOutput })
    expect(host.querySelector('.output-receipt')).toBeNull()
    await act(async () => button(host, '保存到桌面').click())
    expect(actFileOutput).toHaveBeenCalledOnce()
    expect(host.querySelector('.output-save-card')?.textContent).toContain('确认保存文件')
    expect(host.querySelector('.output-receipt')).toBeNull()
    await act(async () => button(host, '确认保存').click())
    expect(actFileOutput).toHaveBeenNthCalledWith(2, { sessionId: 's1', pendingOutputId: 'out-1', version: 'b'.repeat(64), action: 'approve' })
    expect(host.querySelector('.output-save-card')).toBeNull()
    expect(host.querySelector('.output-receipt')?.textContent).toContain('已保存')
  })

  it.each(['ask', 'smart', 'full'] as const)('requires the final save confirmation in %s mode', async mode => {
    const initial = output({ state: 'awaiting_approval', operation: 'create' })
    const actFileOutput = vi.fn(async () => ({ ...initial, state: 'applied' as const }))
    const { host } = await mountApp({ listSessions: vi.fn(async () => [{ ...session('s1', mode), workspace: 'D:/workspace', mode: 'workspace' as const }]),
      listFileOutputs: vi.fn(async () => [initial]), actFileOutput })
    expect(button(host, '确认保存').disabled).toBe(false)
    expect(actFileOutput).not.toHaveBeenCalled()
    await act(async () => button(host, '确认保存').click())
    expect(actFileOutput).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'approve' }))
  })

  it('ignores stale run outputs and routes user restore events only to their owning session', async () => {
    const { host, emit, api } = await mountApp()
    const requestId = await startTask(host, api)
    await act(async () => emit(fileEvent(output({ basename: 'stale.txt' }), 'older-request')))
    expect(host.querySelector('.output-save-card')).toBeNull()
    await act(async () => emit(fileEvent(output({ basename: 'current.txt' }), requestId)))
    expect(host.querySelector('.output-save-card')?.textContent).toContain('current.txt')
    const other = output({ pendingOutputId: 'restore-2', outputRecordId: 'restore-2', sessionId: 's2', runId: null,
      state: 'awaiting_approval', operation: 'modify', before: 'before', basename: 'restore-s2.txt' })
    await act(async () => emit(fileEvent(other)))
    expect(host.querySelector('.output-save-stack')?.textContent).not.toContain('restore-s2.txt')
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>('.session-select')].find(item => item.textContent === '任务 s2')!.click())
    expect(host.querySelector('.output-save-stack')?.textContent).toContain('restore-s2.txt')
    expect(host.querySelector('.output-save-stack')?.textContent).not.toContain('current.txt')
  })

  it('rehydrates successful receipts and prepares restore as a new operation awaiting confirmation', async () => {
    const applied = output({ state: 'applied', operation: 'modify', canRestore: true, content: null,
      displayTarget: 'C:/Desktop/report.txt' })
    const restore = output({ pendingOutputId: 'restore-1', outputRecordId: 'restore-1', runId: null,
      state: 'awaiting_approval', operation: 'modify', before: 'new report\n', content: 'old report\n' })
    const revealFileOutput = vi.fn(async () => {})
    const requestOutputRestore = vi.fn(async () => restore)
    const { host } = await mountApp({ listFileOutputs: vi.fn(async () => [applied]), revealFileOutput, requestOutputRestore })
    expect(host.querySelector('.output-receipt')?.textContent).toContain('已保存')
    await act(async () => button(host, '在资源管理器中定位').click())
    expect(revealFileOutput).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', outputRecordId: 'out-1' })
    await act(async () => button(host, '恢复覆盖前内容…').click())
    expect(requestOutputRestore).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', outputRecordId: 'out-1' })
    expect(host.querySelector('.output-save-card[data-output-id="restore-1"]')?.textContent).toContain('确认覆盖')
    expect(host.querySelectorAll('.output-receipt')).toHaveLength(1)
  })

  it('attaches run receipts to their recorded reply and keeps user restore receipts independent', async () => {
    const { host } = await mountApp({
      listMessages: vi.fn(async () => [{ id: 'a1', sessionId: 's1', requestId: 'q1', role: 'assistant' as const,
        content: '报告已生成。', createdAt: '2026-11-11T01:00:04Z' }]),
      listRunHistory: vi.fn(async () => [{ id: 'r1', requestId: 'q1', status: 'completed', startedAt: '2026-11-11T01:00:00Z',
        endedAt: '2026-11-11T01:00:05Z', errorCode: null, taskStatus: 'completed', changedFileCount: 0, verificationAttempts: 0, verifications: [] }]),
      listFileOutputs: vi.fn(async () => [output({ state: 'applied', content: null }),
        output({ pendingOutputId: 'restore-1', outputRecordId: 'restore-1', runId: null, state: 'unknown', content: null })]),
    })
    expect(host.querySelector('.message.assistant [data-output-record-id="out-1"]')).not.toBeNull()
    expect(host.querySelector('.message [data-output-record-id="restore-1"]')).toBeNull()
    expect(host.querySelector('[data-output-record-id="restore-1"]')?.textContent).toContain('保存结果未知')
  })

  it('does not let a slow history response roll back a live restore outcome', async () => {
    let resolve!: (items: FileOutputView[]) => void
    const listFileOutputs = vi.fn(() => new Promise<FileOutputView[]>(done => { resolve = done }))
    const { host, emit } = await mountApp({ listFileOutputs })
    const applied = output({ runId: null, state: 'applied', content: null })
    await act(async () => emit(fileEvent(applied)))
    expect(host.querySelector('.output-receipt')?.textContent).toContain('已保存')
    await act(async () => resolve([output({ runId: null, state: 'awaiting_location' })]))
    expect(host.querySelector('.output-save-card')).toBeNull()
    expect(host.querySelector('.output-receipt')?.textContent).toContain('已保存')
  })

  it('does not let an action response roll back newer live evidence', async () => {
    let resolve!: (view: FileOutputView) => void
    const initial = output({ runId: null })
    const actFileOutput = vi.fn(() => new Promise<FileOutputView>(done => { resolve = done }))
    const { host, emit } = await mountApp({ listFileOutputs: vi.fn(async () => [initial]), actFileOutput })
    await act(async () => button(host, '保存到桌面').click())
    await act(async () => emit(fileEvent({ ...initial, state: 'applied', content: null })))
    await act(async () => resolve({ ...initial, state: 'collision' }))
    expect(host.querySelector('.output-save-card')).toBeNull()
    expect(host.querySelector('.output-receipt')?.textContent).toContain('已保存')
  })

  it('refuses an action response belonging to another session or output operation', async () => {
    const initial = output({ runId: null })
    const actFileOutput = vi.fn(async () => output({ sessionId: 's2', pendingOutputId: 'different', outputRecordId: 'different',
      state: 'applied', basename: 'wrong-session.txt' }))
    const { host } = await mountApp({ listFileOutputs: vi.fn(async () => [initial]), actFileOutput })
    await act(async () => button(host, '保存到桌面').click())
    expect(host.querySelector('.output-save-card [role="alert"]')?.textContent).toContain('操作未完成')
    expect(host.querySelector('.output-receipt')).toBeNull()
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>('.session-select')].find(item => item.textContent === '任务 s2')!.click())
    expect(host.textContent).not.toContain('wrong-session.txt')
  })

  it('shows and retries output history load errors', async () => {
    const listFileOutputs = vi.fn().mockRejectedValueOnce(new Error('database busy')).mockResolvedValue([])
    const { host } = await mountApp({ listFileOutputs })
    const error = [...host.querySelectorAll<HTMLElement>('[role="alert"]')].find(item => item.textContent?.includes('文件输出记录加载失败'))!
    expect(error).not.toBeUndefined()
    await act(async () => error.querySelector<HTMLButtonElement>('button')!.click())
    expect(listFileOutputs).toHaveBeenCalledTimes(2)
    expect(host.textContent).not.toContain('文件输出记录加载失败')
  })
})
