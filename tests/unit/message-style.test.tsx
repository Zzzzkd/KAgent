import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { Session } from '../../src/shared/api'
import { MessageColumn, type MessageColumnProps } from '../../src/renderer/src/features/conversation/MessageColumn'

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/renderer/src')
const read = (path: string): string => readFileSync(resolve(sourceRoot, path), 'utf8')
const tokens = read('tokens.css')
const style = read('style.css')
const extra = read('extra.css')
const css = [tokens, style, extra].join('\n')

/** All rules for a simple selector, in stylesheet order. */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')
  return [...css.matchAll(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, 'gm'))]
    .map(match => match[1].replace(/\/\*[\s\S]*?\*\//g, ''))
    .join('')
}

describe('reference chat surfaces', () => {
  it('uses a neutral user bubble and a warm segmented control', () => {
    expect(tokens).toMatch(/--bg-user-bubble:\s*var\(--p-gray-90\)/)
    expect(tokens).toMatch(/--p-warm-50:\s*#f7f7f3/)
    expect(tokens).toMatch(/--border-user-bubble:\s*var\(--p-warm-200\)/)
    expect(tokens).toMatch(/--bg-segment-track:\s*var\(--p-warm-100\)/)
    expect(tokens).toMatch(/--border-segment:\s*var\(--p-warm-300\)/)
    // The dark scheme re-maps the same semantic tokens, not the components.
    expect(css).toMatch(/:root\[data-theme="dark"\][\s\S]*?--bg-user-bubble:\s*var\(--p-gray-800\)/)
    expect(css).toMatch(/:root\[data-theme="dark"\][\s\S]*?--bg-segment-track:\s*var\(--p-gray-850\)/)
  })

  it('keeps assistant replies on the plain page', () => {
    // Replies stay plain text: only the user's turn gets a surface.
    expect(rule('.message-content')).not.toMatch(/background/)
  })

  it('gives the user bubble even corners, a borderless fill and a quiet meta line', () => {
    const bubble = rule('.message.user .message-content')
    expect(bubble).toMatch(/background:\s*var\(--bg-user-bubble\)/)
    expect(bubble).toMatch(/border:\s*0;/)
    expect(bubble).toMatch(/border-radius:\s*var\(--message-radius\)\s*;/)
    expect(rule('.message-meta')).toMatch(/justify-content:\s*flex-end|padding-right/)
    // The old asymmetric tail and the inline timestamp are gone.
    expect(css).not.toMatch(/\.message\.user \.message-content\s*\{[^}]*var\(--radius-sm\)/)
    expect(css).not.toMatch(/\.message-time\s*\{/)
  })

  it('separates turns with air only, and restyles the details disclosure', () => {
    expect(tokens).toMatch(/--message-gap:\s*var\(--space-10\)/)
    expect(tokens).toMatch(/--space-10:\s*40px/)
    expect(rule('.message')).toMatch(/margin-bottom:\s*var\(--message-gap\)/)
    expect(css).toMatch(/\.message-tech > summary::before\s*\{[^}]*content:\s*'›'/)
    expect(rule('.review-tabs')).toMatch(/background:\s*var\(--bg-segment-track\)/)
    expect(rule('.review-tabs button.selected')).toMatch(/border-color:\s*var\(--border-user-bubble\)/)
  })

  it('keeps elapsed time readable without a divider', () => {
    const elapsed = rule('.message-elapsed')
    expect(elapsed).toMatch(/display:\s*flex/)
    expect(elapsed).toMatch(/font-size:\s*var\(--fs-2\)/)
    expect(elapsed).not.toMatch(/border-bottom/)
  })
})

const session = {
  id: 's1', title: '示例会话', workspace: '', mode: 'chat',
  createdAt: '2026-11-09T00:00:00Z', updatedAt: '2026-11-09T00:00:00Z', approvalMode: 'ask',
} as Session

function markup(assistantState: 'saved' | 'streaming' | 'unpersisted' = 'saved', visible?: MessageColumnProps['visible']): string {
  const props = {
    session,
    canListMessages: true,
    canListAudit: true,
    readLog: undefined,
    run: undefined,
    runHistoryError: undefined,
    executionItems: {},
    timelines: [],
    changes: [],
    workspace: null,
    onExpandChange: async () => ({ lines: [] }),
    onRevertChange: async () => ({ ok: true }),
    onRevertOutcome: vi.fn(),
    onLoadWorkspace: vi.fn(),
    managed: undefined,
    recovery: null,
    onContinueRun: vi.fn(),
    visible: visible ?? [
      { id: 'u1', sessionId: 's1', role: 'user', content: '你是', createdAt: '2026-11-09T05:55:00Z', state: 'saved' },
      { id: 'a1', sessionId: 's1', role: 'assistant', content: '你好，有什么可以帮你的吗？', createdAt: '2026-11-09T05:56:00Z', elapsedMs: 60_000, state: assistantState },
    ],
    messagePhase: 'ready',
    contextAdjusted: false,
    toolItems: {},
    audit: undefined,
    auditPhase: 'ready',
    auditError: null,
    auditSyncError: null,
    canRetryAuditSync: false,
    running: false,
    onCopyLink: vi.fn(),
    onCopyMessage: vi.fn(),
    onRetryMessages: vi.fn(),
    onRetryRunHistory: vi.fn(),
    onRetryAuditSync: vi.fn(),
  } as unknown as MessageColumnProps
  return renderToStaticMarkup(<MessageColumn {...props} />)
}

describe('rendered message structure', () => {
  it('renders assistant replies without a visible identity head', () => {
    const html = markup()
    expect(html).not.toContain('class="message-head"')
    expect(html).not.toContain('class="message-avatar"')
    expect(html).not.toContain('class="message-author"')
    expect(html).not.toContain('class="message-head-time"')
    expect(html).toContain('class="message-label sr-only">KAgent</div>')
    expect(html).toContain('你好，有什么可以帮你的吗？')
    expect(html).not.toContain('class="message-time"')
    expect(html).toContain('class="message-elapsed"')
    expect(html).toContain('aria-label="用时 1分钟"')
    expect(html).toContain('用时 1分钟')
  })

  it('renders model reasoning before the final answer', () => {
    const props = {
      session,
      canListMessages: true,
      canListAudit: true,
      readLog: undefined,
      run: undefined,
      runHistoryError: undefined,
      executionItems: {}, timelines: [], changes: [], workspace: null,
      onExpandChange: async () => ({ lines: [] }), onRevertChange: async () => ({ ok: true }), onRevertOutcome: vi.fn(),
      onLoadWorkspace: vi.fn(), managed: undefined, recovery: null, onContinueRun: vi.fn(), messagePhase: 'ready',
      contextAdjusted: false, toolItems: {}, audit: undefined, auditPhase: 'ready', auditError: null, auditSyncError: null,
      canRetryAuditSync: false, running: false, onCopyLink: vi.fn(), onCopyMessage: vi.fn(), onRetryMessages: vi.fn(),
      onRetryRunHistory: vi.fn(), onRetryAuditSync: vi.fn(),
      visible: [{ id: 'a1', sessionId: 's1', role: 'assistant', content: '答案', reasoning: '思考内容', createdAt: '', state: 'saved' }],
    } as unknown as MessageColumnProps
    const html = renderToStaticMarkup(<MessageColumn {...props} />)
    expect(html).toContain('思考过程')
    expect(html).toContain('思考内容')
    expect(html.indexOf('思考内容')).toBeLessThan(html.indexOf('答案'))
  })

  it('renders the user bubble with a compact timestamp, edit and copy actions', () => {
    const html = markup()
    expect(html).toContain('class="message user live-saved"')
    expect(html).toContain('class="message-meta"')
    expect(html).toMatch(/<time[^>]*>11\/9 \d{2}:\d{2}<\/time>/)
    expect(html).toContain('aria-label="编辑这条消息"')
    expect(html).toContain('aria-label="复制这条消息"')
    expect(html).not.toContain('class="message-meta-sep"')
    expect(html).toContain('data-prompt-id="u1"')
  })

  it('keeps streaming replies headless and warns when output was not saved', () => {
    expect(markup('streaming')).not.toContain('class="message-head"')
    const html = markup('unpersisted')
    expect(html).not.toContain('class="message-head"')
    expect(html).toContain('<p class="message-label">本次输出未保存到历史</p>')
  })

  it('formats elapsed time with seconds and minutes', async () => {
    const { formatElapsed } = await import('../../src/renderer/src/features/conversation/MessageColumn')
    expect(formatElapsed(0)).toBe('<1秒')
    expect(formatElapsed(26_000)).toBe('26秒')
    expect(formatElapsed(65_000)).toBe('1分钟 5秒')
    expect(formatElapsed(120_000)).toBe('2分钟')
  })

  it.each([
    { name: 'uses the earlier dated prompt across an undated prompt', latestUserAt: '', reply: {}, expected: '1分钟' },
    { name: 'does not skip an invalid nonempty prompt timestamp', latestUserAt: 'invalid-date', reply: {}, expected: null },
    { name: 'prefers an explicit reply start over the prompt timestamp', latestUserAt: 'invalid-date', reply: { startedAt: '2026-11-09T05:55:20Z' }, expected: '40秒' },
    { name: 'prefers recorded elapsed time over timestamp inference', latestUserAt: 'invalid-date', reply: { elapsedMs: 2500 }, expected: '2秒' },
    { name: 'uses the recorded end for an interrupted reply', latestUserAt: '', reply: { endedAt: '2026-11-09T05:55:10Z', state: 'unpersisted' as const }, expected: '10秒' },
  ])('$name', ({ latestUserAt, reply, expected }) => {
    const html = markup('saved', [
      { id: 'dated', sessionId: 's1', role: 'user', content: 'earlier prompt', createdAt: '2026-11-09T05:55:00Z', state: 'saved' },
      { id: 'latest', sessionId: 's1', role: 'user', content: 'latest prompt', createdAt: latestUserAt, state: 'saved' },
      { id: 'reply', sessionId: 's1', role: 'assistant', content: 'reply', createdAt: '2026-11-09T05:56:00Z', state: 'saved', ...reply },
    ])
    if (expected === null) expect(html).not.toContain('class="message-elapsed"')
    else expect(html).toContain(`aria-label="用时 ${expected}"`)
  })

  it('does not invent elapsed time when history has no dated prompt', () => {
    const html = markup('saved', [
      { id: 'undated', sessionId: 's1', role: 'user', content: 'prompt', createdAt: '', state: 'saved' },
      { id: 'reply', sessionId: 's1', role: 'assistant', content: 'reply', createdAt: '2026-11-09T05:56:00Z', state: 'saved' },
    ])
    expect(html).not.toContain('class="message-elapsed"')
  })

  it('uses the current time for a streaming reply without a recorded end', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-09T05:55:26Z'))
    try {
      const html = markup('streaming', [
        { id: 'prompt', sessionId: 's1', role: 'user', content: 'prompt', createdAt: '2026-11-09T05:55:00Z', state: 'saved' },
        { id: 'reply', sessionId: 's1', role: 'assistant', content: 'reply', createdAt: '2026-11-09T05:55:00Z', state: 'streaming' },
      ])
      expect(html).toContain('aria-label="用时 26秒"')
    } finally { now.mockRestore() }
  })
})
