import type { PhiHostRequestContext } from '../engine/types'
import type { TypedUnifiedSelectionItem } from './capability-index-search'
import type { CapabilitySearchSessionState } from './capability-search-state'
import {
  computeNextAction,
  createCandidateMemoryStore,
  refreshLocalLiveEnabled,
  shadowCandidateWithLocal
} from './capability-service-helpers'

type CandidateMemoryStore = ReturnType<typeof createCandidateMemoryStore>
import type {
  CapabilityCandidate,
  CapabilityServiceDependencies
} from './capability-service-types'
import type { InstalledPackage } from './installer-types'
import { extractWrapperMeta } from './wrapper-typed-search'

export interface CandidateMaterializer {
  materializeCandidate(
    sessionId: string,
    item: TypedUnifiedSelectionItem,
    installed: InstalledPackage[],
    installedByKey: ReadonlyMap<string, InstalledPackage>,
    context: PhiHostRequestContext,
    cwd?: string
  ): Promise<CapabilityCandidate>
  materializeCandidatesFast(
    sessionId: string,
    items: readonly TypedUnifiedSelectionItem[],
    installed: InstalledPackage[],
    installedByKey: ReadonlyMap<string, InstalledPackage>,
    context: PhiHostRequestContext,
    cwd?: string
  ): Promise<CapabilityCandidate[]>
}

export function createCandidateMaterializer(params: {
  deps: CapabilityServiceDependencies
  candidatesStore: CandidateMemoryStore
  searchState: CapabilitySearchSessionState
}): CandidateMaterializer {
  const { deps, candidatesStore, searchState } = params

  function finalizeCandidate(
    sessionId: string,
    built: CapabilityCandidate,
    wrapperKind?: TypedUnifiedSelectionItem['wrapperKind'],
    familyId?: string
  ): CapabilityCandidate {
    const wMeta =
      built.type === 'wrapper' && !wrapperKind
        ? extractWrapperMeta({ id: built.id, title: built.title, tools: built.tools })
        : undefined
    const resolvedKind = wrapperKind ?? wMeta?.wrapperKind
    const resolvedFamily = familyId ?? wMeta?.familyId
    const enriched: CapabilityCandidate = {
      ...built,
      ...(resolvedKind ? { wrapperKind: resolvedKind } : {}),
      ...(resolvedFamily ? { familyId: resolvedFamily } : {})
    }
    return { ...enriched, detailRef: searchState.rememberDetail(sessionId, enriched) }
  }

  function tryMaterializeCandidateSync(
    sessionId: string,
    item: TypedUnifiedSelectionItem,
    installed: InstalledPackage[],
    installedByKey: ReadonlyMap<string, InstalledPackage>,
    cwd?: string
  ): CapabilityCandidate | undefined {
    const { registry, entry, indexEntry, suite, wrapperKind, familyId } = item
    if (indexEntry && indexEntry.type === 'mcp' && indexEntry.authKind && deps.checkIndexMcpAuth) {
      return undefined
    }
    if (!indexEntry && registry && entry && entry.type === 'mcp' && deps.inspectMcpAuth) {
      return undefined
    }
    const local = item.local ? refreshLocalLiveEnabled(item.local, deps, cwd) : undefined
    let built: CapabilityCandidate
    if (indexEntry) {
      const shadowed = shadowCandidateWithLocal(
        candidatesStore.rememberDeferredIndex(sessionId, indexEntry, installedByKey, suite),
        local
      )
      built = { ...shadowed, nextAction: computeNextAction(shadowed) }
    } else if (registry && entry) {
      const shadowed = shadowCandidateWithLocal(
        candidatesStore.rememberRegistry(
          sessionId,
          registry,
          entry,
          installed,
          undefined,
          suite,
          installedByKey
        ),
        local
      )
      built = { ...shadowed, nextAction: computeNextAction(shadowed) }
    } else {
      built = candidatesStore.rememberLocal(sessionId, local!, cwd)
    }
    return finalizeCandidate(sessionId, built, wrapperKind, familyId)
  }

  async function materializeCandidate(
    sessionId: string,
    item: TypedUnifiedSelectionItem,
    installed: InstalledPackage[],
    installedByKey: ReadonlyMap<string, InstalledPackage>,
    context: PhiHostRequestContext,
    cwd?: string
  ): Promise<CapabilityCandidate> {
    const syncBuilt = tryMaterializeCandidateSync(sessionId, item, installed, installedByKey, cwd)
    if (syncBuilt) return syncBuilt
    const { registry, entry, indexEntry, suite, wrapperKind, familyId } = item
    const local = item.local ? refreshLocalLiveEnabled(item.local, deps, cwd) : undefined
    let built: CapabilityCandidate
    if (indexEntry) {
      const shadowed = shadowCandidateWithLocal(
        candidatesStore.rememberDeferredIndex(sessionId, indexEntry, installedByKey, suite),
        local
      )
      const auth = await deps.checkIndexMcpAuth!(
        {
          id: indexEntry.id,
          authKind: indexEntry.authKind!,
          ...(indexEntry.authUrl ? { authUrl: indexEntry.authUrl } : {}),
          installed: shadowed.installed
        },
        context.signal
      ).catch(() => undefined)
      const candidate = auth ? { ...shadowed, ...auth } : shadowed
      built = { ...candidate, nextAction: computeNextAction(candidate) }
    } else {
      const shadowed = shadowCandidateWithLocal(
        candidatesStore.rememberRegistry(
          sessionId,
          registry!,
          entry!,
          installed,
          undefined,
          suite,
          installedByKey
        ),
        local
      )
      const current = installedByKey.get(`${entry!.type}:${entry!.id}`)
      const auth = await deps.inspectMcpAuth!(
        { registry: registry!, entry: entry!, installed: current },
        context.signal
      ).catch(() => undefined)
      const candidate = auth ? { ...shadowed, ...auth } : shadowed
      built = { ...candidate, nextAction: computeNextAction(candidate) }
    }
    return finalizeCandidate(sessionId, built, wrapperKind, familyId)
  }

  async function materializeCandidatesFast(
    sessionId: string,
    items: readonly TypedUnifiedSelectionItem[],
    installed: InstalledPackage[],
    installedByKey: ReadonlyMap<string, InstalledPackage>,
    context: PhiHostRequestContext,
    cwd?: string
  ): Promise<CapabilityCandidate[]> {
    const out = new Array<CapabilityCandidate>(items.length)
    let pendingAsync: Array<Promise<void>> | undefined
    for (let i = 0; i < items.length; i += 1) {
      const syncItem = tryMaterializeCandidateSync(
        sessionId,
        items[i]!,
        installed,
        installedByKey,
        cwd
      )
      if (syncItem) {
        out[i] = syncItem
      } else {
        pendingAsync ??= []
        pendingAsync.push(
          materializeCandidate(sessionId, items[i]!, installed, installedByKey, context, cwd).then(
            (resolved) => {
              out[i] = resolved
            }
          )
        )
      }
    }
    if (pendingAsync) await Promise.all(pendingAsync)
    return out
  }

  return { materializeCandidate, materializeCandidatesFast }
}
