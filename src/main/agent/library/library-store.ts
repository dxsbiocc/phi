import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  buildBigramPostingCorpus,
  queryBigramPostingIndices,
  type BigramPostingCorpus
} from '../../../shared/fastSubstringFilter'
import { PHI_PROJECT_CONFIG_DIR_NAME } from '../runtime-paths'
import {
  LIBRARY_SCHEMA_VERSION,
  type FullTextStatus,
  type LibraryAuditIssue,
  type LibraryAuditReport,
  type LibraryIndex,
  type LibraryListFilters,
  type PaperIdentifier,
  type PaperLink,
  type PaperXref,
  type PriorityTier,
  type ProcessingStage,
  type RemovePaperResult,
  type SavePaperInput,
  type SavePaperResult,
  type SavedPaper,
  type SavedPaperProvenance,
  type UpdatePaperInput
} from './library-types'

const LIBRARY_DIR = 'library'
const PAPERS_DIR = 'papers'
const INDEX_FILE = 'index.json'
const META_FILE = 'meta.json'
const NOTE_FILE = 'note.md'

const PRIORITY_TIERS: PriorityTier[] = ['must', 'weekly', 'radar', 'drop']
const PROCESSING_STAGES: ProcessingStage[] = ['discovered', 'skimmed', 'deep_read', 'synthesized']
const FULL_TEXT_STATUSES: FullTextStatus[] = ['available', 'unavailable', 'not_attempted']
const PROVENANCE_VALUES: SavedPaperProvenance[] = ['manual', 'auto']
const EMPTY_TAG_SET: ReadonlySet<string> = new Set()
const MAX_TITLE_DEDUP_CACHE = 512

function nowIso(): string {
  return new Date().toISOString()
}

function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

function writeJsonFile(path: string, value: unknown): void {
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf-8')
  renameSync(tmp, path)
}

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return Array.from(
    new Set(
      value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => normalizeWhitespace(item))
        .filter(Boolean)
    )
  )
}

function enumValue<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && allowed.includes(value as T) ? (value as T) : fallback
}

function normalizeDoi(value: string): string {
  return value
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .toLowerCase()
}

const titleDedupCache = new Map<string, string>()
const titleCanonicalIdCache = new Map<string, string>()

export function normalizeTitleForDedup(title: string): string {
  const cached = titleDedupCache.get(title)
  if (cached !== undefined) return cached
  const normalized = title
    .normalize('NFKC')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[{}]/g, '')
    .replace(/[‐‑‒–—―]/g, '-')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .toLowerCase()
    .trim()
  if (title.length <= 1024) {
    if (titleDedupCache.size >= MAX_TITLE_DEDUP_CACHE) titleDedupCache.clear()
    titleDedupCache.set(title, normalized)
  }
  return normalized
}

function canonicalTitleIdFromKey(titleKey: string): string {
  let cached = titleCanonicalIdCache.get(titleKey)
  if (!cached) {
    if (titleCanonicalIdCache.size >= MAX_TITLE_DEDUP_CACHE) titleCanonicalIdCache.clear()
    cached = `title:${sha(titleKey).slice(0, 16)}`
    titleCanonicalIdCache.set(titleKey, cached)
  }
  return cached
}

function sourceIdFromInput(input: SavePaperInput): string | undefined {
  return optionalString(input.sourceId) ?? optionalString(input.id)
}

function canonicalIdFor(input: SavePaperInput, precomputedTitleKey?: string): string {
  const doi = optionalString(input.doi)
  if (doi) return `doi:${normalizeDoi(doi)}`

  const source = optionalString(input.source) ?? 'manual'
  const sourceId = sourceIdFromInput(input)
  if (sourceId) return `${source.toLowerCase()}:${sourceId.toLowerCase()}`

  if (precomputedTitleKey !== undefined) return canonicalTitleIdFromKey(precomputedTitleKey)
  const title = optionalString(input.title)
  if (title) return canonicalTitleIdFromKey(normalizeTitleForDedup(title))

  throw new Error('Saving a paper requires a title or source id')
}

function storageKeyFor(canonicalId: string): string {
  const slug = canonicalId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return `${slug || 'paper'}-${sha(canonicalId).slice(0, 12)}`
}

function paperIdentifiers(
  input: SavePaperInput,
  source: string,
  sourceId?: string
): PaperIdentifier[] {
  const identifiers = Array.isArray(input.identifiers)
    ? input.identifiers.filter(
        (item): item is PaperIdentifier =>
          typeof item?.kind === 'string' &&
          item.kind.trim().length > 0 &&
          typeof item.value === 'string' &&
          item.value.trim().length > 0
      )
    : []

  const doi = optionalString(input.doi)
  if (doi) identifiers.push({ kind: 'doi', value: normalizeDoi(doi) })
  if (sourceId) identifiers.push({ kind: `source:${source}`, value: sourceId })

  const seen = new Set<string>()
  return identifiers.filter((identifier) => {
    const key = `${identifier.kind.toLowerCase()}\0${identifier.value.toLowerCase()}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function paperLinks(input: SavePaperInput): PaperLink[] {
  if (!Array.isArray(input.links)) return []
  return input.links.filter(
    (item): item is PaperLink =>
      typeof item?.kind === 'string' &&
      item.kind.trim().length > 0 &&
      typeof item.url === 'string' &&
      item.url.trim().length > 0
  )
}

function paperXrefs(value: unknown): PaperXref[] {
  if (!Array.isArray(value)) return []
  return value.filter(
    (item): item is PaperXref =>
      typeof item?.targetId === 'string' &&
      item.targetId.trim().length > 0 &&
      typeof item.relation === 'string' &&
      item.relation.trim().length > 0
  )
}

function mergeStrings(current: string[], next: string[]): string[] {
  return Array.from(new Set([...current, ...next]))
}

function mergeLinks(current: PaperLink[], next: PaperLink[]): PaperLink[] {
  const seen = new Set<string>()
  return [...current, ...next].filter((link) => {
    const key = `${link.kind.trim().toLowerCase()}\0${link.url.trim()}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function mergeIdentifiers(current: PaperIdentifier[], next: PaperIdentifier[]): PaperIdentifier[] {
  if (next.length === 0) return current
  const seen = new Set<string>()
  const merged: PaperIdentifier[] = []
  for (let i = 0; i < current.length; i += 1) {
    const identifier = current[i]!
    const key = `${identifier.kind.toLowerCase()}\0${identifier.value.toLowerCase()}`
    if (!seen.has(key)) {
      seen.add(key)
      merged.push(identifier)
    }
  }
  for (let i = 0; i < next.length; i += 1) {
    const identifier = next[i]!
    const key = `${identifier.kind.toLowerCase()}\0${identifier.value.toLowerCase()}`
    if (!seen.has(key)) {
      seen.add(key)
      merged.push(identifier)
    }
  }
  return merged
}

export function createEmptyLibraryIndex(timestamp = nowIso()): LibraryIndex {
  return {
    schemaVersion: LIBRARY_SCHEMA_VERSION,
    createdAt: timestamp,
    updatedAt: timestamp,
    papers: []
  }
}

function getIndexPath(projectCwd: string): string {
  return join(getProjectLibraryDir(projectCwd), INDEX_FILE)
}

function getPaperDir(projectCwd: string, paper: Pick<SavedPaper, 'storageKey'>): string {
  return join(getProjectLibraryDir(projectCwd), PAPERS_DIR, paper.storageKey)
}

function readIndex(projectCwd: string): LibraryIndex {
  const indexPath = getIndexPath(projectCwd)
  if (!existsSync(indexPath)) return createEmptyLibraryIndex()
  const parsed = JSON.parse(readFileSync(indexPath, 'utf-8')) as LibraryIndex
  if (parsed.schemaVersion !== LIBRARY_SCHEMA_VERSION || !Array.isArray(parsed.papers)) {
    throw new Error('Unsupported literature library index schema')
  }
  return parsed
}

function writeIndex(projectCwd: string, index: LibraryIndex): void {
  const libraryDir = getProjectLibraryDir(projectCwd)
  ensureDir(join(libraryDir, PAPERS_DIR))
  writeJsonFile(getIndexPath(projectCwd), index)
}

function writePaperProjection(projectCwd: string, paper: SavedPaper): void {
  const paperDir = getPaperDir(projectCwd, paper)
  ensureDir(paperDir)
  writeJsonFile(join(paperDir, META_FILE), paper)
  writeFileSync(join(paperDir, NOTE_FILE), libraryNoteMarkdown(paper), 'utf-8')
}

export function libraryNoteMarkdown(paper: SavedPaper): string {
  const lines = [
    '---',
    `canonicalId: ${JSON.stringify(paper.canonicalId)}`,
    `source: ${JSON.stringify(paper.source)}`,
    paper.sourceId ? `sourceId: ${JSON.stringify(paper.sourceId)}` : undefined,
    paper.doi ? `doi: ${JSON.stringify(paper.doi)}` : undefined,
    `priorityTier: ${paper.priorityTier}`,
    `processingStage: ${paper.processingStage}`,
    `fullTextStatus: ${paper.fullTextStatus}`,
    `tags: ${JSON.stringify(paper.tags)}`,
    paper.collectionId ? `collectionId: ${JSON.stringify(paper.collectionId)}` : undefined,
    '---',
    '',
    `# ${paper.title}`,
    '',
    paper.authors.length > 0 ? `Authors: ${paper.authors.join(', ')}` : undefined,
    paper.abstract ? `\n## Abstract\n\n${paper.abstract}` : undefined,
    `\n## Notes\n\n${paper.notes ?? ''}`
  ].filter((line): line is string => line !== undefined)
  return `${lines.join('\n')}\n`
}

interface PreparedPaperMeta {
  readonly normalizedDoi: string | undefined
  readonly titleKey: string
  readonly tagSet: ReadonlySet<string>
  haystack: string | null
}

const preparedPaperMetaCache = new WeakMap<SavedPaper, PreparedPaperMeta>()

function getPreparedPaperMeta(paper: SavedPaper): PreparedPaperMeta {
  const cached = preparedPaperMetaCache.get(paper)
  if (cached) return cached
  const meta: PreparedPaperMeta = {
    normalizedDoi: paper.doi ? normalizeDoi(paper.doi) : undefined,
    titleKey: normalizeTitleForDedup(paper.title),
    tagSet: paper.tags.length > 0 ? new Set(paper.tags) : EMPTY_TAG_SET,
    haystack: null
  }
  preparedPaperMetaCache.set(paper, meta)
  return meta
}

function getPaperSearchHaystack(paper: SavedPaper): string {
  const meta = getPreparedPaperMeta(paper)
  if (meta.haystack !== null) return meta.haystack
  const parts: string[] = [paper.title]
  for (let i = 0; i < paper.authors.length; i += 1) {
    if (paper.authors[i]) parts.push(paper.authors[i]!)
  }
  if (paper.abstract) parts.push(paper.abstract)
  if (paper.doi) parts.push(paper.doi)
  if (paper.notes) parts.push(paper.notes)
  if (paper.collectionId) parts.push(paper.collectionId)
  for (let i = 0; i < paper.tags.length; i += 1) {
    if (paper.tags[i]) parts.push(paper.tags[i]!)
  }
  for (let i = 0; i < paper.identifiers.length; i += 1) {
    const id = paper.identifiers[i]!
    parts.push(`${id.kind} ${id.value}`)
  }
  const haystack = parts.join(' ').toLowerCase()
  meta.haystack = haystack
  return haystack
}

interface PreparedLibraryPapersIndex {
  readonly length: number
  readonly first: SavedPaper | undefined
  readonly last: SavedPaper | undefined
  readonly metas: readonly PreparedPaperMeta[]
  readonly byExactCanonicalOrAlias: ReadonlyMap<string, number>
  readonly byIdLower: ReadonlyMap<string, number>
  readonly byDoi: ReadonlyMap<string, number>
  readonly byTitleKey: ReadonlyMap<string, number>
  corpus: BigramPostingCorpus<SavedPaper> | null
}

const preparedLibraryCache = new WeakMap<readonly SavedPaper[], PreparedLibraryPapersIndex>()

function rememberFirst(map: Map<string, number>, key: string, idx: number): void {
  if (key && !map.has(key)) {
    map.set(key, idx)
  }
}

function getPreparedLibraryIndex(papers: readonly SavedPaper[]): PreparedLibraryPapersIndex {
  const cached = preparedLibraryCache.get(papers)
  if (
    cached &&
    cached.length === papers.length &&
    cached.first === papers[0] &&
    cached.last === papers[papers.length - 1]
  ) {
    return cached
  }

  const count = papers.length
  const metas = new Array<PreparedPaperMeta>(count)
  const byExactCanonicalOrAlias = new Map<string, number>()
  const byIdLower = new Map<string, number>()
  const byDoi = new Map<string, number>()
  const byTitleKey = new Map<string, number>()

  for (let idx = 0; idx < count; idx += 1) {
    const paper = papers[idx]!
    const meta = getPreparedPaperMeta(paper)
    metas[idx] = meta

    rememberFirst(byExactCanonicalOrAlias, paper.canonicalId, idx)
    rememberFirst(byIdLower, paper.canonicalId.toLowerCase(), idx)

    for (let a = 0; a < paper.aliases.length; a += 1) {
      const alias = paper.aliases[a]!
      rememberFirst(byExactCanonicalOrAlias, alias, idx)
      rememberFirst(byIdLower, alias.toLowerCase(), idx)
    }

    if (meta.normalizedDoi) {
      rememberFirst(byDoi, meta.normalizedDoi, idx)
    }

    for (let k = 0; k < paper.identifiers.length; k += 1) {
      const identifier = paper.identifiers[k]!
      const valueLower = identifier.value.toLowerCase()
      rememberFirst(byIdLower, valueLower, idx)
      if (identifier.kind.toLowerCase() === 'doi') {
        rememberFirst(byDoi, valueLower, idx)
      }
    }

    if (meta.titleKey) {
      rememberFirst(byTitleKey, meta.titleKey, idx)
    }
  }

  const prepared: PreparedLibraryPapersIndex = {
    length: count,
    first: papers[0],
    last: papers[count - 1],
    metas,
    byExactCanonicalOrAlias,
    byIdLower,
    byDoi,
    byTitleKey,
    corpus: null
  }
  preparedLibraryCache.set(papers, prepared)
  return prepared
}

function getLibrarySearchCorpus(
  papers: readonly SavedPaper[],
  prepared: PreparedLibraryPapersIndex
): BigramPostingCorpus<SavedPaper> {
  if (!prepared.corpus) {
    prepared.corpus = buildBigramPostingCorpus(papers, getPaperSearchHaystack)
  }
  return prepared.corpus
}

function findExactDuplicate(
  index: LibraryIndex,
  input: SavePaperInput,
  canonicalId: string,
  titleKey: string | undefined
): { paper: SavedPaper; index: number } | undefined {
  if (index.papers.length === 0) return undefined
  const prepared = getPreparedLibraryIndex(index.papers)
  const doi = optionalString(input.doi)
  const normalizedDoi = doi ? normalizeDoi(doi) : undefined

  let bestIdx = Number.POSITIVE_INFINITY
  const exactIdx = prepared.byExactCanonicalOrAlias.get(canonicalId)
  if (exactIdx !== undefined && exactIdx < bestIdx) bestIdx = exactIdx

  if (normalizedDoi) {
    const doiIdx = prepared.byDoi.get(normalizedDoi)
    if (doiIdx !== undefined && doiIdx < bestIdx) bestIdx = doiIdx
  }

  if (titleKey) {
    const titleIdx = prepared.byTitleKey.get(titleKey)
    if (titleIdx !== undefined && titleIdx < bestIdx) bestIdx = titleIdx
  }

  return Number.isFinite(bestIdx) ? { paper: index.papers[bestIdx]!, index: bestIdx } : undefined
}

function mergePaper(
  existing: SavedPaper,
  input: SavePaperInput,
  canonicalId: string,
  timestamp: string
): SavedPaper {
  const inputSource = optionalString(input.source)
  const source = inputSource ?? existing.source
  const inputSourceId = sourceIdFromInput(input)
  const sourceId = inputSourceId ?? existing.sourceId
  const inputDoi = optionalString(input.doi)
  const hasNewIdentifiers =
    Boolean(inputDoi) ||
    Boolean(inputSourceId) ||
    (Array.isArray(input.identifiers) && input.identifiers.length > 0)
  const identifiers = hasNewIdentifiers
    ? mergeIdentifiers(existing.identifiers, paperIdentifiers(input, source, sourceId))
    : existing.identifiers
  const extraLinks = paperLinks(input)
  const links = extraLinks.length > 0 ? mergeLinks(existing.links, extraLinks) : existing.links
  const aliases =
    existing.canonicalId === canonicalId || existing.aliases.includes(canonicalId)
      ? existing.aliases
      : mergeStrings(existing.aliases, [canonicalId])
  const inputAbstract = optionalString(input.abstract)
  const inputNotes = optionalString(input.notes)
  const inputCollectionId = optionalString(input.collectionId)

  return {
    ...existing,
    aliases,
    source,
    ...(sourceId ? { sourceId } : {}),
    title: optionalString(input.title) ?? existing.title,
    authors: input.authors !== undefined ? stringArray(input.authors) : existing.authors,
    ...(inputAbstract ? { abstract: inputAbstract } : {}),
    ...(inputDoi ? { doi: normalizeDoi(inputDoi) } : {}),
    identifiers,
    links,
    priorityTier: enumValue(input.priorityTier, PRIORITY_TIERS, existing.priorityTier),
    processingStage: enumValue(input.processingStage, PROCESSING_STAGES, existing.processingStage),
    tags: input.tags !== undefined ? stringArray(input.tags) : existing.tags,
    notes: inputNotes ?? existing.notes,
    collectionId: inputCollectionId ?? existing.collectionId,
    provenance: enumValue(input.provenance, PROVENANCE_VALUES, existing.provenance),
    xrefs: input.xrefs !== undefined ? paperXrefs(input.xrefs) : existing.xrefs,
    updatedAt: timestamp,
    revision: existing.revision + 1,
    fullTextStatus: enumValue(input.fullTextStatus, FULL_TEXT_STATUSES, existing.fullTextStatus)
  }
}

function createPaper(input: SavePaperInput, canonicalId: string, timestamp: string): SavedPaper {
  const source = optionalString(input.source) ?? 'manual'
  const sourceId = sourceIdFromInput(input)
  const title = optionalString(input.title)
  if (!title) throw new Error('Saving a paper requires a title')

  const abstract = optionalString(input.abstract)
  const doi = optionalString(input.doi)
  const notes = optionalString(input.notes)
  const collectionId = optionalString(input.collectionId)

  return {
    canonicalId,
    storageKey: storageKeyFor(canonicalId),
    aliases: [],
    source,
    ...(sourceId ? { sourceId } : {}),
    title,
    authors: stringArray(input.authors),
    ...(abstract ? { abstract } : {}),
    ...(doi ? { doi: normalizeDoi(doi) } : {}),
    identifiers: paperIdentifiers(input, source, sourceId),
    links: paperLinks(input),
    priorityTier: enumValue(input.priorityTier, PRIORITY_TIERS, 'radar'),
    processingStage: enumValue(input.processingStage, PROCESSING_STAGES, 'discovered'),
    tags: stringArray(input.tags),
    ...(notes ? { notes } : {}),
    ...(collectionId ? { collectionId } : {}),
    provenance: enumValue(input.provenance, PROVENANCE_VALUES, 'manual'),
    xrefs: paperXrefs(input.xrefs),
    savedAt: timestamp,
    updatedAt: timestamp,
    revision: 1,
    fullTextStatus: enumValue(input.fullTextStatus, FULL_TEXT_STATUSES, 'not_attempted')
  }
}

function hasActiveLibraryFilters(filters: LibraryListFilters): boolean {
  return Boolean(
    filters.collectionId ||
    filters.processingStage ||
    filters.priorityTier ||
    (filters.tags && filters.tags.length > 0)
  )
}

function matchesPreparedPaperFilters(
  paper: SavedPaper,
  meta: PreparedPaperMeta,
  filters: LibraryListFilters
): boolean {
  if (filters.collectionId && paper.collectionId !== filters.collectionId) return false
  if (filters.processingStage && paper.processingStage !== filters.processingStage) return false
  if (filters.priorityTier && paper.priorityTier !== filters.priorityTier) return false
  if (filters.tags && filters.tags.length > 0) {
    for (let i = 0; i < filters.tags.length; i += 1) {
      if (!meta.tagSet.has(filters.tags[i]!)) return false
    }
  }
  return true
}

function findPaperEntryByIdInIndex(
  index: LibraryIndex,
  id: string
): { paper: SavedPaper; index: number } | undefined {
  if (index.papers.length === 0) return undefined
  const normalized = id.trim().toLowerCase()
  if (!normalized) return undefined
  const idx = getPreparedLibraryIndex(index.papers).byIdLower.get(normalized)
  return idx !== undefined ? { paper: index.papers[idx]!, index: idx } : undefined
}

export function getProjectLibraryDir(projectCwd: string): string {
  return join(projectCwd, PHI_PROJECT_CONFIG_DIR_NAME, LIBRARY_DIR)
}

export function listPapers(projectCwd: string, filters: LibraryListFilters = {}): SavedPaper[] {
  return listPapersInIndex(readIndex(projectCwd), filters)
}

export function findPapers(
  projectCwd: string,
  query: string,
  filters: LibraryListFilters = {}
): SavedPaper[] {
  return findPapersInIndex(readIndex(projectCwd), query, filters)
}

export function listPapersInIndex(
  index: LibraryIndex,
  filters: LibraryListFilters = {}
): SavedPaper[] {
  if (!hasActiveLibraryFilters(filters)) return [...index.papers]
  const prepared = getPreparedLibraryIndex(index.papers)
  const matched: SavedPaper[] = []
  for (let i = 0; i < index.papers.length; i += 1) {
    const paper = index.papers[i]!
    if (matchesPreparedPaperFilters(paper, prepared.metas[i]!, filters)) {
      matched.push(paper)
    }
  }
  return matched
}

export function findPapersInIndex(
  index: LibraryIndex,
  query: string,
  filters: LibraryListFilters = {}
): SavedPaper[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return listPapersInIndex(index, filters)
  if (index.papers.length === 0) return []

  const prepared = getPreparedLibraryIndex(index.papers)
  const corpus = getLibrarySearchCorpus(index.papers, prepared)
  const hitIndices = queryBigramPostingIndices(corpus, needle)
  if (hitIndices.length === 0) return []

  const hasFilters = hasActiveLibraryFilters(filters)
  const matched: SavedPaper[] = []
  for (let k = 0; k < hitIndices.length; k += 1) {
    const idx = hitIndices[k]!
    const paper = index.papers[idx]!
    if (!hasFilters || matchesPreparedPaperFilters(paper, prepared.metas[idx]!, filters)) {
      matched.push(paper)
    }
  }
  return matched
}

export function savePaper(projectCwd: string, input: SavePaperInput): SavePaperResult {
  const timestamp = nowIso()
  const change = savePaperInIndex(readIndex(projectCwd), input, timestamp)
  writeIndex(projectCwd, change.index)
  writePaperProjection(projectCwd, change.result.paper)
  return change.result
}

export function savePaperInIndex(
  index: LibraryIndex,
  input: SavePaperInput,
  timestamp = nowIso()
): { index: LibraryIndex; result: SavePaperResult } {
  const rawTitle = optionalString(input.title)
  const titleKey = rawTitle ? normalizeTitleForDedup(rawTitle) : undefined
  const canonicalId = canonicalIdFor(input, titleKey)
  const duplicate = findExactDuplicate(index, input, canonicalId, titleKey)
  const paper = duplicate
    ? mergePaper(duplicate.paper, input, canonicalId, timestamp)
    : createPaper(input, canonicalId, timestamp)
  const action: SavePaperResult['action'] = duplicate ? 'updated' : 'created'
  let papers: SavedPaper[]
  if (duplicate) {
    papers = index.papers.slice()
    papers[duplicate.index] = paper
  } else {
    papers = [...index.papers, paper]
  }

  return { index: { ...index, updatedAt: timestamp, papers }, result: { action, paper } }
}

export function updatePaper(projectCwd: string, id: string, patch: UpdatePaperInput): SavedPaper {
  const timestamp = nowIso()
  const change = updatePaperInIndex(readIndex(projectCwd), id, patch, timestamp)
  writeIndex(projectCwd, change.index)
  writePaperProjection(projectCwd, change.result)
  return change.result
}

export function updatePaperInIndex(
  index: LibraryIndex,
  id: string,
  patch: UpdatePaperInput,
  timestamp = nowIso()
): { index: LibraryIndex; result: SavedPaper } {
  const match = findPaperEntryByIdInIndex(index, id)
  if (!match) throw new Error(`Paper not found: ${id}`)
  const existing = match.paper

  const next: SavedPaper = {
    ...existing,
    priorityTier: enumValue(patch.priorityTier, PRIORITY_TIERS, existing.priorityTier),
    processingStage: enumValue(patch.processingStage, PROCESSING_STAGES, existing.processingStage),
    tags: patch.tags !== undefined ? stringArray(patch.tags) : existing.tags,
    notes: patch.notes === undefined ? existing.notes : (optionalString(patch.notes) ?? undefined),
    collectionId:
      patch.collectionId === undefined
        ? existing.collectionId
        : (optionalString(patch.collectionId) ?? undefined),
    fullTextStatus: enumValue(patch.fullTextStatus, FULL_TEXT_STATUSES, existing.fullTextStatus),
    xrefs: patch.xrefs !== undefined ? paperXrefs(patch.xrefs) : existing.xrefs,
    updatedAt: timestamp,
    revision: existing.revision + 1
  }

  const papers = index.papers.slice()
  papers[match.index] = next
  return {
    index: {
      ...index,
      updatedAt: timestamp,
      papers
    },
    result: next
  }
}

export function removePaper(projectCwd: string, id: string): RemovePaperResult {
  const timestamp = nowIso()
  const change = removePaperInIndex(readIndex(projectCwd), id, timestamp)
  if (!change.result.removed) return change.result
  writeIndex(projectCwd, change.index)
  rmSync(getPaperDir(projectCwd, change.result.paper!), { recursive: true, force: true })
  return change.result
}

export function removePaperInIndex(
  index: LibraryIndex,
  id: string,
  timestamp = nowIso()
): { index: LibraryIndex; result: RemovePaperResult } {
  const match = findPaperEntryByIdInIndex(index, id)
  if (!match) return { index, result: { removed: false } }
  return {
    index: {
      ...index,
      updatedAt: timestamp,
      papers: [...index.papers.slice(0, match.index), ...index.papers.slice(match.index + 1)]
    },
    result: { removed: true, paper: match.paper }
  }
}

export function auditLibrary(projectCwd: string): LibraryAuditReport {
  return auditLibraryIndex(readIndex(projectCwd))
}

export function auditLibraryIndex(index: LibraryIndex): LibraryAuditReport {
  const issues: LibraryAuditIssue[] = []
  const ids = new Map<string, number>()
  const validIds = getPreparedLibraryIndex(index.papers).byExactCanonicalOrAlias

  for (let i = 0; i < index.papers.length; i += 1) {
    const paper = index.papers[i]!
    ids.set(paper.canonicalId, (ids.get(paper.canonicalId) ?? 0) + 1)
  }

  for (const [id, count] of ids) {
    if (count > 1) {
      issues.push({
        code: 'duplicate_canonical_id',
        severity: 'error',
        paperId: id,
        message: `Duplicate canonical id: ${id}`
      })
    }
  }

  for (let i = 0; i < index.papers.length; i += 1) {
    const paper = index.papers[i]!
    if (!paper.title.trim()) {
      issues.push({
        code: 'missing_title',
        severity: 'error',
        paperId: paper.canonicalId,
        message: `Paper has no title: ${paper.canonicalId}`
      })
    }
    if (!paper.source.trim()) {
      issues.push({
        code: 'missing_source',
        severity: 'warning',
        paperId: paper.canonicalId,
        message: `Paper has no source: ${paper.canonicalId}`
      })
    }
    for (let x = 0; x < paper.xrefs.length; x += 1) {
      const xref = paper.xrefs[x]!
      if (!validIds.has(xref.targetId)) {
        issues.push({
          code: 'orphan_xref',
          severity: 'warning',
          paperId: paper.canonicalId,
          message: `Paper ${paper.canonicalId} references missing paper ${xref.targetId}`
        })
      }
    }
  }

  return {
    checkedAt: nowIso(),
    paperCount: index.papers.length,
    issueCount: issues.length,
    issues
  }
}
