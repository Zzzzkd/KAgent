import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ErrorNote } from '../../src/renderer/src/error-note'

describe('error note', () => {
  it('shows the instruction and folds the raw cause away', () => {
    const html = renderToStaticMarkup(<ErrorNote issue={{ text: '发送失败。请检查网络后重试。', detail: 'Error: ECONNRESET' }} />)
    expect(html).toContain('发送失败。请检查网络后重试。')
    expect(html).toContain('<details class="tech">')
    expect(html).toContain('技术详情')
    expect(html).toContain('Error: ECONNRESET')
  })

  it('omits the disclosure when there is nothing technical to show', () => {
    const html = renderToStaticMarkup(<ErrorNote issue={{ text: '界面尚未就绪。' }} />)
    expect(html).not.toContain('<details')
    expect(html).not.toContain('技术详情')
  })

  it('is announced as an alert and only offers dismiss when asked to', () => {
    const plain = renderToStaticMarkup(<ErrorNote issue={{ text: '失败' }} />)
    expect(plain).toContain('role="alert"')
    expect(plain).not.toContain('aria-label="关闭错误"')

    const dismissible = renderToStaticMarkup(<ErrorNote issue={{ text: '失败' }} onDismiss={() => {}} />)
    expect(dismissible).toContain('aria-label="关闭错误"')
  })

  it('accepts a surface-specific class without losing the shared alert shape', () => {
    const html = renderToStaticMarkup(<ErrorNote issue={{ text: '失败' }} className="composer-alert" />)
    expect(html).toContain('class="alert composer-alert"')
  })
})
