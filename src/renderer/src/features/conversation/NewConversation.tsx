import React, { useMemo } from 'react'
import { Icon, type IconName } from '../../components/icons'
import './new-conversation.css'

type Suggestion = {
  label: string
  icon: IconName
  prompt: string
}

const projectSuggestion: Suggestion = {
  label: '了解项目',
  icon: 'folder',
  prompt: '请先梳理当前项目的结构、主要功能和技术栈，帮我快速了解这个项目。',
}

const generalSuggestion: Suggestion = {
  label: '自由提问',
  icon: 'message',
  prompt: '我有一个问题，想请你帮我分析：',
}

const suggestions: Suggestion[] = [
  {
    label: '编写代码',
    icon: 'edit',
    prompt: '我想实现一个功能，请帮我明确需求并编写代码。具体需求是：',
  },
  {
    label: '整理文档',
    icon: 'file',
    prompt: '请帮我把下面的材料整理成结构清晰、便于阅读的文档：',
  },
  {
    label: '分析问题',
    icon: 'search',
    prompt: '请帮我分析下面的问题，定位可能的原因并给出解决方案：',
  },
  {
    label: '规划任务',
    icon: 'brain',
    prompt: '请帮我把下面的目标拆解成可执行的步骤，说明优先级和验收标准：',
  },
]

function getGreeting(): string {
  const hour = new Date().getHours()
  if (hour >= 6 && hour < 12) return '上午好，随时准备开工。'
  if (hour >= 12 && hour < 18) return '下午好，随时准备开工。'
  return '晚上好，随时准备开工。'
}

export function NewConversationHeader({ sessionKey }: { sessionKey: string }): React.JSX.Element {
  const greeting = useMemo(getGreeting, [sessionKey])

  return (
    <header className="new-conversation-header">
      <span className="brand-mark" aria-hidden="true" />
      <h1>{greeting}</h1>
    </header>
  )
}

export function NewConversationSuggestions({
  onChoose,
  disabled,
  hasWorkspace,
}: {
  onChoose: (prompt: string) => void
  disabled: boolean
  hasWorkspace: boolean
}): React.JSX.Element {
  const items = [hasWorkspace ? projectSuggestion : generalSuggestion, ...suggestions]

  return (
    <div className="new-conversation-suggestions" role="group" aria-label="常用任务提示">
      {items.map(({ label, icon, prompt }) => (
        <button
          className="new-conversation-suggestion"
          key={label}
          type="button"
          disabled={disabled}
          onClick={() => onChoose(prompt)}
        >
          <Icon name={icon} size={15} />
          <span>{label}</span>
        </button>
      ))}
    </div>
  )
}
