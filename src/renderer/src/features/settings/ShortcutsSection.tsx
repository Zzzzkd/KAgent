import React from 'react'
import { Icon } from '../../components/icons'
import type { WindowCommand } from '../../../../shared/api'

export interface ShortcutsSectionProps {
  /** Runs a window command: zoom, full screen, developer tools, about. */
  onWindowCommand: (command: WindowCommand) => void
  /** The version shown in the about box. */
  version: string
}

/**
 * The shortcuts and the display options.
 *
 * The application has no native menu, so the shortcuts are listed here:
 * every key the application answers has to be discoverable somewhere.
 */
export function ShortcutsSection(props: ShortcutsSectionProps): React.JSX.Element {
  const run = (command: WindowCommand): void => { props.onWindowCommand(command) }
  return <section className="settings-section" aria-labelledby="settings-shortcuts-title">
    <header className="settings-head">
      <div className="settings-head-text">
        <h1 id="settings-shortcuts-title">快捷键与外观</h1>
        <p>窗口没有原生菜单栏，这些是全部可用的快捷键。</p>
      </div>
    </header>

    <div className="settings-card">
      <h2 className="settings-subtitle">快捷键</h2>
      <dl className="settings-facts">
        <div className="settings-fact">
          <dt>新建会话</dt>
          <dd><kbd>Ctrl</kbd> + <kbd>N</kbd></dd>
        </div>
        <div className="settings-fact">
          <dt>打开设置</dt>
          <dd><kbd>Ctrl</kbd> + <kbd>,</kbd></dd>
        </div>
        <div className="settings-fact">
          <dt>折叠 / 展开侧栏</dt>
          <dd><kbd>Ctrl</kbd> + <kbd>B</kbd></dd>
        </div>
        <div className="settings-fact">
          <dt>复制 / 粘贴 / 撤销</dt>
          <dd><kbd>Ctrl</kbd> + <kbd>C</kbd> / <kbd>V</kbd> / <kbd>Z</kbd></dd>
        </div>
        <div className="settings-fact">
          <dt>放大 / 缩小 / 实际大小</dt>
          <dd><kbd>Ctrl</kbd> + <kbd>+</kbd> / <kbd>-</kbd> / <kbd>0</kbd></dd>
        </div>
        <div className="settings-fact">
          <dt>切换全屏</dt>
          <dd><kbd>F11</kbd></dd>
        </div>
        <div className="settings-fact">
          <dt>开发者工具</dt>
          <dd><kbd>F12</kbd></dd>
        </div>
        <div className="settings-fact">
          <dt>在区域之间移动焦点</dt>
          <dd><kbd>F6</kbd></dd>
        </div>
        <div className="settings-fact">
          <dt>打开文件操作菜单（聚焦回复中的文件名）</dt>
          <dd><kbd>Shift</kbd> + <kbd>F10</kbd></dd>
        </div>
      </dl>
    </div>

    <div className="settings-card">
      <h2 className="settings-subtitle">窗口</h2>
      <dl className="settings-facts">
        <div className="settings-fact">
          <dt>缩放</dt>
          <dd className="settings-fact-actions">
            <button type="button" className="secondary" onClick={() => run('zoom_out')}>缩小</button>
            <button type="button" className="secondary" onClick={() => run('zoom_reset')}>实际大小</button>
            <button type="button" className="secondary" onClick={() => run('zoom_in')}>放大</button>
          </dd>
        </div>
        <div className="settings-fact">
          <dt>显示</dt>
          <dd className="settings-fact-actions">
            <button type="button" className="secondary" onClick={() => run('toggle_fullscreen')}>
              <Icon name="panel" size={14} />切换全屏
            </button>
            <button type="button" className="secondary" onClick={() => run('toggle_devtools')}>
              <Icon name="cube" size={14} />开发者工具
            </button>
          </dd>
        </div>
        <div className="settings-fact">
          <dt>关于</dt>
          <dd className="settings-fact-actions">
            <button type="button" className="secondary" onClick={() => run('about')}>
              <Icon name="globe" size={14} />关于 KAgent
            </button>
          </dd>
        </div>
      </dl>
    </div>

    <p className="settings-note">KAgent {props.version} · 本地优先的桌面 Agent：会话与文件都保存在本机，文件修改默认逐次批准，可在会话内切换审批模式。</p>
  </section>
}
