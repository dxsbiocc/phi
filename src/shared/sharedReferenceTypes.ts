/**
 * Shared types for Phi's host-scoped Shared Reference Store.
 *
 * Local and each remote host keep their own immutable asset store (locality-first:
 * large genomes and indexes are never synced across the network). Only lightweight
 * host configuration and metadata records cross the process boundary.
 */

export const LOCAL_RESOURCE_HOST_ID = 'local' as const

export const RESOURCE_SHARING_MODES = ['user', 'group', 'disabled'] as const
export type ResourceSharingMode = (typeof RESOURCE_SHARING_MODES)[number]

/** Persisted per-host configuration (`local` or a remote `hostProfileId`). */
export interface HostResourceStoreConfig {
  /** Writable Phi-managed root for shared assets; omitted when `sharingMode === 'disabled'`. */
  writableRoot?: string
  /**
   * - `user`: cross-project reuse for the current user only (`0700` dir / `0500` assets).
   * - `group`: shared lab/group directory (preserves `setgid`, `g+rX,a-w`, no `umask 077`).
   * - `disabled`: keep all outputs inside the project directory.
   */
  sharingMode: ResourceSharingMode
  /** Pre-existing read-only reference directories on the host (e.g. `/shared/igenomes`). */
  readOnlyRoots: string[]
  /** ISO timestamp when the user explicitly confirmed this host's store policy. */
  confirmedAt?: string
}

/**
 * Immutable provenance manifest written as `<writableRoot>/assets/<kind>/<fingerprint>/asset.json`.
 * This file is the Source of Truth; `registry.json` is only a rebuildable cache index.
 */
export interface SharedAssetRecord {
  schemaVersion: 1
  /** Stable identifier `<kind>/<fingerprint>`. */
  assetId: string
  /** Semantic asset category, e.g. `reference_genome`, `star_index`, `salmon_index`. */
  kind: string
  /** Deterministic 24-char hex SHA-256 prefix over wrapper, tool version, platform, and key params. */
  fingerprint: string
  wrapperId: string
  outputId: string
  outputType: string
  /** Path relative to `<assetDir>/payload` (`.` when `payload/` itself is the output directory). */
  payloadRelativePath: string
  /** Container image digest/tag or conda `environment.yml` hash. */
  toolVersionFingerprint: string
  platform: {
    os: string
    arch: string
  }
  /** Canonical semantic parameters that determine output equivalence. */
  keyParams: Record<string, unknown>
  /** Human-readable tags extracted from declared `labelParams` (e.g. species, assembly, release). */
  labels?: Record<string, string>
  /** Upstream shared asset IDs consumed to build this derived asset (e.g. FASTA/GTF -> STAR index). */
  upstreamAssetIds?: string[]
  sizeBytes?: number
  createdAt: string
  lastUsedAt?: string
}

/** Rebuildable cache index at `<writableRoot>/registry.json`. */
export interface SharedAssetRegistry {
  version: 1
  updatedAt: string
  assets: Record<string, SharedAssetRecord>
}

export type StorageWriteCapacityStatus =
  'ok' | 'quota-exceeded' | 'no-space' | 'read-only' | 'unknown'

export interface StorageProbeCandidate {
  path: string
  /** Signal that discovered this path, e.g. `runtimeRoot`, `$WORK`, `$DATA`, `$HOME`. */
  source: string
  availableBytes?: number
  fsType?: string
  /** True for cluster network/parallel filesystems (`lustre`, `gpfs`, `nfs`, `beegfs`, `ceph`). */
  sharedFs: boolean
  /** True when the variable or path suggests a cluster-purged scratch area. */
  volatileRisk: boolean
  writable: boolean
  capacityStatus: StorageWriteCapacityStatus
  /** True when `setgid` or shared-group write permissions suggest a lab/group volume. */
  groupSharedHint: boolean
  recommended?: boolean
  warning?: string
}

export interface ReadOnlyReferenceRootProbe {
  path: string
  source: string
  readable: boolean
}

export interface HostStorageProbeResult {
  hostProfileId: string
  candidates: StorageProbeCandidate[]
  readOnlyRoots: ReadOnlyReferenceRootProbe[]
  probedAt: string
}

/** Recorded on a `WrapperRun` when it reuses or publishes shared reference assets. */
export interface WrapperRunSharedAssetRef {
  outputId: string
  assetId: string
  kind: string
  path: string
}

export interface WrapperRunSharedAssetsSummary {
  reused?: WrapperRunSharedAssetRef[]
  published?: WrapperRunSharedAssetRef[]
}

/** Phase 3 governance UI summary for one local or remote host. */
export interface ManagedResourceHostSummary {
  hostProfileId: string
  label: string
  remote: boolean
  configured: boolean
  config?: HostResourceStoreConfig
}

export interface SharedResourceAssetView {
  assetId: string
  kind: string
  fingerprint: string
  wrapperId: string
  outputId: string
  outputType: string
  payloadPath: string
  toolVersionFingerprint: string
  platform: { os: string; arch: string }
  keyParams: Record<string, unknown>
  labels?: Record<string, string>
  upstreamAssetIds?: string[]
  sizeBytes?: number
  createdAt: string
  lastUsedAt?: string
}

export interface SharedResourceReadOnlyRootView {
  root: string
  entries: string[]
}

export interface HostSharedResourceSnapshot {
  hostProfileId: string
  remote: boolean
  configured: boolean
  config?: HostResourceStoreConfig
  assets: SharedResourceAssetView[]
  totalSizeBytes: number
  readOnlyRoots: SharedResourceReadOnlyRootView[]
  fromCache?: boolean
  note?: string
}
