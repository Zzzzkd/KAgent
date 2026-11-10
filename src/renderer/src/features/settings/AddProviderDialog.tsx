import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ModelProfileInput } from '../../../../shared/api'
import { FOCUSABLE_SELECTOR, tabTarget } from '../../dialog-focus'
import { Icon } from '../../components/icons'
import { ProviderIcon } from './ProviderIcon'

type ProviderId = 'DeepSeek' | 'OpenAI' | 'Moonshot AI (China)' | '智谱 AI' | 'MiniMax (中国)' | 'other'
interface ProviderOption { id: ProviderId; label: string; url: string }

const providers: ProviderOption[] = [
  { id: 'DeepSeek', label: 'DeepSeek', url: 'https://api.deepseek.com' },
  { id: 'OpenAI', label: 'OpenAI', url: 'https://api.openai.com/v1' },
  { id: 'Moonshot AI (China)', label: 'Moonshot AI (China)', url: 'https://api.moonshot.cn/v1' },
  { id: '智谱 AI', label: '智谱 AI', url: 'https://open.bigmodel.cn/api/paas/v4' },
  { id: 'MiniMax (中国)', label: 'MiniMax (中国)', url: 'https://api.minimaxi.com/v1' },
  { id: 'other', label: '其他（OpenAI 兼容）', url: '' },
]

export function AddProviderDialog(props: {
  onClose: () => void
  onSave: (input: ModelProfileInput) => Promise<void>
}): React.JSX.Element {
  const [provider, setProvider] = useState<ProviderId | ''>('')
  const [providerOpen, setProviderOpen] = useState(false)
  const [baseURL, setBaseURL] = useState('')
  const [key, setKey] = useState('')
  const [visible, setVisible] = useState(false)
  const [model, setModel] = useState('')
  const [models, setModels] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const request = useRef(0)
  const dialog = useRef<HTMLDivElement>(null)
  const providerMenu = useRef<HTMLDivElement>(null)
  const providerOptions = useRef<HTMLDivElement>(null)
  const providerButton = useRef<HTMLButtonElement>(null)
  const [providerMenuStyle, setProviderMenuStyle] = useState<React.CSSProperties | null>(null)
  const selectedProvider = providers.find(item => item.id === provider)

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    dialog.current?.querySelector<HTMLButtonElement>('.provider-combobox')?.focus()
    return () => { request.current++; previous?.focus() }
  }, [])
  useEffect(() => {
    if (!providerOpen) return
    const onPointerDown = (event: PointerEvent): void => {
      if (!providerMenu.current?.contains(event.target as Node) && !providerOptions.current?.contains(event.target as Node)) setProviderOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [providerOpen])
  useLayoutEffect(() => {
    if (!providerOpen) { setProviderMenuStyle(null); return }
    const updatePosition = (): void => {
      const anchor = providerButton.current
      const menu = providerOptions.current
      if (!anchor || !menu) return
      const rect = anchor.getBoundingClientRect()
      const viewportPadding = 12
      const gap = 6
      // Measure the entire list, including row gaps, padding and borders.
      // The portalled menu never contributes to the dialog's scroll range.
      const height = menu.getBoundingClientRect().height
      const spaceBelow = window.innerHeight - rect.bottom - gap - viewportPadding
      const spaceAbove = rect.top - gap - viewportPadding
      const preferredTop = spaceBelow >= height || spaceBelow >= spaceAbove ? rect.bottom + gap : rect.top - height - gap
      const top = Math.max(viewportPadding, Math.min(preferredTop, window.innerHeight - height - viewportPadding))
      const width = Math.min(rect.width, window.innerWidth - viewportPadding * 2)
      const left = Math.max(viewportPadding, Math.min(rect.left, window.innerWidth - width - viewportPadding))
      setProviderMenuStyle({ left, top, width })
    }
    updatePosition()
    document.addEventListener('scroll', updatePosition, true)
    window.addEventListener('resize', updatePosition)
    return () => { document.removeEventListener('scroll', updatePosition, true); window.removeEventListener('resize', updatePosition) }
  }, [providerOpen])
  function resetResults(): void { request.current++; setModels([]); setModel(''); setMessage(''); setLoading(false) }
  function chooseProvider(next: ProviderId): void {
    setProvider(next)
    setBaseURL(providers.find(item => item.id === next)?.url ?? '')
    setProviderOpen(false)
    resetResults()
  }
  async function loadModels(): Promise<void> {
    if (!window.kagent?.discoverModels || !baseURL.trim() || !key.trim()) return
    const current = ++request.current
    setLoading(true); setMessage(''); setModels([]); setModel('')
    try {
      const found = await window.kagent.discoverModels({ baseURL: baseURL.trim(), apiKey: key })
      if (current !== request.current) return
      setModels(found)
      setMessage(found.length ? `已读取 ${found.length} 个模型，请选择要使用的模型。` : '没有返回模型，请手动输入模型名称。')
    } catch {
      if (current === request.current) setMessage('读取模型失败，请检查 API Key 和地址，或手动输入模型名称。')
    } finally { if (current === request.current) setLoading(false) }
  }
  async function save(event: React.FormEvent): Promise<void> {
    event.preventDefault()
    if (!provider || !baseURL.trim() || !key.trim() || !model.trim() || saving) return
    setSaving(true); setMessage('')
    try {
      await props.onSave({ name: provider === 'other' ? '自定义供应商' : provider, baseURL: baseURL.trim(), model: model.trim(), apiKey: key })
      props.onClose()
    } catch { setMessage('保存失败，请检查填写内容后重试。') }
    finally { setSaving(false) }
  }
  return <div className="add-provider-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !saving) props.onClose() }}>
    <div className="add-provider-dialog" role="dialog" aria-modal="true" aria-labelledby="add-provider-title" ref={dialog}
      onKeyDown={event => {
        event.stopPropagation()
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          if (providerOpen) { event.preventDefault(); setProviderOpen(false); return }
          if (!saving) { event.preventDefault(); props.onClose() }
        }
        if (event.key === 'Tab') {
          const nodes = Array.from(dialog.current?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR) ?? [])
            .filter(node => node.getAttribute('aria-hidden') !== 'true' && !node.closest('[aria-hidden="true"]'))
          const next = tabTarget(nodes.indexOf(document.activeElement as HTMLElement), nodes.length, event.shiftKey)
          if (next !== null) { event.preventDefault(); nodes[next].focus() }
        }
      }}>
      <header className="add-provider-head"><div><h2 id="add-provider-title">添加供应商</h2><p>输入 API Key 后读取可用模型</p></div><button type="button" className="settings-icon-button" aria-label="关闭" onClick={props.onClose} disabled={saving}><Icon name="x" size={16} /></button></header>
      <form onSubmit={event => void save(event)}>
        <div className="provider-field"><label className="provider-field-label" id="quick-provider-label">供应商</label>
          <div className="provider-picker" ref={providerMenu}>
            <button ref={providerButton} type="button" className="provider-combobox" role="combobox" aria-labelledby="quick-provider-label" aria-expanded={providerOpen} aria-controls="quick-provider-options" onClick={() => setProviderOpen(open => !open)} onKeyDown={event => {
                if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setProviderOpen(true) }
                if (event.key === 'Escape' && providerOpen) { event.preventDefault(); setProviderOpen(false) }
              }} disabled={saving}>
              {selectedProvider ? <><ProviderIcon name={selectedProvider.label} baseURL={selectedProvider.url} size="small" /><span>{selectedProvider.label}</span></> : <span className="provider-placeholder">请选择供应商</span>}
              <Icon name="chevron" size={15} />
            </button>
          </div>
        </div>
        {provider === 'other' && <div className="provider-field"><label className="provider-field-label" htmlFor="quick-url">API 地址</label><input id="quick-url" type="url" placeholder="https://…/v1" value={baseURL} disabled={saving} onChange={event => { setBaseURL(event.target.value); resetResults() }} /></div>}
        <div className="provider-field"><label className="provider-field-label" htmlFor="quick-key">API Key</label><div className="provider-field-with-action">
          <input id="quick-key" type={visible ? 'text' : 'password'} autoComplete="off" value={key} placeholder="请输入 API Key" disabled={saving} onChange={event => { setKey(event.target.value); resetResults() }} />
          <button type="button" className="provider-field-action" onClick={() => setVisible(current => !current)} aria-label={visible ? '隐藏 API Key' : '显示 API Key'} title={visible ? '隐藏 API Key' : '显示 API Key'}><Icon name={visible ? 'eye-off' : 'eye'} size={16} /></button>
        </div></div>
        <div className="quick-model-action"><button type="button" className="secondary discover-models-button" onClick={() => void loadModels()} disabled={!baseURL.trim() || !key.trim() || loading || saving || !window.kagent?.discoverModels}><Icon name="refresh" size={15} />{loading ? '读取中…' : '读取可用模型'}</button></div>
        {provider && <div className="provider-field"><label className="provider-field-label" htmlFor="quick-model">模型名称</label>
          <input id="quick-model" list="quick-model-list" value={model} placeholder="选择或输入模型名称" disabled={saving} onChange={event => setModel(event.target.value)} />
          <datalist id="quick-model-list">{models.map(item => <option key={item} value={item} />)}</datalist>
        </div>}
        {message && <p className={`quick-provider-message ${message.startsWith('读取模型失败') ? 'error' : ''}`} role="status">{message}</p>}
        <footer className="add-provider-actions"><button type="button" className="secondary" onClick={props.onClose} disabled={saving}>取消</button><button type="submit" className="primary" disabled={!provider || !baseURL.trim() || !key.trim() || !model.trim() || loading || saving}>{saving ? '保存中…' : '保存'}</button></footer>
      </form>
    </div>
    {providerOpen && createPortal(<div ref={providerOptions} className="provider-options provider-options-portal" id="quick-provider-options" role="listbox" aria-label="供应商选项" style={providerMenuStyle ?? { visibility: 'hidden' }}>
      {providers.map(item => <button type="button" role="option" aria-selected={item.id === provider} className={`provider-option ${item.id === provider ? 'selected' : ''}`} key={item.id} onClick={() => chooseProvider(item.id)}>
        <ProviderIcon name={item.label} baseURL={item.url} size="small" /><span>{item.label}</span>{item.id === provider && <Icon name="check" size={15} />}
      </button>)}
    </div>, document.body)}
  </div>
}
