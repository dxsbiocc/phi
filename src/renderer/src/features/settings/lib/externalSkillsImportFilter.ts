import type {
  HomeSkillCandidate,
  HomeSkillSource,
  HomeSkillSourceStatus
} from '../../../../../shared/homeSkillImportTypes'
import {
  buildBigramPostingCorpus,
  queryBigramPostingIndices,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'

export const EXTERNAL_SKILL_SOURCE_ORDER: readonly HomeSkillSource[] = [
  'agents',
  'claude',
  'codex',
  'cursor'
]

export function externalSkillCandidateKey(
  candidate: Pick<HomeSkillCandidate, 'source' | 'id'>
): string {
  return `${candidate.source}:${candidate.id}`
}

interface SourceBucket {
  readonly items: readonly HomeSkillCandidate[]
  readonly keys: readonly string[]
  readonly selectableKeys: readonly string[]
  readonly selectableKeySet: ReadonlySet<string>
  corpus: BigramPostingCorpus<HomeSkillCandidate> | null
}

interface PreparedExternalSkillsCatalog {
  readonly length: number
  readonly first: HomeSkillCandidate | undefined
  readonly last: HomeSkillCandidate | undefined
  readonly bySource: Readonly<Record<HomeSkillSource, SourceBucket>>
  readonly allKeys: readonly string[]
  readonly nonInstalledByKey: ReadonlyMap<string, { source: HomeSkillSource; id: string }>
}

const EMPTY_KEY_SET: ReadonlySet<string> = new Set()
const catalogCache = new WeakMap<readonly HomeSkillCandidate[], PreparedExternalSkillsCatalog>()
const selectableKeySetCache = new WeakMap<readonly string[], ReadonlySet<string>>()

function createEmptyBucket(): SourceBucket {
  return {
    items: [],
    keys: [],
    selectableKeys: [],
    selectableKeySet: EMPTY_KEY_SET,
    corpus: null
  }
}

function getPreparedExternalSkillsCatalog(
  candidates: readonly HomeSkillCandidate[]
): PreparedExternalSkillsCatalog {
  const cached = catalogCache.get(candidates)
  if (
    cached &&
    cached.length === candidates.length &&
    cached.first === candidates[0] &&
    cached.last === candidates[candidates.length - 1]
  ) {
    return cached
  }

  const itemsBySource: Record<HomeSkillSource, HomeSkillCandidate[]> = {
    agents: [],
    claude: [],
    codex: [],
    cursor: []
  }
  const keysBySource: Record<HomeSkillSource, string[]> = {
    agents: [],
    claude: [],
    codex: [],
    cursor: []
  }
  const selectableBySource: Record<HomeSkillSource, string[]> = {
    agents: [],
    claude: [],
    codex: [],
    cursor: []
  }
  const allKeys = new Array<string>(candidates.length)
  const nonInstalledByKey = new Map<string, { source: HomeSkillSource; id: string }>()

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!
    const key = externalSkillCandidateKey(candidate)
    allKeys[i] = key
    const bucketItems = itemsBySource[candidate.source]
    if (!bucketItems) continue
    bucketItems.push(candidate)
    keysBySource[candidate.source].push(key)
    if (!candidate.installed) {
      selectableBySource[candidate.source].push(key)
      nonInstalledByKey.set(key, { source: candidate.source, id: candidate.id })
    }
  }

  const bySource: Record<HomeSkillSource, SourceBucket> = {
    agents: createEmptyBucket(),
    claude: createEmptyBucket(),
    codex: createEmptyBucket(),
    cursor: createEmptyBucket()
  }
  for (let s = 0; s < EXTERNAL_SKILL_SOURCE_ORDER.length; s += 1) {
    const src = EXTERNAL_SKILL_SOURCE_ORDER[s]!
    const selectableKeys = selectableBySource[src]
    const selectableKeySet =
      selectableKeys.length > 0 ? new Set<string>(selectableKeys) : EMPTY_KEY_SET
    selectableKeySetCache.set(selectableKeys, selectableKeySet)
    bySource[src] = {
      items: itemsBySource[src],
      keys: keysBySource[src],
      selectableKeys,
      selectableKeySet,
      corpus: null
    }
  }

  const prepared: PreparedExternalSkillsCatalog = {
    length: candidates.length,
    first: candidates[0],
    last: candidates[candidates.length - 1],
    bySource,
    allKeys,
    nonInstalledByKey
  }
  catalogCache.set(candidates, prepared)
  return prepared
}

export function summarizeExternalSkillSourceCounts(
  candidates: readonly HomeSkillCandidate[],
  sources: readonly HomeSkillSourceStatus[]
): Readonly<Record<HomeSkillSource, number>> {
  const prepared = getPreparedExternalSkillsCatalog(candidates)
  if (sources.length === 0) {
    return {
      agents: prepared.bySource.agents.items.length,
      claude: prepared.bySource.claude.items.length,
      codex: prepared.bySource.codex.items.length,
      cursor: prepared.bySource.cursor.items.length
    }
  }
  let agents: number | undefined
  let claude: number | undefined
  let codex: number | undefined
  let cursor: number | undefined
  for (let i = 0; i < sources.length; i += 1) {
    const entry = sources[i]!
    if (entry.source === 'agents') agents = entry.count
    else if (entry.source === 'claude') claude = entry.count
    else if (entry.source === 'codex') codex = entry.count
    else if (entry.source === 'cursor') cursor = entry.count
  }
  return {
    agents: agents ?? prepared.bySource.agents.items.length,
    claude: claude ?? prepared.bySource.claude.items.length,
    codex: codex ?? prepared.bySource.codex.items.length,
    cursor: cursor ?? prepared.bySource.cursor.items.length
  }
}

export function filterExternalSkillCandidates(
  candidates: readonly HomeSkillCandidate[],
  source: HomeSkillSource,
  query: string
): {
  readonly filtered: readonly HomeSkillCandidate[]
  readonly selectableKeys: readonly string[]
} {
  const prepared = getPreparedExternalSkillsCatalog(candidates)
  const bucket = prepared.bySource[source]
  const needle = query.trim().toLowerCase()
  if (!needle) {
    return {
      filtered: bucket.items,
      selectableKeys: bucket.selectableKeys
    }
  }
  if (bucket.items.length === 0) {
    return { filtered: [], selectableKeys: [] }
  }

  bucket.corpus ??= buildBigramPostingCorpus(bucket.items, (candidate) =>
    `${candidate.id} ${candidate.title} ${candidate.summary}`.toLowerCase()
  )
  const hitIndices = queryBigramPostingIndices(bucket.corpus, needle)
  if (hitIndices.length === 0) {
    return { filtered: [], selectableKeys: [] }
  }
  if (hitIndices.length === bucket.items.length) {
    return {
      filtered: bucket.items,
      selectableKeys: bucket.selectableKeys
    }
  }

  const filtered = new Array<HomeSkillCandidate>(hitIndices.length)
  const selectableKeys: string[] = []
  for (let k = 0; k < hitIndices.length; k += 1) {
    const idx = hitIndices[k]!
    const item = bucket.items[idx]!
    filtered[k] = item
    if (!item.installed) {
      selectableKeys.push(bucket.keys[idx]!)
    }
  }
  return { filtered, selectableKeys }
}

export function countSelectedKeys(
  selectableKeys: readonly string[],
  selected: ReadonlySet<string>
): number {
  if (selected.size === 0 || selectableKeys.length === 0) return 0
  if (selected.size * 2 < selectableKeys.length) {
    let keySet = selectableKeySetCache.get(selectableKeys)
    if (!keySet) {
      keySet = new Set(selectableKeys)
      selectableKeySetCache.set(selectableKeys, keySet)
    }
    let count = 0
    for (const key of selected) {
      if (keySet.has(key)) count += 1
    }
    return count
  }
  let count = 0
  for (let i = 0; i < selectableKeys.length; i += 1) {
    if (selected.has(selectableKeys[i]!)) count += 1
  }
  return count
}

export function collectSelectedImportTargets(
  candidates: readonly HomeSkillCandidate[],
  selected: ReadonlySet<string>
): Array<{ source: HomeSkillSource; id: string }> {
  if (selected.size === 0 || candidates.length === 0) return []
  const prepared = getPreparedExternalSkillsCatalog(candidates)
  const targets: Array<{ source: HomeSkillSource; id: string }> = []
  if (selected.size * 2 < candidates.length) {
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i]!
      if (!candidate.installed && selected.has(prepared.allKeys[i]!)) {
        targets.push({ source: candidate.source, id: candidate.id })
      }
    }
    return targets
  }
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!
    if (!candidate.installed && selected.has(prepared.allKeys[i]!)) {
      targets.push({ source: candidate.source, id: candidate.id })
    }
  }
  return targets
}
