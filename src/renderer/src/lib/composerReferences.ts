import type { ResourceIconRef } from '../../../shared/resourceIconTypes'
import {
  createChatResourceMatcher,
  type ChatResourceKind,
  type ChatResourceMention
} from './chatResourceMentions'

export type NotebookInlineReferenceKind =
  'module' | 'variable' | 'dataframe' | 'data_source' | 'cell_output'

export type InlineComposerReference = {
  from: number
  to: number
  text: string
  kind: ChatResourceKind | 'web' | NotebookInlineReferenceKind
  id?: string
  name: string
  icon?: ResourceIconRef
  available?: boolean
  onOpen?: () => void
  url?: string
}

const FENCE_MARKER_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/u
const INDENT_CODE_RE = /^(?: {4}|\t)/u
const INLINE_CODE_SPAN_RE = /(?<!`)(`+)(?!`)(?:[\s\S]*?(?<!`)\1(?!`)|[\s\S]*$)/gu
const EXPLICIT_COMPOSER_MENTION_RE =
  /^(?:\$|\/(?:agent|prompts):|调用智能体：|(?:agent|skill|wrapper|plugin|connector|mcp):)/iu

export function composerCodeRanges(text: string): Array<{ from: number; to: number }> {
  if (!text) return []
  const hasBacktick = text.includes('`')
  const hasTildeFence = text.includes('~~~')
  const hasIndent = text.includes('    ') || text.includes('\t')
  if (!hasBacktick && !hasTildeFence && !hasIndent) return []

  const ranges: Array<{ from: number; to: number }> = []
  if (hasTildeFence || hasIndent || text.includes('```')) {
    let offset = 0
    let fence: { marker: string; from: number } | undefined
    for (const line of text.split('\n')) {
      const end = offset + line.length
      const marker = FENCE_MARKER_RE.exec(line)
      if (fence) {
        if (
          marker &&
          marker[1][0] === fence.marker[0] &&
          marker[1].length >= fence.marker.length &&
          !marker[2].trim()
        ) {
          ranges.push({ from: fence.from, to: end })
          fence = undefined
        }
      } else if (marker) {
        fence = { marker: marker[1], from: offset }
      } else if (INDENT_CODE_RE.test(line)) {
        ranges.push({ from: offset, to: end })
      }
      offset = end + 1
    }
    if (fence) ranges.push({ from: fence.from, to: text.length })
  }

  if (!hasBacktick) return ranges

  let scanSource = text
  if (ranges.length > 0) {
    let cursor = 0
    let built = ''
    for (let r = 0; r < ranges.length; r += 1) {
      const range = ranges[r]
      if (range.from > cursor) built += text.slice(cursor, range.from)
      const segment = text.slice(range.from, range.to)
      built += segment.replace(/[^\n]/g, ' ')
      cursor = range.to
    }
    if (cursor < text.length) built += text.slice(cursor)
    scanSource = built
  }

  INLINE_CODE_SPAN_RE.lastIndex = 0
  for (
    let match = INLINE_CODE_SPAN_RE.exec(scanSource);
    match;
    match = INLINE_CODE_SPAN_RE.exec(scanSource)
  ) {
    ranges.push({ from: match.index, to: match.index + match[0].length })
  }
  return ranges
}

function httpUrl(value: string): URL | undefined {
  if (!/^https?:\/\/\S+$/iu.test(value)) return undefined
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

/** Decorations describe source ranges; recognizing a reference never rewrites the document. */
export function findInlineComposerReferences(
  text: string,
  resources: readonly ChatResourceMention[],
  onOpenWebUrl?: (url: string) => void
): InlineComposerReference[] {
  if (
    !text ||
    (!text.includes(':') && !text.includes('$') && !text.includes('：') && !text.includes(']('))
  ) {
    return []
  }

  const matcher = createChatResourceMatcher(resources)
  const protectedRanges = composerCodeRanges(text)
  const references: InlineComposerReference[] = []
  const protectedAt = (from: number, to: number): boolean =>
    protectedRanges.some((range) => range.from < to && range.to > from)
  const occupied = (from: number, to: number): boolean =>
    protectedAt(from, to) || references.some((range) => range.from < to && range.to > from)
  const addLink = (from: number, to: number, address: string, label?: string): void => {
    if (occupied(from, to)) return
    const resource = matcher.resolveHref(address)
    if (resource) {
      references.push({ ...resource, from, to, text: text.slice(from, to) })
      return
    }
    const url = httpUrl(address)
    if (url)
      references.push({
        from,
        to,
        kind: 'web',
        name: label ?? url.hostname,
        url: address,
        text: text.slice(from, to),
        onOpen: onOpenWebUrl ? () => onOpenWebUrl(address) : undefined
      })
  }

  if (text.includes('](')) {
    for (const match of text.matchAll(/\[([^\]\n]+)\]\(/gu)) {
      const start = match.index + match[0].length
      let depth = 1
      for (let end = start; end < text.length && text[end] !== '\n'; end++) {
        if (text[end] === '\\') {
          end++
          continue
        }
        if (text[end] === '(') depth++
        if (text[end] === ')' && --depth === 0) {
          addLink(match.index, end + 1, text.slice(start, end), match[1])
          break
        }
      }
    }
  }

  if (resources.length > 0 && (text.includes(':') || text.includes('$') || text.includes('：'))) {
    let offset = 0
    for (const token of matcher.tokenize(text)) {
      const end = offset + token.text.length
      if (
        token.kind === 'resource' &&
        EXPLICIT_COMPOSER_MENTION_RE.test(token.text) &&
        !occupied(offset, end)
      ) {
        references.push({ ...token.resource, from: offset, to: end, text: token.text })
      }
      offset = end
    }
  }

  if (text.includes('http://') || text.includes('https://') || /https?:\/\//iu.test(text)) {
    for (const match of text.matchAll(/https?:\/\/[^\s<>"'`，。！？、；]+/giu)) {
      let address = match[0].replace(/[.,;!?]+$/u, '')
      while (
        address.endsWith(')') &&
        (address.match(/\)/g)?.length ?? 0) > (address.match(/\(/g)?.length ?? 0)
      ) {
        address = address.slice(0, -1)
      }
      addLink(match.index, match.index + address.length, address)
    }
  }

  return references.length > 1
    ? references.sort((left, right) => left.from - right.from)
    : references
}

export function inlineReferenceInsertion(
  source: string,
  from: number,
  to: number,
  reference: string
): {
  from: number
  to: number
  insert: string
  cursor: number
} {
  const before = source.slice(0, from)
  const after = source.slice(to)
  const leading = before && !/\s$/u.test(before) ? ' ' : ''
  const trailing = /^[ \t]/u.test(after) ? '' : ' '
  const insert = `${leading}${reference.trim()}${trailing}`
  return { from, to, insert, cursor: from + insert.length + (!trailing ? 1 : 0) }
}
