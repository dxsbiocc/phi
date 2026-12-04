import type { WrapperCompositionCatalogItem } from '../../../../../shared/wrapperCompositionManifestTypes'
import {
  isConventionalWrapperPackageId,
  wrapperFamilyName
} from '../../../../../shared/wrapperPackageNames'
import { parseWrapperCompositionId } from './wrapperView'

export { wrapperFamilyName }

/** One tool family: a wrapper tool shown as a single row (deeptools, samtools, gatk4, rnaseq…). */
export interface WrapperPackageGroup {
  /** Stable group key shared by every subcommand of the tool; custom wrappers fall back to their own id. */
  key: string
  name: string
  tier: string
  /** Underlying managed package ids belonging to this tool group (1 for single-package tools, N for per-subcommand module suites). */
  packageIds: string[]
  /** Wrappers of this tool group, sorted by id. */
  members: WrapperCompositionCatalogItem[]
  /** False only when at least one member package is switched off. */
  enabled: boolean
  /** Whether the user can switch it (custom wrappers are always available). */
  managed: boolean
  /** The member to open: the one already open if it belongs here, otherwise the first. */
  open: (preferredId: string | null) => WrapperCompositionCatalogItem
}

/** The package a wrapper belongs to; custom wrappers are their own package. */
export function wrapperPackageKey(entry: WrapperCompositionCatalogItem): string {
  return entry.enablementId ?? entry.packageId ?? entry.id
}

/**
 * The tool-family key used to group wrappers in the sidebar and subcommand rail.
 * Multi-subcommand modules (e.g. `module-nf-core-deeptools-bamcompare`, `module-nf-core-deeptools-plotheatmap`)
 * collapse under one tool family (`module-nf-core-deeptools`).
 */
export function wrapperGroupKey(entry: WrapperCompositionCatalogItem): string {
  const packageKey = wrapperPackageKey(entry)
  if (!isManagedWrapper(entry)) return packageKey
  const parsed = parseWrapperCompositionId(entry.id)
  if (parsed.tier === 'modules' && entry.toolFamily) {
    return `module-${parsed.provider}-${entry.toolFamily}`
  }
  return packageKey
}

/** Whether the user can switch the wrapper's package (custom wrappers are always available). */
export function isManagedWrapper(entry: WrapperCompositionCatalogItem): boolean {
  return Boolean(entry.enablementId ?? entry.packageId)
}

/** Conventional package ids show as their tool; a lone custom wrapper keeps its own name. */
function displayName(
  key: string,
  members: readonly WrapperCompositionCatalogItem[],
  firstName: string
): string {
  if (isConventionalWrapperPackageId(key)) return wrapperFamilyName(key)
  return members.length === 1 ? firstName || members[0].name : key
}

export function groupWrapperPackages(
  catalog: readonly WrapperCompositionCatalogItem[]
): WrapperPackageGroup[] {
  const byKey = new Map<string, WrapperCompositionCatalogItem[]>()
  for (const entry of catalog) {
    const key = wrapperGroupKey(entry)
    byKey.set(key, [...(byKey.get(key) ?? []), entry])
  }
  const groups = [...byKey].map(([key, entries]) => {
    const members = [...entries].sort((left, right) => left.id.localeCompare(right.id))
    const managed = members.some(isManagedWrapper)
    const packageIds = [
      ...new Set(
        members
          .filter(isManagedWrapper)
          .map((entry) => entry.enablementId ?? entry.packageId)
          .filter((id): id is string => Boolean(id))
      )
    ].sort((left, right) => left.localeCompare(right))
    const parsed = parseWrapperCompositionId(members[0].id)
    return {
      key,
      name: displayName(key, members, parsed.name),
      tier: parsed.tier,
      packageIds,
      members,
      enabled: members.every((entry) => entry.packageEnabled !== false),
      managed,
      open: (preferredId: string | null) =>
        members.find((entry) => entry.id === preferredId) ?? members[0]
    }
  })
  return groups.sort(
    (left, right) =>
      Number(right.managed) - Number(left.managed) || left.name.localeCompare(right.name)
  )
}

/**
 * The wrapper's own subcommand label inside its tool family:
 * prefers stripping `<family> ` from the display name (`deeptools plotHeatmap` → `plotHeatmap`),
 * falling back to stripping `<family>-` from the wrapper id (`samtools-sort` → `sort`).
 */
export function wrapperToolLabel(
  familyName: string,
  wrapperId: string,
  wrapperName?: string
): string {
  if (wrapperName) {
    const spacePrefix = `${familyName} `
    if (
      wrapperName.toLowerCase().startsWith(spacePrefix.toLowerCase()) &&
      wrapperName.length > spacePrefix.length
    ) {
      return wrapperName.slice(spacePrefix.length)
    }
  }
  const { name } = parseWrapperCompositionId(wrapperId)
  const prefix = `${familyName}-`
  return name.startsWith(prefix) && name.length > prefix.length ? name.slice(prefix.length) : name
}
