import React, { useEffect, useState } from 'react'
import type { KAgentApi, ProjectFilePreview as PreviewResult } from '../../../../shared/api'
import { Icon } from '../../components/icons'
import { Markdown } from '../../markdown-view'

type PreviewState = { phase: 'loading' } | { phase: 'error' } | { phase: 'ready'; result: PreviewResult }

export function ProjectFilePreview({ sessionId, projectName, path, revision, onRead, treeOpen = true }: {
  sessionId: string | undefined
  projectName: string
  path: string
  revision: number
  onRead: KAgentApi['readProjectFile'] | undefined
  treeOpen?: boolean
}): React.JSX.Element {
  const [state, setState] = useState<PreviewState>({ phase: 'loading' })
  const [retry, setRetry] = useState(0)
  const [showSource, setShowSource] = useState(false)
  useEffect(() => {
    if (!sessionId || !path || !onRead) return
    let current = true
    setState({ phase: 'loading' })
    onRead({ sessionId, path }).then(result => {
      if (current) setState({ phase: 'ready', result })
    }).catch(() => { if (current) setState({ phase: 'error' }) })
    return () => { current = false }
  }, [sessionId, path, revision, onRead, retry])

  const isMarkdown = /\.(md|markdown)$/i.test(path)
  const canToggle = Boolean(path && onRead && isMarkdown && state.phase === 'ready' && state.result.available)
  let content: React.JSX.Element
  if (!path) content = <div className="explorer-empty"><Icon name="folder-open" size={32} /><strong>打开文件</strong><span>{treeOpen ? '从右侧目录树中选择文件' : '点击右上角的文件夹图标选择文件'}</span></div>
  else if (!onRead) content = <div className="explorer-empty" role="status">文件预览暂不可用，请重启应用后重试。</div>
  else if (state.phase === 'loading') content = <div className="explorer-empty" role="status">正在打开文件…</div>
  else if (state.phase === 'error') content = <div className="explorer-empty explorer-preview-error"><span role="alert">无法打开此文件，文件可能已移动或无法访问。</span>
    <button type="button" className="secondary" onClick={() => setRetry(value => value + 1)}>重新打开</button></div>
  else if (!state.result.available) content = <div className="explorer-empty"><Icon name="file" size={32} /><strong>暂不支持预览</strong>
    <span>{state.result.reason === 'too-large' ? '文件超过 1 MB，无法在此预览。' : '当前支持 UTF-8 文本、Markdown 和代码文件。'}</span></div>
  else content = <div className="explorer-file-content" role="region" aria-label={`文件内容 ${path}`} tabIndex={0}>
    {state.result.content
      ? isMarkdown && !showSource ? <Markdown text={state.result.content} /> : <pre>{state.result.content}</pre>
      : <div className="explorer-empty">此文件为空</div>}
  </div>
  return <>
    <div className="explorer-preview-toolbar">
      <div className="explorer-breadcrumb" title={path || projectName}><span>{projectName}</span>{path && <><Icon name="chevron-right" size={12} /><span>{path}</span></>}</div>
      {canToggle && <button type="button" className="explorer-preview-toggle" onClick={() => setShowSource(value => !value)}>
        <Icon name={showSource ? 'eye' : 'file'} size={14} />{showSource ? '打开预览' : '查看源代码'}
      </button>}
    </div>
    {content}
  </>
}
