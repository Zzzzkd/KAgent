// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { KAgentApi } from '../../src/shared/api'
import { useAppearance } from '../../src/renderer/src/appearance'
import { BUILT_IN_WALLPAPERS, type WallpaperPreference } from '../../src/renderer/src/wallpapers'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
type PreferenceApi = Pick<Partial<KAgentApi>, 'getPreference' | 'setPreference'>
const mounted = new Set<Root>()

function Harness({ api }: { api?: PreferenceApi }): React.JSX.Element {
  const appearance = useAppearance(api)
  return <div>
    <output data-wallpaper>{appearance.wallpaper}</output>
    <output data-theme>{appearance.theme}</output>
    <p role="status">{appearance.error}</p>
    {(['none', ...BUILT_IN_WALLPAPERS.map(item => item.id)] as WallpaperPreference[]).map(value =>
      <button type="button" key={value} data-choice={value} onClick={() => appearance.setWallpaper(value)}>{value}</button>)}
    <button type="button" data-theme-choice onClick={() => appearance.setTheme('dark')}>Dark theme</button>
  </div>
}

async function mount(api?: PreferenceApi): Promise<{ host: HTMLElement; unmount: () => Promise<void> }> {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  mounted.add(root)
  await act(async () => root.render(<React.StrictMode><Harness api={api} /></React.StrictMode>))
  return { host, unmount: async () => {
    await act(async () => root.unmount())
    mounted.delete(root)
    host.remove()
  } }
}

async function choose(host: HTMLElement, wallpaper: WallpaperPreference): Promise<void> {
  await act(async () => host.querySelector<HTMLButtonElement>(`[data-choice="${wallpaper}"]`)!.click())
}

function background(): string {
  return document.documentElement.style.getPropertyValue('--app-wallpaper-image')
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject })
  return { promise, resolve, reject }
}

afterEach(async () => {
  for (const root of mounted) await act(async () => root.unmount())
  mounted.clear()
  document.body.replaceChildren()
  delete document.documentElement.dataset.wallpaper
  delete document.documentElement.dataset.theme
  document.documentElement.style.removeProperty('--app-wallpaper-image')
  document.documentElement.style.removeProperty('color-scheme')
})

describe('wallpaper preferences', () => {
  it('restores a saved built-in wallpaper without writing it back', async () => {
    const api = { getPreference: vi.fn(async (key: string) => key === 'ui.wallpaper' ? 'sage' : 'light'), setPreference: vi.fn(async () => {}) }
    const { host } = await mount(api)
    expect(api.getPreference).toHaveBeenCalledWith('ui.wallpaper')
    expect(host.querySelector('[data-wallpaper]')?.textContent).toBe('sage')
    expect(document.documentElement.dataset.wallpaper).toBe('sage')
    expect(background()).toContain(BUILT_IN_WALLPAPERS.find(item => item.id === 'sage')!.src)
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(api.setPreference).not.toHaveBeenCalled()
  })

  it('persists selection and disabling across a fresh app mount', async () => {
    const values = new Map<string, unknown>()
    const api = {
      getPreference: vi.fn(async (key: string) => values.get(key)),
      setPreference: vi.fn(async (key: string, value: unknown) => { values.set(key, value) }),
    }
    const first = await mount(api)
    await choose(first.host, 'ocean')
    expect(api.setPreference).toHaveBeenLastCalledWith('ui.wallpaper', 'ocean')
    const selectedImage = background()
    expect(selectedImage).not.toBe('')
    await first.unmount()

    const second = await mount(api)
    expect(second.host.querySelector('[data-wallpaper]')?.textContent).toBe('ocean')
    expect(background()).toBe(selectedImage)
    await choose(second.host, 'none')
    expect(api.setPreference).toHaveBeenLastCalledWith('ui.wallpaper', 'none')
    expect(document.documentElement.dataset.wallpaper).toBeUndefined()
    expect(background()).toBe('')
    await second.unmount()

    const third = await mount(api)
    expect(third.host.querySelector('[data-wallpaper]')?.textContent).toBe('none')
    expect(document.documentElement.dataset.wallpaper).toBeUndefined()
    expect(background()).toBe('')
  })

  it.each([undefined, null, 'missing', 'https://example.invalid/image.png', { id: 'mint' }, true])(
    'keeps the plain background for an invalid saved wallpaper %j', async value => {
      const { host } = await mount({ getPreference: vi.fn(async () => value) })
      expect(host.querySelector('[data-wallpaper]')?.textContent).toBe('none')
      expect(document.documentElement.dataset.wallpaper).toBeUndefined()
      expect(background()).toBe('')
    })

  it('keeps the app usable when the saved wallpaper cannot be read', async () => {
    const { host } = await mount({ getPreference: vi.fn(async () => { throw new Error('unavailable storage') }) })
    expect(host.querySelector('[data-wallpaper]')?.textContent).toBe('none')
    expect(background()).toBe('')
    expect(host.textContent).not.toContain('unavailable storage')
  })

  it('applies a choice immediately and saves rapid changes in order despite an old failure', async () => {
    const firstWrite = deferred<void>()
    const setPreference = vi.fn().mockImplementationOnce(() => firstWrite.promise).mockResolvedValue(undefined)
    const { host } = await mount({ setPreference })
    await choose(host, 'mint')
    const firstImage = background()
    expect(firstImage).not.toBe('')
    await choose(host, 'peach')
    expect(document.documentElement.dataset.wallpaper).toBe('peach')
    expect(background()).not.toBe(firstImage)
    expect(setPreference).toHaveBeenCalledTimes(1)
    await act(async () => firstWrite.reject(new Error('obsolete failure')))
    expect(setPreference.mock.calls).toEqual([['ui.wallpaper', 'mint'], ['ui.wallpaper', 'peach']])
    expect(host.querySelector('[role="status"]')?.textContent).toBe('')
    expect(document.documentElement.dataset.wallpaper).toBe('peach')
  })

  it('does not let a delayed read replace a newer wallpaper choice', async () => {
    const read = deferred<unknown>()
    const { host } = await mount({
      getPreference: vi.fn((key: string) => key === 'ui.wallpaper' ? read.promise : Promise.resolve('light')),
      setPreference: vi.fn(async () => {}),
    })
    await choose(host, 'lilac')
    await act(async () => read.resolve('mist'))
    expect(host.querySelector('[data-wallpaper]')?.textContent).toBe('lilac')
    expect(document.documentElement.dataset.wallpaper).toBe('lilac')
  })

  it('restores a delayed theme independently of a newly selected wallpaper', async () => {
    const themeRead = deferred<unknown>()
    const { host } = await mount({
      getPreference: vi.fn((key: string) => key === 'ui.theme' ? themeRead.promise : Promise.resolve(undefined)),
      setPreference: vi.fn(async () => {}),
    })
    await choose(host, 'mint')
    await act(async () => themeRead.resolve('dark'))
    expect(host.querySelector('[data-theme]')?.textContent).toBe('dark')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.documentElement.dataset.wallpaper).toBe('mint')
  })

  it('restores a delayed wallpaper independently of a newly selected theme', async () => {
    const wallpaperRead = deferred<unknown>()
    const api = {
      getPreference: vi.fn((key: string) => key === 'ui.wallpaper' ? wallpaperRead.promise : Promise.resolve('light')),
      setPreference: vi.fn(async () => {}),
    }
    const { host } = await mount(api)
    await act(async () => host.querySelector<HTMLButtonElement>('[data-theme-choice]')!.click())
    await act(async () => wallpaperRead.resolve('mist'))
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.documentElement.dataset.wallpaper).toBe('mist')
    expect(api.setPreference.mock.calls).toEqual([['ui.theme', 'dark']])
  })

  it('retains the current wallpaper and reports a failed save without exposing storage details', async () => {
    const { host } = await mount({ setPreference: vi.fn(async () => { throw new Error('private storage path') }) })
    await choose(host, 'sage')
    expect(document.documentElement.dataset.wallpaper).toBe('sage')
    expect(background()).not.toBe('')
    expect(host.querySelector('[role="status"]')?.textContent).toContain('保存失败')
    expect(host.textContent).not.toContain('private storage path')
  })

  it('still applies the wallpaper when persistence is unavailable', async () => {
    const { host } = await mount()
    await choose(host, 'peach')
    expect(document.documentElement.dataset.wallpaper).toBe('peach')
    expect(background()).not.toBe('')
    expect(host.querySelector('[role="status"]')?.textContent).toMatch(/无法保存|本次/)
  })
})
