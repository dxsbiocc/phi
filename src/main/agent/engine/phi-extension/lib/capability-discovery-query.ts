/**
 * Query normalization, prohibition-clause stripping, and token/synonym signal
 * extraction for task-scoped capability discovery.
 *
 * Pure TypeScript module inside `phi-extension/lib`: zero disk/network I/O.
 */

import { escapeRegExp } from '../../../../../shared/textEscaping'
import {
  ASCII_STOPWORDS,
  CJK_STOP_BIGRAMS,
  GENERIC_TABULAR_EXTENSIONS,
  SYNONYM_GROUPS,
  WORKSPACE_EXTENSION_SIGNALS
} from './capability-discovery-types'
import { joinHyphenatedCompoundToken } from './capability-text-utils'

export { escapeRegExp }

function computeAsciiCharMask(lower: string): number {
  let mask = 0
  for (let i = 0; i < lower.length; i += 1) {
    const c = lower.charCodeAt(i)
    if (c >= 97 && c <= 122) mask |= 1 << (c - 97)
    else if (c >= 48 && c <= 57) mask |= 1 << (26 + ((c - 48) % 6))
  }
  return mask
}

export const PURE_CHITCHAT_RE =
  /^\s*(?:hi|hello|hey|thanks|thank you|ok|okay|ping|test|你好|您好|谢谢|感谢|好的|收到|测试)[!！。.?？\s]*$/iu

const PURE_DISCUSSION_RE =
  /(?:有什么区别|有何区别|的区别是什么|是什么原理|怎么理解|对比一下概念|\bwhat(?:'s| is) the difference between\b|\bcompare the concept\b)/iu

const PROHIBITION_TRIGGER_RE =
  /(?:(?:不要(?:使用|用|运行|调用)|禁止(?:使用|用|运行|调用)|别用)\s*((?:(?!\.(?:\s|$))[^!?;；。，,\n])+)|(?:do\s+not\s+use|don't\s+use|never\s+use|avoid\s+using)\s+((?:(?!\.(?:\s|$))[^!?;；。\n])+))/giu

const EN_PURPOSE_TAIL_RE = /\s+(?:to|for|on|in|with|as|when|while|because|since|instead)\b.*$/iu

function cleanProhibitedToken(raw: string): string | undefined {
  const withoutParens = raw.replace(/\s*\([^)]*\)?$/gu, '')
  const trimmed = withoutParens
    .trim()
    .replace(/^[\s"'`“”‘’()[\]{}<>]+/u, '')
    .replace(/[\s"'`“”‘’()[\]{}<>.,!?;:]+$/u, '')
  if (!trimmed) return undefined
  const asciiPrefix = /^([a-z0-9][a-z0-9_.:/-]*)\s*[\u4e00-\u9fff]/iu.exec(trimmed)
  if (asciiPrefix && asciiPrefix[1]) {
    return asciiPrefix[1].toLowerCase()
  }
  return trimmed.toLowerCase()
}

function stripEnglishProhibitionClause(clause: string, prohibitedIds: Set<string>): string {
  const commaParts = clause.split(',')
  const keptParts: string[] = []
  const remainderParts: string[] = []
  let stopped = false
  for (let i = 0; i < commaParts.length; i += 1) {
    const part = commaParts[i]!
    if (stopped) {
      remainderParts.push(part)
      continue
    }
    if (i === 0) {
      keptParts.push(part)
      continue
    }
    const trimmedPart = part.trim()
    const wordCount = trimmedPart.split(/\s+/u).filter(Boolean).length
    if (
      /^(?:only|please|instead|just|run|use|inspect|check|execute)\b/iu.test(trimmedPart) ||
      wordCount > 3
    ) {
      stopped = true
      remainderParts.push(part)
    } else {
      keptParts.push(part)
    }
  }
  const rawTargetSegment = keptParts.join(',')
  const purposeMatch = EN_PURPOSE_TAIL_RE.exec(rawTargetSegment)
  const targetSegment = purposeMatch
    ? rawTargetSegment.slice(0, purposeMatch.index)
    : rawTargetSegment
  const preservedTail = [
    ...(purposeMatch ? [purposeMatch[0]] : []),
    ...(remainderParts.length > 0 ? [remainderParts.join(',')] : [])
  ].join(' ')
  for (const piece of targetSegment.split(/\s*(?:,|、|\band\b|\bor\b)\s*/iu)) {
    const cleaned = cleanProhibitedToken(piece)
    if (cleaned) prohibitedIds.add(cleaned)
  }
  return preservedTail ? ` ${preservedTail} ` : ' '
}

export function extractProhibitedTargets(prompt: string): {
  prohibitedIds: Set<string>
  strippedPrompt: string
} {
  const prohibitedIds = new Set<string>()
  PROHIBITION_TRIGGER_RE.lastIndex = 0
  if (!PROHIBITION_TRIGGER_RE.test(prompt)) {
    return { prohibitedIds, strippedPrompt: prompt }
  }
  PROHIBITION_TRIGGER_RE.lastIndex = 0
  const strippedPrompt = prompt.replace(
    PROHIBITION_TRIGGER_RE,
    (_full, zhClause: string | undefined, enClause: string | undefined) => {
      const clause = zhClause ?? enClause ?? ''
      if (enClause !== undefined) {
        return stripEnglishProhibitionClause(clause, prohibitedIds)
      }
      const zhPurposeMatch = /(?:来|用于|进行|做|执行|分析|检查|跑)[\s\S]*$/u.exec(clause)
      const zhTargetSegment = zhPurposeMatch ? clause.slice(0, zhPurposeMatch.index) : clause
      for (const piece of zhTargetSegment.split(/\s*(?:、|和|或|与|及|\band\b|\bor\b)\s*/iu)) {
        const cleaned = cleanProhibitedToken(piece)
        if (cleaned) prohibitedIds.add(cleaned)
      }
      const zhPreserved = zhPurposeMatch
        ? zhPurposeMatch[0].replace(/^(?:来做|来进行|来执行|来|用于|进行|做|执行)+/u, '').trim()
        : ''
      return zhPreserved ? ` ${zhPreserved} ` : ' '
    }
  )
  return { prohibitedIds, strippedPrompt }
}

export function isPureDiscussionPrompt(prompt: string): boolean {
  return PURE_DISCUSSION_RE.test(prompt)
}

export function isPureAsciiTerm(term: string): boolean {
  if (term.length === 0) return false
  for (let i = 0; i < term.length; i += 1) {
    const c = term.charCodeAt(i)
    const ok =
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 95 ||
      c === 46 ||
      c === 47 ||
      c === 45 ||
      c === 32 ||
      c === 9
    if (!ok) return false
  }
  return true
}

function isAsciiAlnumCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122)
}

function isAsciiIdentifierCode(code: number): boolean {
  return isAsciiAlnumCode(code) || code === 95 || code === 45
}

/**
 * Zero-allocation equivalent of `new RegExp(\`(?:^|[^a-z0-9])${escapeRegExp(term)}(?:$|[^a-z0-9])\`, 'u').test(lowerHaystack)`.
 */
export function hasAsciiAlnumBoundaryMatch(lowerHaystack: string, lowerTerm: string): boolean {
  if (!lowerHaystack || !lowerTerm) return false
  let pos = lowerHaystack.indexOf(lowerTerm)
  const termLen = lowerTerm.length
  const hayLen = lowerHaystack.length
  while (pos !== -1) {
    const beforeOk = pos === 0 || !isAsciiAlnumCode(lowerHaystack.charCodeAt(pos - 1))
    const end = pos + termLen
    const afterOk = end === hayLen || !isAsciiAlnumCode(lowerHaystack.charCodeAt(end))
    if (beforeOk && afterOk) return true
    pos = lowerHaystack.indexOf(lowerTerm, pos + 1)
  }
  return false
}

/**
 * Zero-allocation equivalent of `new RegExp(\`(?:^|[^a-z0-9_-])${escapeRegExp(term)}(?:$|[^a-z0-9_-])\`, 'u').test(lowerHaystack)`.
 */
export function hasAsciiIdentifierBoundaryMatch(lowerHaystack: string, lowerTerm: string): boolean {
  if (!lowerHaystack || !lowerTerm) return false
  let pos = lowerHaystack.indexOf(lowerTerm)
  const termLen = lowerTerm.length
  const hayLen = lowerHaystack.length
  while (pos !== -1) {
    const beforeOk = pos === 0 || !isAsciiIdentifierCode(lowerHaystack.charCodeAt(pos - 1))
    const end = pos + termLen
    const afterOk = end === hayLen || !isAsciiIdentifierCode(lowerHaystack.charCodeAt(end))
    if (beforeOk && afterOk) return true
    pos = lowerHaystack.indexOf(lowerTerm, pos + 1)
  }
  return false
}

export function textMatchesToken(haystack: string, tok: string): boolean {
  if (!haystack || !tok) return false
  let asciiAlnum = true
  for (let i = 0; i < tok.length; i += 1) {
    if (!isAsciiAlnumCode(tok.charCodeAt(i))) {
      asciiAlnum = false
      break
    }
  }
  if (!asciiAlnum) return haystack.includes(tok)
  return hasAsciiAlnumBoundaryMatch(haystack, tok)
}

interface FallbackSynonymPhraseSpec {
  readonly groupIdx: number
  readonly term: string
  readonly pureAscii: boolean
  readonly charMask: number
}

interface PreindexedSynonymTable {
  readonly tokenToGroups: ReadonlyMap<string, readonly number[]>
  readonly fallbackPhrases: readonly FallbackSynonymPhraseSpec[]
  readonly matchedStampBuf: Uint32Array
}

function isGuaranteedDirectToken(term: string): boolean {
  if (term.length < 2) return false
  if (/^[a-z0-9][a-z0-9_./-]*[a-z0-9_]$/u.test(term) && !ASCII_STOPWORDS.has(term)) {
    return true
  }
  if (/^[\u4e00-\u9fff]{2}$/u.test(term) && !CJK_STOP_BIGRAMS.has(term)) {
    return true
  }
  return false
}

const PREINDEXED_SYNONYMS: PreindexedSynonymTable = (() => {
  const tokenToGroups = new Map<string, number[]>()
  const fallbackPhrases: FallbackSynonymPhraseSpec[] = []
  for (let g = 0; g < SYNONYM_GROUPS.length; g += 1) {
    const group = SYNONYM_GROUPS[g]!
    for (let t = 0; t < group.length; t += 1) {
      const term = group[t]!
      let list = tokenToGroups.get(term)
      if (!list) {
        list = [g]
        tokenToGroups.set(term, list)
      } else if (list[list.length - 1] !== g) {
        list.push(g)
      }
      if (!isGuaranteedDirectToken(term)) {
        fallbackPhrases.push({
          groupIdx: g,
          term,
          pureAscii: isPureAsciiTerm(term),
          charMask: computeAsciiCharMask(term)
        })
      }
    }
  }
  return {
    tokenToGroups,
    fallbackPhrases,
    matchedStampBuf: new Uint32Array(SYNONYM_GROUPS.length)
  }
})()

let synonymStampCounter = 1

function collectMatchedSynonymGroups(
  lower: string,
  directTokens: readonly string[]
): readonly (readonly string[])[] {
  synonymStampCounter = (synonymStampCounter + 1) | 0
  if (synonymStampCounter <= 0) {
    PREINDEXED_SYNONYMS.matchedStampBuf.fill(0)
    synonymStampCounter = 1
  }
  const stamp = synonymStampCounter
  const { tokenToGroups, fallbackPhrases, matchedStampBuf } = PREINDEXED_SYNONYMS
  let hitCount = 0

  for (let i = 0; i < directTokens.length; i += 1) {
    const groups = tokenToGroups.get(directTokens[i]!)
    if (!groups) continue
    for (let k = 0; k < groups.length; k += 1) {
      const g = groups[k]!
      if (matchedStampBuf[g] !== stamp) {
        matchedStampBuf[g] = stamp
        hitCount += 1
      }
    }
  }

  const queryMask = computeAsciiCharMask(lower)
  for (let i = 0; i < fallbackPhrases.length; i += 1) {
    const spec = fallbackPhrases[i]!
    if (matchedStampBuf[spec.groupIdx] === stamp) continue
    if ((queryMask & spec.charMask) !== spec.charMask) continue
    if (!lower.includes(spec.term)) continue
    if (spec.pureAscii && !hasAsciiAlnumBoundaryMatch(lower, spec.term)) continue
    matchedStampBuf[spec.groupIdx] = stamp
    hitCount += 1
  }

  if (hitCount === 0) return []
  const out: (readonly string[])[] = []
  for (let g = 0; g < SYNONYM_GROUPS.length; g += 1) {
    if (matchedStampBuf[g] === stamp) {
      out.push(SYNONYM_GROUPS[g]!)
    }
  }
  return out
}

export function extractQuerySignals(prompt: string): {
  directTokens: string[]
  compoundSegments: Map<string, readonly string[]>
  matchedSynonymGroups: readonly (readonly string[])[]
  prohibitedIds: Set<string>
  strippedPrompt: string
} {
  const { prohibitedIds, strippedPrompt } = extractProhibitedTargets(prompt)
  const lower = strippedPrompt.toLowerCase()
  const direct = new Set<string>()
  const compoundSegments = new Map<string, readonly string[]>()

  for (const match of lower.matchAll(/[a-z0-9][a-z0-9_./-]{1,}/gu)) {
    const token = match[0].replace(/[./-]+$/u, '')
    if (token.length < 2) continue
    const rawSegs = token.split(/[/_.-]+/u).filter((seg) => seg.length > 0)
    const segs = rawSegs.filter((seg) => seg.length >= 2 && !ASCII_STOPWORDS.has(seg))
    if (rawSegs.length > 1 && segs.length === 0) continue
    if (!ASCII_STOPWORDS.has(token)) direct.add(token)
    const joined = joinHyphenatedCompoundToken(token, rawSegs)
    if (joined && !ASCII_STOPWORDS.has(joined)) direct.add(joined)
    if (segs.length > 1) {
      compoundSegments.set(token, segs)
      for (const seg of segs) direct.add(seg)
    }
  }
  for (const match of lower.matchAll(/[\u4e00-\u9fff]{2,}/gu)) {
    const phrase = match[0]
    if (!CJK_STOP_BIGRAMS.has(phrase)) direct.add(phrase)
    for (let i = 0; i < phrase.length - 1; i += 1) {
      const bigram = phrase.slice(i, i + 2)
      if (!CJK_STOP_BIGRAMS.has(bigram)) direct.add(bigram)
    }
  }

  const directTokens = [...direct]
  const matchedSynonymGroups = collectMatchedSynonymGroups(lower, directTokens)

  return {
    directTokens,
    compoundSegments,
    matchedSynonymGroups,
    prohibitedIds,
    strippedPrompt
  }
}

export function expandQueryTokens(prompt: string): string[] {
  const { directTokens, matchedSynonymGroups } = extractQuerySignals(prompt)
  const tokens = new Set<string>(directTokens)
  for (const group of matchedSynonymGroups) {
    for (const term of group) tokens.add(term)
  }
  return [...tokens]
}

function scoreDerivedWorkspaceSignals(
  derivedSignals: readonly string[],
  params: {
    inlineProhibitedIds: ReadonlySet<string>
    idLower: string
    titleLower: string
    aliasText: string
    summaryLower: string
    tagText: string
  }
): number {
  let best = 0
  for (const sig of derivedSignals) {
    if (params.inlineProhibitedIds.has(sig)) continue
    if (
      textMatchesToken(params.idLower, sig) ||
      textMatchesToken(params.titleLower, sig) ||
      textMatchesToken(params.aliasText, sig)
    ) {
      return 14
    }
    if (textMatchesToken(params.summaryLower, sig) || textMatchesToken(params.tagText, sig)) {
      best = Math.max(best, 10)
    }
  }
  return best
}

export function scoreWorkspaceExtensionBonus(params: {
  workspaceExts: readonly string[]
  entryInputs: ReadonlySet<string>
  matchScore: number
  inlineProhibitedIds: ReadonlySet<string>
  idLower: string
  titleLower: string
  aliasText: string
  summaryLower: string
  tagText: string
  matchedBy: string[]
}): number {
  let workspaceBonus = 0
  for (const ext of params.workspaceExts) {
    const baseExt = ext.endsWith('.gz') ? ext.slice(0, -3) : ext
    const isGenericTabular =
      GENERIC_TABULAR_EXTENSIONS.has(ext) || GENERIC_TABULAR_EXTENSIONS.has(baseExt)
    if (isGenericTabular && params.matchScore === 0) continue
    const label = `workspace:.${ext}`
    if (params.entryInputs.has(ext) || params.entryInputs.has(baseExt)) {
      workspaceBonus = Math.max(workspaceBonus, isGenericTabular ? 6 : 16)
      if (!params.matchedBy.includes(label)) params.matchedBy.push(label)
      continue
    }
    const derivedSignals = WORKSPACE_EXTENSION_SIGNALS[ext] ?? WORKSPACE_EXTENSION_SIGNALS[baseExt]
    if (!derivedSignals) continue
    const signalBonus = scoreDerivedWorkspaceSignals(derivedSignals, params)
    if (signalBonus > 0) {
      workspaceBonus = Math.max(workspaceBonus, signalBonus)
      if (!params.matchedBy.includes(label)) params.matchedBy.push(label)
    }
  }
  return workspaceBonus
}
