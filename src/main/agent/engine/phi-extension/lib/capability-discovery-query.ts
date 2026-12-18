/**
 * Query normalization, prohibition-clause stripping, and token/synonym signal
 * extraction for task-scoped capability discovery.
 *
 * Pure TypeScript module inside `phi-extension/lib`: zero disk/network I/O.
 */

import {
  ASCII_STOPWORDS,
  CJK_STOP_BIGRAMS,
  GENERIC_TABULAR_EXTENSIONS,
  SYNONYM_GROUPS,
  WORKSPACE_EXTENSION_SIGNALS
} from './capability-discovery-types'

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
  // Strip trailing CJK prose/verb suffix attached to an ASCII tool ID (e.g. "fastqc进行质控" or "fastqc 来做质控")
  const asciiPrefix = /^([a-z0-9][a-z0-9_.:/-]*)\s*[\u4e00-\u9fff]/iu.exec(trimmed)
  if (asciiPrefix && asciiPrefix[1]) {
    return asciiPrefix[1].toLowerCase()
  }
  return trimmed.toLowerCase()
}

export function extractProhibitedTargets(prompt: string): {
  prohibitedIds: Set<string>
  strippedPrompt: string
} {
  const prohibitedIds = new Set<string>()
  const strippedPrompt = prompt.replace(
    PROHIBITION_TRIGGER_RE,
    (_full, zhClause: string | undefined, enClause: string | undefined) => {
      const clause = zhClause ?? enClause ?? ''
      if (enClause !== undefined) {
        // For English clauses, stop before a comma introducing a new action verb/clause
        // (e.g. "Do not use fastqc, run bowtie2"), while keeping comma-separated tool lists
        // (e.g. "Do not use fastqc, trimmomatic, or cutadapt"), and preserve trailing
        // prepositional/purpose tails (e.g. "to check quality", "for RNA-seq") in strippedPrompt.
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
  return /^[a-z0-9_./\s-]+$/u.test(term)
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function isAsciiAlnumCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122)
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
  let pos = haystack.indexOf(tok)
  while (pos !== -1) {
    const beforeOk = pos === 0 || !isAsciiAlnumCode(haystack.charCodeAt(pos - 1))
    const end = pos + tok.length
    const afterOk = end === haystack.length || !isAsciiAlnumCode(haystack.charCodeAt(end))
    if (beforeOk && afterOk) return true
    pos = haystack.indexOf(tok, pos + 1)
  }
  return false
}

export function extractQuerySignals(prompt: string): {
  directTokens: string[]
  compoundSegments: Map<string, readonly string[]>
  matchedSynonymGroups: readonly (readonly string[])[]
} {
  const { strippedPrompt } = extractProhibitedTargets(prompt)
  const lower = strippedPrompt.toLowerCase()
  const direct = new Set<string>()
  const compoundSegments = new Map<string, readonly string[]>()

  // ASCII words and path/id segments
  for (const match of lower.matchAll(/[a-z0-9][a-z0-9_./-]{1,}/gu)) {
    const token = match[0].replace(/[./-]+$/u, '')
    if (token.length < 2) continue
    const rawSegs = token.split(/[/_.-]+/u).filter((seg) => seg.length > 0)
    const segs = rawSegs.filter((seg) => seg.length >= 2 && !ASCII_STOPWORDS.has(seg))
    if (rawSegs.length > 1 && segs.length === 0) continue
    if (!ASCII_STOPWORDS.has(token)) direct.add(token)
    if (segs.length > 1) {
      compoundSegments.set(token, segs)
      for (const seg of segs) direct.add(seg)
    }
  }
  // CJK 2-grams and full phrases
  for (const match of lower.matchAll(/[\u4e00-\u9fff]{2,}/gu)) {
    const phrase = match[0]
    if (!CJK_STOP_BIGRAMS.has(phrase)) direct.add(phrase)
    for (let i = 0; i < phrase.length - 1; i += 1) {
      const bigram = phrase.slice(i, i + 2)
      if (!CJK_STOP_BIGRAMS.has(bigram)) direct.add(bigram)
    }
  }

  const matchedSynonymGroups: (readonly string[])[] = []
  for (const group of SYNONYM_GROUPS) {
    const matched = group.some((term) => {
      if (direct.has(term)) return true
      if (!lower.includes(term)) return false
      if (isPureAsciiTerm(term)) {
        return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(term)}(?:$|[^a-z0-9])`, 'u').test(lower)
      }
      return true
    })
    if (matched) {
      matchedSynonymGroups.push(group)
    }
  }

  return { directTokens: [...direct], compoundSegments, matchedSynonymGroups }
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
