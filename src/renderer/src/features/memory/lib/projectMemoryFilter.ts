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

export function summarizeProjectMemoryCounts(
  projects: readonly Project[]
): ProjectMemorySummaryCounts {
  let enabled = 0
  let local = 0
  let remote = 0
  for (const project of projects) {
    if (projectMemorySettings(project).enabled) enabled++
    if (project.location?.kind === 'ssh') remote++
    else local++
  }
  return {
    total: projects.length,
    enabled,
    disabled: projects.length - enabled,
    local,
    remote
  }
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
  const normalizedQuery = query.trim().toLowerCase()
  return projects.filter((project) => {
    const settings = projectMemorySettings(project)
    const isRemote = project.location?.kind === 'ssh'
    if (filter === 'enabled' && !settings.enabled) return false
    if (filter === 'disabled' && settings.enabled) return false
    if (filter === 'local' && isRemote) return false
    if (filter === 'remote' && !isRemote) return false
    if (!normalizedQuery) return true
    const haystack = `${project.name} ${project.workingDirectory}`.toLowerCase()
    return haystack.includes(normalizedQuery)
  })
}
