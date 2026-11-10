import React, { useEffect, useMemo, useRef, useState } from 'react'
import { REASONING_EFFORTS, REASONING_EFFORT_LABELS, type ModelConfig, type ModelProfile, type ReasoningEffort, type ReasoningEffortFormat } from '../../../../shared/api'
import { ErrorNote } from '../../error-note'
import { actionKey, isPending, pendingLabel, type Issue, type Pending } from '../../action-state'
import { phaseHint, type Phase } from '../../load-phase'
import { isDismissKey, isTabKey, tabTarget } from '../../dialog-focus'
import { Icon } from '../../components/icons'
import { AddProviderDialog } from './AddProviderDialog'
import { ProviderIcon } from './ProviderIcon'
import type { ModelProfileInput } from '../../../../shared/api'

const hostOf = (url: string): string => {
  try { const parsed = new URL(url); return parsed.host } catch { return url.trim() || '未填写地址' }
}
const keyLabel = (profile: ModelProfile): string => profile.keyStatus === 'unreadable' ? '密钥不可读'
  : profile.keyStatus === 'dormant' ? '密钥暂不可用' : profile.hasApiKey ? '已设密钥' : '缺少密钥'
const keyReady = (profile: ModelProfile): boolean => profile.hasApiKey && profile.keyStatus === 'available'

export interface ProfileForm {
  name: string
  baseURL: string
  model: string
  reasoningEffort: ReasoningEffort
  effortFormat: ReasoningEffortFormat
}

interface ProviderGroup { host: string; items: ModelProfile[] }

/** One group per API host: the same vendor with several models stays together. */
function groupProviders(profiles: ModelProfile[]): ProviderGroup[] {
  const groups: ProviderGroup[] = []
  for (const profile of profiles) {
    const host = hostOf(profile.baseURL)
    const group = groups.find(item => item.host === host)
    if (group) group.items.push(profile)
    else groups.push({ host, items: [profile] })
  }
  return groups
}

export interface ModelSettingsSectionProps {
  modelConfig: ModelConfig | null
  modelProfiles: ModelProfile[]
  editingProfile: ModelProfile | undefined
  editingId: string | null
  profileForm: ProfileForm
  profileKey: string
  clearProfileKey: boolean
  formErrors: Record<string, string>
  keyPlaceholder: string
  notice: string
  shownSettings: Issue | null
  modelsPhase: Phase
  modelsError: string
  savingProfile: boolean
  loadingSettings: boolean
  profileLocked: boolean
  pending: Pending
  canListModels: boolean
  canSaveModel: boolean
  canTestModel: boolean
  canSetDefaultModel: boolean
  canDeleteModel: boolean
  onEditProfile: (profile: ModelProfile) => void
  onQuickSave: (input: ModelProfileInput) => Promise<void>
  onAddModel: (baseURL: string) => void
  onFormChange: (form: ProfileForm) => void
  onKeyChange: (key: string) => void
  onClearKeyToggle: (checked: boolean) => void
  onSaveProfile: (event: React.FormEvent) => void
  onTestProfile: (profile: ModelProfile) => void
  onSetDefaultProfile: (profile: ModelProfile) => void
  onDeleteProfile: (profile: ModelProfile) => void
  onDismissSettingsError: () => void
  onRetryLoad: () => void
}

/**
 * Model settings: providers on the left, the selected provider on the right.
 * A provider is one stored configuration (address, model and key); models that
 * share an address are listed together under that provider.
 */
export function ModelSettingsSection(props: ModelSettingsSectionProps): React.JSX.Element {
  const [addOpen, setAddOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [keyVisible, setKeyVisible] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  const groups = useMemo(() => groupProviders(props.modelProfiles), [props.modelProfiles])
  const editing = props.editingProfile
  const defaultId = props.modelConfig?.defaultProfileId ?? null
  const isDefault = Boolean(editing && editing.id === defaultId)
  const hasUnsavedChanges = !editing || props.profileForm.name !== editing.name || props.profileForm.baseURL !== editing.baseURL
    || props.profileForm.model !== editing.model || props.profileForm.reasoningEffort !== (editing.reasoningEffort ?? 'auto')
    || props.profileForm.effortFormat !== (editing.effortFormat ?? 'flat') || Boolean(props.profileKey) || props.clearProfileKey
  const siblings = editing ? props.modelProfiles.filter(item => hostOf(item.baseURL) === hostOf(editing.baseURL)) : []
  useEffect(() => {
    if (!menuOpen) return
    // A menu takes focus when it opens and keeps it: Tab cycles inside it and
    // Escape closes it and hands focus back to the button that opened it.
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])
    items[0]?.focus()
    const onPointerDown = (event: PointerEvent): void => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [menuOpen])
  function onMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (isDismissKey(event.key, event.nativeEvent.isComposing)) {
      event.preventDefault(); setMenuOpen(false); menuButtonRef.current?.focus(); return
    }
    if (!isTabKey(event.key)) return
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])
    const next = tabTarget(items.indexOf(document.activeElement as HTMLElement), items.length, event.shiftKey)
    event.preventDefault()
    if (next === null) return
    items[next]?.focus()
  }
  return <section className="settings-section" aria-labelledby="settings-models-title">
    <header className="settings-head">
      <div className="settings-head-text">
        <h1 id="settings-models-title">模型设置</h1>
        <p>管理自定义模型提供商，配置后可在聊天时选择使用。</p>
      </div>
      <div className="settings-head-actions">
        <button type="button" className="settings-icon-button" aria-label="重新加载模型配置" title="重新加载模型配置"
          onClick={props.onRetryLoad} disabled={props.loadingSettings}>
          <Icon name="refresh" size={16} />
        </button>
        <button type="button" className="primary" onClick={() => setAddOpen(true)} disabled={props.profileLocked || !props.canSaveModel}>
          ＋ 添加供应商
        </button>
      </div>
    </header>

    {(!props.canListModels || !props.canSaveModel) && <div className="settings-warning">模型设置接口尚未完整接入，当前无法保存配置。</div>}
    {props.modelConfig?.configStatus === 'corrupt' && <div className="settings-warning" role="alert">模型配置文件损坏，已禁止连接。保存任一配置即可重建；损坏文件会先备份，备份可能包含敏感数据，请妥善保护。</div>}
    {props.modelConfig?.configStatus === 'fresh' && <p className="help">首次使用：若已有旧的单模型配置，会自动导入为第一项。新建配置需要填写 API Key。</p>}
    {props.shownSettings && <ErrorNote issue={props.shownSettings} className="settings-alert" onDismiss={props.onDismissSettingsError} />}

    {addOpen && <AddProviderDialog onClose={() => setAddOpen(false)} onSave={props.onQuickSave} />}

    <div className="provider-card">
      <div className="provider-column" aria-label="供应商列表">
        <div className="provider-list">
          {props.modelProfiles.length
            ? groups.map(group => <div className="provider-group" key={group.host}>
              <p className="provider-group-title">{group.host}</p>
              {group.items.map(profile => <button type="button" key={profile.id}
                className={`provider-item ${profile.id === props.editingId ? 'selected' : ''}`}
                aria-current={profile.id === props.editingId ? 'true' : undefined}
                onClick={() => props.onEditProfile(profile)} disabled={props.savingProfile}>
                <span className="provider-item-icon"><ProviderIcon name={profile.name} baseURL={profile.baseURL} size="small" /></span>
                <span className="provider-item-main">
                  <strong>{profile.name}</strong>
                  <small>{profile.model}</small>
                </span>
                <span className={`provider-dot ${keyReady(profile) ? 'ok' : 'warn'}`} role="img" aria-label={keyLabel(profile)} />
              </button>)}
            </div>)
            : <p className="empty-list">{phaseHint(props.modelsPhase, true, { loading: '正在加载模型配置…', empty: '暂无模型配置，请先添加供应商。', error: props.modelsError || '模型配置加载失败' })}</p>}
          {props.modelsPhase === 'error' && <button type="button" className="empty-retry" onClick={props.onRetryLoad} disabled={props.loadingSettings}>{props.loadingSettings ? '加载中…' : '重试加载'}</button>}
        </div>
      </div>

      <div className="provider-detail">
        <header className="provider-detail-head">
          <span className="provider-detail-icon"><ProviderIcon name={editing?.name} baseURL={editing?.baseURL} size="medium" /></span>
          <h2>{editing ? editing.name : '新增供应商'}</h2>
          {editing && <div className="provider-detail-actions">
            <button type="button" role="switch" aria-checked={isDefault}
              aria-label={isDefault ? '当前是默认模型' : '设为默认模型'}
              className={`provider-switch ${isDefault ? 'on' : ''}`}
              disabled={props.profileLocked || !props.canSetDefaultModel || isDefault}
              onClick={() => props.onSetDefaultProfile(editing)}>
              <span className="provider-switch-track"><span className="provider-switch-thumb" /></span>
              <span className="provider-switch-label">默认</span>
            </button>
            <div className="provider-menu" ref={menuRef}>
              <button type="button" ref={menuButtonRef} className="settings-icon-button" aria-label="更多操作" aria-haspopup="menu" aria-expanded={menuOpen}
                onClick={() => setMenuOpen(open => !open)}>
                <Icon name="more" size={16} />
              </button>
              {menuOpen && <div className="provider-menu-list" role="menu" aria-label="更多操作" onKeyDown={onMenuKeyDown}>
                <button type="button" role="menuitem" className="danger" disabled={props.profileLocked || !props.canDeleteModel || isPending(props.pending, actionKey.settingsDelete(editing.id))}
                  onClick={() => { setMenuOpen(false); props.onDeleteProfile(editing) }}>
                  {pendingLabel(props.pending, actionKey.settingsDelete(editing.id), '删除此配置', '删除中…')}
                </button>
              </div>}
            </div>
          </div>}
        </header>
        <>

            <form className="provider-form" id="model-profile-form" onSubmit={props.onSaveProfile}>
              <div className="provider-field">
                <label className="provider-field-label" htmlFor="provider-name">配置名称</label>
                <input id="provider-name" value={props.profileForm.name}
                  onChange={event => props.onFormChange({ ...props.profileForm, name: event.target.value })}
                  placeholder="例如 DeepSeek 官方" disabled={props.profileLocked || !props.canSaveModel}
                  aria-invalid={Boolean(props.formErrors.name)} />
                {props.formErrors.name && <span className="field-error" role="alert">{props.formErrors.name}</span>}
              </div>
              <div className="provider-field">
                <label className="provider-field-label" htmlFor="provider-base-url">API 地址</label>
                <input id="provider-base-url" value={props.profileForm.baseURL}
                  onChange={event => props.onFormChange({ ...props.profileForm, baseURL: event.target.value })}
                  placeholder="https://…" disabled={props.profileLocked || !props.canSaveModel}
                  aria-invalid={Boolean(props.formErrors.baseURL)} />
                {props.formErrors.baseURL && <span className="field-error" role="alert">{props.formErrors.baseURL}</span>}
              </div>
              <div className="provider-field">
                <span className="provider-field-label" id="provider-format-label">API 格式</span>
                <div className="provider-field-static" aria-labelledby="provider-format-label">OpenAI 兼容 Chat Completions（/chat/completions）</div>
                <p className="help">KAgent 目前只支持 OpenAI 兼容接口，指向其它兼容服务只需更换 API 地址。</p>
              </div>
              <div className="provider-field">
                <label className="provider-field-label" htmlFor="provider-key">API Key</label>
                <div className="provider-field-with-action">
                  <input id="provider-key" type={keyVisible ? 'text' : 'password'} autoComplete="off" value={props.profileKey}
                    onChange={event => props.onKeyChange(event.target.value)} placeholder={props.keyPlaceholder}
                    disabled={props.profileLocked || !props.canSaveModel}
                    aria-invalid={Boolean(props.formErrors.apiKey)} />
                  <button type="button" className="provider-field-action" aria-label={keyVisible ? '隐藏 API Key' : '显示 API Key'}
                    onClick={() => setKeyVisible(visible => !visible)}>
                    <Icon name={keyVisible ? 'eye-off' : 'eye'} size={15} />
                  </button>
                </div>
                <span className={`provider-field-status ${editing && keyReady(editing) ? 'ok' : 'warn'}`}>{editing ? keyLabel(editing) : '新建配置需要填写 API Key'}</span>
                {props.formErrors.apiKey && <span className="field-error" role="alert">{props.formErrors.apiKey}</span>}
              </div>
              <div className="provider-field">
                <label className="provider-field-label" htmlFor="provider-model">模型名称</label>
                <input id="provider-model" value={props.profileForm.model}
                  onChange={event => props.onFormChange({ ...props.profileForm, model: event.target.value })}
                  placeholder="例如 deepseek-flash" disabled={props.profileLocked || !props.canSaveModel}
                  aria-invalid={Boolean(props.formErrors.model)} />
                {props.formErrors.model && <span className="field-error" role="alert">{props.formErrors.model}</span>}
              </div>
              <details className="provider-advanced">
                <summary>高级设置</summary>
              <div className="provider-field">
                <label className="provider-field-label" htmlFor="provider-effort">推理强度</label>
                <select id="provider-effort" value={props.profileForm.reasoningEffort ?? 'auto'}
                  onChange={event => props.onFormChange({ ...props.profileForm, reasoningEffort: event.target.value as ReasoningEffort })}
                  disabled={props.profileLocked || !props.canSaveModel}>
                  {REASONING_EFFORTS.map(value => <option key={value} value={value}>{REASONING_EFFORT_LABELS[value]}</option>)}
                </select>
                <p className="help">该模型配置的默认强度。选「自动」时请求不携带强度参数，兼容所有服务；具体档位只适用于支持推理强度的模型。会话中可在输入区临时调整。</p>
              </div>
              <div className="provider-field">
                <label className="provider-field-label" htmlFor="provider-effort-format">强度参数格式</label>
                <select id="provider-effort-format" value={props.profileForm.effortFormat ?? 'flat'}
                  onChange={event => props.onFormChange({ ...props.profileForm, effortFormat: event.target.value as ReasoningEffortFormat })}
                  disabled={props.profileLocked || !props.canSaveModel}>
                  <option value="flat">reasoning_effort（平铺字段）</option>
                  <option value="nested">reasoning.effort（嵌套对象）</option>
                </select>
                <p className="help">多数 OpenAI 兼容服务用平铺字段；若服务要求 <code>reasoning: &#123; effort &#125;</code>，改选嵌套对象。选「自动」时不发送，此设置无影响。</p>
              </div>
              <label className="check-label">
                <input type="checkbox" className="inline-check" checked={props.clearProfileKey}
                  onChange={event => props.onClearKeyToggle(event.target.checked)} />
                明确清除密钥
              </label>
              <p className="help">密钥按配置独立加密存于本机，不会发送到界面。更改 API 地址须重新输入或明确清除密钥；仅改名或模型名不需要。存储方式：{props.modelConfig?.storageMode === 'encrypted' ? '系统加密' : '仅内存'}。</p>
              </details>
              {props.notice && !hasUnsavedChanges && <p className="success" role="status">{props.notice}</p>}

              <footer className="provider-actions">
                <div className="provider-test">
                  <button type="button" className="secondary" disabled={!editing || hasUnsavedChanges || props.profileLocked || !props.canTestModel || Boolean(editing && isPending(props.pending, actionKey.settingsTest(editing.id)))}
                    onClick={() => { if (editing) props.onTestProfile(editing) }}
                    aria-busy={Boolean(editing && isPending(props.pending, actionKey.settingsTest(editing.id)))}>
                    {editing ? pendingLabel(props.pending, actionKey.settingsTest(editing.id), '测试连接', '测试中…') : '测试连接'}
                  </button>
                  <span className="provider-test-hint">{hasUnsavedChanges ? '请先保存配置再测试' : '测试当前已保存的配置'}</span>
                </div>
                <button type="submit" className="primary" disabled={props.profileLocked || !props.canSaveModel} aria-busy={props.savingProfile}>
                  {pendingLabel(props.pending, actionKey.settingsSave, '保存配置', '保存中…')}
                </button>
              </footer>
            </form>

            {editing && <section className="model-list" aria-labelledby="provider-models-title">
              <header className="model-list-head">
                <h3 id="provider-models-title">模型列表</h3>
                <button type="button" className="secondary small" onClick={() => props.onAddModel(editing.baseURL)}
                  disabled={props.profileLocked || !props.canSaveModel}>＋ 添加模型</button>
              </header>
              {siblings.length
                ? <ul className="model-rows">
                  {siblings.map(profile => <li className="model-row" key={profile.id}>
                    <span className="model-row-main">
                      <strong>{profile.model}</strong>
                      {profile.id === defaultId && <span className="model-badge">默认</span>}
                    </span>
                    <span className="model-row-actions">
                      <button type="button" className="settings-icon-button" aria-label={`编辑模型 ${profile.model}`} title="编辑模型"
                        onClick={() => props.onEditProfile(profile)} disabled={props.savingProfile}>
                        <Icon name="edit" size={14} />
                      </button>
                      <button type="button" className="settings-icon-button danger" aria-label={`删除模型 ${profile.model}`} title="删除模型"
                        onClick={() => props.onDeleteProfile(profile)} disabled={props.profileLocked || !props.canDeleteModel}>
                        <Icon name="trash" size={14} />
                      </button>
                      <button type="button" role="switch" aria-checked={profile.id === defaultId}
                        aria-label={profile.id === defaultId ? `${profile.model} 是默认模型` : `将 ${profile.model} 设为默认模型`}
                        className={`provider-switch ${profile.id === defaultId ? 'on' : ''}`}
                        disabled={props.profileLocked || !props.canSetDefaultModel || profile.id === defaultId}
                        onClick={() => props.onSetDefaultProfile(profile)}>
                        <span className="provider-switch-track"><span className="provider-switch-thumb" /></span>
                      </button>
                    </span>
                  </li>)}
                </ul>
                : <p className="empty-list">这个地址下还没有模型。</p>}
              <p className="help">同一个供应商的其它模型共用这个 API 地址，但每个配置的密钥独立保存，需要重新填写。</p>
            </section>}
        </>
      </div>
    </div>
  </section>
}
