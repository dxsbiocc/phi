import {
  isCapabilityCompatibleWithProfile,
  resolveExecutionProfile
} from '../engine/phi-extension/lib/execution-profile'
import type { CapabilityIndexEntry } from './capability-index-store'
import type {
  CapabilityIndexSearchView,
  TypedUnifiedSelectionItem
} from './capability-index-search'
import { scoreDirectDetailTarget } from './capability-search-state'
import type { LocalInstalledCapability } from './capability-service-types'
import { extractWrapperMeta } from './wrapper-typed-search'

export function findDirectDetailInCapabilityIndexView(params: {
  view: CapabilityIndexSearchView
  localByKey: ReadonlyMap<string, LocalInstalledCapability>
  rawTarget: string
  wrapperSupported: boolean
  executionProfile?: {
    readonly platform: string
    readonly hostKind: string
    readonly wrapperSupported: boolean
  }
}): TypedUnifiedSelectionItem | undefined {
  const { view, localByKey, rawTarget, wrapperSupported, executionProfile } = params
  const resolvedProfile = executionProfile
    ? resolveExecutionProfile({
        platform: executionProfile.platform,
        hostKind:
          executionProfile.hostKind === 'ssh' || executionProfile.hostKind === 'wsl2'
            ? executionProfile.hostKind
            : 'local'
      })
    : undefined
  const isEntryCompatible = (entry: CapabilityIndexEntry): boolean =>
    resolvedProfile ? isCapabilityCompatibleWithProfile(entry, resolvedProfile) : true
  let bestRank = 0
  let bestItem: TypedUnifiedSelectionItem | undefined
  const seenKeys = new Set<string>()

  const considerIndexMap = (map: ReadonlyMap<string, CapabilityIndexEntry>): void => {
    for (const [key, entry] of map) {
      if (seenKeys.has(key)) continue
      if (!wrapperSupported && entry.type === 'wrapper') continue
      if (!isEntryCompatible(entry)) continue
      seenKeys.add(key)
      const rank = scoreDirectDetailTarget(rawTarget, {
        type: entry.type,
        id: entry.id,
        wrapperKind: entry.wrapperKind,
        source: entry.source
      })
      if (rank > bestRank) {
        bestRank = rank
        const local = localByKey.get(key)
        bestItem = {
          indexEntry: entry,
          ...(local ? { local } : {}),
          ...(entry.wrapperKind ? { wrapperKind: entry.wrapperKind } : {}),
          ...(entry.familyId ? { familyId: entry.familyId } : {})
        }
      }
    }
  }

  considerIndexMap(view.installedByKey)
  considerIndexMap(view.catalogByKey)

  for (const [key, local] of localByKey) {
    if (seenKeys.has(key)) continue
    if (!wrapperSupported && local.type === 'wrapper') continue
    const wMeta =
      local.type === 'wrapper'
        ? extractWrapperMeta({ id: local.id, title: local.title, tools: local.tools })
        : undefined
    const rank = scoreDirectDetailTarget(rawTarget, {
      type: local.type,
      id: local.id,
      wrapperKind: wMeta?.wrapperKind,
      source: local.source
    })
    if (rank > bestRank) {
      bestRank = rank
      bestItem = {
        local,
        ...(wMeta?.wrapperKind ? { wrapperKind: wMeta.wrapperKind } : {}),
        ...(wMeta?.familyId ? { familyId: wMeta.familyId } : {})
      }
    }
  }

  return bestItem
}
