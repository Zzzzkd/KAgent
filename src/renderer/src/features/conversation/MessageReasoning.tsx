import React from 'react'
import { Icon } from '../../components/icons'
import { Markdown, type MarkdownProps } from '../../markdown-view'

export function MessageReasoning({ thinking, ...markdown }: MarkdownProps & { thinking: boolean }): React.JSX.Element {
  const viewportRef = React.useRef<HTMLDivElement>(null)
  const contentRef = React.useRef<HTMLDivElement>(null)
  const [scrollable, setScrollable] = React.useState(false)
  const [moreBelow, setMoreBelow] = React.useState(false)
  const label = thinking ? '正在思考' : '思考过程'

  const measureOverflow = React.useCallback(() => {
    const viewport = viewportRef.current
    if (!viewport || viewport.clientHeight === 0) return
    const overflow = viewport.scrollHeight - viewport.clientHeight
    setScrollable(overflow > 1)
    setMoreBelow(overflow - viewport.scrollTop > 1)
  }, [])

  React.useEffect(() => { measureOverflow() }, [markdown.text, measureOverflow])
  React.useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measureOverflow)
    if (viewportRef.current) observer.observe(viewportRef.current)
    if (contentRef.current) observer.observe(contentRef.current)
    return () => observer.disconnect()
  }, [measureOverflow])

  return <details className="message-reasoning" open onToggle={measureOverflow}>
    <summary>
      <Icon name="brain" size={14} />
      <span>{label}</span>
      <span className="message-reasoning-chevron"><Icon name="chevron" size={12} /></span>
    </summary>
    <div ref={viewportRef} className={`message-reasoning-content${moreBelow ? ' has-more' : ''}`}
      role="region" aria-label={label} tabIndex={scrollable ? 0 : undefined} onScroll={measureOverflow}>
      <div ref={contentRef}><Markdown {...markdown} /></div>
    </div>
  </details>
}
