import type { PhiPluginDisplayItem } from '../hooks/usePhiPlugins'
import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
import { phiPluginSourceCategoryOrder, type PhiPluginSourceCategory } from './phiPlugins'

export type PhiPluginGroup = {
  category: PhiPluginSourceCategory
  plugins: PhiPluginDisplayItem[]
}

export function groupPhiPlugins(plugins: readonly PhiPluginDisplayItem[]): PhiPluginGroup[] {
  if (plugins.length === 0) return []
  const byCategory = new Map<PhiPluginSourceCategory, PhiPluginDisplayItem[]>()
  for (let i = 0; i < plugins.length; i += 1) {
    const plugin = plugins[i]!
    const bucket = byCategory.get(plugin.distribution)
    if (bucket) bucket.push(plugin)
    else byCategory.set(plugin.distribution, [plugin])
  }
  const groups: PhiPluginGroup[] = []
  for (let i = 0; i < phiPluginSourceCategoryOrder.length; i += 1) {
    const category = phiPluginSourceCategoryOrder[i]!
    const list = byCategory.get(category)
    if (list && list.length > 0) {
      groups.push({ category, plugins: list })
    }
  }
  return groups
}

interface CachedPluginCorpus {
  readonly snapshot: readonly PhiPluginDisplayItem[]
  readonly corpus: BigramPostingCorpus<PhiPluginDisplayItem>
}

const PLUGIN_CORPUS_CACHE = new WeakMap<readonly PhiPluginDisplayItem[], CachedPluginCorpus>()

function sameElementRefs<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function getPluginCorpus(
  plugins: readonly PhiPluginDisplayItem[]
): BigramPostingCorpus<PhiPluginDisplayItem> {
  const hit = PLUGIN_CORPUS_CACHE.get(plugins)
  if (hit && sameElementRefs(hit.snapshot, plugins)) {
    return hit.corpus
  }
  const corpus = buildBigramPostingCorpus(plugins, (plugin) =>
    [plugin.title, plugin.id, plugin.version, plugin.summary, plugin.directory]
      .filter(Boolean)
      .join('\n')
      .toLowerCase()
  )
  PLUGIN_CORPUS_CACHE.set(plugins, {
    snapshot: plugins.slice(),
    corpus
  })
  return corpus
}

export function filterPhiPlugins(
  plugins: readonly PhiPluginDisplayItem[],
  query: string
): PhiPluginDisplayItem[] {
  const normalizedQuery = query.trim().toLowerCase()
  if (!normalizedQuery) return [...plugins]
  return queryBigramPostingCorpus(getPluginCorpus(plugins), normalizedQuery)
}

export function visiblePhiPluginCategory(
  groups: readonly PhiPluginGroup[],
  expandedCategory: PhiPluginSourceCategory | null,
  query: string
): PhiPluginSourceCategory | null {
  if (expandedCategory && groups.some((group) => group.category === expandedCategory)) {
    return expandedCategory
  }
  if (expandedCategory === null && !query.trim()) return null
  return groups[0]?.category ?? null
}
