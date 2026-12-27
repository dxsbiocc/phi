import type {
  HostResourceStoreConfig,
  ResourceSharingMode,
  SharedResourceAssetView,
  StorageProbeCandidate
} from '../../../../../shared/sharedReferenceTypes'
import { sharedResourcesCopy } from './sharedResourcesCopy'

export const ALL_ASSET_KINDS_FILTER = 'all' as const

export interface HostStoreConfigDraft {
  sharingMode: ResourceSharingMode
  writableRoot: string
  readOnlyRoots: string[]
  confirmedAt?: string
}

export interface FormattedAssetLabel {
  key: string
  value: string
  text: string
}

export interface SharedAssetFilterOptions {
  kind?: string
  query?: string
}

export type ReadOnlyRootInputResult =
  | { ok: true; value: string; nextRoots: string[] }
  | { ok: false; reason: 'empty' | 'not-absolute' | 'duplicate' }

export type HostStoreConfigPayloadResult =
  | { ok: true; config: HostResourceStoreConfig }
  | { ok: false; reason: 'missing-writable-root' | 'invalid-writable-root' }

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

export function normalizePosixPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '/') return '/'
  return trimmed.replace(/\/+$/, '')
}

export function formatResourceBytes(
  bytes: number | undefined,
  fallback: string = sharedResourcesCopy.sizeUnknown
): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return fallback
  }
  if (bytes === 0) return '0 B'
  const unitIndex = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), BYTE_UNITS.length - 1)
  const value = bytes / 1024 ** unitIndex
  if (unitIndex === 0) return `${Math.round(value)} B`
  const formatted =
    value >= 100 ? Math.round(value).toString() : value.toFixed(1).replace(/\.0$/, '')
  return `${formatted} ${BYTE_UNITS[unitIndex]}`
}

import {
  buildBigramPostingCorpus,
  computeAsciiSearchMask,
  queryBigramPostingCorpus,
  selectNarrowestPosting,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'

const assetLabelsCache = new WeakMap<Record<string, string>, FormattedAssetLabel[]>()
const assetHaystackCache = new WeakMap<SharedResourceAssetView, string>()

export function formatAssetLabels(labels?: Record<string, string>): FormattedAssetLabel[] {
  if (!labels) return []
  const cached = assetLabelsCache.get(labels)
  if (cached) return cached
  const formatted = Object.entries(labels)
    .map(([key, value]) => ({ key: key.trim(), value: String(value).trim() }))
    .filter((entry) => entry.key.length > 0 && entry.value.length > 0)
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
    .map((entry) => ({ ...entry, text: `${entry.key}: ${entry.value}` }))
  assetLabelsCache.set(labels, formatted)
  return formatted
}

export function summarizeAssetProvenance(asset: SharedResourceAssetView): string {
  const parts = [asset.wrapperId]
  if (asset.outputId) parts.push(asset.outputId)
  if (asset.platform.os || asset.platform.arch) {
    parts.push(`${asset.platform.os}/${asset.platform.arch}`)
  }
  if (asset.toolVersionFingerprint) {
    parts.push(asset.toolVersionFingerprint.slice(0, 12))
  }
  return parts.join(' · ')
}

function getAssetSearchHaystack(asset: SharedResourceAssetView): string {
  const cached = assetHaystackCache.get(asset)
  if (cached !== undefined) return cached
  const parts: string[] = [
    asset.assetId,
    asset.kind,
    asset.fingerprint,
    asset.wrapperId,
    asset.outputId,
    asset.outputType,
    asset.payloadPath,
    asset.platform.os,
    asset.platform.arch
  ]
  if (asset.labels) {
    for (const [key, value] of Object.entries(asset.labels)) {
      parts.push(key, value, `${key}:${value}`)
    }
  }
  if (asset.upstreamAssetIds) {
    parts.push(...asset.upstreamAssetIds)
  }
  for (const [key, value] of Object.entries(asset.keyParams)) {
    parts.push(key, typeof value === 'string' ? value : JSON.stringify(value))
  }
  const haystack = parts.join(' ').toLowerCase()
  assetHaystackCache.set(asset, haystack)
  return haystack
}

interface PreparedSharedAssetIndex {
  readonly snapshot: readonly SharedResourceAssetView[]
  readonly allCorpus: BigramPostingCorpus<SharedResourceAssetView>
  readonly byKind: ReadonlyMap<string, BigramPostingCorpus<SharedResourceAssetView>>
  readonly kinds: readonly string[]
}

const preparedSharedAssetCache = new WeakMap<
  readonly SharedResourceAssetView[],
  PreparedSharedAssetIndex
>()

function sameAssetRefs(
  left: readonly SharedResourceAssetView[],
  right: readonly SharedResourceAssetView[]
): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function getPreparedSharedAssetIndex(
  assets: readonly SharedResourceAssetView[]
): PreparedSharedAssetIndex {
  const hit = preparedSharedAssetCache.get(assets)
  if (hit && sameAssetRefs(hit.snapshot, assets)) return hit

  const kindBuckets = new Map<string, SharedResourceAssetView[]>()
  for (let i = 0; i < assets.length; i += 1) {
    const asset = assets[i]!
    if (!asset.kind) continue
    let bucket = kindBuckets.get(asset.kind)
    if (!bucket) {
      bucket = []
      kindBuckets.set(asset.kind, bucket)
    }
    bucket.push(asset)
  }

  const kinds = [...kindBuckets.keys()].sort((left, right) => left.localeCompare(right))
  const allCorpus = buildBigramPostingCorpus(assets, getAssetSearchHaystack)
  const byKind = new Map<string, BigramPostingCorpus<SharedResourceAssetView>>()
  for (const [kind, bucket] of kindBuckets) {
    byKind.set(kind, buildBigramPostingCorpus(bucket, getAssetSearchHaystack))
  }

  const prepared: PreparedSharedAssetIndex = {
    snapshot: assets.slice(),
    allCorpus,
    byKind,
    kinds
  }
  preparedSharedAssetCache.set(assets, prepared)
  return prepared
}

export function collectAssetKinds(assets: readonly SharedResourceAssetView[]): string[] {
  if (assets.length === 0) return []
  return [...getPreparedSharedAssetIndex(assets).kinds]
}

export function filterSharedAssets(
  assets: readonly SharedResourceAssetView[],
  options: SharedAssetFilterOptions
): SharedResourceAssetView[] {
  if (assets.length === 0) return []
  const index = getPreparedSharedAssetIndex(assets)
  const kind = options.kind?.trim()
  const targetCorpus =
    kind && kind !== ALL_ASSET_KINDS_FILTER ? index.byKind.get(kind) : index.allCorpus
  if (!targetCorpus) return []

  const rawQuery = (options.query ?? '').trim().toLowerCase()
  if (!rawQuery) return targetCorpus.items.slice()

  const tokens = rawQuery.split(/\s+/).filter((token) => token.length > 0)
  if (tokens.length === 0) return targetCorpus.items.slice()
  if (tokens.length === 1) {
    return queryBigramPostingCorpus(targetCorpus, tokens[0]!)
  }

  // Pick the longest token as the primary bigram posting anchor, pre-filter surviving indices
  // by the combined 32-bit ASCII bitmask of all query tokens, and verify directly against
  // corpus.haystacks[idx] without extra WeakMap lookups.
  let anchorIdx = 0
  for (let i = 1; i < tokens.length; i += 1) {
    if (tokens[i]!.length > tokens[anchorIdx]!.length) anchorIdx = i
  }
  const anchorToken = tokens[anchorIdx]!
  const candidates = selectNarrowestPosting(targetCorpus, anchorToken)
  if (!candidates || candidates.length === 0) return []

  const combinedMask = computeAsciiSearchMask(rawQuery)
  const { items, haystacks, asciiMasks } = targetCorpus
  const matched: SharedResourceAssetView[] = []
  outer: for (let k = 0; k < candidates.length; k += 1) {
    const idx = candidates[k]!
    if ((asciiMasks[idx]! & combinedMask) !== combinedMask) continue
    const haystack = haystacks[idx]!
    if (!haystack.includes(anchorToken)) continue
    for (let t = 0; t < tokens.length; t += 1) {
      if (t !== anchorIdx && !haystack.includes(tokens[t]!)) continue outer
    }
    matched.push(items[idx]!)
  }
  return matched
}

export function normalizeReadOnlyRootInput(
  raw: string,
  existing: readonly string[]
): ReadOnlyRootInputResult {
  const normalized = normalizePosixPath(raw)
  if (!normalized) {
    return { ok: false, reason: 'empty' }
  }
  if (!normalized.startsWith('/')) {
    return { ok: false, reason: 'not-absolute' }
  }
  const existingSet = new Set(existing.map((entry) => normalizePosixPath(entry)))
  if (existingSet.has(normalized)) {
    return { ok: false, reason: 'duplicate' }
  }
  return {
    ok: true,
    value: normalized,
    nextRoots: [...existing.map((entry) => normalizePosixPath(entry)), normalized]
  }
}

export function createHostStoreConfigDraft(config?: HostResourceStoreConfig): HostStoreConfigDraft {
  return {
    sharingMode: config?.sharingMode ?? 'user',
    writableRoot: config?.writableRoot ?? '',
    readOnlyRoots: (config?.readOnlyRoots ?? []).map((entry) => normalizePosixPath(entry)),
    ...(config?.confirmedAt ? { confirmedAt: config.confirmedAt } : {})
  }
}

export function applyProbeCandidateToDraft(
  draft: HostStoreConfigDraft,
  candidate: StorageProbeCandidate
): HostStoreConfigDraft {
  const nextSharingMode: ResourceSharingMode = candidate.groupSharedHint
    ? 'group'
    : draft.sharingMode === 'disabled'
      ? 'user'
      : draft.sharingMode

  return {
    ...draft,
    sharingMode: nextSharingMode,
    writableRoot: normalizePosixPath(candidate.path)
  }
}

export function buildHostStoreConfigPayload(
  draft: HostStoreConfigDraft
): HostStoreConfigPayloadResult {
  const readOnlyRoots = [
    ...new Set(draft.readOnlyRoots.map((entry) => normalizePosixPath(entry)))
  ].filter((entry) => entry.startsWith('/'))

  if (draft.sharingMode === 'disabled') {
    return {
      ok: true,
      config: {
        sharingMode: 'disabled',
        readOnlyRoots
      }
    }
  }

  const writableRoot = normalizePosixPath(draft.writableRoot)
  if (!writableRoot) {
    return { ok: false, reason: 'missing-writable-root' }
  }
  if (!writableRoot.startsWith('/')) {
    return { ok: false, reason: 'invalid-writable-root' }
  }

  return {
    ok: true,
    config: {
      sharingMode: draft.sharingMode,
      writableRoot,
      readOnlyRoots
    }
  }
}

export function isHostStoreDraftDirty(
  draft: HostStoreConfigDraft,
  saved?: HostResourceStoreConfig
): boolean {
  if (!saved) return true
  if (draft.sharingMode !== saved.sharingMode) return true

  const draftWritable =
    draft.sharingMode === 'disabled' ? '' : normalizePosixPath(draft.writableRoot)
  const savedWritable =
    saved.sharingMode === 'disabled' ? '' : normalizePosixPath(saved.writableRoot ?? '')
  if (draftWritable !== savedWritable) return true

  const draftRoots = draft.readOnlyRoots.map((entry) => normalizePosixPath(entry))
  const savedRoots = saved.readOnlyRoots.map((entry) => normalizePosixPath(entry))
  if (draftRoots.length !== savedRoots.length) return true
  return draftRoots.some((root, index) => root !== savedRoots[index])
}

export interface ProbeCandidateTag {
  label: string
  color?: 'primary' | 'info' | 'warning'
  outlined?: boolean
}

export function buildProbeCandidateTags(candidate: StorageProbeCandidate): ProbeCandidateTag[] {
  const capacityIssue = candidate.capacityStatus !== 'ok' && candidate.capacityStatus !== 'unknown'
  const tags: ProbeCandidateTag[] = [{ label: candidate.source, outlined: true }]
  if (candidate.availableBytes !== undefined) {
    tags.push({
      label: sharedResourcesCopy.probeCandidateAvailable(
        formatResourceBytes(candidate.availableBytes)
      ),
      outlined: true
    })
  }
  if (candidate.fsType) tags.push({ label: candidate.fsType, outlined: true })
  if (candidate.recommended) {
    tags.push({ label: sharedResourcesCopy.probeCandidateRecommended, color: 'primary' })
  }
  if (candidate.groupSharedHint) {
    tags.push({ label: sharedResourcesCopy.probeCandidateGroupShared, color: 'info' })
  }
  if (candidate.sharedFs) {
    tags.push({ label: sharedResourcesCopy.probeCandidateSharedFs, outlined: true })
  }
  if (candidate.volatileRisk) {
    tags.push({ label: sharedResourcesCopy.probeCandidateVolatile, color: 'warning' })
  }
  if (!candidate.writable) {
    tags.push({ label: sharedResourcesCopy.probeCandidateNotWritable, color: 'warning' })
  }
  if (capacityIssue) {
    tags.push({ label: sharedResourcesCopy.probeCandidateQuotaIssue, color: 'warning' })
  }
  return tags
}
