import type { ResourceIconRef } from '../../../shared/resourceIconTypes'

export type ChatResourceKind = 'agent' | 'skill' | 'wrapper' | 'plugin' | 'mcp'

export type ChatResourceMention = {
  kind: ChatResourceKind
  id: string
  name: string
  icon?: ResourceIconRef
  available?: boolean
  aliases?: readonly string[]
  onOpen?: () => void
}

export type ChatResourceToken =
  { kind: 'text'; text: string } | { kind: 'resource'; text: string; resource: ChatResourceMention }

type ResourceIndex = Map<string, ChatResourceMention | null>

const REFERENCE_KINDS: Record<string, ChatResourceKind> = {
  agent: 'agent',
  skill: 'skill',
  wrapper: 'wrapper',
  plugin: 'plugin',
  connector: 'mcp',
  mcp: 'mcp'
}

// Consume URLs as a whole so their path, query and host cannot produce mentions.
const URL_PATTERN =
  '(?:[a-z][a-z\\d+.-]*://|www\\.)[^\\s<>"\'`()\\[\\]{},;，。！？、：；（）【】《》「」『』“”‘’]+'
const WORD_CHARACTER = /[\p{L}\p{N}\p{M}_-]/u
const HAN_CHARACTER = /\p{Script=Han}/u

function addAlias(index: ResourceIndex, alias: string, resource: ChatResourceMention): void {
  const existing = index.get(alias)
  if (existing === undefined) index.set(alias, resource)
  else if (existing && (existing.kind !== resource.kind || existing.id !== resource.id)) {
    // Multiple source paths still share one name-only skill or agent invocation.
    const sameInvocation =
      (existing.kind === 'skill' || existing.kind === 'agent') &&
      existing.kind === resource.kind &&
      existing.name.trim().toLowerCase() === resource.name.trim().toLowerCase()
    if (!sameInvocation) index.set(alias, null)
    else if (
      existing.kind === 'agent' &&
      existing.available === false &&
      resource.available !== false
    )
      index.set(alias, resource)
  }
}

function escapePattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function canMentionBare(value: string): boolean {
  return !value.includes('\\') && !/^(?:\/|\.\.?\/|~\/|[a-z]:\/)/iu.test(value)
}

function codePointAt(text: string, index: number): string {
  return index >= 0 && index < text.length ? String.fromCodePoint(text.codePointAt(index)!) : ''
}

function hasMentionBoundaries(text: string, start: number, end: number): boolean {
  const before = text.slice(Math.max(0, start - 2), start).match(/.$/u)?.[0] ?? ''
  const after = codePointAt(text, end)
  const reference = text
    .slice(start, end)
    .replace(
      /^(?:\$|(?:agent|skill|wrapper|plugin|connector|mcp):\/\/|(?:agent|skill|wrapper|plugin|connector|mcp):|\/(?:agent|prompts):|调用智能体：)/iu,
      ''
    )
  const allowHanAfter = /\p{Script=Latin}/u.test(reference) && !HAN_CHARACTER.test(reference)
  // Every mention starts with an explicit prefix, so a preceding Han character cannot merge into it.
  const invalidBefore = WORD_CHARACTER.test(before) && !HAN_CHARACTER.test(before)
  const invalidAfter = WORD_CHARACTER.test(after) && !(allowHanAfter && HAN_CHARACTER.test(after))
  if (invalidBefore || invalidAfter) return false
  if (/[./\\@:$]/u.test(before) || /[/\\@]/u.test(after)) return false
  if (text.slice(Math.max(0, start - 2), start) === '${') return false
  return !(after === '.' && /[\p{L}\p{N}_/\\]/u.test(codePointAt(text, end + 1)))
}

function registerResourceAliases(
  resource: ChatResourceMention,
  byKind: Record<ChatResourceKind, ResourceIndex>,
  references: Set<string>
): void {
  for (const value of [resource.name, resource.id, ...(resource.aliases ?? [])]) {
    const alias = value.trim().toLowerCase()
    if (!alias || /[\r\n]/u.test(alias)) continue
    addAlias(byKind[resource.kind], alias, resource)
    for (const [prefix, kind] of Object.entries(REFERENCE_KINDS)) {
      if (kind === resource.kind) references.add(`${prefix}:${alias}`)
    }
    if (resource.kind === 'skill' && canMentionBare(alias)) references.add(`$${alias}`)
    if (resource.kind === 'agent' && canMentionBare(alias)) {
      for (const prefix of ['/agent:', '/prompts:', '调用智能体：'])
        references.add(`${prefix}${alias}`)
    }
  }
}

function indexCatalogResources(resources: readonly ChatResourceMention[]): {
  byKind: Record<ChatResourceKind, ResourceIndex>
  byKindId: Record<ChatResourceKind, Map<string, ChatResourceMention>>
  references: Set<string>
} {
  const byKind: Record<ChatResourceKind, ResourceIndex> = {
    agent: new Map(),
    skill: new Map(),
    wrapper: new Map(),
    plugin: new Map(),
    mcp: new Map()
  }
  const byKindId: Record<ChatResourceKind, Map<string, ChatResourceMention>> = {
    agent: new Map(),
    skill: new Map(),
    wrapper: new Map(),
    plugin: new Map(),
    mcp: new Map()
  }
  const references = new Set<string>()
  for (const resource of resources) {
    const normalizedId = resource.id.trim().toLowerCase()
    if (
      normalizedId &&
      !/[\r\n]/u.test(normalizedId) &&
      !byKindId[resource.kind].has(normalizedId)
    ) {
      byKindId[resource.kind].set(normalizedId, resource)
    }
    registerResourceAliases(resource, byKind, references)
  }
  return { byKind, byKindId, references }
}

export function createChatResourceMatcher(resources: readonly ChatResourceMention[]): {
  tokenize: (text: string) => ChatResourceToken[]
  resolveExact: (text: string) => ChatResourceMention | undefined
  resolveHref: (href: string | undefined) => ChatResourceMention | undefined
} {
  const { byKind, byKindId, references } = indexCatalogResources(resources)

  const resolveExact = (text: string): ChatResourceMention | undefined => {
    const reference = text.trim().toLowerCase()
    if (reference.startsWith('$')) {
      const alias = reference.slice(1)
      return canMentionBare(alias) ? (byKind.skill.get(alias) ?? undefined) : undefined
    }
    const agentInvocation = /^(?:\/(?:agent|prompts):|调用智能体：)(.+)$/u.exec(reference)
    if (agentInvocation) {
      const alias = agentInvocation[1]
      return canMentionBare(alias) ? (byKind.agent.get(alias) ?? undefined) : undefined
    }
    const explicit = /^(agent|skill|wrapper|plugin|connector|mcp):(.+)$/u.exec(reference)
    if (explicit) return byKind[REFERENCE_KINDS[explicit[1]]].get(explicit[2]) ?? undefined
    return undefined
  }

  const resolveHref = (href: string | undefined): ChatResourceMention | undefined => {
    if (!href || href !== href.trim()) return undefined
    const match = /^(agent|skill|wrapper|plugin|connector|mcp):\/\/([^\\?#]+?)\/?$/iu.exec(href)
    if (!match || match[2].startsWith('/')) return undefined
    try {
      const alias = decodeURIComponent(match[2])
      if (alias !== alias.trim() || /[?#\p{Cc}]/u.test(alias)) return undefined
      const kind = REFERENCE_KINDS[match[1].toLowerCase()]
      const key = alias.toLowerCase()
      // Exact catalog IDs (including namespaced or percent-encoded IDs) take precedence over aliases; subpaths never match.
      return byKindId[kind].get(key) ?? byKind[kind].get(key) ?? undefined
    } catch {
      return undefined
    }
  }

  const pattern = references.size
    ? new RegExp(
        `${URL_PATTERN}|${[...references]
          .sort((left, right) => right.length - left.length)
          .map(escapePattern)
          .join('|')}`,
        'giu'
      )
    : undefined

  const hasPotentialResourceOrUrl = (text: string): boolean => {
    if (text.includes(':') || text.includes('$') || text.includes('：')) return true
    return text.includes('.') && /www\./i.test(text)
  }

  const tokenize = (text: string): ChatResourceToken[] => {
    if (!text) return []
    if (!pattern || !hasPotentialResourceOrUrl(text)) return [{ kind: 'text', text }]
    const tokens: ChatResourceToken[] = []
    let plainStart = 0
    pattern.lastIndex = 0
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      let matchedText = match[0]
      let resource = matchedText.includes('://')
        ? resolveHref(matchedText)
        : resolveExact(matchedText)
      // Trailing sentence punctuation belongs to the surrounding prose, not the root URI.
      if (!resource && matchedText.includes('://') && /[.!:]$/.test(matchedText)) {
        const trimmed = matchedText.replace(/[.!:]+$/u, '')
        resource = resolveHref(trimmed)
        if (resource) matchedText = trimmed
      }
      const end = match.index + matchedText.length
      if (!resource || !hasMentionBoundaries(text, match.index, end)) continue
      if (match.index > plainStart) {
        tokens.push({ kind: 'text', text: text.slice(plainStart, match.index) })
      }
      tokens.push({ kind: 'resource', text: matchedText, resource })
      plainStart = end
    }
    if (plainStart < text.length) tokens.push({ kind: 'text', text: text.slice(plainStart) })
    return tokens
  }

  return { tokenize, resolveExact, resolveHref }
}
