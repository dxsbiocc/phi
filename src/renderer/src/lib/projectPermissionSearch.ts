import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus,
  type BigramPostingCorpus
} from './fastSubstringFilter'
import type { PermissionMode, Project } from '../types'

export type PermissionFilterMode = 'all' | PermissionMode

interface PreparedProjectPermissionIndex {
  readonly length: number
  readonly first: Project | undefined
  readonly last: Project | undefined
  readonly firstMode: PermissionMode | undefined
  readonly lastMode: PermissionMode | undefined
  readonly byMode: Record<PermissionFilterMode, BigramPostingCorpus<Project>>
}

const projectPermissionIndexCache = new WeakMap<
  readonly Project[],
  PreparedProjectPermissionIndex
>()

function getPreparedProjectPermissionIndex(
  projects: readonly Project[]
): PreparedProjectPermissionIndex {
  const len = projects.length
  const first = projects[0]
  const last = len > 0 ? projects[len - 1] : undefined
  const hit = projectPermissionIndexCache.get(projects)
  if (
    hit &&
    hit.length === len &&
    hit.first === first &&
    hit.last === last &&
    hit.firstMode === first?.permissionMode &&
    hit.lastMode === last?.permissionMode
  ) {
    return hit
  }

  const haystacks = new WeakMap<Project, string>()
  const getHaystack = (project: Project): string => {
    let h = haystacks.get(project)
    if (h === undefined) {
      h = `${project.name}\n${project.workingDirectory}`.toLowerCase()
      haystacks.set(project, h)
    }
    return h
  }

  const ask: Project[] = []
  const auto: Project[] = []
  const full: Project[] = []

  for (let i = 0; i < len; i += 1) {
    const project = projects[i]!
    if (project.permissionMode === 'ask') ask.push(project)
    else if (project.permissionMode === 'full') full.push(project)
    else auto.push(project)
  }

  const prepared: PreparedProjectPermissionIndex = {
    length: len,
    first,
    last,
    firstMode: first?.permissionMode,
    lastMode: last?.permissionMode,
    byMode: {
      all: buildBigramPostingCorpus(projects, getHaystack),
      ask: buildBigramPostingCorpus(ask, getHaystack),
      auto: buildBigramPostingCorpus(auto, getHaystack),
      full: buildBigramPostingCorpus(full, getHaystack)
    }
  }
  projectPermissionIndexCache.set(projects, prepared)
  return prepared
}

export function filterProjectsByPermission(
  projects: readonly Project[],
  modeFilter: PermissionFilterMode,
  rawQuery: string
): Project[] {
  if (projects.length === 0) return []
  const query = rawQuery.trim().toLowerCase()
  if (modeFilter === 'all' && !query) return projects as Project[]
  const index = getPreparedProjectPermissionIndex(projects)
  const targetCorpus = index.byMode[modeFilter]
  if (!query) return targetCorpus.items as Project[]
  return queryBigramPostingCorpus(targetCorpus, query)
}
