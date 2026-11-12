import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { LiveView } from '../../live-turn'
import { Icon } from '../../components/icons'

/**
 * A compact quick-jump rail for the conversation gutter. One mark stands for
 * one ordinary user prompt: assistant / tool / system rows are deliberately
 * left out so long tool-heavy sessions stay navigable. Hover or keyboard focus
 * previews the prompt, clicking scrolls the message into view.
 */

export interface PromptRailMark {
  id: string
  /** First line of the prompt, used as the preview heading. */
  title: string
  /** Remaining lines, clipped so the preview card stays small. */
  preview: string
}

const TITLE_LIMIT = 48
const PREVIEW_LIMIT = 180

function clip(text: string, limit: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean
}

/** Only ordinary user prompts become marks; empty rows never do. */
export function railMarks(messages: LiveView[]): PromptRailMark[] {
  const marks: PromptRailMark[] = []
  for (const message of messages) {
    if (message.role !== 'user' || !message.content.trim()) continue
    if (!/[\r\n]/.test(message.content)) {
      marks.push({ id: message.id, title: clip(message.content, TITLE_LIMIT), preview: '' })
      continue
    }
    const lines: string[] = []
    for (const line of message.content.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed) lines.push(trimmed)
    }
    marks.push({
      id: message.id,
      title: clip(lines[0] ?? '提问', TITLE_LIMIT),
      preview: clip(lines.slice(1).join(' '), PREVIEW_LIMIT),
    })
  }
  return marks
}

/** Distance from the active mark: the active one is longest, neighbours taper. */
export function markDistance(index: number, activeIndex: number | null): number | null {
  return activeIndex === null ? null : Math.abs(index - activeIndex)
}

/** CSS uses these buckets; anything further away falls back to the idle line. */
export function distanceBucket(distance: number | null): string {
  return distance === null || distance > 3 ? 'idle' : String(distance)
}

export interface PromptRailProps {
  messages: LiveView[]
  /** The scrolling conversation container that owns the message nodes. */
  scrollRef: React.RefObject<HTMLElement | null>
  /** Changing the session clears the selection and any open preview. */
  sessionKey: string | undefined
  /** Pause "stick to bottom" so a jump to an older prompt is not undone. */
  onJump?: () => void
}

export const PromptRail = React.memo(function PromptRail(props: PromptRailProps): React.JSX.Element | null {
  const marks = useMemo(() => railMarks(props.messages), [props.messages])
  const [hovered, setHovered] = useState<number | null>(null)
  const [focused, setFocused] = useState<number | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const buttons = useRef<Array<HTMLButtonElement | null>>([])
  const active = hovered ?? focused

  // A session switch must not leave a stale dark mark or a preview from the
  // previous conversation. Keyed on the session id, not on the message array:
  // streaming creates a new array on every token and would cancel hover.
  useEffect(() => {
    setHovered(null)
    setFocused(null)
    setSelectedId(null)
  }, [props.sessionKey])

  if (marks.length === 0) return null

  // The preview lives outside the scrollable mark list so it can float over
  // the message column. Its centre follows the active mark: the list is
  // vertically centred, so mark i sits (i - centre) slots from the middle.
  const activeMark = active === null ? null : marks[active] ?? null
  const previewShift = active === null ? 0 : active - (marks.length - 1) / 2

  function jump(id: string): void {
    setSelectedId(id)
    // The card would otherwise stay open over the message just jumped to:
    // the button keeps focus after a click, but no new focus event fires.
    setHovered(null)
    setFocused(null)
    const root = props.scrollRef.current
    // Read by attribute rather than building a selector: message ids come
    // from the backend and are not guaranteed to be CSS-selector safe.
    const target = Array.from(root?.querySelectorAll<HTMLElement>('[data-prompt-id]') ?? [])
      .find(node => node.getAttribute('data-prompt-id') === id)
    if (!target) return
    const reduceMotion = typeof window !== 'undefined'
      && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
    // jsdom has no scrolling engine; the optional call keeps tests honest.
    target.scrollIntoView?.({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' })
    props.onJump?.()
  }

  function onMarkKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, index: number): void {
    let next: number
    if (event.key === 'ArrowDown') next = Math.min(index + 1, marks.length - 1)
    else if (event.key === 'ArrowUp') next = Math.max(index - 1, 0)
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = marks.length - 1
    else return
    event.preventDefault()
    buttons.current[next]?.focus()
  }

  return <nav className="prompt-rail" aria-label="消息快速跳转" onMouseLeave={() => setHovered(null)}>
    <ol className="prompt-rail-marks">
      {marks.map((mark, index) => {
        const distance = markDistance(index, active)
        const isActive = distance === 0
        const isSelected = mark.id === selectedId
        return <li className="prompt-rail-item" key={mark.id}>
          <button type="button" className="prompt-rail-mark"
            ref={node => { buttons.current[index] = node }}
            data-distance={distanceBucket(distance)}
            data-selected={isSelected ? 'true' : undefined}
            aria-label={`跳转到第 ${index + 1} 条提问：${mark.title}`}
            aria-current={isSelected ? 'true' : undefined}
            aria-describedby={isActive ? 'prompt-rail-preview' : undefined}
            onMouseEnter={() => setHovered(index)}
            onFocus={() => setFocused(index)}
            onBlur={() => setFocused(null)}
            onClick={() => jump(mark.id)}
            onKeyDown={event => onMarkKeyDown(event, index)} />
        </li>
      })}
    </ol>
    {activeMark && <div className="prompt-rail-preview" id="prompt-rail-preview" role="tooltip"
      style={{ '--prompt-rail-preview-shift': previewShift } as React.CSSProperties}>
      <div className="prompt-rail-preview-head">
        <strong>{activeMark.title}</strong>
        <span className="prompt-rail-preview-icon"><Icon name="message" size={14} /></span>
      </div>
      {activeMark.preview && <p>{activeMark.preview}</p>}
    </div>}
  </nav>
})
