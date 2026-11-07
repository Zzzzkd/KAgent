/**
 * Renders the assistant's Markdown block tree as React elements.
 *
 * No `dangerouslySetInnerHTML` anywhere: model output becomes text nodes and
 * known elements only, so `<img onerror=…>` in a reply is displayed as the
 * literal characters the model wrote.
 */
import React, { createContext, memo, useContext, useMemo } from 'react'
import { copyText } from './clipboard'
import { parseMarkdown, type Block, type Inline, type ListItem } from './markdown'

export interface MarkdownProps {
  text: string
  /** Called after a link copy attempt so the host can announce the outcome. */
  onCopyLink?: (ok: boolean, href: string) => void
}

const noopCopyResult = (): void => {}

/** Threads the copy callback to deeply nested inline nodes without prop
 *  drilling. A context (not a module variable written during render) keeps two
 *  Markdown trees with different hosts from sharing one callback. */
const CopyResultContext = createContext<(ok: boolean, href: string) => void>(noopCopyResult)

function InlineView({ nodes }: { nodes: Inline[] }): React.JSX.Element {
  const onCopyResult = useContext(CopyResultContext)
  return (
    <>
      {nodes.map((node, index) => {
        switch (node.kind) {
          case 'text':
            return <React.Fragment key={index}>{node.text}</React.Fragment>
          case 'strong':
            return <strong key={index}><InlineView nodes={node.children} /></strong>
          case 'em':
            return <em key={index}><InlineView nodes={node.children} /></em>
          case 'del':
            return <del key={index}><InlineView nodes={node.children} /></del>
          case 'code':
            return <code className="md-code" key={index}>{node.text}</code>
          case 'br':
            return <br key={index} />
          case 'image':
            // Remote images are never fetched: that would be an unrequested
            // network call and, for a one-pixel image, a read receipt.
            return (
              <span className="md-image" key={index} title={node.src}>
                图片{node.alt ? `：${node.alt}` : ''}（未加载）
              </span>
            )
          case 'link':
            return (
              <button
                type="button"
                className="md-link"
                key={index}
                data-href={node.href}
                title={`点击复制链接：${node.href}`}
                aria-label={`复制链接 ${node.href}`}
                onClick={() => { void copyText(node.href).then((ok) => onCopyResult(ok, node.href)) }}
              >
                <InlineView nodes={node.children} />
              </button>
            )
          default:
            return null
        }
      })}
    </>
  )
}

// The click handler lives inside a memoised tree; the callback arrives through
// context so the markup stays stable and no render writes module state.

function ListItemView({ item }: { item: ListItem }): React.JSX.Element {
  return (
    <li className={item.depth ? 'md-li-nested' : undefined} style={item.depth ? { marginLeft: item.depth * 16 } : undefined}>
      {item.checked === undefined ? null : (
        <input className="md-task" type="checkbox" checked={item.checked} readOnly aria-label={item.checked ? '已完成' : '未完成'} />
      )}
      <InlineView nodes={item.text} />
    </li>
  )
}

function BlockView({ block }: { block: Block }): React.JSX.Element | null {
  switch (block.kind) {
    case 'heading': {
      const Tag = `h${Math.min(6, Math.max(1, block.level))}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      return <Tag className="md-heading"><InlineView nodes={block.inline} /></Tag>
    }
    case 'paragraph':
      return <p className="md-paragraph"><InlineView nodes={block.inline} /></p>
    case 'code':
      return (
        <div className="md-block">
          {block.lang ? <span className="md-lang">{block.lang}</span> : null}
          <pre className="md-pre" tabIndex={0} role="group" aria-label={block.lang ? `${block.lang} 代码块` : '代码块'}>
            <code>{block.text}</code>
          </pre>
        </div>
      )
    case 'quote':
      return <blockquote className="md-quote">{block.blocks.map((child, index) => <BlockView block={child} key={index} />)}</blockquote>
    case 'list': {
      const items = block.items.map((item, index) => <ListItemView item={item} key={index} />)
      return block.ordered
        ? <ol className="md-list" start={block.start}>{items}</ol>
        : <ul className="md-list">{items}</ul>
    }
    case 'table':
      return (
        <div className="md-table-wrap" tabIndex={0} role="group" aria-label="表格">
          <table className="md-table">
            <thead>
              <tr>
                {block.head.map((cell, index) => (
                  <th key={index} style={{ textAlign: block.align[index] ?? 'left' }}><InlineView nodes={cell} /></th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, index) => (
                    <td key={index} style={{ textAlign: block.align[index] ?? 'left' }}><InlineView nodes={cell} /></td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    case 'hr':
      return <hr className="md-hr" />
    case 'plain':
      return <div className="md-plain">{block.text}</div>
    default:
      return null
  }
}

function MarkdownView({ text, onCopyLink }: MarkdownProps): React.JSX.Element {
  const blocks = useMemo(() => parseMarkdown(text), [text])
  return (
    <CopyResultContext.Provider value={onCopyLink ?? noopCopyResult}>
      <div className="md">{blocks.map((block, index) => <BlockView block={block} key={index} />)}</div>
    </CopyResultContext.Provider>
  )
}

/** Memoised on `text`: streaming updates only re-parse the message that changed. */
export const Markdown = memo(MarkdownView)
