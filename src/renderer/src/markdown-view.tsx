/**
 * Renders the assistant's Markdown block tree as React elements.
 *
 * No `dangerouslySetInnerHTML` anywhere: model output becomes text nodes and
 * known elements only, so `<img onerror=…>` in a reply is displayed as the
 * literal characters the model wrote.
 */
import React, { createContext, memo, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { copyText } from './clipboard'
import { MAX_MARKDOWN_CHARS, parseMarkdown, type Block, type Inline, type ListItem } from './markdown'
import { projectFilePath } from './project-file-reference'
import { MessageFileMenu, type MessageFileTarget } from './components/MessageFileMenu'

export interface MarkdownProps {
  text: string
  /** Called after a link copy attempt so the host can announce the outcome. */
  onCopyLink?: (ok: boolean, href: string) => void
  projectRoot?: string
  onOpenFile?: (path: string) => void
  onRevealFile?: (path: string) => void
}

const noopCopyResult = (): void => {}

/** Threads the copy callback to deeply nested inline nodes without prop
 *  drilling. A context (not a module variable written during render) keeps two
 *  Markdown trees with different hosts from sharing one callback. */
const CopyResultContext = createContext<(ok: boolean, href: string) => void>(noopCopyResult)
const FileContext = createContext<{
  root: string
  onOpen?: (path: string) => void
  onMenu?: (target: MessageFileTarget) => void
}>({ root: '' })

function FileReference({ path, children }: { path: string; children: React.ReactNode }): React.JSX.Element {
  const files = useContext(FileContext)
  const openMenu = (trigger: HTMLButtonElement, x: number, y: number): void => files.onMenu?.({ path, trigger, x, y })
  return <button type="button" className="md-file" data-file-path={path} aria-label={`在侧栏打开 ${path}`}
    title={`点击在侧栏打开：${path}；右键查看更多操作（Shift+F10）`} aria-haspopup="menu"
    onClick={() => files.onOpen?.(path)} onContextMenu={event => {
      event.preventDefault(); event.stopPropagation()
      openMenu(event.currentTarget, event.clientX, event.clientY)
    }} onKeyDown={event => {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
      event.preventDefault(); event.stopPropagation()
      const bounds = event.currentTarget.getBoundingClientRect()
      openMenu(event.currentTarget, bounds.left, bounds.bottom)
    }}>{children}</button>
}

function InlineView({ nodes, interactive = true }: { nodes: Inline[]; interactive?: boolean }): React.JSX.Element {
  const onCopyResult = useContext(CopyResultContext)
  const files = useContext(FileContext)
  return (
    <>
      {nodes.map((node, index) => {
        switch (node.kind) {
          case 'text':
            return <React.Fragment key={index}>{node.text}</React.Fragment>
          case 'strong':
            return <strong key={index}><InlineView nodes={node.children} interactive={interactive} /></strong>
          case 'em':
            return <em key={index}><InlineView nodes={node.children} interactive={interactive} /></em>
          case 'del':
            return <del key={index}><InlineView nodes={node.children} interactive={interactive} /></del>
          case 'code': {
            const path = interactive && files.onOpen ? projectFilePath(node.text, files.root) : null
            if (path) return <FileReference key={index} path={path}><code>{node.text}</code></FileReference>
            return <code className="md-code" key={index}>{node.text}</code>
          }
          case 'file': {
            const path = interactive && files.onOpen ? projectFilePath(node.href, files.root, true) : null
            return path
              ? <FileReference key={index} path={path}><InlineView nodes={node.children} interactive={false} /></FileReference>
              : <span key={index}><InlineView nodes={node.children} interactive={false} /></span>
          }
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
            if (!interactive) return <span key={index}><InlineView nodes={node.children} interactive={false} /></span>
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
                <InlineView nodes={node.children} interactive={false} />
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

function isSimplePlainText(text: string): boolean {
  // A single paragraph without Markdown syntax needs no parser/context tree.
  // Preserve the parser's trimming, empty output and oversized-text fallback.
  return text.length <= MAX_MARKDOWN_CHARS && !/[\r\n`*_~[\]<>#|\\]/.test(text)
    && !/^[ \t]*(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/.test(text)
    && !/^ {0,3}(?:-[ \t]*){3,}$/.test(text) && !/https?:\/\//i.test(text)
}

function RichMarkdownView({ text, onCopyLink, projectRoot = '', onOpenFile, onRevealFile }: MarkdownProps): React.JSX.Element {
  const blocks = useMemo(() => parseMarkdown(text), [text])
  const [menu, setMenu] = useState<MessageFileTarget | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  useEffect(() => { if (!onOpenFile) setMenu(null) }, [onOpenFile])
  const files = useMemo(() => ({ root: projectRoot, onOpen: onOpenFile, onMenu: setMenu }), [projectRoot, onOpenFile])
  return (
    <CopyResultContext.Provider value={onCopyLink ?? noopCopyResult}>
      <FileContext.Provider value={files}>
      <div className="md">{blocks.map((block, index) => <BlockView block={block} key={index} />)}</div>
      {menu && onOpenFile && <MessageFileMenu target={menu} onClose={closeMenu} onOpen={onOpenFile} onReveal={onRevealFile} />}
      </FileContext.Provider>
    </CopyResultContext.Provider>
  )
}

function MarkdownView(props: MarkdownProps): React.JSX.Element {
  if (isSimplePlainText(props.text)) {
    const text = props.text.trim()
    return <div className="md">{text && <p className="md-paragraph">{text}</p>}</div>
  }
  return <RichMarkdownView {...props} />
}

/** Memoised on `text`: streaming updates only re-parse the message that changed. */
export const Markdown = memo(MarkdownView)
