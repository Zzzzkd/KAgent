import { useLayoutEffect, useState } from 'react'

export const SIDEBAR_MIN_WIDTH = 200
export const SIDE_PANEL_MIN_WIDTH = 280
const CONVERSATION_MIN_WIDTH = 400
const SIDEBAR_MAX_WIDTH = 440
const SIDE_PANEL_MAX_WIDTH = 880
const OVERLAY_BREAKPOINT = 1100

const clamp = (value: number, min: number, max: number): number => Math.round(Math.max(min, Math.min(value, max)))

export function panelWidths(viewport: number, sidebarCollapsed: boolean, sidePanelOpen: boolean,
  preferred: { sidebar: number | null; sidePanel: number | null }) {
  const overlay = viewport <= OVERLAY_BREAKPOINT
  const sidebarDefault = viewport <= 700 ? SIDEBAR_MIN_WIDTH : viewport <= 900 ? 210 : 248
  const sidebarLimit = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH,
    viewport - CONVERSATION_MIN_WIDTH - (sidePanelOpen && !overlay ? SIDE_PANEL_MIN_WIDTH : 0)))
  const sidebar = clamp(preferred.sidebar ?? sidebarDefault, SIDEBAR_MIN_WIDTH, sidebarLimit)
  const available = viewport - (sidebarCollapsed ? 0 : sidebar)
  const sidePanelMax = Math.max(SIDE_PANEL_MIN_WIDTH, Math.min(SIDE_PANEL_MAX_WIDTH,
    available - (overlay ? 16 : CONVERSATION_MIN_WIDTH)))
  const sidePanelDefault = overlay ? Math.min(700, available - 16) : Math.max(560, viewport * 0.48)
  const sidePanel = clamp(preferred.sidePanel ?? sidePanelDefault, SIDE_PANEL_MIN_WIDTH, sidePanelMax)
  const sidebarMax = Math.max(SIDEBAR_MIN_WIDTH, Math.min(sidebarLimit,
    viewport - CONVERSATION_MIN_WIDTH - (sidePanelOpen && !overlay ? sidePanel : 0)))
  return { sidebar, sidePanel, sidebarMax, sidePanelMax }
}

/** Keep both pages and the prompt gutter on the same sidebar width. */
export function usePanelWidths(sidebarCollapsed: boolean, sidePanelOpen: boolean) {
  const [viewport, setViewport] = useState(() => window.innerWidth)
  const [preferred, setPreferred] = useState<{ sidebar: number | null; sidePanel: number | null }>({ sidebar: null, sidePanel: null })
  const widths = panelWidths(viewport, sidebarCollapsed, sidePanelOpen, preferred)

  useLayoutEffect(() => {
    const update = (): void => setViewport(window.innerWidth)
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])

  useLayoutEffect(() => {
    const style = document.documentElement.style
    const sidebar = style.getPropertyValue('--sidebar-width')
    const sidePanel = style.getPropertyValue('--side-panel-width')
    return () => {
      if (sidebar) style.setProperty('--sidebar-width', sidebar)
      else style.removeProperty('--sidebar-width')
      if (sidePanel) style.setProperty('--side-panel-width', sidePanel)
      else style.removeProperty('--side-panel-width')
    }
  }, [])

  useLayoutEffect(() => {
    document.documentElement.style.setProperty('--sidebar-width', `${widths.sidebar}px`)
    document.documentElement.style.setProperty('--side-panel-width', `${widths.sidePanel}px`)
  }, [widths.sidebar, widths.sidePanel])

  return {
    ...widths,
    resizeSidebar: (width: number): void => setPreferred(current => ({ ...current, sidebar: clamp(width, SIDEBAR_MIN_WIDTH, widths.sidebarMax) })),
    resizeSidePanel: (width: number): void => setPreferred(current => ({ ...current, sidePanel: clamp(width, SIDE_PANEL_MIN_WIDTH, widths.sidePanelMax) })),
  }
}
