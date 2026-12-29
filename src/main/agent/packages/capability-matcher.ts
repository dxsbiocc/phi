import { cjkBigrams, type Bm25InvertedIndex } from '../engine/phi-extension/lib/bm25-core'
import {
  accumulateCompactBm25Candidates,
  acquireSearchIndexScratch,
  buildCompactPostings,
  initSearchIndexScratch,
  type CompactBm25Posting
} from './capability-bm25-postings'
import {
  EN_CONCEPT_MAP,
  GENERIC_SUPPORT_WORDS,
  HARD_STOP_WORDS,
  isSafeToolPrefixMatch,
  normalizeToolFamilyAlias,
  SOFT_STOP_WORDS,
  ZH_ENTRIES,
  type DomainConcept
} from './capability-matcher-concepts'

export { isSafeToolPrefixMatch, normalizeToolFamilyAlias }

export interface CapabilityMatchEntry {
  id: string
  title: string
  summary: string
  category?: string
  domain?: string
  tags?: readonly string[]
  keywords?: readonly string[]
  aliases?: readonly string[]
  tools?: readonly string[]
  type?: string
}

export interface NormalizedCapabilityQuery {
  asciiTokens: string[]
  cjkPhrases: string[]
  expandedConcepts: string[][]
}

type TermKind = 0 | 1 | 2

export interface PreclassifiedTerm {
  readonly term: string
  readonly kind: TermKind
}

const CJK_CHAR_RE = /[\u4e00-\u9fff]/
const CJK_FILLER_RE =
  /帮我|请问|请|一下|做个|做一个|进行|使用|分析|数据|文件|工具|怎么|如何|查找|搜索|安装|一个|这个|那个|我的|的|做|用/g

const ZH_ENTRIES_BY_FIRST_CODE = (() => {
  const map = new Map<number, number[]>()
  for (let i = 0; i < ZH_ENTRIES.length; i += 1) {
    const phrase = ZH_ENTRIES[i]!.phrase
    if (!phrase) continue
    const code = phrase.charCodeAt(0)
    const bucket = map.get(code)
    if (bucket) bucket.push(i)
    else map.set(code, [i])
  }
  return map
})()

interface CjkMatchState {
  phrases: string[]
  concepts: DomainConcept[]
  seenPhrases: Set<string>
  seenConcepts: Set<DomainConcept>
  covered: Uint8Array
}

function isRangeCovered(covered: Uint8Array, start: number, length: number): boolean {
  for (let i = start; i < start + length; i += 1) {
    if (!covered[i]) return false
  }
  return true
}

function hasAnyCovered(covered: Uint8Array, start: number, length: number): boolean {
  for (let i = start; i < start + length; i += 1) {
    if (covered[i]) return true
  }
  return false
}

function matchZhEntry(
  query: string,
  phrase: string,
  concept: DomainConcept,
  state: CjkMatchState
): void {
  let from = 0
  while (from <= query.length - phrase.length) {
    const idx = query.indexOf(phrase, from)
    if (idx === -1) break
    from = idx + phrase.length
    if (isRangeCovered(state.covered, idx, phrase.length)) continue
    state.covered.fill(1, idx, idx + phrase.length)
    if (!state.seenPhrases.has(phrase)) {
      state.seenPhrases.add(phrase)
      state.phrases.push(phrase)
    }
    if (!state.seenConcepts.has(concept)) {
      state.seenConcepts.add(concept)
      state.concepts.push(concept)
    }
  }
}

function collectUnhandledCjkChunks(query: string, state: CjkMatchState): void {
  for (const match of query.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = match[0]
    const start = match.index ?? 0
    if (hasAnyCovered(state.covered, start, run.length)) continue
    for (const chunk of run.split(CJK_FILLER_RE)) {
      if (chunk.length >= 2 && !state.seenPhrases.has(chunk)) {
        state.seenPhrases.add(chunk)
        state.phrases.push(chunk)
      }
    }
  }
}

function extractCjkMatches(query: string): { phrases: string[]; concepts: DomainConcept[] } {
  let hasCjk = false
  let candidateIndices: number[] | null = null
  let seenFirstCodes: Set<number> | null = null

  for (let i = 0; i < query.length; i += 1) {
    const code = query.charCodeAt(i)
    if (code >= 0x4e00 && code <= 0x9fff) hasCjk = true
    const bucket = ZH_ENTRIES_BY_FIRST_CODE.get(code)
    if (!bucket || seenFirstCodes?.has(code)) continue
    seenFirstCodes ??= new Set<number>()
    seenFirstCodes.add(code)
    candidateIndices ??= []
    for (let b = 0; b < bucket.length; b += 1) {
      candidateIndices.push(bucket[b]!)
    }
  }

  if (!hasCjk && !candidateIndices) {
    return { phrases: [], concepts: [] }
  }

  const state: CjkMatchState = {
    phrases: [],
    concepts: [],
    seenPhrases: new Set<string>(),
    seenConcepts: new Set<DomainConcept>(),
    covered: new Uint8Array(query.length)
  }

  if (candidateIndices) {
    if (seenFirstCodes!.size > 1) candidateIndices.sort((a, b) => a - b)
    for (let i = 0; i < candidateIndices.length; i += 1) {
      const entry = ZH_ENTRIES[candidateIndices[i]!]!
      matchZhEntry(query, entry.phrase, entry.concept, state)
    }
  }

  if (hasCjk) collectUnhandledCjkChunks(query, state)
  return { phrases: state.phrases, concepts: state.concepts }
}

const PARENTHETICAL_EXAMPLE_ASCII_RE =
  /\(\s*(?:such\s+as\b|e\.g\.?(?=\s|,|:|$)|for\s+example\b|for\s+instance\b|例如|比如|如(?!果))(?:\([^()]*\)|[^()])*\)/gi

const PARENTHETICAL_EXAMPLE_CJK_RE =
  /（\s*(?:such\s+as\b|e\.g\.?(?=\s|,|:|$)|for\s+example\b|for\s+instance\b|例如|比如|如(?!果))(?:（[^（）]*）|\([^()]*\)|[^（）])*）/gi

const NEGATED_CLAUSE_RE =
  /(?:\b(?:do\s+not|don['’]t|must\s+not|mustn['’]t|should\s+not|shouldn['’]t|never|avoid|without)\s+|(?:不要重新|不要|禁止|无需|不用|请勿|切勿))(?:(?!(?:\b(?:only|just|run|use|using|perform|do|but|instead)\b|只做|只要|只出|只需要|只用|仅做|仅需|仅用|而是|改用))[^,.;:!?\n，。；：！？])*(?:\.[a-z0-9](?:(?!(?:\b(?:only|just|run|use|using|perform|do|but|instead)\b|只做|只要|只出|只需要|只用|仅做|仅需|仅用|而是|改用))[^,.;:!?\n，。；：！？])*)*/gi

/**
 * Strip non-requested illustrative example parentheticals and negated prohibition clauses before
 * tokenizing so prohibitions (e.g. "Don't run STAR") and examples (e.g. "(such as BLAST)") do not
 * trigger capability matches while preserving non-negated clauses and non-example parentheses.
 */
function preprocessCapabilityQuery(query: string): string {
  return query
    .replace(PARENTHETICAL_EXAMPLE_ASCII_RE, ' ')
    .replace(PARENTHETICAL_EXAMPLE_CJK_RE, ' ')
    .replace(NEGATED_CLAUSE_RE, ' ')
}

export interface PreparedAsciiTokenPlan {
  readonly token: string
  readonly isGeneric: boolean
  readonly alias?: string
  readonly conceptSynonyms?: readonly string[]
  readonly fallbackSynonyms?: readonly string[]
  readonly singleClassified?: readonly PreclassifiedTerm[]
  readonly aliasClassified?: readonly PreclassifiedTerm[]
  readonly conceptClassified?: readonly PreclassifiedTerm[]
  readonly fallbackClassified?: readonly PreclassifiedTerm[]
}

export interface PreparedCapabilityQuery {
  readonly trimmed: string
  readonly asciiTokens: readonly string[]
  readonly asciiPlans?: readonly PreparedAsciiTokenPlan[]
  readonly cjkPhrases: readonly string[]
  readonly cjkPhraseToConcept: ReadonlyMap<string, DomainConcept>
  readonly cjkPlans?: readonly (readonly PreclassifiedTerm[])[]
  readonly totalDistinctiveQueryUnits?: number
}

export interface CapabilityMatchDetail {
  readonly score: number
  readonly distinctiveScore: number
  readonly distinctiveMatchedUnits: number
  readonly matchedId: boolean
  readonly matchedTitleOrMeta: boolean
  readonly exactIdMatch: boolean
  readonly matchedIdTerms: readonly string[]
}

function extractAsciiTokens(query: string, hasCjkPhrases: boolean): string[] {
  const lower = query.toLowerCase()
  const compoundMatches = lower.match(/[a-z0-9]+(?:[-_][a-z0-9]+)*/g) ?? []
  const expandedRaw: string[] = []
  const pushValid = (part: string): void => {
    if (part.length >= 2 && !HARD_STOP_WORDS.has(part)) expandedRaw.push(part)
  }
  for (const token of compoundMatches) {
    pushValid(token)
    if (!token.includes('-') && !token.includes('_')) continue
    const parts = token.split(/[-_]/)
    if (parts.length >= 2 && parts.length <= 3) {
      const joined = parts.join('')
      if (joined.length >= 4) pushValid(joined)
    }
    for (const part of parts) pushValid(part)
  }
  const substantiveAscii = expandedRaw.filter((token) => !SOFT_STOP_WORDS.has(token))
  const chosenAscii = substantiveAscii.length > 0 || hasCjkPhrases ? substantiveAscii : expandedRaw
  return [...new Set(chosenAscii)]
}

export function normalizeCapabilityQuery(query: string): NormalizedCapabilityQuery {
  const cleaned = preprocessCapabilityQuery(query)
  const { phrases: cjkPhrases, concepts: cjkConcepts } = extractCjkMatches(cleaned)
  const asciiTokens = extractAsciiTokens(cleaned, cjkPhrases.length > 0)
  const conceptSet = new Set<DomainConcept>(cjkConcepts)
  for (const token of asciiTokens) {
    for (const concept of EN_CONCEPT_MAP.get(token) ?? []) conceptSet.add(concept)
  }
  return {
    asciiTokens,
    cjkPhrases,
    expandedConcepts: [...conceptSet].map((concept) => [...concept.en])
  }
}

const GEO_ACCESSION_RE = /^(?:gse|gsm)\d+$/
const SRA_STUDY_ACCESSION_RE = /^(?:srp|srx|erp|erx|drp|drx|prjna|prjeb|prjdb)\d+$/
const SRA_RUN_ACCESSION_RE = /^(?:srr|err|drr)\d+$/
const NCBI_ASSEMBLY_ACCESSION_RE = /^gc[af]_\d+$/
const ALNUM_WORDS_RE = /[a-z0-9]+/g
const EMPTY_STRING_SET: ReadonlySet<string> = new Set()
const EMPTY_STRING_ARRAY: readonly string[] = []

function classifyTermKind(term: string): TermKind {
  let allAlnum = true
  for (let i = 0; i < term.length; i += 1) {
    const code = term.charCodeAt(i)
    if (code >= 0x4e00 && code <= 0x9fff) return 1
    if (!((code >= 97 && code <= 122) || (code >= 48 && code <= 57))) {
      allAlnum = false
    }
  }
  return allAlnum ? 0 : 2
}

function preclassifyTerms(terms: readonly string[]): readonly PreclassifiedTerm[] {
  const out = new Array<PreclassifiedTerm>(terms.length)
  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i]!
    out[i] = { term, kind: classifyTermKind(term) }
  }
  return out
}

function resolveAccessionConceptTerms(token: string): readonly string[] | undefined {
  if (GEO_ACCESSION_RE.test(token)) return ['geo', 'sra', 'gse']
  if (SRA_STUDY_ACCESSION_RE.test(token)) return ['sra', 'ena', 'srp']
  if (SRA_RUN_ACCESSION_RE.test(token)) return ['sra', 'ena', 'fastq']
  if (NCBI_ASSEMBLY_ACCESSION_RE.test(token)) return ['reference-genome-fetch', 'ncbi', 'genome']
  return undefined
}

function buildAsciiTokenPlan(token: string): PreparedAsciiTokenPlan {
  const singleClassified = preclassifyTerms([token])
  if (GENERIC_SUPPORT_WORDS.has(token)) {
    return { token, isGeneric: true, singleClassified }
  }
  const rawAlias = normalizeToolFamilyAlias(token)
  const alias = rawAlias && rawAlias !== token ? rawAlias : undefined
  const concepts = EN_CONCEPT_MAP.get(token)
  const conceptSynonyms =
    concepts && concepts.length > 0 ? [...new Set(concepts.flatMap((c) => c.en))] : undefined
  const fallbackSynonyms = conceptSynonyms ?? resolveAccessionConceptTerms(token)
  const conceptClassified = conceptSynonyms ? preclassifyTerms(conceptSynonyms) : undefined
  const fallbackClassified =
    fallbackSynonyms === conceptSynonyms
      ? conceptClassified
      : fallbackSynonyms
        ? preclassifyTerms(fallbackSynonyms)
        : undefined
  return {
    token,
    isGeneric: false,
    singleClassified,
    ...(alias ? { alias, aliasClassified: preclassifyTerms([token, alias]) } : {}),
    ...(conceptSynonyms ? { conceptSynonyms, conceptClassified } : {}),
    ...(fallbackSynonyms ? { fallbackSynonyms, fallbackClassified } : {})
  }
}

function countRootAsciiDistinctiveWords(trimmedLower: string): number {
  if (!trimmedLower) return 0
  const rawWords = trimmedLower.split(/\s+/u)
  let count = 0
  for (let i = 0; i < rawWords.length; i += 1) {
    const w = rawWords[i]!.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gu, '')
    if (
      w.length >= 2 &&
      w.charCodeAt(0) >= 48 &&
      (w.charCodeAt(0) <= 57 || (w.charCodeAt(0) >= 97 && w.charCodeAt(0) <= 122)) &&
      !HARD_STOP_WORDS.has(w) &&
      !GENERIC_SUPPORT_WORDS.has(w)
    ) {
      count += 1
    }
  }
  return count
}

const EMPTY_PREPARED_QUERY: PreparedCapabilityQuery = {
  trimmed: '',
  asciiTokens: [],
  asciiPlans: [],
  cjkPhrases: [],
  cjkPhraseToConcept: new Map(),
  cjkPlans: [],
  totalDistinctiveQueryUnits: 0
}

const MAX_PREPARED_QUERY_CACHE = 256
const preparedQueryCache = new Map<string, PreparedCapabilityQuery>()

export function prepareCapabilityQuery(query: string): PreparedCapabilityQuery {
  const cached = preparedQueryCache.get(query)
  if (cached) return cached

  const trimmed = query.trim().toLowerCase()
  if (!trimmed) return EMPTY_PREPARED_QUERY

  const cleaned = preprocessCapabilityQuery(query)
  const cleanedLower = cleaned.trim().toLowerCase()
  const { phrases: cjkPhrases, concepts: cjkConcepts } = extractCjkMatches(cleaned)
  const asciiTokens = extractAsciiTokens(cleaned, cjkPhrases.length > 0)
  const cjkPhraseToConcept = new Map<string, DomainConcept>()
  for (const concept of cjkConcepts) {
    for (const zh of concept.zh) cjkPhraseToConcept.set(zh, concept)
  }
  const cjkPlans = cjkPhrases.map((phrase) => {
    const concept = cjkPhraseToConcept.get(phrase)
    return preclassifyTerms(concept ? [phrase, ...concept.en] : [phrase])
  })
  const prepared: PreparedCapabilityQuery = {
    trimmed,
    asciiTokens,
    asciiPlans: asciiTokens.map(buildAsciiTokenPlan),
    cjkPhrases,
    cjkPhraseToConcept,
    cjkPlans,
    // Count only non-negated, non-example query words so stripped prohibitions ("do not run X")
    // or parenthetical examples ("(e.g. A, B, C)") never inflate totalDistinctiveQueryUnits.
    totalDistinctiveQueryUnits: cjkPhrases.length + countRootAsciiDistinctiveWords(cleanedLower)
  }
  if (preparedQueryCache.size >= MAX_PREPARED_QUERY_CACHE) {
    const oldestKey = preparedQueryCache.keys().next().value
    if (oldestKey !== undefined) preparedQueryCache.delete(oldestKey)
  }
  preparedQueryCache.set(query, prepared)
  return prepared
}

function isAsciiWordChar(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57)
}

function fieldContainsClassifiedTerm(
  haystack: string,
  words: ReadonlySet<string>,
  hasCjk: boolean,
  classified: PreclassifiedTerm
): boolean {
  const { term, kind } = classified
  if (!haystack || !term) return false
  if (kind === 0) return words.has(term)
  if (kind === 1) return hasCjk && haystack.includes(term)
  let from = 0
  while (from <= haystack.length - term.length) {
    const idx = haystack.indexOf(term, from)
    if (idx === -1) return false
    const leftOk = idx === 0 || !isAsciiWordChar(haystack.charCodeAt(idx - 1))
    const rightPos = idx + term.length
    const rightOk = rightPos === haystack.length || !isAsciiWordChar(haystack.charCodeAt(rightPos))
    if (leftOk && rightOk) return true
    from = idx + 1
  }
  return false
}

interface TermFieldScore {
  score: number
  matchedId: boolean
  matchedTitleOrMeta: boolean
  matchedIdTerms: readonly string[]
}

export interface EntryMatchFields {
  id: string
  meta: string
  title: string
  summary: string
  idWords: ReadonlySet<string>
  metaWords: ReadonlySet<string>
  titleWords: ReadonlySet<string>
  summaryWords: ReadonlySet<string>
  hasCjk: boolean
  exactAliasSet?: ReadonlySet<string> | null
}

function extractWordSet(text: string): ReadonlySet<string> {
  if (!text) return EMPTY_STRING_SET
  const matches = text.match(ALNUM_WORDS_RE)
  return matches ? new Set(matches) : EMPTY_STRING_SET
}

function scoreClassifiedTerms(
  fields: EntryMatchFields,
  terms: readonly PreclassifiedTerm[]
): TermFieldScore {
  let score = 0
  let matchedIdTerms: string[] | null = null
  let matchedMeta = false
  let matchedTitle = false
  let matchedSummary = false
  const hasCjk = fields.hasCjk
  for (let i = 0; i < terms.length; i += 1) {
    const item = terms[i]!
    if (fieldContainsClassifiedTerm(fields.id, fields.idWords, hasCjk, item)) {
      if (!matchedIdTerms) matchedIdTerms = [item.term]
      else matchedIdTerms.push(item.term)
    }
    if (!matchedMeta && fieldContainsClassifiedTerm(fields.meta, fields.metaWords, hasCjk, item)) {
      matchedMeta = true
    }
    if (
      !matchedTitle &&
      fieldContainsClassifiedTerm(fields.title, fields.titleWords, hasCjk, item)
    ) {
      matchedTitle = true
    }
    if (
      !matchedSummary &&
      fieldContainsClassifiedTerm(fields.summary, fields.summaryWords, hasCjk, item)
    ) {
      matchedSummary = true
    }
  }
  const matchedId = matchedIdTerms !== null
  if (matchedId) score += 12
  if (matchedMeta) score += 8
  if (matchedTitle) score += 8
  if (matchedSummary) score += 3
  return {
    score,
    matchedId,
    matchedTitleOrMeta: matchedMeta || matchedTitle,
    matchedIdTerms: matchedIdTerms ?? EMPTY_STRING_ARRAY
  }
}

const ZERO_MATCH_DETAIL: CapabilityMatchDetail = {
  score: 0,
  distinctiveScore: 0,
  distinctiveMatchedUnits: 0,
  matchedId: false,
  matchedTitleOrMeta: false,
  exactIdMatch: false,
  matchedIdTerms: EMPTY_STRING_ARRAY
}

function scoreDistinctiveAsciiPlan(
  fields: EntryMatchFields,
  plan: PreparedAsciiTokenPlan
): TermFieldScore {
  const { token, alias } = plan
  const baseClassified =
    plan.aliasClassified ??
    plan.singleClassified ??
    preclassifyTerms(alias ? [token, alias] : [token])
  const hasPrefix = isSafeToolPrefixMatch(token, fields.id)
  const directTerms = hasPrefix
    ? [...baseClassified, { term: fields.id, kind: classifyTermKind(fields.id) }]
    : baseClassified
  const direct = scoreClassifiedTerms(fields, directTerms)
  if (direct.matchedId) return direct
  if (direct.matchedTitleOrMeta) {
    const conceptList =
      plan.conceptClassified ??
      (plan.conceptSynonyms ? preclassifyTerms(plan.conceptSynonyms) : undefined)
    if (
      conceptList?.some((item) =>
        fieldContainsClassifiedTerm(fields.id, fields.idWords, fields.hasCjk, item)
      )
    ) {
      return { ...direct, score: direct.score + 6 }
    }
    return direct
  }
  const fallbackList =
    plan.fallbackClassified ??
    (plan.fallbackSynonyms ? preclassifyTerms(plan.fallbackSynonyms) : undefined)
  if (!fallbackList || fallbackList.length === 0) return direct
  const syn = scoreClassifiedTerms(fields, fallbackList)
  return syn.score * 0.5 > direct.score ? { ...syn, score: syn.score * 0.5 } : direct
}

function buildEntryMatchFields(entry: CapabilityMatchEntry): EntryMatchFields {
  const id = entry.id.toLowerCase()
  const aliases = entry.aliases
  const tools = entry.tools
  let exactAliasSet: Set<string> | null = null
  if ((aliases && aliases.length > 0) || (tools && tools.length > 0)) {
    exactAliasSet = new Set<string>()
    if (aliases) {
      for (let i = 0; i < aliases.length; i += 1) exactAliasSet.add(aliases[i]!.toLowerCase())
    }
    if (tools) {
      for (let i = 0; i < tools.length; i += 1) exactAliasSet.add(tools[i]!.toLowerCase())
    }
  }
  const meta = [
    entry.category ?? '',
    entry.domain ?? '',
    ...(entry.tags ?? []),
    ...(entry.keywords ?? []),
    ...(aliases ?? []),
    ...(tools ?? [])
  ]
    .join(' ')
    .toLowerCase()
  const title = entry.title.toLowerCase()
  const summary = entry.summary.toLowerCase()
  return {
    id,
    meta,
    title,
    summary,
    idWords: extractWordSet(id),
    metaWords: extractWordSet(meta),
    titleWords: extractWordSet(title),
    summaryWords: extractWordSet(summary),
    hasCjk:
      CJK_CHAR_RE.test(summary) ||
      CJK_CHAR_RE.test(title) ||
      CJK_CHAR_RE.test(meta) ||
      CJK_CHAR_RE.test(id),
    exactAliasSet
  }
}

function computeExactMatchBonus(
  entry: CapabilityMatchEntry,
  fields: EntryMatchFields,
  trimmedQuery: string
): number {
  if (fields.id === trimmedQuery) return 100
  if (fields.exactAliasSet !== undefined) {
    return fields.exactAliasSet?.has(trimmedQuery) ? 80 : 0
  }
  const exactAliasMatch =
    (entry.aliases ?? []).some((alias) => alias.toLowerCase() === trimmedQuery) ||
    (entry.tools ?? []).some((tool) => tool.toLowerCase() === trimmedQuery)
  return exactAliasMatch ? 80 : 0
}

export function analyzePreparedCapabilityMatch(
  prepared: PreparedCapabilityQuery,
  entry: CapabilityMatchEntry,
  cachedFields?: EntryMatchFields
): CapabilityMatchDetail {
  if (!prepared.trimmed) return ZERO_MATCH_DETAIL
  const fields = cachedFields ?? buildEntryMatchFields(entry)
  const exactIdBonus = computeExactMatchBonus(entry, fields, prepared.trimmed)

  let distinctiveRawScore = 0
  let distinctiveMatchedUnits = 0
  let genericRawScore = 0
  let matchedId = exactIdBonus > 0
  let matchedTitleOrMeta = false
  let matchedIdTermSet: Set<string> | null = null

  const recordDistinctive = (unit: TermFieldScore): void => {
    if (unit.score <= 0) return
    distinctiveRawScore += unit.score
    distinctiveMatchedUnits += 1
    matchedId ||= unit.matchedId
    matchedTitleOrMeta ||= unit.matchedTitleOrMeta
    if (unit.matchedIdTerms.length > 0) {
      if (!matchedIdTermSet) matchedIdTermSet = new Set<string>()
      for (const term of unit.matchedIdTerms) matchedIdTermSet.add(term)
    }
  }

  const plans = prepared.asciiPlans ?? prepared.asciiTokens.map(buildAsciiTokenPlan)
  const totalDistinctiveQueryUnits =
    prepared.totalDistinctiveQueryUnits ??
    prepared.cjkPhrases.length +
      countRootAsciiDistinctiveWords(
        preprocessCapabilityQuery(prepared.trimmed).trim().toLowerCase()
      )
  for (let i = 0; i < plans.length; i += 1) {
    const plan = plans[i]!
    if (plan.isGeneric) {
      const single = plan.singleClassified ?? preclassifyTerms([plan.token])
      genericRawScore += scoreClassifiedTerms(fields, single).score
      continue
    }
    recordDistinctive(scoreDistinctiveAsciiPlan(fields, plan))
  }

  const cjkPlans = prepared.cjkPlans
  if (cjkPlans) {
    for (let i = 0; i < cjkPlans.length; i += 1) {
      recordDistinctive(scoreClassifiedTerms(fields, cjkPlans[i]!))
    }
  } else {
    for (const phrase of prepared.cjkPhrases) {
      const concept = prepared.cjkPhraseToConcept.get(phrase)
      recordDistinctive(
        scoreClassifiedTerms(fields, preclassifyTerms(concept ? [phrase, ...concept.en] : [phrase]))
      )
    }
  }

  if (exactIdBonus === 0 && distinctiveMatchedUnits === 0) return ZERO_MATCH_DETAIL
  // Reject incidental single-word prose-summary-only hits on multi-term queries
  // (e.g. "cross" or "validation" matching unrelated plugins on a 10-word ML query).
  if (
    exactIdBonus === 0 &&
    !matchedId &&
    !matchedTitleOrMeta &&
    totalDistinctiveQueryUnits >= 3 &&
    distinctiveMatchedUnits === 1
  ) {
    return ZERO_MATCH_DETAIL
  }
  const supportScore =
    distinctiveRawScore > 0
      ? Math.min(genericRawScore * 0.35, distinctiveRawScore * 0.5)
      : genericRawScore * 0.35
  const coverageMultiplier =
    distinctiveMatchedUnits > 1 ? Math.min(2, 1 + 0.2 * (distinctiveMatchedUnits - 1)) : 1
  const score = exactIdBonus + Math.round((distinctiveRawScore + supportScore) * coverageMultiplier)
  return {
    score,
    distinctiveScore: Math.round(distinctiveRawScore),
    distinctiveMatchedUnits,
    matchedId,
    matchedTitleOrMeta,
    exactIdMatch: exactIdBonus > 0,
    matchedIdTerms: matchedIdTermSet ? [...matchedIdTermSet] : EMPTY_STRING_ARRAY
  }
}

export function scorePreparedCapabilityMatch(
  prepared: PreparedCapabilityQuery,
  entry: CapabilityMatchEntry
): number {
  return analyzePreparedCapabilityMatch(prepared, entry).score
}

export function scoreCapabilityMatch(query: string, entry: CapabilityMatchEntry): number {
  return scorePreparedCapabilityMatch(prepareCapabilityQuery(query), entry)
}

export type { CompactBm25Posting }

export interface CapabilitySearchIndex<
  T extends CapabilityMatchEntry = CapabilityMatchEntry
> extends Bm25InvertedIndex {
  readonly entries: readonly T[]
  readonly docFields?: Array<EntryMatchFields | undefined>
  readonly queryResultCache?: Map<string, Array<{ entry: T; score: number }>>
  readonly compactPostings?: ReadonlyMap<string, CompactBm25Posting>
}

const MAX_INDEX_QUERY_CACHE = 128

const INDEX_TOKEN_RE = /[a-z0-9]+(?:[/._+-][a-z0-9]+)*\+?|[\u4e00-\u9fff]{2,}/gu
const ASCII_COMPOUND_QUERY_RE = /^[a-z0-9]+(?:[/._+-][a-z0-9]+)*\+?$/
const DIRECT_POSTING_SATURATION = 96

function addIndexToken(token: string, out: Set<string>, minLength = 2): void {
  if (token.length >= minLength && !HARD_STOP_WORDS.has(token)) out.add(token)
}

function expandAsciiTokenForIndex(raw: string, out: Set<string>): void {
  addIndexToken(raw, out)
  if (raw.endsWith('+') && raw.length >= 3) addIndexToken(raw.slice(0, -1), out)
  if (raw.includes('/')) {
    for (const seg of raw.split('/')) addIndexToken(seg, out)
  }
  if (/[/\-_.]/.test(raw)) {
    const parts = raw.split(/[/\-_.]+/)
    for (const sub of parts) addIndexToken(sub, out)
    if (!raw.includes('/') && !raw.includes('.') && parts.length >= 2 && parts.length <= 3) {
      addIndexToken(parts.join(''), out, 4)
    }
  }
}

function collectEmittedIndexTokens(raw: string): Set<string> {
  const emitted = new Set<string>()
  if (/^[\u4e00-\u9fff]/.test(raw)) {
    emitted.add(raw)
    if (raw.length > 2) {
      for (const gram of cjkBigrams(raw)) emitted.add(gram)
    }
    return emitted
  }
  expandAsciiTokenForIndex(raw, emitted)
  return emitted
}

function addWeightedTokensForEntry(
  entry: CapabilityMatchEntry,
  docIdx: number,
  postings: Map<string, Map<number, number>>
): number {
  let docLength = 0
  const addTokens = (text: string | undefined, weight: number): void => {
    if (!text) return
    const normalized = text.toLowerCase()
    const matches = normalized.match(INDEX_TOKEN_RE)
    if (!matches) return
    for (let m = 0; m < matches.length; m += 1) {
      const emitted = collectEmittedIndexTokens(matches[m]!)
      for (const token of emitted) {
        docLength += weight
        let docMap = postings.get(token)
        if (!docMap) {
          docMap = new Map()
          postings.set(token, docMap)
        }
        docMap.set(docIdx, (docMap.get(docIdx) ?? 0) + weight)
      }
    }
  }
  addTokens(entry.id, 3)
  if (entry.aliases) {
    for (let i = 0; i < entry.aliases.length; i += 1) addTokens(entry.aliases[i], 3)
  }
  if (entry.tools) {
    for (let i = 0; i < entry.tools.length; i += 1) addTokens(entry.tools[i], 3)
  }
  if (entry.keywords) {
    for (let i = 0; i < entry.keywords.length; i += 1) addTokens(entry.keywords[i], 2)
  }
  if (entry.tags) {
    for (let i = 0; i < entry.tags.length; i += 1) addTokens(entry.tags[i], 2)
  }
  addTokens(entry.domain, 2)
  addTokens(entry.category, 1)
  addTokens(entry.title, 2)
  addTokens(entry.summary, 1)
  return docLength
}

function addTermWithParts(raw: string, target: Set<string>): void {
  const normalized = raw.trim().toLowerCase()
  if (!normalized) return
  if (/\s/.test(normalized)) {
    for (const word of normalized.split(/\s+/)) {
      expandAsciiTokenForIndex(word, target)
    }
    return
  }
  expandAsciiTokenForIndex(normalized, target)
}

function appendAsciiTokenSynonyms(token: string, synonymTerms: Set<string>): void {
  for (const concept of EN_CONCEPT_MAP.get(token) ?? []) {
    for (const syn of concept.en) addTermWithParts(syn, synonymTerms)
  }
  for (const accTerm of resolveAccessionConceptTerms(token) ?? []) {
    addTermWithParts(accTerm, synonymTerms)
  }
}

function expandSearchQueryTerms<T extends CapabilityMatchEntry>(
  prepared: PreparedCapabilityQuery,
  index: CapabilitySearchIndex<T>
): {
  directTerms: Set<string>
  synonymTerms: Set<string>
} {
  const directTerms = new Set<string>()
  const synonymTerms = new Set<string>()

  if (ASCII_COMPOUND_QUERY_RE.test(prepared.trimmed)) {
    addTermWithParts(prepared.trimmed, directTerms)
    const trimmedAlias = normalizeToolFamilyAlias(prepared.trimmed)
    if (trimmedAlias) addTermWithParts(trimmedAlias, directTerms)
  }

  for (const token of prepared.asciiTokens) {
    addTermWithParts(token, directTerms)
    const alias = normalizeToolFamilyAlias(token)
    if (alias) addTermWithParts(alias, directTerms)
    const directHits = index.compactPostings?.get(token)?.df ?? index.postings.get(token)?.size ?? 0
    if (directHits < DIRECT_POSTING_SATURATION) {
      appendAsciiTokenSynonyms(token, synonymTerms)
    }
  }

  for (const phrase of prepared.cjkPhrases) {
    directTerms.add(phrase)
    if (phrase.length > 2) {
      for (const gram of cjkBigrams(phrase)) directTerms.add(gram)
    }
    const concept = prepared.cjkPhraseToConcept.get(phrase)
    if (concept) {
      for (const syn of concept.en) addTermWithParts(syn, synonymTerms)
    }
  }

  for (const term of directTerms) synonymTerms.delete(term)
  return { directTerms, synonymTerms }
}

/** Builds an in-memory inverted BM25 index over capability entries for O(K) search. */
export function createCapabilitySearchIndex<T extends CapabilityMatchEntry>(
  entries: readonly T[]
): CapabilitySearchIndex<T> {
  const postings = new Map<string, Map<number, number>>()
  const docLengths = new Array<number>(entries.length)
  let totalLength = 0

  for (let docIdx = 0; docIdx < entries.length; docIdx += 1) {
    const docLength = addWeightedTokensForEntry(entries[docIdx]!, docIdx, postings)
    docLengths[docIdx] = docLength
    totalLength += docLength
  }

  const docCount = entries.length
  const avgDocLength = docCount > 0 ? totalLength / docCount : 1
  const compactPostings = buildCompactPostings(postings, docCount, avgDocLength, docLengths)
  const index: CapabilitySearchIndex<T> = {
    entries,
    docCount,
    avgDocLength,
    docLengths,
    postings,
    compactPostings,
    docFields: new Array<EntryMatchFields | undefined>(docCount),
    queryResultCache: new Map<string, Array<{ entry: T; score: number }>>()
  }
  initSearchIndexScratch(index, docCount)
  return index
}

/** Pre-populates `docFields` once per generation for derived views (keeping `createCapabilitySearchIndex` lazy). */
export function warmCapabilitySearchIndex<T extends CapabilityMatchEntry>(
  index: CapabilitySearchIndex<T>
): void {
  const docFields = index.docFields
  if (!docFields) return
  for (let i = 0; i < index.entries.length; i += 1) {
    if (!docFields[i]) docFields[i] = buildEntryMatchFields(index.entries[i]!)
  }
}

function cloneSearchResults<T>(
  items: ReadonlyArray<{ entry: T; score: number }>
): Array<{ entry: T; score: number }> {
  const out = new Array<{ entry: T; score: number }>(items.length)
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!
    out[i] = { entry: item.entry, score: item.score }
  }
  return out
}

/**
 * Ranks entries using manifest-driven BM25 inverted lookup combined with exact/domain
 * capability matching. Runs in O(K) over precomputed contiguous typed posting arrays
 * with zero per-query Set/Map/Math.log overhead.
 */
export function searchCapabilityIndex<T extends CapabilityMatchEntry>(
  index: CapabilitySearchIndex<T>,
  query: string,
  limit = 10
): Array<{ entry: T; score: number }> {
  const prepared = prepareCapabilityQuery(query)
  if (!prepared.trimmed || index.docCount === 0) return []

  const effectiveLimit = Math.max(1, limit)
  const cacheKey = `${prepared.trimmed}\0${effectiveLimit}`
  const cache = index.queryResultCache
  if (cache) {
    const cached = cache.get(cacheKey)
    if (cached) return cloneSearchResults(cached)
  }

  const compactPostings =
    index.compactPostings ??
    buildCompactPostings(index.postings, index.docCount, index.avgDocLength, index.docLengths)
  const { directTerms, synonymTerms } = expandSearchQueryTerms(prepared, index)
  const scratch = acquireSearchIndexScratch(index, index.docCount)
  const candCount = accumulateCompactBm25Candidates({
    compactPostings,
    directTerms,
    synonymTerms,
    asciiTokens: prepared.asciiTokens,
    saturationTarget: Math.max(24, effectiveLimit),
    scratch
  })

  const scored: Array<{ entry: T; score: number }> = []
  const docFields = index.docFields
  const { candidateBuf, bm25Accum } = scratch

  for (let c = 0; c < candCount; c += 1) {
    const docIdx = candidateBuf[c]!
    const entry = index.entries[docIdx]!
    let fields = docFields?.[docIdx]
    if (!fields) {
      fields = buildEntryMatchFields(entry)
      if (docFields) docFields[docIdx] = fields
    }
    const detail = analyzePreparedCapabilityMatch(prepared, entry, fields)
    if (detail.score <= 0) continue
    const combined = detail.score + Math.round(bm25Accum[docIdx]! * 4)
    if (combined > 0) scored.push({ entry, score: combined })
  }

  scored.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id, 'en'))
  const result = scored.slice(0, effectiveLimit)
  if (cache) {
    if (cache.size >= MAX_INDEX_QUERY_CACHE) {
      const oldestKey = cache.keys().next().value
      if (oldestKey !== undefined) cache.delete(oldestKey)
    }
    cache.set(cacheKey, result)
    return cloneSearchResults(result)
  }
  return result
}
