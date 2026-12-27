import { clampText } from './capability-index-collectors'
import type { CapabilityIndexCounts, CapabilityIndexEntry } from './capability-index-store'

export function capabilityIndexEntryKey(
  entry: Pick<CapabilityIndexEntry, 'type' | 'id' | 'source' | 'version'>
): string {
  const source = entry.source || 'official_package'
  const version = entry.version ?? ''
  return `${source}:${entry.type}:${entry.id}:${version}`
}

const OPTIONAL_MERGE_KEYS: ReadonlyArray<keyof CapabilityIndexEntry> = [
  'platforms',
  'executionLocality',
  'aliases',
  'tags',
  'tools',
  'useWhen',
  'avoidWhen',
  'attachTo',
  'requiredSteps',
  'optionalSteps',
  'includedTools',
  'inputs',
  'outputs',
  'authRequired',
  'authKind',
  'authUrl'
]

export function mergeCapabilityIndexEntry(
  existing: CapabilityIndexEntry | undefined,
  incoming: CapabilityIndexEntry
): CapabilityIndexEntry {
  if (!existing) return incoming
  const merged: Record<string, unknown> = {
    ...existing,
    ...incoming,
    name: incoming.name || existing.name,
    summary: incoming.summary || existing.summary,
    installed: Boolean(existing.installed || incoming.installed),
    ...(existing.inCatalog || incoming.inCatalog ? { inCatalog: true } : {})
  }
  for (const key of OPTIONAL_MERGE_KEYS) {
    merged[key] = incoming[key] ?? existing[key]
  }
  return merged as unknown as CapabilityIndexEntry
}

export function normalizeEntryForStore(e: CapabilityIndexEntry): CapabilityIndexEntry {
  return {
    ...e,
    summary: clampText(e.summary, 160),
    ...(e.source === 'official_package' && !e.trust ? { trust: 'official' as const } : {}),
    ...(e.wrapperKind === 'module'
      ? { inputs: undefined, outputs: undefined }
      : {
          ...(e.inputs ? { inputs: e.inputs.slice(0, 8) } : {}),
          ...(e.outputs ? { outputs: e.outputs.slice(0, 8) } : {})
        })
  }
}

export function computeCounts(entries: readonly CapabilityIndexEntry[]): CapabilityIndexCounts {
  let plugin = 0
  let skill = 0
  let mcp = 0
  let wrapper = 0
  let workflow = 0
  let subworkflow = 0
  let moduleCount = 0
  for (const item of entries) {
    if (item.type === 'plugin') plugin += 1
    else if (item.type === 'skill') skill += 1
    else if (item.type === 'mcp') mcp += 1
    else if (item.type === 'wrapper') {
      wrapper += 1
      if (item.wrapperKind === 'workflow') workflow += 1
      else if (item.wrapperKind === 'subworkflow') subworkflow += 1
      else if (item.wrapperKind === 'module') moduleCount += 1
    }
  }
  return {
    total: entries.length,
    plugin,
    skill,
    mcp,
    wrapper,
    workflow,
    subworkflow,
    module: moduleCount
  }
}

const EN_COLLATOR = new Intl.Collator('en')

export function sortIndexEntries(entries: Iterable<CapabilityIndexEntry>): CapabilityIndexEntry[] {
  return [...entries].sort(
    (a, b) =>
      EN_COLLATOR.compare(a.type, b.type) ||
      Number(Boolean(b.installed)) - Number(Boolean(a.installed)) ||
      EN_COLLATOR.compare(a.id, b.id)
  )
}

function isCatalogMatchForInstalledEntry(
  existing: CapabilityIndexEntry,
  entry: CapabilityIndexEntry
): boolean {
  if (existing.type !== entry.type) return false
  if (existing.version && entry.version && existing.version !== entry.version) return false
  if (entry.type === 'plugin') {
    return (
      existing.id === entry.id &&
      (existing.source === entry.source ||
        (entry.source === 'installed_plugin' && existing.source === 'official_package'))
    )
  }
  if (entry.type === 'wrapper') {
    const matchesWrapper =
      (entry.packageId && existing.id === entry.packageId) ||
      existing.id === entry.id ||
      (existing.entry !== undefined && existing.entry === entry.id)
    return Boolean(matchesWrapper && existing.source === entry.source)
  }
  return existing.source === entry.source && existing.id === entry.id
}

function buildCatalogCandidateBuckets(
  merged: ReadonlyMap<string, CapabilityIndexEntry>
): Map<string, string[]> {
  const buckets = new Map<string, string[]>()
  const pushKey = (bucketId: string, mapKey: string): void => {
    const list = buckets.get(bucketId)
    if (!list) {
      buckets.set(bucketId, [mapKey])
    } else if (!list.includes(mapKey)) {
      list.push(mapKey)
    }
  }
  for (const [key, existing] of merged.entries()) {
    pushKey(`${existing.type}\0${existing.id}`, key)
    if (existing.type === 'wrapper' && existing.entry && existing.entry !== existing.id) {
      pushKey(`wrapper\0${existing.entry}`, key)
    }
  }
  return buckets
}

function findMatchingCatalogKey(
  merged: ReadonlyMap<string, CapabilityIndexEntry>,
  buckets: ReadonlyMap<string, readonly string[]>,
  entry: CapabilityIndexEntry
): string | undefined {
  if (!entry.installed) return undefined
  if (entry.source === 'user' || entry.source === 'project' || entry.source === 'local_custom') {
    return undefined
  }
  const primaryKeys = buckets.get(`${entry.type}\0${entry.id}`)
  if (entry.type === 'wrapper' && entry.packageId && entry.packageId !== entry.id) {
    const pkgKeys = buckets.get(`wrapper\0${entry.packageId}`)
    if (!primaryKeys && !pkgKeys) return undefined
    if (primaryKeys && !pkgKeys) {
      for (const key of primaryKeys) {
        const existing = merged.get(key)
        if (existing && isCatalogMatchForInstalledEntry(existing, entry)) return key
      }
      return undefined
    }
    if (!primaryKeys && pkgKeys) {
      for (const key of pkgKeys) {
        const existing = merged.get(key)
        if (existing && isCatalogMatchForInstalledEntry(existing, entry)) return key
      }
      return undefined
    }
    const candidateSet = new Set<string>([...primaryKeys!, ...pkgKeys!])
    for (const [key, existing] of merged.entries()) {
      if (candidateSet.has(key) && isCatalogMatchForInstalledEntry(existing, entry)) return key
    }
    return undefined
  }
  if (!primaryKeys) return undefined
  for (const key of primaryKeys) {
    const existing = merged.get(key)
    if (existing && isCatalogMatchForInstalledEntry(existing, entry)) return key
  }
  return undefined
}

export function mergeInstalledIntoCatalog(
  merged: Map<string, CapabilityIndexEntry>,
  installedEntries: readonly CapabilityIndexEntry[]
): void {
  let buckets: Map<string, string[]> | null = null
  for (const entry of installedEntries) {
    const exactKey = capabilityIndexEntryKey(entry)
    if (merged.has(exactKey)) {
      merged.set(
        exactKey,
        normalizeEntryForStore(mergeCapabilityIndexEntry(merged.get(exactKey), entry))
      )
      continue
    }
    buckets ??= buildCatalogCandidateBuckets(merged)
    const matchedKey = findMatchingCatalogKey(merged, buckets, entry)
    if (matchedKey) {
      const existing = merged.get(matchedKey)!
      const overlaid: CapabilityIndexEntry = {
        ...mergeCapabilityIndexEntry(existing, entry),
        id: existing.id,
        source: existing.source,
        ...(existing.version ? { version: existing.version } : {}),
        ...(existing.inCatalog ? { inCatalog: true } : {}),
        installed: true
      }
      merged.set(matchedKey, normalizeEntryForStore(overlaid))
    } else {
      merged.set(exactKey, normalizeEntryForStore(entry))
    }
  }
}

export function extractCatalogEntriesFromPersisted(
  entries: readonly CapabilityIndexEntry[]
): CapabilityIndexEntry[] {
  const out: CapabilityIndexEntry[] = []
  for (const e of entries) {
    if (!e.installed) {
      out.push(e.inCatalog ? e : { ...e, inCatalog: true })
    } else if (e.inCatalog) {
      out.push({ ...e, installed: false })
    }
  }
  return out
}
