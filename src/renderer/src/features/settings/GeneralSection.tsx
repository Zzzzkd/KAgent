import React from 'react'
import type { ModelConfig } from '../../../../shared/api'

export interface GeneralSectionProps {
  connected: boolean
  modelConfig: ModelConfig | null
  profileCount: number
  showRunTimelines: boolean
  onShowRunTimelinesChange: (value: boolean) => void
  runTimelinePreferenceError?: string
}

/** Installation facts plus the display preference for conversation timelines. */
export function GeneralSection(props: GeneralSectionProps): React.JSX.Element {
  const configStatus = props.modelConfig?.configStatus
  const storageMode = props.modelConfig?.storageMode
  return <section className="settings-section" aria-labelledby="settings-general-title">
    <header className="settings-head">
      <div className="settings-head-text">
        <h1 id="settings-general-title">常规</h1>
        <p>查看这台机器上的运行状态与数据存放方式。</p>
      </div>
    </header>
    <div className="settings-card">
      <dl className="settings-facts">
        <div className="settings-fact">
          <dt>本地服务</dt>
          <dd>{props.connected ? '已连接，模型与会话功能可用。' : '未连接，部分操作不可用；请重启 KAgent 后重试。'}</dd>
        </div>
        <div className="settings-fact">
          <dt>模型配置</dt>
          <dd>{configStatus === 'corrupt' ? '配置文件损坏，需要在「模型设置」中重新保存一份配置。'
            : configStatus === 'fresh' ? '首次使用，尚未建立完整配置。'
              : `共 ${props.profileCount} 项配置，读取正常。`}</dd>
        </div>
        <div className="settings-fact">
          <dt>密钥存储</dt>
          <dd>{storageMode === 'encrypted' ? '系统加密保存，密钥不会离开本机。' : '当前仅保存在内存中，重启后需要重新填写。'}</dd>
        </div>
        <div className="settings-fact">
          <dt>外观</dt>
          <dd>跟随系统的浅色 / 深色设置自动切换。</dd>
        </div>
        <div className="settings-fact">
          <dt>数据位置</dt>
          <dd>会话、消息与配置都保存在本机，第一版不含云端同步。</dd>
        </div>
      </dl>
    </div>
    <div className="settings-card">
      <h2 className="settings-subtitle">对话显示</h2>
      <div className="settings-fact settings-preference-row">
        <div>
          <div className="settings-fact-label">运行时间线</div>
          <p className="settings-fact-help">在每轮回复下方显示对应运行的工具、审批和验证过程；没有回复时显示在该条提问下方。</p>
        </div>
        <button type="button" role="switch" aria-checked={props.showRunTimelines}
          aria-label="显示运行时间线" className={`provider-switch ${props.showRunTimelines ? 'on' : ''}`}
          onClick={() => props.onShowRunTimelinesChange(!props.showRunTimelines)}>
          <span className="provider-switch-track"><span className="provider-switch-thumb" /></span>
          <span className="provider-switch-label">{props.showRunTimelines ? '已开启' : '已关闭'}</span>
        </button>
      </div>
      {props.runTimelinePreferenceError && <p className="settings-fact-help" role="alert">{props.runTimelinePreferenceError}</p>}
    </div>
  </section>
}
