import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
import type { Project } from '../../../lib/projectTypes'
import { projectMemorySettings } from './projectMemorySettings'

export type MemoryProjectFilter = 'all' | 'enabled' | 'disabled' | 'local' | 'remote'

export interface ProjectMemorySummaryCounts {
  total: number
  enabled: number
  disabled: number
  local: number
  remote: number
}

interface PreparedMemoryProjectIndex {
  readonly counts: ProjectMemorySummaryCounts
  readonly buckets: Record<MemoryProjectFilter, readonly Project[]>
  readonly corpora: Partial<Record<MemoryProjectFilter, BigramPostingCorpus<Project>>>
}

const preparedMemoryProjectIndexCache = new WeakMap<
  readonly Project[],
  PreparedMemoryProjectIndex
>()

function buildLowerProjectHaystack(project: Project): string {
  return `${project.name}\n${project.workingDirectory}`.toLowerCase()
}

function getPreparedMemoryProjectIndex(projects: readonly Project[]): PreparedMemoryProjectIndex {
  const existing = preparedMemoryProjectIndexCache.get(projects)
  if (existing) return existing

  const enabledList: Project[] = []
  const disabledList: Project[] = []
  const localList: Project[] = []
  const remoteList: Project[] = []

  for (let i = 0; i < projects.length; i += 1) {
    const project = projects[i]
    if (projectMemorySettings(project).enabled) {
      enabledList.push(project)
    } else {
      disabledList.push(project)
    }
    if (project.location?.kind === 'ssh') {
      remoteList.push(project)
    } else {
      localList.push(project)
    }
  }

  const index: PreparedMemoryProjectIndex = {
    counts: {
      total: projects.length,
      enabled: enabledList.length,
      disabled: disabledList.length,
      local: localList.length,
      remote: remoteList.length
    },
    buckets: {
      all: projects,
      enabled: enabledList,
      disabled: disabledList,
      local: localList,
      remote: remoteList
    },
    corpora: {}
  }
  preparedMemoryProjectIndexCache.set(projects, index)
  return index
}

function getBucketCorpus(
  index: PreparedMemoryProjectIndex,
  filter: MemoryProjectFilter
): BigramPostingCorpus<Project> {
  const cached = index.corpora[filter]
  if (cached) return cached
  const built = buildBigramPostingCorpus(index.buckets[filter], buildLowerProjectHaystack)
  index.corpora[filter] = built
  return built
}

export function summarizeProjectMemoryCounts(
  projects: readonly Project[]
): ProjectMemorySummaryCounts {
  return getPreparedMemoryProjectIndex(projects).counts
}

export const DEFAULT_MEMORY_PAGE_SIZE = 10

export interface PaginatedProjects {
  items: Project[]
  page: number
  pageCount: number
  startIndex: number
  endIndex: number
  total: number
}

export function paginateMemoryProjects(
  projects: readonly Project[],
  page: number,
  pageSize = DEFAULT_MEMORY_PAGE_SIZE
): PaginatedProjects {
  const safePageSize = Math.max(1, Math.floor(pageSize))
  const total = projects.length
  const pageCount = Math.max(1, Math.ceil(total / safePageSize))
  const safePage = Math.min(Math.max(1, Math.floor(page)), pageCount)
  const start = (safePage - 1) * safePageSize
  const items = projects.slice(start, start + safePageSize)
  return {
    items,
    page: safePage,
    pageCount,
    startIndex: total === 0 ? 0 : start + 1,
    endIndex: start + items.length,
    total
  }
}

export function filterMemoryProjects(
  projects: readonly Project[],
  filter: MemoryProjectFilter,
  query: string
): Project[] {
  const index = getPreparedMemoryProjectIndex(projects)
  const bucket = index.buckets[filter]
  if (bucket.length === 0) return []
  const normalizedQuery = query.trim().toLowerCase()
  if (!normalizedQuery) return [...bucket]
  return queryBigramPostingCorpus(getBucketCorpus(index, filter), normalizedQuery)
}
