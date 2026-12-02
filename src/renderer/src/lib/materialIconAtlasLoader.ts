export interface DeferredMaterialAtlasStore {
  getAtlas(): Record<string, string> | null
  subscribe(listener: () => void): () => void
  ensureLoaded(): Promise<Record<string, string>>
}

export function createDeferredMaterialAtlasStore(
  loadAtlas: () => Promise<Record<string, string>>
): DeferredMaterialAtlasStore {
  let atlas: Record<string, string> | null = null
  let pending: Promise<Record<string, string>> | null = null
  const listeners = new Set<() => void>()

  return {
    getAtlas: () => atlas,

    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    ensureLoaded: () => {
      if (atlas !== null) return Promise.resolve(atlas)
      if (!pending) {
        pending = loadAtlas()
          .then((loaded) => {
            atlas = loaded
            for (const listener of listeners) listener()
            return loaded
          })
          .catch(() => {
            atlas = {}
            for (const listener of listeners) listener()
            return atlas
          })
      }
      return pending
    }
  }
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

export const defaultMaterialIconAtlasStore: DeferredMaterialAtlasStore =
  createDeferredMaterialAtlasStore(() =>
    import('./materialIconAtlas').then((module) => module.materialIconAtlasByFileName)
  )
