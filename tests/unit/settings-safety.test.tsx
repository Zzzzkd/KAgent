import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { canTestConnection, keyPlaceholder, settingsInput, SettingsSafetyNotice, type DisplaySettings } from '../../src/renderer/src/settings-safety'

const saved: DisplaySettings = { baseURL: 'https://example.com', model: 'model', hasApiKey: true, apiKeyStatus: 'unreadable', settingsStatus: 'valid', storageMode: 'encrypted' }

describe('settings safety UI', () => {
  it('warns about unreadable existing keys without treating them as absent', () => {
    const html = renderToStaticMarkup(<SettingsSafetyNotice settings={saved} />)
    expect(html).toContain('无法解密读取')
    expect(html).toContain('保存前必须重新输入密钥或明确勾选清除')
    expect(html).not.toContain('留空表示保留')
    expect(() => settingsInput(saved, saved, '', false)).toThrow('保存前请重新输入密钥')
    expect(settingsInput(saved, saved, 'replacement', false).apiKey).toBe('replacement')
    expect(settingsInput(saved, saved, '', true).apiKey).toBe('')
  })
  it('explains dormant encrypted storage and requires replacement or clearing', () => {
    const dormant: DisplaySettings = { ...saved, apiKeyStatus: 'dormant', hasApiKey: false, storageMode: 'memory-only' }
    const html = renderToStaticMarkup(<SettingsSafetyNotice settings={dormant} />)
    expect(html).toContain('已保存的加密密钥文件')
    expect(html).toContain('系统安全存储当前不可用')
    expect(html).toContain('留空不能保存')
    expect(html).not.toContain('留空表示保留')
    expect(() => settingsInput(dormant, dormant, '', false)).toThrow('保存前请重新输入密钥')
    expect(settingsInput(dormant, dormant, 'replacement', false).apiKey).toBe('replacement')
    expect(settingsInput(dormant, dormant, '', true).apiKey).toBe('')
    expect(() => settingsInput(dormant, { ...dormant, model: 'other' }, '', false)).toThrow()
  })
  it('requires explicit recovery for every non-valid or missing settings status', () => {
    for (const status of ['fresh', 'missing-with-key', 'corrupt', undefined] as const) {
      const config: DisplaySettings = { ...saved, apiKeyStatus: 'available', settingsStatus: status }
      const html = renderToStaticMarkup(<SettingsSafetyNotice settings={config} />)
      expect(canTestConnection(config)).toBe(false)
      expect(keyPlaceholder(config)).toContain('重新输入密钥')
      expect(html).toContain('留空不能保存')
      expect(html).not.toContain('留空表示保留')
      expect(() => settingsInput(config, config, '', false)).toThrow('尚未确认有效')
      expect(settingsInput(config, config, 'replacement', false).apiKey).toBe('replacement')
      expect(settingsInput(config, config, '', true).apiKey).toBe('')
      if (status === 'missing-with-key' || status === 'corrupt') expect(html).toContain('已禁止连接')
      if (status === 'corrupt') expect(html).toContain('备份可能包含敏感数据')
    }
  })
  it('requires an explicit key or clear for model and address changes, even when no key exists', () => {
    const available = { ...saved, apiKeyStatus: 'available' as const }
    expect(canTestConnection(available)).toBe(true)
    expect(canTestConnection(null)).toBe(false)
    expect(keyPlaceholder(available)).toContain('留空保留')
    expect(settingsInput(available, available, '', false)).not.toHaveProperty('apiKey')
    expect(renderToStaticMarkup(<SettingsSafetyNotice settings={available} />)).toContain('留空表示保留')
    for (const changed of [{ ...available, model: 'other' }, { ...available, baseURL: 'https://other.example' }]) {
      expect(() => settingsInput(available, changed, '', false)).toThrow('重新输入密钥')
      expect(settingsInput(available, changed, 'new-key', false).apiKey).toBe('new-key')
      expect(settingsInput(available, changed, '', true).apiKey).toBe('')
    }
    const missing = { ...saved, hasApiKey: false, apiKeyStatus: 'missing' as const }
    expect(() => settingsInput(missing, { ...missing, model: 'other' }, '', false)).toThrow()
    expect(settingsInput(missing, { ...missing, model: 'other' }, '', true).apiKey).toBe('')
    expect(() => settingsInput(null, saved, '', false)).toThrow('读取')
  })
})
