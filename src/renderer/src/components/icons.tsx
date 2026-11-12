import React from 'react'

/* Inline SVG icons: no icon package, no font request (renderer CSP is 'self'). */
export type IconName =
  | 'folder' | 'folder-open' | 'branch' | 'message' | 'plus' | 'shield' | 'chevron' | 'check' | 'arrow-up' | 'arrow-down' | 'stop'
  | 'search' | 'settings' | 'appearance' | 'panel' | 'panel-right' | 'lock' | 'chevron-right' | 'copy' | 'clock' | 'globe'
  | 'remote' | 'bell' | 'user' | 'file' | 'trash' | 'pin' | 'archive' | 'mic' | 'share' | 'terminal'
  | 'arrow-left' | 'cube' | 'refresh' | 'more' | 'edit' | 'eye' | 'eye-off' | 'alert' | 'x' | 'sliders' | 'image' | 'paperclip' | 'brain' | 'zoom-in' | 'zoom-out' | 'fit'
const iconShapes: Record<IconName, React.ReactNode> = {
  terminal: <><rect x="2" y="2.8" width="12" height="10.4" rx="2" /><path d="m4.5 6 2 2-2 2M8.5 10h3" /></>,
  appearance: <><circle cx="8" cy="8" r="5.4" /><path d="M8 2.6a5.4 5.4 0 0 1 0 10.8z" fill="currentColor" stroke="none" /></>,
  'panel-right': <><rect x="2" y="2.8" width="12" height="10.4" rx="2" /><path d="M9.8 2.8v10.4" /></>,
  folder: <path d="M2 4.6a1.5 1.5 0 0 1 1.5-1.5h2.7l1.4 1.6h5.4A1.5 1.5 0 0 1 14.5 6.2v6.1a1.5 1.5 0 0 1-1.5 1.5H3.5A1.5 1.5 0 0 1 2 12.3z" />,
  'folder-open': <><path d="M2 12.3V4.6a1.5 1.5 0 0 1 1.5-1.5h2.7l1.4 1.6h5.4A1.5 1.5 0 0 1 14.5 6.2" /><path d="m2 12.3 1.5-4.7h11l-1.4 4.7a2 2 0 0 1-1.9 1.5H3.5A1.5 1.5 0 0 1 2 12.3Z" /></>,
  branch: <><circle cx="4.5" cy="3.6" r="1.7" /><circle cx="4.5" cy="12.4" r="1.7" /><circle cx="11.5" cy="3.6" r="1.7" /><path d="M4.5 5.3v5.4M11.5 5.3v1.2a3.2 3.2 0 0 1-3.2 3.2H6.2" /></>,
  message: <path d="M13.4 9.6a1.5 1.5 0 0 1-1.5 1.5H6.5L3 13.6V4.5A1.5 1.5 0 0 1 4.5 3h7.4a1.5 1.5 0 0 1 1.5 1.5z" />,
  brain: <><path d="M8 3.5a2 2 0 0 0-3.8-.8 2.7 2.7 0 0 0-2 4.1 2.8 2.8 0 0 0 .5 4.8A2.4 2.4 0 0 0 8 12.8V3.5ZM8 3.5a2 2 0 0 1 3.8-.8 2.7 2.7 0 0 1 2 4.1 2.8 2.8 0 0 1-.5 4.8A2.4 2.4 0 0 1 8 12.8" /><path d="M4.2 2.7v2M11.8 2.7v2M2.2 6.8l1.6.5M13.8 6.8l-1.6.5M5 9.2c1 .3 1.3 1.3 1 2.1M11 9.2c-1 .3-1.3 1.3-1 2.1" /></>,
  plus: <path d="M8 3.2v9.6M3.2 8h9.6" />,
  paperclip: <path d="m5.8 9.8 4.9-4.9a1.4 1.4 0 0 1 2 2l-6 6a2.8 2.8 0 0 1-4-4l6.4-6.4a2.1 2.1 0 0 1 3 3l-6.2 6.2" />,
  shield: <><path d="M8 1.9 13.1 3.7v4c0 3.1-2 5.4-5.1 6.4-3.1-1-5.1-3.3-5.1-6.4v-4z" /><path d="m6 8 1.5 1.5L10.2 6.8" /></>,
  chevron: <path d="m4.2 6.2 3.8 3.8 3.8-3.8" />,
  'chevron-right': <path d="m6.2 3.8 4.2 4.2-4.2 4.2" />,
  check: <path d="m3.2 8.4 3.2 3.2 6.4-6.4" />,
  'arrow-up': <path d="M8 12.6V3.6M4.4 7.2 8 3.6l3.6 3.6" />,
  'arrow-down': <path d="M8 3.4v9M4.4 8.8 8 12.4l3.6-3.6" />,
  stop: <rect x="4" y="4" width="8" height="8" rx="1.2" />,
  image: <><rect x="2" y="2.5" width="12" height="11" rx="1.5" /><circle cx="5.4" cy="6" r="1.1" /><path d="m3 12 3.3-3.5 2.2 2 1.6-1.7 2.9 3.2" /></>,
  search: <><circle cx="7.1" cy="7.1" r="4.1" /><path d="m10.2 10.2 3.1 3.1" /></>,
  'zoom-in': <><circle cx="6.8" cy="6.8" r="4.6" /><path d="m10.2 10.2 3.5 3.5M4.5 6.8h4.6M6.8 4.5v4.6" /></>,
  'zoom-out': <><circle cx="6.8" cy="6.8" r="4.6" /><path d="m10.2 10.2 3.5 3.5M4.5 6.8h4.6" /></>,
  fit: <><path d="M6 2.5H2.5V6M10 2.5h3.5V6M2.5 10v3.5H6M13.5 10v3.5H10" /><rect x="5.2" y="5.2" width="5.6" height="5.6" rx=".6" /></>,
  settings: <><circle cx="8" cy="8" r="2.1" /><path d="M8 1.9v1.6M8 12.5v1.6M1.9 8h1.6M12.5 8h1.6M3.8 3.8l1.1 1.1M11.1 11.1l1.1 1.1M12.2 3.8l-1.1 1.1M4.9 11.1l-1.1 1.1" /></>,
  panel: <><rect x="2.2" y="3.2" width="11.6" height="9.6" rx="1.6" /><path d="M6.4 3.2v9.6" /></>,
  lock: <><rect x="3.4" y="7" width="9.2" height="6.4" rx="1.4" /><path d="M5.6 7V5.2a2.4 2.4 0 0 1 4.8 0V7" /></>,
  copy: <><rect x="5.4" y="5.4" width="8" height="8" rx="1.4" /><path d="M10.6 5.4V4a1.4 1.4 0 0 0-1.4-1.4H4a1.4 1.4 0 0 0-1.4 1.4v5.2A1.4 1.4 0 0 0 4 10.6h1.4" /></>,
  clock: <><circle cx="8" cy="8" r="5.4" /><path d="M8 5.2V8l2 1.4" /></>,
  globe: <><circle cx="8" cy="8" r="5.4" /><path d="M2.6 8h10.8M8 2.6a8 8 0 0 1 0 10.8 8 8 0 0 1 0-10.8z" /></>,
  remote: <><circle cx="8" cy="8" r="2.1" /><path d="M4.6 4.6a4.8 4.8 0 0 0 0 6.8M11.4 11.4a4.8 4.8 0 0 0 0-6.8M2.4 2.4a8 8 0 0 0 0 11.2M13.6 13.6a8 8 0 0 0 0-11.2" /></>,
  bell: <><path d="M4.2 11.2h7.6l-.9-1.4V7.1a2.9 2.9 0 0 0-5.8 0v2.7z" /><path d="M6.7 13a1.4 1.4 0 0 0 2.6 0" /></>,
  user: <><circle cx="8" cy="5.4" r="2.6" /><path d="M3.4 13.2a4.6 4.6 0 0 1 9.2 0" /></>,
  file: <><path d="M4 2.6h4.6l3.4 3.4v7.4H4z" /><path d="M8.6 2.6V6h3.4" /></>,
  trash: <><path d="M3 4.3h10M6.2 4.3V2.8h3.6v1.5M4 4.3l.6 8.2a.9.9 0 0 0 .9.8h5a.9.9 0 0 0 .9-.8l.6-8.2M6.6 6.6v4.2M9.4 6.6v4.2" /></>,
  pin: <g transform="rotate(40 8 8)"><path d="M5.3 2.5h5.4M6 2.5v4.2L4.5 9v1h7V9L10 6.7V2.5M8 10v3.5" /></g>,
  archive: <><rect x="2.6" y="3.2" width="10.8" height="3" rx="1" /><path d="M4 6.2v6.2h8V6.2M6.6 8.6h2.8" /></>,
  mic: <><rect x="6" y="2.4" width="4" height="6.6" rx="2" /><path d="M4.4 7.6a3.6 3.6 0 0 0 7.2 0M8 11.2v2.4" /></>,
  share: <><circle cx="12" cy="3.8" r="1.9" /><circle cx="4" cy="8" r="1.9" /><circle cx="12" cy="12.2" r="1.9" /><path d="m5.7 7.1 4.6-2.4M5.7 8.9l4.6 2.4" /></>,
  'arrow-left': <path d="M12.8 8H3.2M7.4 3.6 3 8l4.4 4.4" />,
  cube: <><path d="M8 1.9 14 5v6l-6 3.1L2 11V5z" /><path d="M2 5l6 3.1L14 5M8 8.1v6" /></>,
  refresh: <><path d="M13.4 7.2a5.5 5.5 0 1 0-.5 3.6" /><path d="M13.6 2.8v4.4H9.2" /></>,
  more: <><circle cx="3.4" cy="8" r="1.1" /><circle cx="8" cy="8" r="1.1" /><circle cx="12.6" cy="8" r="1.1" /></>,
  edit: <><path d="M11.2 2.8 13.2 4.8 5.6 12.4l-2.8.8.8-2.8z" /><path d="m9.8 4.2 2 2" /></>,
  eye: <><path d="M1.9 8S4.3 4.2 8 4.2 14.1 8 14.1 8 11.7 11.8 8 11.8 1.9 8 1.9 8z" /><circle cx="8" cy="8" r="1.8" /></>,
  'eye-off': <><path d="M6.2 4.6A6.3 6.3 0 0 1 8 4.2c3.7 0 6.1 3.8 6.1 3.8a11 11 0 0 1-2 2.4M4.4 5.6A11.3 11.3 0 0 0 1.9 8s2.4 3.8 6.1 3.8c.8 0 1.5-.2 2.2-.4" /><path d="M2.6 2.6l10.8 10.8" /></>,
  alert: <><path d="M8 2.2 14.2 13H1.8z" /><path d="M8 6.2v3.2M8 11.2v.1" /></>,
  x: <path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8" />,
  sliders: <><path d="M2.4 4.6h11.2M2.4 11.4h11.2" /><circle cx="6" cy="4.6" r="1.7" fill="var(--bg-raised)" /><circle cx="10.4" cy="11.4" r="1.7" fill="var(--bg-raised)" /></>,
}

export function Icon({ name, size = 14 }: { name: IconName; size?: number }): React.JSX.Element {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{iconShapes[name]}</svg>
}
