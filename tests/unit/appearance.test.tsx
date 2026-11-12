// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { KAgentApi } from '../../src/shared/api'
import { applyTheme, useAppearance, type ThemePreference } from '../../src/renderer/src/appearance'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const mounted: Root[] = []
type PreferenceApi = Pick<Partial<KAgentApi>, 'getPreference' | 'setPreference'>

function systemAppearance(dark = false) {
  let matches = dark
  const listeners = new Set<(event: MediaQueryListEvent) => void>()
  const media = {
    get matches() { return matches },
    media: '(prefers-color-scheme: dark)',
    addEventListener: vi.fn((_type: string, listener: (event: MediaQueryListEvent) => void) => listeners.add(listener)),
    removeEventListener: vi.fn((_type: string, listener: (event: MediaQueryListEvent) => void) => listeners.delete(listener)),
  }
  vi.stubGlobal('matchMedia', vi.fn(() => media))
  return {
    listeners,
    change(next: boolean): void {
      matches = next
      const event = new Event('change') as MediaQueryListEvent
      Object.defineProperty(event, 'matches', { value: matches })
      for (const listener of listeners) listener(event)
    },
  }
}

function Harness({ api }: { api?: PreferenceApi }): React.JSX.Element {
  const appearance = useAppearance(api)
  return <div>
    <output data-preference>{appearance.theme}</output>
    <p role="status">{appearance.error}</p>
    {(['light', 'dark', 'system'] as ThemePreference[]).map(theme =>
      <button type="button" key={theme} onClick={() => appearance.setTheme(theme)}>{theme}</button>)}
  </div>
}

async function mount(api?: PreferenceApi): Promise<{ host: HTMLDivElement; root: Root }> {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  mounted.push(root)
  await act(async () => root.render(<React.StrictMode><Harness api={api} /></React.StrictMode>))
  return { host, root }
}

async function choose(host: HTMLElement, theme: ThemePreference): Promise<void> {
  const button = [...host.querySelectorAll('button')].find(item => item.textContent === theme)!
  await act(async () => button.click())
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject })
  return { promise, resolve, reject }
}

afterEach(async () => {
  for (const root of mounted.splice(0)) await act(async () => root.unmount())
  document.body.replaceChildren()
  delete document.documentElement.dataset.theme
  document.documentElement.style.removeProperty('color-scheme')
  vi.unstubAllGlobals()
})

describe('appearance preferences', () => {
  it('applies an explicit choice independently of the system appearance', () => {
    const system = systemAppearance(true)
    applyTheme('light')
    expect(document.documentElement.dataset.theme).toBe('light')
    applyTheme('system')
    expect(document.documentElement.dataset.theme).toBe('dark')
    system.change(false)
    applyTheme('dark')
    expect(document.documentElement.dataset.theme).toBe('dark')
  })

  it('follows system changes until a manual appearance is selected', async () => {
    const system = systemAppearance(false)
    const api = { getPreference: vi.fn(async () => undefined), setPreference: vi.fn(async () => {}) }
    const { host } = await mount(api)
    expect(host.querySelector('[data-preference]')?.textContent).toBe('system')
    expect(document.documentElement.dataset.theme).toBe('light')
    await act(async () => system.change(true))
    expect(document.documentElement.dataset.theme).toBe('dark')
    await choose(host, 'light')
    await act(async () => system.change(false))
    await act(async () => system.change(true))
    expect(document.documentElement.dataset.theme).toBe('light')
    await choose(host, 'system')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(api.setPreference).toHaveBeenLastCalledWith('ui.theme', 'system')
  })

  it('restores a saved appearance without writing it back', async () => {
    systemAppearance(false)
    const api = { getPreference: vi.fn(async () => 'dark'), setPreference: vi.fn(async () => {}) }
    const { host } = await mount(api)
    expect(api.getPreference).toHaveBeenCalledWith('ui.theme')
    expect(host.querySelector('[data-preference]')?.textContent).toBe('dark')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(api.setPreference).not.toHaveBeenCalled()
  })

  it.each([null, 'invalid', true, { theme: 'dark' }])('uses system appearance for an invalid saved preference %j', async value => {
    systemAppearance(true)
    const { host } = await mount({ getPreference: vi.fn(async () => value) })
    expect(host.querySelector('[data-preference]')?.textContent).toBe('system')
    expect(document.documentElement.dataset.theme).toBe('dark')
  })

  it('applies a new choice immediately while saving is still pending', async () => {
    systemAppearance(false)
    const saving = deferred<void>()
    const api = { getPreference: vi.fn(async () => undefined), setPreference: vi.fn(() => saving.promise) }
    const { host } = await mount(api)
    await choose(host, 'dark')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(host.querySelector('[data-preference]')?.textContent).toBe('dark')
    expect(api.setPreference).toHaveBeenCalledWith('ui.theme', 'dark')
    await act(async () => saving.resolve())
  })

  it('keeps the selected appearance and explains a failed save without exposing details', async () => {
    systemAppearance(false)
    const { host } = await mount({ setPreference: vi.fn(async () => { throw new Error('private-path-or-credential') }) })
    await choose(host, 'dark')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(host.querySelector('[role="status"]')?.textContent).toContain('保存失败')
    expect(host.textContent).not.toContain('private-path-or-credential')
  })

  it('still changes the appearance when persistence is unavailable', async () => {
    systemAppearance(false)
    const { host } = await mount()
    await choose(host, 'dark')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(host.querySelector('[role="status"]')?.textContent).toMatch(/无法保存|本次/)
  })

  it('does not let a delayed preference read replace a newer choice', async () => {
    systemAppearance(false)
    const loading = deferred<unknown>()
    const { host } = await mount({ getPreference: vi.fn(() => loading.promise), setPreference: vi.fn(async () => {}) })
    await choose(host, 'light')
    await act(async () => loading.resolve('dark'))
    expect(host.querySelector('[data-preference]')?.textContent).toBe('light')
    expect(document.documentElement.dataset.theme).toBe('light')
  })

  it('saves rapid choices in order and ignores an obsolete save failure', async () => {
    systemAppearance(false)
    const firstSave = deferred<void>()
    const setPreference = vi.fn().mockImplementationOnce(() => firstSave.promise).mockResolvedValue(undefined)
    const { host } = await mount({ setPreference })
    await choose(host, 'dark')
    await choose(host, 'light')
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(setPreference).toHaveBeenCalledTimes(1)
    await act(async () => firstSave.reject(new Error('old failure')))
    expect(setPreference.mock.calls).toEqual([['ui.theme', 'dark'], ['ui.theme', 'light']])
    expect(host.querySelector('[role="status"]')?.textContent).toBe('')
    expect(document.documentElement.dataset.theme).toBe('light')
  })

  it('removes the system listener when the app unmounts', async () => {
    const system = systemAppearance(false)
    const { root } = await mount()
    expect(system.listeners.size).toBe(1)
    await act(async () => root.unmount())
    mounted.splice(mounted.indexOf(root), 1)
    expect(system.listeners.size).toBe(0)
    await act(async () => system.change(true))
    expect(document.documentElement.dataset.theme).toBe('light')
  })
})
