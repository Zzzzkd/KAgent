import mint from './assets/wallpapers/mint.png'
import mist from './assets/wallpapers/mist.png'
import sage from './assets/wallpapers/sage.png'
import peach from './assets/wallpapers/peach.png'
import ocean from './assets/wallpapers/ocean.png'
import lilac from './assets/wallpapers/lilac.png'

export const BUILT_IN_WALLPAPERS = [
  { id: 'mint', label: '薄荷微光', src: mint },
  { id: 'mist', label: '雾灰', src: mist },
  { id: 'sage', label: '青野', src: sage },
  { id: 'peach', label: '蜜桃', src: peach },
  { id: 'ocean', label: '深海', src: ocean },
  { id: 'lilac', label: '浅紫', src: lilac },
] as const

export type WallpaperPreference = 'none' | (typeof BUILT_IN_WALLPAPERS)[number]['id']

export function isWallpaperPreference(value: unknown): value is WallpaperPreference {
  return value === 'none' || BUILT_IN_WALLPAPERS.some(wallpaper => wallpaper.id === value)
}

export function applyWallpaper(value: WallpaperPreference): void {
  const root = document.documentElement
  const wallpaper = BUILT_IN_WALLPAPERS.find(option => option.id === value)
  if (!wallpaper) {
    delete root.dataset.wallpaper
    root.style.removeProperty('--app-wallpaper-image')
    return
  }
  root.dataset.wallpaper = wallpaper.id
  root.style.setProperty('--app-wallpaper-image', `url("${wallpaper.src}")`)
}
