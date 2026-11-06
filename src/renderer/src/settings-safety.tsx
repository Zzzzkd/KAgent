import React from 'react'
import type { Settings, SettingsInput } from '../../shared/api'

// Optional for compatibility with older bridges; absence does not establish readability.
export type DisplaySettings = Omit<Settings, 'apiKeyStatus'> & { apiKeyStatus?: 'available' | 'missing' | 'unreadable' | 'dormant' }

export function canTestConnection(saved: DisplaySettings | null): boolean {
  return saved?.settingsStatus === 'valid'
}

export function keyPlaceholder(settings: DisplaySettings): string {
  if (settings.settingsStatus !== 'valid' || settings.apiKeyStatus === 'dormant' || settings.apiKeyStatus === 'unreadable') return '重新输入密钥或勾选清除'
  return settings.hasApiKey ? '已保存；地址和模型不变时留空保留' : '输入 API Key'
}

export function settingsInput(saved: DisplaySettings | null, draft: DisplaySettings, key: string, clearKey: boolean): SettingsInput {
  if (!saved) throw new Error('请先成功读取已保存设置。')
  if (saved.settingsStatus !== 'valid' && !key && !clearKey) {
    throw new Error('当前配置尚未确认有效，保存前请重新输入密钥或明确勾选清除密钥。')
  }
  if ((saved.apiKeyStatus === 'unreadable' || saved.apiKeyStatus === 'dormant') && !key && !clearKey) {
    throw new Error('当前密钥不可用，保存前请重新输入密钥或明确勾选清除密钥。')
  }
  if ((draft.baseURL !== saved.baseURL || draft.model !== saved.model) && !key && !clearKey) {
    throw new Error('更换模型地址或名称时，请重新输入密钥或明确勾选清除密钥。')
  }
  return { baseURL: draft.baseURL, model: draft.model, ...(clearKey ? { apiKey: '' } : key ? { apiKey: key } : {}) }
}

export function SettingsSafetyNotice({ settings }: { settings: DisplaySettings }): React.JSX.Element {
  return <>
    {settings.settingsStatus === 'fresh' && <p className="settings-warning">尚无已确认的配置。保存前必须重新输入密钥或明确勾选清除。</p>}
    {settings.settingsStatus === 'missing-with-key' && <p className="settings-warning" role="alert">配置文件缺失，但检测到密钥；为避免密钥发送到错误地址，已禁止连接。请检查地址和模型，明确输入替换密钥或勾选清除后保存以恢复配置。</p>}
    {settings.settingsStatus === 'corrupt' && <p className="settings-warning" role="alert">配置文件损坏，已禁止连接。请检查地址和模型，明确输入替换密钥或勾选清除后保存以恢复配置。损坏配置的备份可能包含敏感数据，请妥善保护。</p>}
    {settings.settingsStatus === undefined && <p className="settings-warning">无法确认配置状态。保存前必须重新输入密钥或明确勾选清除。</p>}
    {settings.apiKeyStatus === 'unreadable' && <p className="settings-warning" role="alert">已保存密钥，但当前无法解密读取。保存前必须重新输入密钥或明确勾选清除；连接测试可能失败。</p>}
    {settings.apiKeyStatus === 'dormant' && <p className="settings-warning" role="alert">检测到已保存的加密密钥文件，但系统安全存储当前不可用，无法使用其中的密钥。保存前必须重新输入密钥或明确勾选清除；连接测试可能失败。</p>}
    <p className="help">{settings.settingsStatus !== 'valid' || settings.apiKeyStatus === 'unreadable' || settings.apiKeyStatus === 'dormant' ? '当前状态下必须输入替换密钥或勾选清除，留空不能保存。' : '地址和模型名称不变时，密钥留空表示保留现有状态。'} 勾选清除才会删除。更换地址或模型名称时，必须重新输入密钥或勾选清除，旧密钥不会自动沿用。存储方式：{settings.storageMode === 'encrypted' ? '系统加密' : '仅内存'}。</p>
  </>
}
