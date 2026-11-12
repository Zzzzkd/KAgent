import React, { useEffect, useRef, useState } from 'react'
import { REASONING_EFFORTS, REASONING_EFFORT_LABELS, type ModelConfig, type ModelProfile, type ModelProfileInput, type ReasoningEffort, type ReasoningEffortFormat } from '../../../../shared/api'
import { ErrorNote } from '../../error-note'
import { actionKey, isPending, pendingLabel, type Issue, type Pending } from '../../action-state'
import type { Phase } from '../../load-phase'
import { isDismissKey, isTabKey, tabTarget } from '../../dialog-focus'
import { Icon } from '../../components/icons'
import { useConfirm } from '../../components/ConfirmProvider'
import { AddProviderDialog } from './AddProviderDialog'
import { ProviderIcon } from './ProviderIcon'

const keyReady = (profile: ModelProfile): boolean => profile.hasApiKey && profile.keyStatus === 'available'
const keyIssue = (profile: ModelProfile): string => profile.keyStatus === 'unreadable' ? '密钥无法读取，请重新填写。'
  : profile.keyStatus === 'dormant' ? '密钥暂不可用，请重新填写。' : '请填写 API Key。'

export interface ProfileForm {
  name: string
  baseURL: string
  model: string
  reasoningEffort: ReasoningEffort
  effortFormat: ReasoningEffortFormat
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

/** One list of saved models, with connection details for the selected model. */
export function ModelSettingsSection(props: ModelSettingsSectionProps): React.JSX.Element {
  const confirm = useConfirm()
  const mounted = useRef(true)
  const [addOpen, setAddOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [keyVisible, setKeyVisible] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  const editing = props.editingProfile
  const defaultId = props.modelConfig?.defaultProfileId ?? null
  const isDefault = editing?.id === defaultId
  const hasUnsavedChanges = Boolean(editing && (props.profileForm.name !== editing.name || props.profileForm.baseURL !== editing.baseURL
    || props.profileForm.model !== editing.model || props.profileForm.reasoningEffort !== (editing.reasoningEffort ?? 'auto')
    || props.profileForm.effortFormat !== (editing.effortFormat ?? 'flat') || props.profileKey || props.clearProfileKey))
  const busy = props.profileLocked || props.modelProfiles.some(profile =>
    [actionKey.settingsTest(profile.id), actionKey.settingsDefault(profile.id), actionKey.settingsDelete(profile.id)]
      .some(key => isPending(props.pending, key)))
  const fieldLocked = busy || !props.canSaveModel
  const needsKey = Boolean(editing && !keyReady(editing) && !props.profileKey && !props.clearProfileKey)
  const canSubmit = hasUnsavedChanges || props.modelConfig?.configStatus === 'corrupt'

  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => { setKeyVisible(false); setMenuOpen(false) }, [props.editingId])
  useEffect(() => { if (props.savingProfile) setKeyVisible(false) }, [props.savingProfile])
  useEffect(() => {
    if (!menuOpen) return
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus()
    const onPointerDown = (event: PointerEvent): void => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [menuOpen])

  function closeMenu(): void { setMenuOpen(false); menuButtonRef.current?.focus() }
  function onMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    event.stopPropagation()
    if (isDismissKey(event.key, event.nativeEvent.isComposing)) { event.preventDefault(); closeMenu(); return }
    if (!isTabKey(event.key) && !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : tabTarget(items.indexOf(document.activeElement as HTMLElement), items.length, event.key === 'ArrowUp' || (event.key === 'Tab' && event.shiftKey))
    event.preventDefault()
    if (next !== null) items[next]?.focus()
  }
  async function selectProfile(profile: ModelProfile): Promise<void> {
    if (profile.id === props.editingId) return
    if (hasUnsavedChanges && !await confirm({
      title: '放弃未保存的修改？',
      description: `当前模型的修改尚未保存。放弃后将切换到“${profile.name}”。`,
      confirmLabel: '放弃修改', cancelLabel: '继续编辑', tone: 'danger', icon: 'edit',
    })) return
    if (!mounted.current) return
    props.onEditProfile(profile)
  }
  async function addModel(): Promise<void> {
    if (hasUnsavedChanges && !await confirm({
      title: '放弃未保存的修改？',
      description: '当前模型的修改尚未保存。放弃后将打开添加模型。',
      confirmLabel: '放弃修改', cancelLabel: '继续编辑', tone: 'danger', icon: 'edit',
    })) return
    if (!mounted.current) return
    if (editing && hasUnsavedChanges) props.onEditProfile(editing)
    setAddOpen(true)
  }

  return <section className="settings-section model-settings-section" aria-labelledby="settings-models-title">
    <header className="settings-head">
      <h1 id="settings-models-title">模型设置</h1>
      <div className="settings-head-actions">
        <button type="button" className="primary" onClick={addModel} disabled={busy || !props.canSaveModel}>
          <Icon name="plus" size={16} />添加模型
        </button>
      </div>
    </header>

    {(!props.canListModels || !props.canSaveModel) && <div className="settings-warning" role="alert">模型配置暂不可用，请重启应用。</div>}
    {props.modelConfig?.configStatus === 'corrupt' && <div className="settings-warning" role="alert">配置已损坏，保存模型可重建。原文件会备份，请妥善保管其中的密钥。</div>}
    {props.shownSettings && <ErrorNote issue={props.shownSettings} className="settings-alert" onDismiss={props.onDismissSettingsError} />}
    {addOpen && <AddProviderDialog onClose={() => setAddOpen(false)} onSave={props.onQuickSave} />}

    {props.modelProfiles.length > 0 ? <div className="provider-card">
      <nav className="provider-column" aria-label="已添加的模型">
        <div className="provider-list">
          <p className="provider-list-title">已添加</p>
          {props.modelProfiles.map(profile => <button type="button" key={profile.id}
            className={`provider-item ${profile.id === props.editingId ? 'selected' : ''}`}
            aria-current={profile.id === props.editingId ? 'true' : undefined}
            title={`${profile.name} · ${profile.model}`}
            onClick={() => void selectProfile(profile)} disabled={busy}>
            <ProviderIcon name={profile.name} baseURL={profile.baseURL} size="small" />
            <span className="provider-item-main"><strong>{profile.name}</strong><small>{profile.model}</small></span>
            <span className="provider-item-status">
              {profile.id === defaultId && <span className="provider-default-badge">默认</span>}
              {!keyReady(profile) && <span className="provider-key-warning" role="img" aria-label={keyIssue(profile)} title={keyIssue(profile)}><Icon name="alert" size={14} /></span>}
            </span>
          </button>)}
        </div>
      </nav>

      {editing ? <div className="provider-detail">
        <header className="provider-detail-head">
          <ProviderIcon name={editing.name} baseURL={editing.baseURL} size="medium" />
          <h2 title={editing.name}>{editing.name}</h2>
          <div className="provider-detail-actions">
            {!isDefault && <button type="button" className="provider-text-button" disabled={busy || hasUnsavedChanges || !props.canSetDefaultModel}
              onClick={() => props.onSetDefaultProfile(editing)}>
              {pendingLabel(props.pending, actionKey.settingsDefault(editing.id), '设为默认', '设置中…')}
            </button>}
            <div className="provider-menu" ref={menuRef}>
              <button type="button" ref={menuButtonRef} className="settings-icon-button" aria-label="更多操作" aria-haspopup="menu" aria-expanded={menuOpen}
                disabled={busy} onClick={() => setMenuOpen(open => !open)}><Icon name="more" size={16} /></button>
              {menuOpen && <div className="provider-menu-list" role="menu" aria-label="更多操作" onKeyDown={onMenuKeyDown}>
                <button type="button" role="menuitem" disabled={busy || hasUnsavedChanges}
                  onClick={() => { closeMenu(); props.onRetryLoad() }}><Icon name="refresh" size={15} />重新加载</button>
                <button type="button" role="menuitem" className="danger" disabled={busy || !props.canDeleteModel}
                  onClick={() => { closeMenu(); props.onDeleteProfile(editing) }}><Icon name="trash" size={15} />删除模型</button>
              </div>}
            </div>
          </div>
        </header>

        <form className="provider-form" id="model-profile-form" onSubmit={event => { if (!fieldLocked && canSubmit) props.onSaveProfile(event); else event.preventDefault() }}>
          <div className="provider-field">
            <label className="provider-field-label" htmlFor="provider-model">模型</label>
            <input id="provider-model" value={props.profileForm.model} spellCheck={false}
              onChange={event => props.onFormChange({ ...props.profileForm, model: event.target.value })}
              placeholder="输入模型 ID" disabled={fieldLocked} aria-invalid={Boolean(props.formErrors.model)}
              aria-describedby={props.formErrors.model ? 'provider-model-error' : undefined} />
            {props.formErrors.model && <span id="provider-model-error" className="field-error" role="alert">{props.formErrors.model}</span>}
          </div>
          <div className="provider-field">
            <label className="provider-field-label" htmlFor="provider-base-url">API 地址</label>
            <input id="provider-base-url" value={props.profileForm.baseURL} spellCheck={false}
              onChange={event => props.onFormChange({ ...props.profileForm, baseURL: event.target.value })}
              placeholder="https://api.example.com/v1" disabled={fieldLocked} aria-invalid={Boolean(props.formErrors.baseURL)}
              aria-describedby={props.formErrors.baseURL ? 'provider-url-error' : undefined} />
            {props.formErrors.baseURL && <span id="provider-url-error" className="field-error" role="alert">{props.formErrors.baseURL}</span>}
          </div>
          <div className="provider-field">
            <label className="provider-field-label" htmlFor="provider-key">API Key</label>
            <div className="provider-field-with-action">
              <input id="provider-key" type={keyVisible ? 'text' : 'password'} autoComplete="off" spellCheck={false} value={props.profileKey}
                onChange={event => props.onKeyChange(event.target.value)} placeholder={props.clearProfileKey ? '保存后清除密钥' : props.keyPlaceholder}
                disabled={fieldLocked} aria-invalid={Boolean(props.formErrors.apiKey)}
                aria-describedby={props.formErrors.apiKey || needsKey ? 'provider-key-error' : undefined} />
              <button type="button" className="provider-field-action" aria-label={keyVisible ? '隐藏 API Key' : '显示 API Key'}
                title={keyVisible ? '隐藏 API Key' : '显示 API Key'} disabled={fieldLocked}
                onClick={() => setKeyVisible(visible => !visible)}><Icon name={keyVisible ? 'eye-off' : 'eye'} size={16} /></button>
            </div>
            {(props.formErrors.apiKey || needsKey) && <span id="provider-key-error" className="field-error" role="alert">{props.formErrors.apiKey || keyIssue(editing)}</span>}
          </div>

          <details className="provider-advanced" key={editing.id} open={props.formErrors.name ? true : undefined}>
            <summary><Icon name="chevron-right" size={14} />高级设置</summary>
            <div className="provider-advanced-fields">
              <div className="provider-field">
                <label className="provider-field-label" htmlFor="provider-name">显示名称</label>
                <input id="provider-name" value={props.profileForm.name}
                  onChange={event => props.onFormChange({ ...props.profileForm, name: event.target.value })}
                  placeholder="为模型命名" disabled={fieldLocked} aria-invalid={Boolean(props.formErrors.name)}
                  aria-describedby={props.formErrors.name ? 'provider-name-error' : undefined} />
                {props.formErrors.name && <span id="provider-name-error" className="field-error" role="alert">{props.formErrors.name}</span>}
              </div>
              <div className="provider-field">
                <label className="provider-field-label" htmlFor="provider-effort">推理强度</label>
                <select id="provider-effort" value={props.profileForm.reasoningEffort ?? 'auto'}
                  onChange={event => props.onFormChange({ ...props.profileForm, reasoningEffort: event.target.value as ReasoningEffort })} disabled={fieldLocked}>
                  {REASONING_EFFORTS.map(value => <option key={value} value={value}>{REASONING_EFFORT_LABELS[value]}</option>)}
                </select>
              </div>
              <div className="provider-field">
                <label className="provider-field-label" htmlFor="provider-effort-format">推理参数格式</label>
                <select id="provider-effort-format" value={props.profileForm.effortFormat ?? 'flat'}
                  onChange={event => props.onFormChange({ ...props.profileForm, effortFormat: event.target.value as ReasoningEffortFormat })} disabled={fieldLocked}>
                  <option value="flat">reasoning_effort</option><option value="nested">reasoning.effort</option>
                </select>
              </div>
              <label className="check-label"><input type="checkbox" className="inline-check" checked={props.clearProfileKey}
                disabled={fieldLocked} onChange={event => props.onClearKeyToggle(event.target.checked)} />清除已保存的密钥</label>
            </div>
          </details>

          <footer className="provider-actions">
            <button type="button" className="secondary" disabled={busy || hasUnsavedChanges || !props.canTestModel || !keyReady(editing)}
              title={hasUnsavedChanges ? '请先保存配置再测试' : undefined} onClick={() => props.onTestProfile(editing)}
              aria-busy={isPending(props.pending, actionKey.settingsTest(editing.id))}>
              {pendingLabel(props.pending, actionKey.settingsTest(editing.id), '测试连接', '测试中…')}
            </button>
            <div className="provider-save-actions">
              {hasUnsavedChanges && <button type="button" className="provider-text-button" disabled={busy} onClick={() => { setKeyVisible(false); props.onEditProfile(editing) }}>取消</button>}
              <button type="submit" className="primary" disabled={fieldLocked || !canSubmit} aria-busy={props.savingProfile}>
                {pendingLabel(props.pending, actionKey.settingsSave, '保存', '保存中…')}
              </button>
            </div>
          </footer>
        </form>
      </div> : <div className="provider-empty" role="status">选择一个模型以编辑配置</div>}
    </div> : <div className="provider-empty">
      <span className="provider-empty-icon"><Icon name="cube" size={28} /></span>
      {props.modelsPhase === 'loading' ? <p role="status">正在加载模型…</p>
        : props.modelsPhase === 'error' ? <><p role="alert">{props.modelsError || '模型加载失败'}</p><button type="button" className="secondary" onClick={props.onRetryLoad} disabled={props.loadingSettings}>重新加载</button></>
          : <><h2>添加第一个模型</h2><button type="button" className="secondary" onClick={addModel} disabled={busy || !props.canSaveModel}><Icon name="plus" size={16} />添加模型</button></>}
    </div>}
  </section>
}
