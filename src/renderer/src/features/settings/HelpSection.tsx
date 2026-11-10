import React from 'react'

export function HelpSection(): React.JSX.Element {
  return <section className="settings-section" aria-labelledby="settings-help-title">
    <header className="settings-head"><div className="settings-head-text">
      <h1 id="settings-help-title">帮助与数据说明</h1>
      <p>了解生成内容、执行结果和数据的保存方式。</p>
    </div></header>
    <div className="settings-card">
      <h2 className="settings-subtitle">生成内容与执行结果</h2>
      <p>助手回复由模型生成，可能有误。模型声称完成不代表操作已成功，请以工具、审批和验证的实际结果为准。</p>
      <p>有文件修改时，对话中会显示改动卡片。也可从输入框工作区名称旁的「查看改动」查看任务改动、工作区全部改动和受管工作区。</p>
    </div>
    <div className="settings-card">
      <h2 className="settings-subtitle">添加文件</h2>
      <p>点击输入框左下角的「＋」，在上方弹出的菜单中选择「附件」即可添加文件，也可拖入或粘贴附件。支持 PNG、JPEG、WebP 图片，以及 UTF-8 文本、Markdown、CSV、JSON 和代码文件；暂不支持 PDF、Word 等二进制文档。</p>
      <p>每次最多 4 个附件，图片每张不超过 10 MB，文本附件合计不超过 24 KB。发送前可移除附件；发送失败时会保留在当前会话的草稿中。</p>
      <p>点击发送后，附件内容会发送至当前模型服务并保存在本机消息历史中；图片需要模型支持图片输入。绑定工作区仍通过输入区的「未绑定工作区」完成。</p>
    </div>
    <div className="settings-card">
      <h2 className="settings-subtitle">记录保存与隐私</h2>
      <p>会话与消息保存在本机。工具输出和执行结果仅在本次打开期间保留，重载或重启后不能回看完整工具正文。</p>
      <p>标题旁的「会话菜单 → 操作记录」可查看持久保存的工具与审批状态摘要；摘要不含文件路径、参数或内容。</p>
      <p>你的消息及任务所需的工作区文件内容可能发送至所配置的模型服务。请仅选择你愿意共享的工作区和内容。</p>
    </div>
  </section>
}
