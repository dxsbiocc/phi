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

export type ChatResourceMatcher = {
  tokenize: (text: string) => ChatResourceToken[]
  resolveExact: (text: string) => ChatResourceMention | undefined
  resolveHref: (href: string | undefined) => ChatResourceMention | undefined
}

type ResourceIndex = Map<string, ChatResourceMention | null>

interface AliasTrieNode {
  children: Map<number, AliasTrieNode> | null
  terminal: boolean
  resource: ChatResourceMention | null
}

interface AliasTrie {
  root: AliasTrieNode
  hasEntries: boolean
  hasNonAscii: boolean
}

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

// Constant-size trigger scanner: either a full URL or one of the 10 fixed mention prefixes.
// Complexity is O(|text|) regardless of whether the catalog has 10 or 10,000 resources.
const FIXED_TRIGGER_SOURCE = `${URL_PATTERN}|(/agent:|/prompts:|调用智能体：|\\$|(?:agent|skill|wrapper|plugin|connector|mcp):)`

const WORD_CHARACTER = /[\p{L}\p{N}\p{M}_-]/u
const HAN_CHARACTER = /\p{Script=Han}/u
const LATIN_CHARACTER = /\p{Script=Latin}/u
const NON_BARE_PATH_PREFIX = /^(?:\/|\.\.?\/|~\/|[a-z]:\/)/iu
const EXPLICIT_PREFIX_STRIP =
  /^(?:\$|(?:agent|skill|wrapper|plugin|connector|mcp):\/\/|(?:agent|skill|wrapper|plugin|connector|mcp):|\/(?:agent|prompts):|调用智能体：)/iu

const matcherCache = new WeakMap<readonly ChatResourceMention[], ChatResourceMatcher>()

function createTrie(): AliasTrie {
  return {
    root: { children: null, terminal: false, resource: null },
    hasEntries: false,
    hasNonAscii: false
  }
}

function insertTrieAlias(
  trie: AliasTrie,
  alias: string,
  resource: ChatResourceMention | null
): void {
  let node = trie.root
  for (let i = 0; i < alias.length; i += 1) {
    const code = alias.charCodeAt(i)
    if (code >= 128) trie.hasNonAscii = true
    let children = node.children
    if (!children) {
      children = new Map<number, AliasTrieNode>()
      node.children = children
    }
    let next = children.get(code)
    if (!next) {
      next = { children: null, terminal: false, resource: null }
      children.set(code, next)
    }
    node = next
  }
  node.terminal = true
  node.resource = resource
  trie.hasEntries = true
}

function matchLongestAliasInTrie(
  trie: AliasTrie,
  text: string,
  startOffset: number
): { end: number; resource: ChatResourceMention | null } | null {
  if (!trie.hasEntries) return null
  let node: AliasTrieNode | undefined = trie.root
  let pos = startOffset
  const len = text.length
  let bestEnd = -1
  let bestResource: ChatResourceMention | null = null

  while (pos < len && node) {
    const children = node.children
    if (!children) break
    const code = text.charCodeAt(pos)
    if (code < 128) {
      const lowerCode = code >= 65 && code <= 90 ? code + 32 : code
      node = children.get(lowerCode)
      if (!node) break
      pos += 1
    } else {
      if (!trie.hasNonAscii) break
      const cp = text.codePointAt(pos)!
      const charLen = cp > 0xffff ? 2 : 1
      const lower = (charLen === 1 ? text[pos] : text.slice(pos, pos + 2)).toLowerCase()
      let nextNode: AliasTrieNode | undefined = node
      for (let k = 0; k < lower.length; k += 1) {
        nextNode = nextNode.children?.get(lower.charCodeAt(k))
        if (!nextNode) break
      }
      if (!nextNode) break
      node = nextNode
      pos += charLen
    }
    if (node.terminal) {
      bestEnd = pos
      bestResource = node.resource
    }
  }

  return bestEnd !== -1 ? { end: bestEnd, resource: bestResource } : null
}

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

function canMentionBare(value: string): boolean {
  return !value.includes('\\') && !NON_BARE_PATH_PREFIX.test(value)
}

function codePointAt(text: string, index: number): string {
  return index >= 0 && index < text.length ? String.fromCodePoint(text.codePointAt(index)!) : ''
}

function hasMentionBoundaries(text: string, start: number, end: number): boolean {
  const before =
    start > 0
      ? codePointAt(
          text,
          start >= 2 && text.codePointAt(start - 2)! > 0xffff ? start - 2 : start - 1
        )
      : ''
  const after = codePointAt(text, end)
  const reference = text.slice(start, end).replace(EXPLICIT_PREFIX_STRIP, '')
  const allowHanAfter = LATIN_CHARACTER.test(reference) && !HAN_CHARACTER.test(reference)
  // Every mention starts with an explicit prefix, so a preceding Han character cannot merge into it.
  const invalidBefore = before !== '' && WORD_CHARACTER.test(before) && !HAN_CHARACTER.test(before)
  const invalidAfter =
    after !== '' && WORD_CHARACTER.test(after) && !(allowHanAfter && HAN_CHARACTER.test(after))
  if (invalidBefore || invalidAfter) return false
  if ((before !== '' && /[./\\@:$]/u.test(before)) || (after !== '' && /[/\\@]/u.test(after))) {
    return false
  }
  if (start >= 2 && text.charCodeAt(start - 2) === 36 && text.charCodeAt(start - 1) === 123) {
    return false
  }
  return !(after === '.' && /[\p{L}\p{N}_/\\]/u.test(codePointAt(text, end + 1)))
}

function indexCatalogResources(resources: readonly ChatResourceMention[]): {
  byKind: Record<ChatResourceKind, ResourceIndex>
  byKindId: Record<ChatResourceKind, Map<string, ChatResourceMention>>
  explicitTries: Record<ChatResourceKind, AliasTrie>
  bareSkillTrie: AliasTrie
  bareAgentTrie: AliasTrie
  hasAnyReference: boolean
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
  const explicitTries: Record<ChatResourceKind, AliasTrie> = {
    agent: createTrie(),
    skill: createTrie(),
    wrapper: createTrie(),
    plugin: createTrie(),
    mcp: createTrie()
  }
  const bareSkillTrie = createTrie()
  const bareAgentTrie = createTrie()

  for (const resource of resources) {
    const normalizedId = resource.id.trim().toLowerCase()
    if (
      normalizedId &&
      !/[\r\n]/u.test(normalizedId) &&
      !byKindId[resource.kind].has(normalizedId)
    ) {
      byKindId[resource.kind].set(normalizedId, resource)
    }
    for (const value of [resource.name, resource.id, ...(resource.aliases ?? [])]) {
      const alias = value.trim().toLowerCase()
      if (!alias || /[\r\n]/u.test(alias)) continue
      addAlias(byKind[resource.kind], alias, resource)
    }
  }

  let hasAnyReference = false
  for (const kind of ['agent', 'skill', 'wrapper', 'plugin', 'mcp'] as const) {
    for (const [alias, resolved] of byKind[kind]) {
      hasAnyReference = true
      insertTrieAlias(explicitTries[kind], alias, resolved)
      if (kind === 'skill' && canMentionBare(alias)) {
        insertTrieAlias(bareSkillTrie, alias, resolved)
      } else if (kind === 'agent' && canMentionBare(alias)) {
        insertTrieAlias(bareAgentTrie, alias, resolved)
      }
    }
  }

  return {
    byKind,
    byKindId,
    explicitTries,
    bareSkillTrie,
    bareAgentTrie,
    hasAnyReference
  }
}

const EMPTY_MATCHER: ChatResourceMatcher = {
  tokenize: (text: string) => (text ? [{ kind: 'text', text }] : []),
  resolveExact: () => undefined,
  resolveHref: () => undefined
}

function buildChatResourceMatcher(resources: readonly ChatResourceMention[]): ChatResourceMatcher {
  if (resources.length === 0) return EMPTY_MATCHER
  const { byKind, byKindId, explicitTries, bareSkillTrie, bareAgentTrie, hasAnyReference } =
    indexCatalogResources(resources)
  if (!hasAnyReference) return EMPTY_MATCHER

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

  const triggerPattern = new RegExp(FIXED_TRIGGER_SOURCE, 'giu')

  const trieForPrefix = (lowerPrefix: string): AliasTrie => {
    if (lowerPrefix === '$') return bareSkillTrie
    if (
      lowerPrefix === '/agent:' ||
      lowerPrefix === '/prompts:' ||
      lowerPrefix === '调用智能体：'
    ) {
      return bareAgentTrie
    }
    const kindKey = lowerPrefix.slice(0, -1)
    return explicitTries[REFERENCE_KINDS[kindKey]]
  }

  const hasPotentialResourceOrUrl = (text: string): boolean => {
    if (text.includes(':') || text.includes('$') || text.includes('：')) return true
    return text.includes('.') && /www\./i.test(text)
  }

  const tokenize = (text: string): ChatResourceToken[] => {
    if (!text) return []
    if (!hasPotentialResourceOrUrl(text)) return [{ kind: 'text', text }]
    const tokens: ChatResourceToken[] = []
    let plainStart = 0
    triggerPattern.lastIndex = 0

    for (let match = triggerPattern.exec(text); match; match = triggerPattern.exec(text)) {
      const prefixGroup = match[1]
      if (!prefixGroup) {
        // Matched URL_PATTERN as a whole
        let matchedText = match[0]
        let resource = matchedText.includes('://') ? resolveHref(matchedText) : undefined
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
        triggerPattern.lastIndex = end
        continue
      }

      const prefixEnd = match.index + prefixGroup.length
      const trie = trieForPrefix(prefixGroup.toLowerCase())
      const trieHit = matchLongestAliasInTrie(trie, text, prefixEnd)
      if (!trieHit) continue

      const end = trieHit.end
      triggerPattern.lastIndex = end
      const resource = trieHit.resource
      if (!resource || !hasMentionBoundaries(text, match.index, end)) continue
      if (match.index > plainStart) {
        tokens.push({ kind: 'text', text: text.slice(plainStart, match.index) })
      }
      tokens.push({ kind: 'resource', text: text.slice(match.index, end), resource })
      plainStart = end
    }

    if (plainStart < text.length) tokens.push({ kind: 'text', text: text.slice(plainStart) })
    return tokens
  }

  return { tokenize, resolveExact, resolveHref }
}

export function createChatResourceMatcher(
  resources: readonly ChatResourceMention[]
): ChatResourceMatcher {
  if (resources.length === 0) return EMPTY_MATCHER
  let cached = matcherCache.get(resources)
  if (!cached) {
    cached = buildChatResourceMatcher(resources)
    matcherCache.set(resources, cached)
  }
  return cached
}
