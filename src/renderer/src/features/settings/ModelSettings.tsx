import React from 'react'
import type { ModelConfig, ModelProfile } from '../../../../shared/api'
import { ErrorNote } from '../../error-note'
import { type Issue } from '../../action-state'
import { actionKey, isPending, pendingLabel, type Pending } from '../../action-state'
import { phaseHint, type Phase } from '../../load-phase'

const hostOf = (url: string): string => { try { const u = new URL(url); return u.host + u.pathname.replace(/\/$/, '') } catch { return url } }
const keyLabel = (profile: ModelProfile): string => profile.keyStatus === 'unreadable' ? '密钥不可读'
  : profile.keyStatus === 'dormant' ? '密钥暂不可用' : profile.hasApiKey ? '已设密钥' : '缺少密钥'

export interface ModelSettingsProps {
  dialogRef: React.Ref<HTMLElement>
  editingProfile: ModelProfile | undefined
  modelConfig: ModelConfig | null
  modelProfiles: ModelProfile[]
  editingId: string | null
  profileForm: { name: string; baseURL: string; model: string }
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
  onNewProfile: () => void
  onFormChange: (form: { name: string; baseURL: string; model: string }) => void
  onKeyChange: (key: string) => void
  onClearKeyToggle: (checked: boolean) => void
  onSave: (event: React.FormEvent) => void
  onTest: () => void
  onSetDefault: () => void
  onDelete: () => void
  onDismissSettingsError: () => void
  onRetryLoad: () => void
  onClose: () => void
}

/** The models modal: profile list, edit form and per-profile actions. */
export function ModelSettings(props: ModelSettingsProps): React.JSX.Element {
  return <div className="modal-backdrop" onClick={props.onClose}><section ref={props.dialogRef} tabIndex={-1} className="modal models-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title" onClick={(event) => event.stopPropagation()}>
    <div className="modal-title"><div><p className="eyebrow">PREFERENCES</p><h2 id="settings-title">模型设置</h2><p>可配置多个模型服务，并在每个会话中单独选择。</p></div><button className="close" onClick={props.onClose} aria-label="关闭设置">×</button></div>
    <div className="modal-body">
      {(!props.canListModels || !props.canSaveModel) && <div className="settings-warning">模型设置接口尚未完整接入，当前无法保存配置。</div>}
      {props.modelConfig?.configStatus === 'corrupt' && <div className="settings-warning" role="alert">模型配置文件损坏，已禁止连接。保存任一配置即可重建；损坏文件会先备份，备份可能包含敏感数据，请妥善保护。</div>}
      {props.modelConfig?.configStatus === 'fresh' && <p className="help">首次使用：若已有旧的单模型配置，会自动导入为第一项。新建配置需要填写 API Key。</p>}
      {props.shownSettings && <ErrorNote issue={props.shownSettings} className="modal-alert" onDismiss={props.onDismissSettingsError} />}
      <div className="model-section-head"><h3>已保存的配置 <span>{props.modelProfiles.length}</span></h3><button type="button" className="secondary small" onClick={props.onNewProfile} disabled={props.profileLocked || !props.canSaveModel}>＋ 新建配置</button>{props.modelsPhase === 'error' && <button type="button" className="secondary small" onClick={props.onRetryLoad} disabled={props.loadingSettings}>{props.loadingSettings ? '加载中…' : '重试加载'}</button>}</div>
      <div className="model-list">{props.modelProfiles.length ? props.modelProfiles.map((item) => <button type="button" className={`model-item ${props.editingId === item.id ? 'selected' : ''}`} key={item.id} onClick={() => props.onEditProfile(item)} disabled={props.savingProfile}><span className="model-item-main"><strong>{item.name}</strong><small>{item.model} · {hostOf(item.baseURL)}</small></span><span className="model-item-flags">{item.id === props.modelConfig?.defaultProfileId && <span className="model-badge">默认</span>}<span className={item.hasApiKey && item.keyStatus === 'available' ? 'model-key ok' : 'model-key missing'}>{keyLabel(item)}</span></span></button>) : <p className="empty-list">{phaseHint(props.modelsPhase, true, { loading: '正在加载模型配置…', empty: '暂无模型配置，请先新建。', error: props.modelsError || '模型配置加载失败' })}</p>}</div>
      <form id="model-profile-form" onSubmit={(event) => props.onSave(event)}>
        <h3 className="model-form-title">{props.editingId ? '编辑配置' : '新建配置'}</h3>
        <label>配置名称<input value={props.profileForm.name} onChange={(e) => props.onFormChange({ ...props.profileForm, name: e.target.value })} placeholder="例如 DeepSeek 官方" disabled={props.savingProfile || !props.canSaveModel} aria-invalid={Boolean(props.formErrors.name)} />{props.formErrors.name && <span className="field-error" role="alert">{props.formErrors.name}</span>}</label>
        <label>API 地址<input value={props.profileForm.baseURL} onChange={(e) => props.onFormChange({ ...props.profileForm, baseURL: e.target.value })} placeholder="https://…" disabled={props.savingProfile || !props.canSaveModel} aria-invalid={Boolean(props.formErrors.baseURL)} />{props.formErrors.baseURL && <span className="field-error" role="alert">{props.formErrors.baseURL}</span>}</label>
        <label>模型名称<input value={props.profileForm.model} onChange={(e) => props.onFormChange({ ...props.profileForm, model: e.target.value })} placeholder="例如 deepseek-flash" disabled={props.savingProfile || !props.canSaveModel} aria-invalid={Boolean(props.formErrors.model)} />{props.formErrors.model && <span className="field-error" role="alert">{props.formErrors.model}</span>}</label>
        <label>API Key<input type="password" autoComplete="off" value={props.profileKey} onChange={(e) => props.onKeyChange(e.target.value)} placeholder={props.keyPlaceholder} disabled={props.savingProfile || !props.canSaveModel} aria-invalid={Boolean(props.formErrors.apiKey)} />{props.formErrors.apiKey && <span className="field-error" role="alert">{props.formErrors.apiKey}</span>}</label>
        <label className="check-label"><input type="checkbox" className="inline-check" checked={props.clearProfileKey} onChange={(e) => props.onClearKeyToggle(e.target.checked)} />明确清除密钥</label>
        <p className="help">密钥按配置独立加密存于本机，不会发送到界面。更改 API 地址须重新输入或明确清除密钥；仅改名或模型名不需要。存储方式：{props.modelConfig?.storageMode === 'encrypted' ? '系统加密' : '仅内存'}。</p>
        {props.notice && <p className="success" role="status">{props.notice}</p>}
        <div className="model-actions">
          <button type="button" className="secondary" disabled={props.savingProfile || !props.editingProfile || !props.canTestModel || isPending(props.pending, actionKey.settingsTest(props.editingProfile.id))} onClick={props.onTest}>{pendingLabel(props.pending, actionKey.settingsTest(props.editingProfile?.id ?? ''), '测试此配置', '测试中…')}</button>
          <button type="button" className="secondary" disabled={props.savingProfile || !props.editingProfile || !props.canSetDefaultModel || isPending(props.pending, actionKey.settingsDefault(props.editingProfile.id))} onClick={props.onSetDefault}>{pendingLabel(props.pending, actionKey.settingsDefault(props.editingProfile?.id ?? ''), '设为默认', '设置中…')}</button>
          <button type="button" className="text-danger" disabled={props.savingProfile || !props.editingProfile || !props.canDeleteModel || isPending(props.pending, actionKey.settingsDelete(props.editingProfile.id))} onClick={props.onDelete}>{pendingLabel(props.pending, actionKey.settingsDelete(props.editingProfile?.id ?? ''), '删除', '删除中…')}</button>
        </div>
      </form>
    </div>
    <div className="modal-actions"><button type="button" className="secondary" onClick={props.onClose}>关闭</button><button type="submit" form="model-profile-form" className="primary" disabled={props.savingProfile || !props.canSaveModel} aria-busy={props.savingProfile}>{pendingLabel(props.pending, actionKey.settingsSave, '保存配置', '保存中…')}</button></div>
  </section></div>
}
