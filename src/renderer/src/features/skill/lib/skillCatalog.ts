import { skillCopy } from './skillCopy'
import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
import { resourceSourceSearchTerms, resourceUi } from '../../../lib/resourceUi'
import type {
  PackageRegistryEntryView,
  PackageRegistryView
} from '../../../../../shared/packageManagerTypes'
import type { SkillSourceCategory, SkillSummary } from '../../../types'

export const skillSourceCategoryOrder: SkillSourceCategory[] = [
  'bundled',
  'installed-package',
  'user',
  'project',
  'plugin'
]

export const skillSourceCategoryLabels: Record<SkillSourceCategory, string> = {
  get bundled() {
    return resourceUi.builtIn
  },
  get 'installed-package'() {
    return skillCopy.installedSource
  },
  get user() {
    return skillCopy.personalSource
  },
  get project() {
    return skillCopy.projectSource
  },
  get plugin() {
    return resourceUi.plugin
  }
}

export function skillIsEnabled(skill: SkillSummary): boolean {
  return typeof skill.enabled === 'boolean' ? skill.enabled : !skill.disabled
}

export function skillSourceLabel(skill: SkillSummary): string {
  if (skill.sourceCategory === 'bundled') {
    return skill.core ? skillCopy.builtInCore : resourceUi.builtIn
  }
  if (skill.sourceCategory === 'plugin') {
    return skillCopy.pluginSource(skill.sourceId ?? skill.source)
  }
  return skillSourceCategoryLabels[skill.sourceCategory]
}

export function registrySkillPackages(
  registry: Pick<PackageRegistryView, 'packages'> | null | undefined
): PackageRegistryEntryView[] {
  if (!registry) return []
  return registry.packages.filter((entry) => entry.type === 'skill')
}

export function skillDirectory(filePath: string): string {
  const normalizedPath = filePath.replaceAll('\\', '/')
  const separatorIndex = normalizedPath.lastIndexOf('/')
  return separatorIndex > 0 ? filePath.slice(0, separatorIndex) : ''
}

interface CachedSkillCorpus {
  readonly language: string
  readonly snapshot: readonly SkillSummary[]
  readonly corpus: BigramPostingCorpus<SkillSummary>
}

const SKILL_CORPUS_CACHE = new WeakMap<readonly SkillSummary[], CachedSkillCorpus>()

function sameElementRefs<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

export function filterSkillSummaries(
  skills: readonly SkillSummary[],
  query: string,
  uiLanguage: string
): SkillSummary[] {
  const normalizedQuery = query.trim().toLowerCase()
  if (!normalizedQuery) return [...skills]
  let corpus: BigramPostingCorpus<SkillSummary>
  const hit = SKILL_CORPUS_CACHE.get(skills)
  if (hit && hit.language === uiLanguage && sameElementRefs(hit.snapshot, skills)) {
    corpus = hit.corpus
  } else {
    corpus = buildBigramPostingCorpus(skills, (skill) =>
      [
        skill.name,
        skill.description,
        skill.source,
        skill.filePath,
        ...resourceSourceSearchTerms(skill.sourceCategoryLabel),
        ...resourceSourceSearchTerms(skillSourceLabel(skill))
      ]
        .filter(Boolean)
        .join('\n')
        .toLowerCase()
    )
    SKILL_CORPUS_CACHE.set(skills, {
      language: uiLanguage,
      snapshot: skills.slice(),
      corpus
    })
  }
  return queryBigramPostingCorpus(corpus, normalizedQuery)
}
