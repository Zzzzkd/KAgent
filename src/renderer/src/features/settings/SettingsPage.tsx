import React, { useEffect, useRef } from 'react'
import { Icon, type IconName } from '../../components/icons'
import { cycleRegion } from '../../a11y/regions'

export type SettingsSection = 'models' | 'general' | 'appearance' | 'shortcuts' | 'archive' | 'help' | 'skills' | 'mcp'

interface NavItem { id: SettingsSection; label: string; icon: IconName }
interface NavGroup { label: string; items: NavItem[] }

/** Only sections KAgent really implements. Nothing here is a placeholder. */
const navGroups: NavGroup[] = [
  {
    label: '基础设置',
    items: [
      { id: 'general', label: '常规', icon: 'settings' },
      { id: 'appearance', label: '外观', icon: 'appearance' },
      { id: 'models', label: '模型设置', icon: 'cube' },
      { id: 'skills', label: '本地技能', icon: 'folder' },
      { id: 'mcp', label: '文档服务', icon: 'message' },
      { id: 'shortcuts', label: '快捷键', icon: 'panel' },
      { id: 'help', label: '帮助与数据说明', icon: 'message' },
    ],
  },
  {
    label: '数据与统计',
    items: [
      { id: 'archive', label: '归档管理', icon: 'archive' },
    ],
  },
]

export interface SettingsPageProps {
  section: SettingsSection
  onSectionChange: (section: SettingsSection) => void
  onBack: () => void
  children: React.ReactNode
}

/**
 * The settings page: a full-width view with its own navigation column and a
 * content column, the way a settings surface reads when it replaces the
 * workspace instead of floating above it. F6 cycles the page regions and
 * Escape returns to the workspace from anywhere outside a form field.
 */
export function SettingsPage(props: SettingsPageProps): React.JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    root.focus()
  }, [])
  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'F6') {
      event.preventDefault()
      const regions = Array.from(rootRef.current?.querySelectorAll<HTMLElement>('[data-settings-region]') ?? [])
        .filter(region => !region.closest('[hidden]'))
      const target = cycleRegion(regions, document.activeElement, event.shiftKey)
      target?.focus()
      return
    }
    if (event.key !== 'Escape') return
    const target = event.target as HTMLElement
    // Leave Escape to form fields, including options in the native picker,
    // so dismissing a dropdown never discards the current edits.
    if (target.closest('input, textarea, select') || target.isContentEditable) return
    event.preventDefault()
    props.onBack()
  }
  return <div className="settings-page" ref={rootRef} tabIndex={-1} aria-label="设置" onKeyDown={onKeyDown}>
    <nav className="settings-nav" aria-label="设置导航" data-settings-region>
      {/* The window title bar stays above the page: the back command is page
          content and belongs below it, not in the window controls strip. */}
      <button type="button" className="settings-back" onClick={props.onBack}>
        <span className="settings-back-icon"><Icon name="arrow-left" size={16} /></span>
        <span>返回工作区</span>
      </button>
      {navGroups.map(group => <div className="settings-nav-group" key={group.label}>
        <p className="settings-nav-title">{group.label}</p>
        {group.items.map(item => <button type="button" key={item.id}
          className={`settings-nav-item ${props.section === item.id ? 'active' : ''}`}
          aria-current={props.section === item.id ? 'page' : undefined}
          onClick={() => props.onSectionChange(item.id)}>
          <span className="settings-nav-icon"><Icon name={item.icon} size={16} /></span>
          <span>{item.label}</span>
        </button>)}
      </div>)}
    </nav>
    <main className="settings-content" data-settings-region>
      {props.children}
    </main>
  </div>
}
