import { wrapperCopy } from './wrapperCopy'
import type {
  WrapperCompositionCatalogItem,
  WrapperCompositionManifest,
  WrapperCompositionParam
} from '../../../../../shared/wrapperCompositionManifestTypes'
import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
import { compareWrapperIdentifier, wrapperGroupKey, wrapperPackageKey } from './wrapperFamily'

/** The wrappers a package supplies, matching how the catalog keys one choice per package. */
export function wrapperPackageMembers(
  catalog: readonly WrapperCompositionCatalogItem[],
  packageId: string
): WrapperCompositionCatalogItem[] {
  return catalog
    .filter((entry) => wrapperPackageKey(entry) === packageId)
    .sort((left, right) => compareWrapperIdentifier(left.id, right.id))
}

/** The wrappers belonging to the same software tool family (e.g. all `deeptools` subcommands). */
export function wrapperGroupMembers(
  catalog: readonly WrapperCompositionCatalogItem[],
  groupKey: string
): WrapperCompositionCatalogItem[] {
  return catalog
    .filter((entry) => wrapperGroupKey(entry) === groupKey)
    .sort((left, right) => compareWrapperIdentifier(left.id, right.id))
}

interface CachedMemberCorpus {
  readonly snapshot: readonly WrapperCompositionManifest[]
  readonly corpus: BigramPostingCorpus<WrapperCompositionManifest>
}

const MEMBER_CORPUS_CACHE = new WeakMap<readonly WrapperCompositionManifest[], CachedMemberCorpus>()

function sameElementRefs<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function getMemberCorpus<T extends WrapperCompositionManifest>(
  members: readonly T[]
): BigramPostingCorpus<T> {
  const hit = MEMBER_CORPUS_CACHE.get(members)
  if (hit && sameElementRefs(hit.snapshot, members)) {
    return hit.corpus as BigramPostingCorpus<T>
  }
  const corpus = buildBigramPostingCorpus(members, (entry) =>
    `${entry.name}\n${entry.id}\n${entry.summary}`.toLowerCase()
  )
  MEMBER_CORPUS_CACHE.set(members, {
    snapshot: members.slice(),
    corpus: corpus as BigramPostingCorpus<WrapperCompositionManifest>
  })
  return corpus
}

export function filterWrapperMembers<T extends WrapperCompositionManifest>(
  members: readonly T[],
  query: string
): T[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return [...members]
  return queryBigramPostingCorpus(getMemberCorpus(members), normalized)
}

/** Human readable enum or numeric range, empty when the parameter is unconstrained. */
export function wrapperParamConstraint(param: WrapperCompositionParam): string {
  if (param.enum && param.enum.length > 0) return wrapperCopy.enumValues(param.enum)
  if (param.minimum !== undefined || param.maximum !== undefined) {
    return wrapperCopy.numericRange(param.minimum, param.maximum)
  }
  return ''
}
