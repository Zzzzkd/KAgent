import { describe, expect, it } from 'vitest'
import { modelReadiness, validateProfileInput, type ProfileValidationContext } from '../../src/renderer/src/model-readiness'
import type { ModelProfile } from '../../src/shared/api'

const profile = (over: Partial<ModelProfile> = {}): ModelProfile => ({
  id: 'p1', name: 'DeepSeek', baseURL: 'https://api.deepseek.com', model: 'deepseek-flash',
  hasApiKey: true, keyStatus: 'available', ...over,
})

describe('model preflight', () => {
  it('distinguishes loading, empty, unselected, missing-key and unusable-key states', () => {
    expect(modelReadiness([], '', false).kind).toBe('loading')
    expect(modelReadiness([], '', true).kind).toBe('no-profiles')
    expect(modelReadiness([profile()], '', true).kind).toBe('no-selection')
    expect(modelReadiness([profile({ hasApiKey: false })], 'p1', true).kind).toBe('missing-key')
    expect(modelReadiness([profile({ keyStatus: 'dormant' })], 'p1', true).kind).toBe('key-unavailable')
    expect(modelReadiness([profile({ keyStatus: 'unreadable' })], 'p1', true).kind).toBe('key-unavailable')
    expect(modelReadiness([profile()], 'p1', true)).toEqual({ kind: 'ready' })
  })
  it('keeps actionable guidance in every blocked state', () => {
    for (const state of [
      modelReadiness([], '', false), modelReadiness([], '', true),
      modelReadiness([profile({ hasApiKey: false })], 'p1', true),
    ]) expect('message' in state ? state.message.length : 0).toBeGreaterThan(6)
  })
})

const form = { name: '本地模型', baseURL: 'https://api.example.com/v1', model: 'model-x' }
const context = (over: Partial<ProfileValidationContext> = {}): ProfileValidationContext => ({
  isNew: false, hasApiKey: true, baseURLChanged: false, keyProvided: false, clearKey: false, keyStatus: 'available', ...over,
})

describe('inline profile validation', () => {
  it('accepts a complete valid profile', () => {
    expect(validateProfileInput(form, context())).toEqual({})
  })
  it('reports each missing field separately', () => {
    const errors = validateProfileInput({ name: '', baseURL: 'http://x', model: '' }, context())
    expect(errors.name).toContain('配置名称')
    expect(errors.model).toContain('模型名称')
    expect(errors.baseURL).toContain('HTTPS')
  })
  it('rejects embedded credentials, query and fragments before IPC', () => {
    expect(validateProfileInput({ ...form, baseURL: 'https://u:p@api.example.com/v1' }, context()).baseURL).toContain('凭据')
    expect(validateProfileInput({ ...form, baseURL: 'https://api.example.com/v1?x=1' }, context()).baseURL).toContain('查询参数')
  })
  it('requires a key when creating or changing the API address', () => {
    expect(validateProfileInput(form, context({ isNew: true, hasApiKey: false })).apiKey).toContain('API Key')
    expect(validateProfileInput(form, context({ baseURLChanged: true })).apiKey).toContain('重新输入')
    expect(validateProfileInput(form, context({ baseURLChanged: true, keyProvided: true })).apiKey).toBeUndefined()
    expect(validateProfileInput(form, context({ baseURLChanged: true, clearKey: true })).apiKey).toBeUndefined()
  })
  it('asks for a replacement when the stored key cannot be read', () => {
    expect(validateProfileInput(form, context({ keyStatus: 'dormant' })).apiKey).toContain('重新输入')
    expect(validateProfileInput(form, context({ keyStatus: 'unreadable' })).apiKey).toContain('重新输入')
  })
})
