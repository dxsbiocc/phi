import type { WrapperCompositionCatalogItem } from '../../../../../shared/wrapperCompositionManifestTypes'
import {
  isConventionalWrapperPackageId,
  wrapperFamilyName
} from '../../../../../shared/wrapperPackageNames'
import { parseWrapperCompositionId } from './wrapperView'

export { wrapperFamilyName }

const IDENT_COLLATOR = new Intl.Collator()

export function compareWrapperIdentifier(left: string, right: string): number {
  return IDENT_COLLATOR.compare(left, right)
}

/**
 * Strips a case-insensitive `<prefix> ` lead-in when followed by a non-empty subtool label
 * (e.g. `deeptools plotHeatmap` -> `plotHeatmap`, `SAMtools sort` -> `sort`).
 */
export function stripCaseInsensitiveSpacePrefix(prefix: string, name: string): string {
  if (!prefix || name.length <= prefix.length + 1) return name
  if (name.charCodeAt(prefix.length) !== 32) return name
  if (name.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()) {
    return name.slice(prefix.length + 1)
  }
  return name
}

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
  /** Fast O(1) membership check when built via `groupWrapperPackages`. */
  hasMember?: (id: string | null) => boolean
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
  return members.length === 1 ? firstName || members[0]!.name : key
}

export function groupWrapperPackages(
  catalog: readonly WrapperCompositionCatalogItem[]
): WrapperPackageGroup[] {
  const byKey = new Map<string, WrapperCompositionCatalogItem[]>()
  for (let i = 0; i < catalog.length; i += 1) {
    const entry = catalog[i]!
    const key = wrapperGroupKey(entry)
    const bucket = byKey.get(key)
    if (bucket) bucket.push(entry)
    else byKey.set(key, [entry])
  }
  const groups: WrapperPackageGroup[] = []
  for (const [key, members] of byKey) {
    if (members.length > 1) {
      members.sort((left, right) => IDENT_COLLATOR.compare(left.id, right.id))
    }
    let managed = false
    let enabled = true
    let singlePkgId: string | undefined
    let pkgIdSet: Set<string> | undefined
    let memberById: Map<string, WrapperCompositionCatalogItem> | undefined
    if (members.length > 1) {
      memberById = new Map()
    }
    for (let i = 0; i < members.length; i += 1) {
      const entry = members[i]!
      memberById?.set(entry.id, entry)
      if (entry.packageEnabled === false) enabled = false
      const pkgId = entry.enablementId ?? entry.packageId
      if (pkgId) {
        managed = true
        if (!pkgIdSet) {
          if (singlePkgId === undefined) {
            singlePkgId = pkgId
          } else if (singlePkgId !== pkgId) {
            pkgIdSet = new Set([singlePkgId, pkgId])
          }
        } else {
          pkgIdSet.add(pkgId)
        }
      }
    }
    const packageIds = pkgIdSet
      ? [...pkgIdSet].sort(IDENT_COLLATOR.compare)
      : singlePkgId
        ? [singlePkgId]
        : []
    const first = members[0]!
    const parsed = parseWrapperCompositionId(first.id)
    groups.push({
      key,
      name: displayName(key, members, parsed.name),
      tier: parsed.tier,
      packageIds,
      members,
      enabled,
      managed,
      hasMember: memberById
        ? (id: string | null) => (id !== null ? memberById.has(id) : false)
        : (id: string | null) => id === first.id,
      open: memberById
        ? (preferredId: string | null) =>
            (preferredId !== null ? memberById.get(preferredId) : undefined) ?? first
        : () => first
    })
  }
  return groups.sort(
    (left, right) =>
      Number(right.managed) - Number(left.managed) || IDENT_COLLATOR.compare(left.name, right.name)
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
    const stripped = stripCaseInsensitiveSpacePrefix(familyName, wrapperName)
    if (stripped !== wrapperName) return stripped
  }
  const { name } = parseWrapperCompositionId(wrapperId)
  const prefix = `${familyName}-`
  return name.startsWith(prefix) && name.length > prefix.length ? name.slice(prefix.length) : name
}
