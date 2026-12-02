import type { MaterialIconManifestTables } from './materialIconCoreMappings'

export interface MaterialIconAtlasBundle {
  atlasByFileName: Record<string, string>
  manifestTables: MaterialIconManifestTables | null
}

export interface DeferredMaterialAtlasStore {
  getAtlas(): Record<string, string> | null
  getManifest(): MaterialIconManifestTables | null
  subscribe(listener: () => void): () => void
  ensureLoaded(): Promise<Record<string, string>>
}

export function createDeferredMaterialIconBundleStore(
  loadBundle: () => Promise<MaterialIconAtlasBundle>
): DeferredMaterialAtlasStore {
  let bundle: MaterialIconAtlasBundle | null = null
  let pending: Promise<Record<string, string>> | null = null
  const listeners = new Set<() => void>()

  return {
    getAtlas: () => bundle?.atlasByFileName ?? null,
    getManifest: () => bundle?.manifestTables ?? null,

    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    ensureLoaded: () => {
      if (bundle !== null) return Promise.resolve(bundle.atlasByFileName)
      if (!pending) {
        pending = loadBundle()
          .then((loaded) => {
            bundle = loaded
            for (const listener of listeners) listener()
            return loaded.atlasByFileName
          })
          .catch(() => {
            bundle = { atlasByFileName: {}, manifestTables: null }
            for (const listener of listeners) listener()
            return bundle.atlasByFileName
          })
      }
      return pending
    }
  }
}

export function createDeferredMaterialAtlasStore(
  loadAtlas: () => Promise<Record<string, string>>
): DeferredMaterialAtlasStore {
  return createDeferredMaterialIconBundleStore(() =>
    loadAtlas().then((atlasByFileName) => ({ atlasByFileName, manifestTables: null }))
  )
}

/**
 * Synchronizes a deferred Material icon component with the shared atlas inside `useEffect`.
 *
 * If the atlas finished loading between render (`hadAtlasAtRender === false`) and effect
 * execution, calls `onAtlasAvailable()` immediately so the icon does not stay stuck on its
 * fallback glyph until an unrelated re-render.
 */
export function syncDeferredMaterialAtlasEffect(
  hadAtlasAtRender: boolean,
  onAtlasAvailable: () => void,
  store: DeferredMaterialAtlasStore
): (() => void) | undefined {
  if (store.getAtlas() !== null) {
    if (!hadAtlasAtRender) onAtlasAvailable()
    return undefined
  }
  const unsubscribe = store.subscribe(onAtlasAvailable)
  void store.ensureLoaded()
  return unsubscribe
}

export const MAX_DEFERRED_MANIFEST_ICON_CACHE = 256

export interface BoundedDeferredIconCache<T> {
  get(key: string): T | undefined
  set(key: string, value: T): void
  size(): number
  clear(): void
}

/**
 * Bounded FIFO cache for pre-manifest deferred icon components.
 *
 * Caps retained `forwardRef` closures while the deferred manifest chunk is still loading
 * (e.g., when a huge directory renders thousands of unique filenames) and clears itself
 * automatically once the full manifest finishes loading so old closures are not retained.
 */
export function createBoundedDeferredIconCache<T>(
  store: DeferredMaterialAtlasStore,
  maxEntries = MAX_DEFERRED_MANIFEST_ICON_CACHE
): BoundedDeferredIconCache<T> {
  const entries = new Map<string, T>()
  let subscribed = false

  return {
    get: (key) => entries.get(key),

    set: (key, value) => {
      if (store.getManifest() !== null || maxEntries <= 0) return
      if (!subscribed) {
        subscribed = true
        const unsubscribe = store.subscribe(() => {
          if (store.getManifest() !== null) entries.clear()
          unsubscribe()
        })
      }
      if (entries.has(key)) entries.delete(key)
      entries.set(key, value)
      while (entries.size > maxEntries) {
        const oldestKey = entries.keys().next().value
        if (oldestKey === undefined) break
        entries.delete(oldestKey)
      }
    },

    size: () => entries.size,

    clear: () => {
      entries.clear()
    }
  }
}

export const defaultMaterialIconAtlasStore: DeferredMaterialAtlasStore =
  createDeferredMaterialIconBundleStore(() =>
    import('./materialIconAtlas').then((module) => module.materialIconAtlasBundle)
  )
