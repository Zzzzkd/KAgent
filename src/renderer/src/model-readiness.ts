import type { ModelProfile } from '../../shared/api'

export type Readiness =
  | { kind: 'ready' }
  | { kind: 'loading' | 'no-profiles' | 'no-selection' | 'missing-key' | 'key-unavailable'; message: string }

/**
 * Preflight before a message is sent (P0-6). Without this, the user only learns
 * about a missing key from a low-level provider error after typing a full task.
 */
export function modelReadiness(profiles: ModelProfile[], activeProfileId: string, loaded: boolean): Readiness {
  if (!loaded) return { kind: 'loading', message: '正在读取模型配置…' }
  if (!profiles.length) return { kind: 'no-profiles', message: '尚未配置模型。请先添加一个模型服务并填写密钥。' }
  const active = profiles.find((item) => item.id === activeProfileId)
  if (!active) return { kind: 'no-selection', message: '当前会话还没有选择模型，请在右下角选择一个配置。' }
  if (active.keyStatus === 'unreadable' || active.keyStatus === 'dormant') {
    return { kind: 'key-unavailable', message: '当前模型的密钥暂不可用，请在「模型设置」中重新输入。' }
  }
  if (!active.hasApiKey) return { kind: 'missing-key', message: '当前模型缺少密钥，请在「模型设置」中补充。' }
  return { kind: 'ready' }
}

export interface ProfileFormLike { name: string; baseURL: string; model: string }
export interface ProfileValidationContext {
  isNew: boolean
  hasApiKey: boolean
  baseURLChanged: boolean
  keyProvided: boolean
  clearKey: boolean
  keyStatus?: string
}

/** Field -> inline error. Mirrors the main-process rules but fails locally, before IPC. */
export function validateProfileInput(form: ProfileFormLike, context: ProfileValidationContext): Record<string, string> {
  const errors: Record<string, string> = {}
  if (!form.name.trim()) errors.name = '请填写配置名称。'
  if (!form.model.trim()) errors.model = '请填写模型名称。'
  const url = form.baseURL.trim()
  if (!url) errors.baseURL = '请填写 API 地址。'
  else {
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'https:') errors.baseURL = '仅允许 HTTPS 地址。'
      else if (parsed.username || parsed.password || parsed.search || parsed.hash) errors.baseURL = '地址不能包含凭据、查询参数或片段。'
    } catch { errors.baseURL = '请输入有效的 HTTPS 地址。' }
  }
  const keyHandled = context.keyProvided || context.clearKey
  if (!keyHandled && (!context.isNew && context.baseURLChanged)) {
    errors.apiKey = '更换 API 地址须重新输入密钥，或勾选「明确清除密钥」。'
  } else if (!keyHandled && (context.keyStatus === 'unreadable' || context.keyStatus === 'dormant')) {
    errors.apiKey = '当前密钥不可用，请重新输入或勾选「明确清除密钥」。'
  } else if (!keyHandled && context.isNew && !context.hasApiKey) {
    errors.apiKey = '新建配置需要填写 API Key。'
  }
  return errors
}
