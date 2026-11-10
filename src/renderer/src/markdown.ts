/**
 * A deliberately small Markdown subset for assistant messages.
 *
 * Why hand-written instead of a library: the app ships zero UI dependencies and
 * never uses `dangerouslySetInnerHTML`, so this parser emits a typed block tree
 * that React turns into elements. Raw HTML in model output is therefore *text*,
 * not markup — there is no sanitiser to misconfigure.
 *
 * Supported: ATX headings, paragraphs (soft breaks become <br>), fenced code,
 * blockquotes, ordered / unordered / task lists (flat, indent-preserving),
 * GFM tables, thematic breaks, and inline strong / em / del / code / links /
 * autolinks. Everything else stays literal text.
 *
 * Not supported on purpose: raw HTML, images (never fetched — a remote image is
 * a tracking pixel and a network call the user did not ask for), reference
 * links, setext headings, indented code blocks.
 */

import { projectFilePath } from './project-file-reference'

export type Align = 'left' | 'center' | 'right'

export type Inline =
  | { kind: 'text'; text: string }
  | { kind: 'strong'; children: Inline[] }
  | { kind: 'em'; children: Inline[] }
  | { kind: 'del'; children: Inline[] }
  | { kind: 'code'; text: string }
  | { kind: 'link'; href: string; children: Inline[] }
  | { kind: 'file'; href: string; children: Inline[] }
  | { kind: 'image'; alt: string; src: string }
  | { kind: 'br' }

export interface ListItem {
  /** 0-based nesting level derived from the marker's indentation. */
  depth: number
  text: Inline[]
  checked?: boolean
}

export type Block =
  | { kind: 'heading'; level: number; inline: Inline[] }
  | { kind: 'paragraph'; inline: Inline[] }
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'list'; ordered: boolean; start: number; items: ListItem[] }
  | { kind: 'quote'; blocks: Block[] }
  | { kind: 'table'; head: Inline[][]; align: Align[]; rows: Inline[][][] }
  | { kind: 'hr' }
  | { kind: 'plain'; text: string }

/** Above this size the message is rendered verbatim: a pathological paste must
 *  not turn into tens of thousands of React elements. */
export const MAX_MARKDOWN_CHARS = 120_000

/** Deepest block nesting we will parse (quotes inside quotes …). */
const MAX_DEPTH = 6

const ESCAPABLE = new Set('\\`*_{}[]()#+-.!>~|'.split(''))

/**
 * Turns a model-supplied URL into something safe to act on, or null.
 * Only http(s) and mailto survive; javascript:, data:, file:, vbscript: and
 * relative targets are rejected outright rather than "cleaned up".
 */
export function safeHref(raw: string): string | null {
  const cleaned = raw.trim().replace(/[\u0000-\u0020\u007f]/g, '')
  if (!cleaned) return null
  if (/^mailto:/i.test(cleaned)) return cleaned
  if (!/^https?:\/\//i.test(cleaned)) return null
  try {
    const url = new URL(cleaned)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.toString()
  } catch {
    return null
  }
}

function isBlank(line: string): boolean {
  return line.trim() === ''
}

function indentWidth(prefix: string): number {
  let width = 0
  for (const char of prefix) width += char === '\t' ? 4 : 1
  return width
}

interface Fence { char: string; length: number; info: string }

function matchFence(line: string): Fence | null {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*(.*)$/.exec(line)
  if (!match) return null
  const marker = match[1]
  const info = match[2] ?? ''
  // A backtick fence's info string may not contain backticks.
  if (marker[0] === '`' && info.includes('`')) return null
  return { char: marker[0], length: marker.length, info: info.trim() }
}

function isClosingFence(line: string, char: string, length: number): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
  return Boolean(match && match[1][0] === char && match[1].length >= length)
}

function matchHeading(line: string): { level: number; text: string } | null {
  const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(line)
  if (!match) return null
  return { level: match[1].length, text: (match[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '') }
}

function isHr(line: string): boolean {
  return /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line)
}

function matchQuote(line: string): string | null {
  const match = /^ {0,3}>[ \t]?(.*)$/.exec(line)
  return match ? match[1] : null
}

interface ListMatch { depth: number; order: number | null; text: string }

function matchListItem(line: string): ListMatch | null {
  const match = /^([ \t]*)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?[ \t]*$/.exec(line)
  if (!match) return null
  const marker = match[2]
  const ordered = /\d/.test(marker[0])
  return {
    depth: Math.min(6, Math.floor(indentWidth(match[1]) / 2)),
    order: ordered ? Number.parseInt(marker, 10) : null,
    text: match[3] ?? '',
  }
}

/** Splits a table row on unescaped pipes, dropping the optional outer pipes. */
function splitRow(line: string): string[] | null {
  let text = line.trim()
  if (!text.includes('|')) return null
  if (text.startsWith('|')) text = text.slice(1)
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1)
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\\' && text[i + 1] === '|') { current += '|'; i += 1; continue }
    if (text[i] === '|') { cells.push(current.trim()); current = ''; continue }
    current += text[i]
  }
  cells.push(current.trim())
  return cells
}

function isTableStart(lines: string[], index: number): boolean {
  const head = splitRow(lines[index] ?? '')
  const separator = splitRow(lines[index + 1] ?? '')
  if (!head || !separator || head.length !== separator.length) return false
  return separator.every((cell) => /^:?-{1,}:?$/.test(cell))
}

function startsBlock(lines: string[], index: number): boolean {
  const line = lines[index]
  if (line === undefined) return false
  return Boolean(matchFence(line) || matchHeading(line) || isHr(line)
    || matchQuote(line) !== null || matchListItem(line) || isTableStart(lines, index))
}

function sanitizeLang(info: string): string {
  const lang = info.split(/\s+/)[0] ?? ''
  return /^[\w+#.-]{1,20}$/.test(lang) ? lang : ''
}

/** Finds `run` at or after `from`, requiring the run to be exactly that long
 *  and not escaped. Returns -1 when there is no closing run. */
function findExactRun(text: string, from: number, run: string): number {
  let index = from
  while (index <= text.length - run.length) {
    const at = text.indexOf(run, index)
    if (at < 0) return -1
    if (at > 0 && text[at - 1] === '\\') { index = at + run.length; continue }
    if (text[at - 1] === run[0] || text[at + run.length] === run[0]) { index = at + 1; continue }
    return at
  }
  return -1
}

/** Closing marker for emphasis: the content must be non-empty and must not end
 *  in whitespace (`*a *` is not emphasis). */
function findEmphasisCloser(text: string, from: number, marker: string): number {
  let index = from
  while (index < text.length) {
    const at = text.indexOf(marker, index)
    if (at < 0) return -1
    if (at === from) { index = at + marker.length; continue }
    if (at > 0 && text[at - 1] === '\\') { index = at + marker.length; continue }
    if (/\s/.test(text[at - 1])) { index = at + marker.length; continue }
    if (text[at + marker.length] === marker[0]) { index = at + marker.length; continue }
    return at
  }
  return -1
}

function isWordChar(char: string | undefined): boolean {
  return Boolean(char && /[\p{L}\p{N}]/u.test(char))
}

function appendText(target: Inline[], text: string): void {
  if (!text) return
  const last = target[target.length - 1]
  if (last && last.kind === 'text') last.text += text
  else target.push({ kind: 'text', text })
}

/** Scans `[label](url)` starting at the opening bracket. */
function parseLink(text: string, start: number): { label: string; href: string; end: number; file?: boolean } | null {
  let depth = 0
  let labelEnd = -1
  for (let i = start; i < text.length; i += 1) {
    const char = text[i]
    if (char === '\\') { i += 1; continue }
    if (char === '[') depth += 1
    else if (char === ']') {
      depth -= 1
      if (depth === 0) { labelEnd = i; break }
    }
  }
  if (labelEnd < 0 || text[labelEnd + 1] !== '(') return null
  let parens = 0
  let urlEnd = -1
  for (let i = labelEnd + 1; i < text.length; i += 1) {
    const char = text[i]
    if (char === '\\') { i += 1; continue }
    if (char === '(') parens += 1
    else if (char === ')') {
      parens -= 1
      if (parens === 0) { urlEnd = i; break }
    }
  }
  if (urlEnd < 0) return null
  const inner = text.slice(labelEnd + 2, urlEnd).trim()
  const label = text.slice(start + 1, labelEnd)
  const target = inner.replace(/^<|>$/g, '')
  // File references are a separate node, never a navigable URL. Their project
  // boundary is checked by the renderer and again by the main process.
  if (projectFilePath(target, '', true) || /^(?:[a-z]:[\\/]|\/)/i.test(target))
    return { label, href: target, end: urlEnd + 1, file: true }
  if (!inner || /\s/.test(inner.replace(/^<|>$/g, ''))) {
    // A URL with whitespace is ambiguous; only accept a `title` after it.
    const first = inner.split(/\s+/)[0] ?? ''
    const href = safeHref(first.replace(/^<|>$/g, ''))
    return href ? { label, href, end: urlEnd + 1 } : null
  }
  const href = safeHref(inner.replace(/^<|>$/g, ''))
  return href ? { label, href, end: urlEnd + 1 } : null
}

// Sticky patterns avoid `text.slice(i)` inside the character loop: slicing on
// every character is O(n^2) copying, which showed up as tens of milliseconds on
// an 18KB reply.
const BARE_URL_START = /https?:\/\//iy
const BARE_URL = /https?:\/\/[^\s<>"'\u3000]+/iy
const AUTOLINK = /<(https?:\/\/|mailto:)([^\s<>]+)>/iy

function trimUrlTail(url: string): string {
  return url.replace(/[.,;:!?'")\]}）】。，；：！？、]+$/u, '')
}

export function parseInline(text: string): Inline[] {
  const nodes: Inline[] = []
  let i = 0
  while (i < text.length) {
    const char = text[i]

    if (char === '\\' && i + 1 < text.length && ESCAPABLE.has(text[i + 1])) {
      appendText(nodes, text[i + 1])
      i += 2
      continue
    }

    if (char === '`') {
      let length = 1
      while (text[i + length] === '`') length += 1
      const run = '`'.repeat(length)
      const close = findExactRun(text, i + length, run)
      if (close > 0) {
        let code = text.slice(i + length, close)
        if (code.length > 1 && code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '') code = code.slice(1, -1)
        nodes.push({ kind: 'code', text: code })
        i = close + length
        continue
      }
      appendText(nodes, run)
      i += length
      continue
    }

    if ((char === '*' || char === '_') && text[i + 1] === char) {
      const marker = char + char
      const openingOk = char === '*' || !isWordChar(text[i - 1])
      const close = openingOk ? findEmphasisCloser(text, i + 2, marker) : -1
      const closingOk = close > 0 && (char === '*' || !isWordChar(text[close + 2]))
      if (close > 0 && closingOk) {
        nodes.push({ kind: 'strong', children: parseInline(text.slice(i + 2, close)) })
        i = close + 2
        continue
      }
      appendText(nodes, marker)
      i += 2
      continue
    }

    if (char === '~' && text[i + 1] === '~') {
      const close = findEmphasisCloser(text, i + 2, '~~')
      if (close > 0) {
        nodes.push({ kind: 'del', children: parseInline(text.slice(i + 2, close)) })
        i = close + 2
        continue
      }
      appendText(nodes, '~~')
      i += 2
      continue
    }

    if ((char === '*' || char === '_') && text[i + 1] !== ' ' && text[i + 1] !== char) {
      const openingOk = char === '*' || !isWordChar(text[i - 1])
      const close = openingOk ? findEmphasisCloser(text, i + 1, char) : -1
      if (close > 0) {
        nodes.push({ kind: 'em', children: parseInline(text.slice(i + 1, close)) })
        i = close + 1
        continue
      }
      appendText(nodes, char)
      i += 1
      continue
    }

    if (char === '!' && text[i + 1] === '[') {
      const link = parseLink(text, i + 1)
      if (link) {
        nodes.push({ kind: 'image', alt: link.label, src: link.href })
        i = link.end
        continue
      }
    }

    if (char === '[') {
      const link = parseLink(text, i)
      if (link) {
        nodes.push({ kind: link.file ? 'file' : 'link', href: link.href, children: parseInline(link.label) })
        i = link.end
        continue
      }
    }

    if (char === '<') {
      AUTOLINK.lastIndex = i
      const match = AUTOLINK.exec(text)
      if (match) {
        const href = safeHref(match[1] + match[2])
        if (href) {
          nodes.push({ kind: 'link', href, children: [{ kind: 'text', text: match[1] + match[2] }] })
          i += match[0].length
          continue
        }
      }
    }

    BARE_URL_START.lastIndex = i
    if (BARE_URL_START.test(text) && (i === 0 || !/[\p{L}\p{N}]/u.test(text[i - 1]))) {
      BARE_URL.lastIndex = i
      const match = BARE_URL.exec(text)
      if (match) {
        const raw = trimUrlTail(match[0])
        const href = safeHref(raw)
        if (href && raw.length > 'https://'.length) {
          nodes.push({ kind: 'link', href, children: [{ kind: 'text', text: raw }] })
          i += raw.length
          continue
        }
      }
    }

    appendText(nodes, char)
    i += 1
  }
  return nodes
}

function joinLines(lines: string[]): Inline[] {
  const inline: Inline[] = []
  lines.forEach((line, index) => {
    if (index) inline.push({ kind: 'br' })
    inline.push(...parseInline(line.trim()))
  })
  return inline
}

function parseBlocks(source: string, depth: number): Block[] {
  if (!source.trim()) return []
  if (depth > MAX_DEPTH) return [{ kind: 'paragraph', inline: [{ kind: 'text', text: source.trim() }] }]
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (isBlank(line)) { i += 1; continue }

    const fence = matchFence(line)
    if (fence) {
      i += 1
      const body: string[] = []
      while (i < lines.length && !isClosingFence(lines[i], fence.char, fence.length)) {
        body.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push({ kind: 'code', lang: sanitizeLang(fence.info), text: body.join('\n') })
      continue
    }

    if (isHr(line)) { blocks.push({ kind: 'hr' }); i += 1; continue }

    const heading = matchHeading(line)
    if (heading) {
      blocks.push({ kind: 'heading', level: heading.level, inline: parseInline(heading.text) })
      i += 1
      continue
    }

    const quote = matchQuote(line)
    if (quote !== null) {
      const body: string[] = []
      while (i < lines.length) {
        const current = matchQuote(lines[i])
        if (current === null) break
        body.push(current)
        i += 1
      }
      blocks.push({ kind: 'quote', blocks: parseBlocks(body.join('\n'), depth + 1) })
      continue
    }

    const item = matchListItem(line)
    if (item) {
      const ordered = item.order !== null
      const baseDepth = item.depth
      const start = item.order ?? 1
      const items: ListItem[] = []
      while (i < lines.length) {
        const current = matchListItem(lines[i])
        if (!current) {
          const continuation = lines[i]
          if (items.length && !isBlank(continuation) && /^[ \t]{2,}/.test(continuation) && !startsBlock(lines, i)) {
            const last = items[items.length - 1]
            const extra = parseInline(continuation.trim())
            if (last.text.length && extra.length) last.text.push({ kind: 'text', text: ' ' })
            last.text.push(...extra)
            i += 1
            continue
          }
          break
        }
        // A different marker type at the top level starts a new list.
        if (current.depth === baseDepth && (current.order !== null) !== ordered) break
        const task = /^\[([ xX])\][ \t]+(.*)$/.exec(current.text)
        items.push({
          depth: Math.max(0, current.depth - baseDepth),
          text: parseInline(task ? task[2] : current.text),
          ...(task ? { checked: task[1].toLowerCase() === 'x' } : {}),
        })
        i += 1
      }
      blocks.push({ kind: 'list', ordered, start, items })
      continue
    }

    if (isTableStart(lines, i)) {
      const head = (splitRow(line) ?? []).map((cell) => parseInline(cell))
      const separator = splitRow(lines[i + 1]) ?? []
      const align: Align[] = separator.map((cell) => cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : 'left')
      i += 2
      const rows: Inline[][][] = []
      while (i < lines.length && !isBlank(lines[i]) && lines[i].includes('|') && !startsBlock(lines, i)) {
        const cells = splitRow(lines[i])
        if (!cells) break
        rows.push(head.map((_, column) => parseInline(cells[column] ?? '')))
        i += 1
      }
      blocks.push({ kind: 'table', head, align, rows })
      continue
    }

    const body: string[] = []
    while (i < lines.length && !isBlank(lines[i])) {
      if (body.length && startsBlock(lines, i)) break
      body.push(lines[i])
      i += 1
    }
    blocks.push({ kind: 'paragraph', inline: joinLines(body) })
  }

  return blocks
}

export function parseMarkdown(source: string): Block[] {
  if (!source) return []
  if (source.length > MAX_MARKDOWN_CHARS) return [{ kind: 'plain', text: source }]
  return parseBlocks(source, 0)
}
