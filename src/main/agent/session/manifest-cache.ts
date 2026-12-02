import { statSync } from 'node:fs'
import { resolve } from 'node:path'

export const MAX_CACHED_SESSION_MANIFESTS = 512

export interface ManifestStatStamp {
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  readonly size: bigint
  readonly ino: bigint
  readonly dev: bigint
}

export interface CachedManifestEntry<TManifest> {
  readonly stat: ManifestStatStamp
  readonly rawJson: string
  readonly manifest: TManifest
}

export function statManifestFile(manifestPath: string): ManifestStatStamp {
  const stats = statSync(manifestPath, { bigint: true })
  return {
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs,
    size: stats.size,
    ino: stats.ino,
    dev: stats.dev
  }
}

export function manifestStatEquals(left: ManifestStatStamp, right: ManifestStatStamp): boolean {
  return (
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs &&
    left.size === right.size &&
    left.ino === right.ino &&
    left.dev === right.dev
  )
}

export class SessionManifestCache<TManifest> {
  private readonly maxEntries: number
  private readonly entries = new Map<string, CachedManifestEntry<TManifest>>()

  constructor(maxEntries = MAX_CACHED_SESSION_MANIFESTS) {
    this.maxEntries = Math.max(1, Math.trunc(maxEntries))
  }

  get size(): number {
    return this.entries.size
  }

  peek(manifestPath: string): CachedManifestEntry<TManifest> | undefined {
    return this.entries.get(resolve(manifestPath))
  }

  getIfFresh(
    manifestPath: string,
    stat: ManifestStatStamp
  ): CachedManifestEntry<TManifest> | undefined {
    const key = resolve(manifestPath)
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (!manifestStatEquals(entry.stat, stat)) {
      this.entries.delete(key)
      return undefined
    }
    // Promote on hit to maintain LRU eviction order.
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry
  }

  set(manifestPath: string, entry: CachedManifestEntry<TManifest>): void {
    const key = resolve(manifestPath)
    this.entries.delete(key)
    this.entries.set(key, entry)
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
  }

  delete(manifestPath: string): void {
    this.entries.delete(resolve(manifestPath))
  }

  clear(): void {
    this.entries.clear()
  }
}
