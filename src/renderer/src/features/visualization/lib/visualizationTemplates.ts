import type {
  VisualizationTemplate,
  VisualizationTemplateGroup
} from '../../../../../shared/visualizationTemplateTypes'
import {
  buildBigramPostingCorpus,
  queryBigramPostingIndices,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'

interface PreparedVisualizationCatalog {
  readonly groupRefs: readonly VisualizationTemplateGroup[]
  readonly templateArrayRefs: readonly (readonly VisualizationTemplate[])[]
  readonly templateLengths: Int32Array
  readonly allTemplates: readonly VisualizationTemplate[]
  readonly groupById: ReadonlyMap<string, VisualizationTemplateGroup>
  readonly totalCount: number
  readonly groupIndexByItem: Int32Array
  readonly corpus: BigramPostingCorpus<VisualizationTemplate>
}

const CATALOG_INDEX_CACHE = new WeakMap<
  readonly VisualizationTemplateGroup[],
  PreparedVisualizationCatalog
>()

function buildTemplateHaystack(template: VisualizationTemplate): string {
  const parts: string[] = [template.title, template.id]
  if (template.variant) parts.push(template.variant)
  for (let i = 0; i < template.aliases.length; i += 1) {
    const alias = template.aliases[i]
    if (alias) parts.push(alias)
  }
  return parts.join('\n').toLowerCase()
}

function sameCatalogStructure(
  cached: PreparedVisualizationCatalog,
  groups: readonly VisualizationTemplateGroup[]
): boolean {
  if (cached.groupRefs.length !== groups.length) return false
  for (let i = 0; i < groups.length; i += 1) {
    const group = groups[i]!
    if (
      cached.groupRefs[i] !== group ||
      cached.templateArrayRefs[i] !== group.templates ||
      cached.templateLengths[i] !== group.templates.length
    ) {
      return false
    }
  }
  return true
}

function getPreparedCatalog(
  groups: readonly VisualizationTemplateGroup[]
): PreparedVisualizationCatalog {
  const cached = CATALOG_INDEX_CACHE.get(groups)
  if (cached && sameCatalogStructure(cached, groups)) {
    return cached
  }

  let totalCount = 0
  for (let g = 0; g < groups.length; g += 1) {
    totalCount += groups[g]!.templates.length
  }

  const groupRefs = new Array<VisualizationTemplateGroup>(groups.length)
  const templateArrayRefs = new Array<readonly VisualizationTemplate[]>(groups.length)
  const templateLengths = new Int32Array(groups.length)
  const groupById = new Map<string, VisualizationTemplateGroup>()
  const allTemplates = new Array<VisualizationTemplate>(totalCount)
  const groupIndexByItem = new Int32Array(totalCount)

  let offset = 0
  for (let g = 0; g < groups.length; g += 1) {
    const group = groups[g]!
    groupRefs[g] = group
    templateArrayRefs[g] = group.templates
    templateLengths[g] = group.templates.length
    groupById.set(group.id, group)
    for (let t = 0; t < group.templates.length; t += 1) {
      allTemplates[offset] = group.templates[t]!
      groupIndexByItem[offset] = g
      offset += 1
    }
  }

  const prepared: PreparedVisualizationCatalog = {
    groupRefs,
    templateArrayRefs,
    templateLengths,
    allTemplates,
    groupById,
    totalCount,
    groupIndexByItem,
    corpus: buildBigramPostingCorpus(allTemplates, buildTemplateHaystack)
  }
  CATALOG_INDEX_CACHE.set(groups, prepared)
  return prepared
}

export function visualizationTemplateMatches(
  template: VisualizationTemplate,
  query: string
): boolean {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return true
  return buildTemplateHaystack(template).includes(normalized)
}

export interface ProjectedVisualizationCatalog {
  readonly filteredGroups: readonly VisualizationTemplateGroup[]
  readonly activeGroupId: string | null
  readonly templates: readonly VisualizationTemplate[]
  readonly totalCount: number
}

/**
 * Single-pass catalog projection backed by a cached Bigram Inverted Index.
 * Eliminates duplicate group/template scans and returns zero-allocation slices when unfiltered.
 */
export function projectVisualizationCatalog(
  groups: readonly VisualizationTemplateGroup[],
  query: string,
  selectedGroupId: string | null
): ProjectedVisualizationCatalog {
  const prepared = getPreparedCatalog(groups)
  const normalized = query.trim().toLowerCase()

  if (!normalized) {
    const nonEmptyGroups = groups.every((group) => group.templates.length > 0)
      ? groups
      : groups.filter((group) => group.templates.length > 0)
    const activeGroup =
      selectedGroupId && prepared.groupById.get(selectedGroupId)?.templates.length
        ? prepared.groupById.get(selectedGroupId)!
        : null
    return {
      filteredGroups: nonEmptyGroups,
      activeGroupId: activeGroup ? activeGroup.id : null,
      templates: activeGroup ? activeGroup.templates : prepared.allTemplates,
      totalCount: prepared.totalCount
    }
  }

  const matchedIndices = queryBigramPostingIndices(prepared.corpus, normalized)
  if (matchedIndices.length === 0) {
    return {
      filteredGroups: [],
      activeGroupId: null,
      templates: [],
      totalCount: 0
    }
  }

  const buckets = new Map<number, VisualizationTemplate[]>()
  const matchedAll = new Array<VisualizationTemplate>(matchedIndices.length)
  for (let i = 0; i < matchedIndices.length; i += 1) {
    const idx = matchedIndices[i]!
    const template = prepared.allTemplates[idx]!
    matchedAll[i] = template
    const gIdx = prepared.groupIndexByItem[idx]!
    const bucket = buckets.get(gIdx)
    if (bucket) bucket.push(template)
    else buckets.set(gIdx, [template])
  }

  const filteredGroups: VisualizationTemplateGroup[] = []
  let selectedTemplates: VisualizationTemplate[] | null = null
  for (const [gIdx, templates] of buckets) {
    const sourceGroup = groups[gIdx]!
    const projectedGroup =
      templates.length === sourceGroup.templates.length
        ? sourceGroup
        : { ...sourceGroup, templates }
    filteredGroups.push(projectedGroup)
    if (selectedGroupId && sourceGroup.id === selectedGroupId) {
      selectedTemplates = templates
    }
  }

  return {
    filteredGroups,
    activeGroupId: selectedTemplates ? selectedGroupId : null,
    templates: selectedTemplates ?? matchedAll,
    totalCount: matchedAll.length
  }
}

export function filteredVisualizationGroups(
  groups: readonly VisualizationTemplateGroup[],
  query: string
): VisualizationTemplateGroup[] {
  const { filteredGroups } = projectVisualizationCatalog(groups, query, null)
  return filteredGroups.map((group) => ({ ...group, templates: [...group.templates] }))
}

/** `null` is the All row. A group id that the current filter removed falls back to All. */
export function selectedVisualizationGroupId(
  groups: readonly VisualizationTemplateGroup[],
  selectedGroupId: string | null
): string | null {
  if (selectedGroupId && groups.some((group) => group.id === selectedGroupId)) {
    return selectedGroupId
  }
  return null
}

export function visibleVisualizationTemplates(
  groups: readonly VisualizationTemplateGroup[],
  query: string,
  selectedGroupId: string | null
): VisualizationTemplate[] {
  return [...projectVisualizationCatalog(groups, query, selectedGroupId).templates]
}
