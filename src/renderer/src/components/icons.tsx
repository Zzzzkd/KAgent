import React from 'react'

/* Inline SVG icons: no icon package, no font request (renderer CSP is 'self'). */
export type IconName = 'folder' | 'branch' | 'message' | 'plus' | 'shield' | 'chevron' | 'check' | 'arrow-up' | 'stop'
const iconShapes: Record<IconName, React.ReactNode> = {
  folder: <path d="M2 4.6a1.5 1.5 0 0 1 1.5-1.5h2.7l1.4 1.6h5.4A1.5 1.5 0 0 1 14.5 6.2v6.1a1.5 1.5 0 0 1-1.5 1.5H3.5A1.5 1.5 0 0 1 2 12.3z" />,
  branch: <><circle cx="4.5" cy="3.6" r="1.7" /><circle cx="4.5" cy="12.4" r="1.7" /><circle cx="11.5" cy="3.6" r="1.7" /><path d="M4.5 5.3v5.4M11.5 5.3v1.2a3.2 3.2 0 0 1-3.2 3.2H6.2" /></>,
  message: <path d="M13.4 9.6a1.5 1.5 0 0 1-1.5 1.5H6.5L3 13.6V4.5A1.5 1.5 0 0 1 4.5 3h7.4a1.5 1.5 0 0 1 1.5 1.5z" />,
  plus: <path d="M8 3.2v9.6M3.2 8h9.6" />,
  shield: <><path d="M8 1.9 13.1 3.7v4c0 3.1-2 5.4-5.1 6.4-3.1-1-5.1-3.3-5.1-6.4v-4z" /><path d="m6 8 1.5 1.5L10.2 6.8" /></>,
  chevron: <path d="m4.2 6.2 3.8 3.8 3.8-3.8" />,
  check: <path d="m3.2 8.4 3.2 3.2 6.4-6.4" />,
  'arrow-up': <path d="M8 12.6V3.6M4.4 7.2 8 3.6l3.6 3.6" />,
  stop: <rect x="4.6" y="4.6" width="6.8" height="6.8" rx="1.2" />,
}

export function Icon({ name, size = 14 }: { name: IconName; size?: number }): React.JSX.Element {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{iconShapes[name]}</svg>
}
