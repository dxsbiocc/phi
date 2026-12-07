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

export function formatAssetLabels(labels?: Record<string, string>): FormattedAssetLabel[] {
  if (!labels) return []
  return Object.entries(labels)
    .map(([key, value]) => ({ key: key.trim(), value: String(value).trim() }))
    .filter((entry) => entry.key.length > 0 && entry.value.length > 0)
    .sort((left, right) => left.key.localeCompare(right.key))
    .map((entry) => ({ ...entry, text: `${entry.key}: ${entry.value}` }))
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

export function collectAssetKinds(assets: readonly SharedResourceAssetView[]): string[] {
  const kinds = new Set<string>()
  for (const asset of assets) {
    if (asset.kind) kinds.add(asset.kind)
  }
  return [...kinds].sort((left, right) => left.localeCompare(right))
}

function assetSearchHaystack(asset: SharedResourceAssetView): string {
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
  return parts.join(' ').toLowerCase()
}

export function filterSharedAssets(
  assets: readonly SharedResourceAssetView[],
  options: SharedAssetFilterOptions
): SharedResourceAssetView[] {
  const kind = options.kind?.trim()
  const tokens = (options.query ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0)

  return assets.filter((asset) => {
    if (kind && kind !== ALL_ASSET_KINDS_FILTER && asset.kind !== kind) {
      return false
    }
    if (tokens.length === 0) return true
    const haystack = assetSearchHaystack(asset)
    return tokens.every((token) => haystack.includes(token))
  })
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
