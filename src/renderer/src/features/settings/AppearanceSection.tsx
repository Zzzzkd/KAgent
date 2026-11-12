import React from 'react'
import { Icon } from '../../components/icons'
import type { ThemePreference } from '../../appearance'
import { BUILT_IN_WALLPAPERS, type WallpaperPreference } from '../../wallpapers'

const themes: { value: ThemePreference; label: string }[] = [
  { value: 'light', label: '浅色模式' },
  { value: 'dark', label: '深色模式' },
  { value: 'system', label: '跟随系统' },
]

export function AppearanceSection({ theme, onThemeChange, wallpaper, onWallpaperChange, error }: {
  theme: ThemePreference
  onThemeChange: (value: ThemePreference) => void
  wallpaper: WallpaperPreference
  onWallpaperChange: (value: WallpaperPreference) => void
  error: string
}): React.JSX.Element {
  return <section className="settings-section appearance-section" aria-labelledby="settings-appearance-title">
    <header className="settings-head">
      <div className="settings-head-text">
        <h1 id="settings-appearance-title">外观</h1>
      </div>
    </header>

    <div className="appearance-group">
      <h2 id="appearance-theme-title" className="appearance-group-title">主题</h2>
      <div className="appearance-card">
        <div className="appearance-mode-row">
          <div className="appearance-copy">
            <h3 id="appearance-mode-title">明暗模式</h3>
          </div>
          <div className="appearance-options" role="radiogroup" aria-labelledby="appearance-mode-title">
            {themes.map(option => <label className="appearance-option" key={option.value}>
              <input type="radio" name="appearance-theme" value={option.value} checked={theme === option.value}
                onChange={() => onThemeChange(option.value)} />
              <span className={`appearance-preview appearance-preview-${option.value}`} aria-hidden="true">
                <span className="appearance-preview-window">
                  <span className="appearance-preview-sidebar"><i /><i /><i /></span>
                  <span className="appearance-preview-content"><i /><i /><i /></span>
                </span>
                <span className="appearance-preview-check"><Icon name="check" size={12} /></span>
              </span>
              <span className="appearance-option-label">{option.label}</span>
            </label>)}
          </div>
        </div>
      </div>
    </div>
    <div className="appearance-group">
      <h2 id="appearance-wallpaper-title" className="appearance-group-title">壁纸</h2>
      <div className="appearance-card">
        <div className="appearance-wallpapers" role="radiogroup" aria-labelledby="appearance-wallpaper-title">
          <label className="appearance-option">
            <input type="radio" name="appearance-wallpaper" value="none" checked={wallpaper === 'none'}
              onChange={() => onWallpaperChange('none')} />
            <span className="appearance-preview wallpaper-preview wallpaper-preview-none" aria-hidden="true">
              <span className="wallpaper-preview-empty"><Icon name="appearance" size={24} /></span>
              <span className="appearance-preview-check"><Icon name="check" size={12} /></span>
            </span>
            <span className="appearance-option-label">无壁纸</span>
          </label>
          {BUILT_IN_WALLPAPERS.map(option => <label className="appearance-option" key={option.id}>
            <input type="radio" name="appearance-wallpaper" value={option.id} checked={wallpaper === option.id}
              onChange={() => onWallpaperChange(option.id)} />
            <span className="appearance-preview wallpaper-preview" aria-hidden="true">
              <img src={option.src} alt="" draggable={false} />
              <span className="appearance-preview-check"><Icon name="check" size={12} /></span>
            </span>
            <span className="appearance-option-label">{option.label}</span>
          </label>)}
        </div>
      </div>
    </div>
    {error && <p className="settings-warning" role="status">{error}</p>}
  </section>
}
