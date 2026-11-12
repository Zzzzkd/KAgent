import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KAgentApi } from '../../shared/api'
import { applyWallpaper, isWallpaperPreference, type WallpaperPreference } from './wallpapers'

export type ThemePreference = 'light' | 'dark' | 'system'
type AppearanceApi = Pick<Partial<KAgentApi>, 'getPreference' | 'setPreference'>
const THEME_KEY = 'ui.theme'
const WALLPAPER_KEY = 'ui.wallpaper'
const DARK_QUERY = '(prefers-color-scheme: dark)'

function isTheme(value: unknown): value is ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system'
}

/** Run before the first render as well as on changes, so every surface agrees. */
export function applyTheme(preference: ThemePreference): void {
  const dark = preference === 'dark' || (preference === 'system' && window.matchMedia?.(DARK_QUERY).matches)
  const resolved = dark ? 'dark' : 'light'
  document.documentElement.dataset.theme = resolved
  document.documentElement.style.colorScheme = resolved
}

function useAppearancePreference<T extends string>(
  api: AppearanceApi | undefined, key: string, fallback: T,
  isValid: (value: unknown) => value is T, apply: (value: T) => void,
): { value: T; setValue: (value: T) => void; error: string } {
  const [value, setPreference] = useState<T>(fallback)
  const [error, setError] = useState('')
  const revision = useRef(0)
  const saveQueue = useRef(Promise.resolve())

  useLayoutEffect(() => { apply(value) }, [apply, value])

  useEffect(() => {
    if (!api?.getPreference) return
    let active = true
    const loadedRevision = revision.current
    void api.getPreference(key).then(saved => {
      if (active && loadedRevision === revision.current && isValid(saved)) setPreference(saved)
    }).catch(() => { /* Keep the default when the preference cannot be read. */ })
    return () => { active = false }
  }, [api, key, isValid])

  const setValue = useCallback((next: T): void => {
    const savedRevision = ++revision.current
    apply(next)
    setPreference(next)
    setError('')
    if (!api?.setPreference) {
      setError('外观仅在本次使用中生效，当前无法保存此偏好。')
      return
    }
    // Keep fast changes in order, including changes made while a write is pending.
    saveQueue.current = saveQueue.current
      .then(() => api.setPreference!(key, next))
      .catch(() => {
        if (savedRevision === revision.current)
          setError('外观保存失败，本次使用仍然生效。请重新选择以重试。')
      })
  }, [api, key, apply])

  return { value, setValue, error }
}

export function useAppearance(api?: AppearanceApi): {
  theme: ThemePreference
  setTheme: (value: ThemePreference) => void
  wallpaper: WallpaperPreference
  setWallpaper: (value: WallpaperPreference) => void
  error: string
} {
  const theme = useAppearancePreference(api, THEME_KEY, 'system', isTheme, applyTheme)
  const wallpaper = useAppearancePreference(api, WALLPAPER_KEY, 'none', isWallpaperPreference, applyWallpaper)

  useLayoutEffect(() => {
    if (theme.value !== 'system') return
    const media = window.matchMedia?.(DARK_QUERY)
    if (!media) return
    const changed = (): void => { applyTheme('system') }
    media.addEventListener('change', changed)
    return () => { media.removeEventListener('change', changed) }
  }, [theme.value])

  return {
    theme: theme.value, setTheme: theme.setValue,
    wallpaper: wallpaper.value, setWallpaper: wallpaper.setValue,
    error: [theme.error, wallpaper.error].filter(Boolean).filter((message, index, messages) => messages.indexOf(message) === index).join(' '),
  }
}
