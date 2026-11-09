import React from 'react'
import type { ModelConfig } from '../../../../shared/api'

export interface GeneralSectionProps {
  connected: boolean
  modelConfig: ModelConfig | null
  profileCount: number
}

/** Read-only facts about this installation. Nothing here is editable, so
 *  nothing here can drift away from the state the app actually runs on. */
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
  </section>
}
