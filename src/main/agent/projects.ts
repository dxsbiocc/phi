import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { basename, join, posix, resolve } from 'node:path'
import {
  isSameRemoteConnectionPresentation,
  type ProjectLocation,
  type RemoteProjectConnectionState,
  type RemoteProjectReachability
} from '../../shared/projectLocation'
import type { RemoteHpcSettings } from '../../shared/wrapperRemoteTypes'
import type { WrapperInputPathMapping } from '../../shared/wrapperTypes'
import {
  normalizeProjectMemorySettings,
  type ProjectMemorySettings
} from '../../shared/projectMemoryTypes'
import { readAppSettings } from './app-settings'
import { getRemoteHostProfile, remoteConnectionConfigForProfile } from './remote-hosts'
import { remoteProjectIdFromAnchorPath } from './remote-project-anchor'
import { normalizeRemoteRuntimeRoot } from './remote-runtime-root'
import { getPhiAgentDir } from './runtime-paths'
import type { ConnectImpl } from './wrappers/executor-remote'
import { validateInputPathMapping } from './wrappers/path-mapping'
import { connectRemoteSshSession, shellQuote } from './wrappers/remote-ssh-session'

const PROJECTS_FILE = 'projects.json'
const remoteConnectionByProjectId = new Map<string, RemoteProjectConnectionState>()
const remoteConnectionListeners = new Set<
  (projectId: string, state: RemoteProjectConnectionState) => void
>()

export type PermissionMode = 'auto' | 'ask' | 'full'
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface ModelSelection {
  providerId: string
  modelId: string
}

export interface ProjectGitStatus {
  branch: string
  dirty: boolean
}

/**
 * Per-wrapper defaults for a project. Phase 1 only ever populates
 * version/params/resources; `executor`/`profile` stay "local" and the
 * remote-connection fields below stay unset until Phase 2. The full shape is
 * modeled now (see docs/design/phi-wrapper-technical-design.md, Storage) so
 * this doesn't need a breaking change once Phase 2 remote defaults exist.
 */
export interface ProjectWrapperDefault {
  version?: string
  executor?: string
  profile?: string
  params?: Record<string, unknown>
  resources?: {
    cpus?: number
    memory?: string
    time?: string
  }
}

/** Project-specific HPC settings bound to a Phi-owned OpenSSH host profile. */
export interface ProjectRemoteConnection {
  id: string
  label: string
  hostProfileId: string
  hpc?: RemoteHpcSettings
  runtimeRoot?: string
  inputPathMapping?: WrapperInputPathMapping
}

export interface Project {
  id: string
  name: string
  location: ProjectLocation
  /** Legacy local-project display fields. For SSH projects these contain remote paths only. */
  workingDirectory: string
  workingDirectoryRealPath: string
  permissionMode: PermissionMode
  pathAvailable: boolean
  remoteReachability?: RemoteProjectReachability
  remoteConnection?: RemoteProjectConnectionState
  remoteHostAlias?: string
  defaultModel?: ModelSelection
  defaultThinkingLevel?: ThinkingLevel
  gitStatus?: ProjectGitStatus
  createdAt: string
  wrapperDefaults?: Record<string, ProjectWrapperDefault>
  /** Saved SSH targets this project can submit `slurm-controller`/remote wrapper runs to. */
  remoteConnections?: ProjectRemoteConnection[]
  /** Which `remoteConnections[].id` `runs.ts` uses when a submit doesn't specify one explicitly. */
  defaultRemoteConnectionId?: string
  /** Remote root Phi run directories are created under, e.g. `/data/lab/.phi`. */
  remoteWorkspaceRoot?: string
  /** Absent means both memory switches are off. */
  memory?: ProjectMemorySettings
  /** User-defined sidebar display order (ascending). Absent falls back to createdAt descending. */
  sortOrder?: number
}

function getProjectsPath(): string {
  return join(getPhiAgentDir(), PROJECTS_FILE)
}

function ensureDir(): void {
  const phiDir = getPhiAgentDir()
  if (!existsSync(phiDir)) {
    mkdirSync(phiDir, { recursive: true })
  }
}

function resolveProjectRealPath(workingDirectory: string): string {
  try {
    return realpathSync(workingDirectory)
  } catch {
    throw new Error('项目路径不可用')
  }
}

function normalizeProjectAvailability(
  project: Project,
  resolveHostProfile: (
    hostProfileId: string
  ) => ReturnType<typeof getRemoteHostProfile> = getRemoteHostProfile
): Project {
  if (project.location.kind === 'ssh') {
    const profile = resolveHostProfile(project.location.hostProfileId)
    const connection = profile
      ? (remoteConnectionByProjectId.get(project.id) ?? { phase: 'unchecked' as const })
      : {
          phase: 'configuration_failed' as const,
          message: 'SSH 服务器档案不可用',
          suggestion: '在远程设置中恢复服务器档案后重试。'
        }
    return {
      ...project,
      // This legacy flag describes local filesystem paths; remote reachability is separate.
      pathAvailable: true,
      remoteReachability: connection.phase,
      remoteConnection: connection,
      remoteHostAlias: profile?.hostAlias,
      gitStatus: undefined
    }
  }
  try {
    const realPath = realpathSync(project.location.path)
    return {
      ...project,
      location: { ...project.location, realPath },
      workingDirectoryRealPath: realPath,
      pathAvailable: true
    }
  } catch {
    return {
      ...project,
      pathAvailable: false,
      gitStatus: undefined
    }
  }
}

function withProjectLocation(project: Project): Project {
  if (project.location?.kind === 'ssh' || project.location?.kind === 'local') return project
  return {
    ...project,
    location: {
      kind: 'local',
      path: project.workingDirectory,
      realPath: project.workingDirectoryRealPath
    }
  }
}

const projectsFileCache = new Map<
  string,
  {
    ino: number
    mtimeMs: number
    ctimeMs: number
    size: number
    projects: readonly Project[]
    byId: ReadonlyMap<string, Project>
  }
>()

const GIT_STATUS_CACHE_TTL_MS = 2_500
const MAX_GIT_STATUS_CACHE_ENTRIES = 128

const projectGitStatusCache = new Map<
  string,
  { expiresAt: number; status: ProjectGitStatus | undefined }
>()

function readProjectsEntry(): {
  projects: readonly Project[]
  byId: ReadonlyMap<string, Project>
} | null {
  const projectsPath = getProjectsPath()
  let st: ReturnType<typeof statSync>
  try {
    st = statSync(projectsPath)
  } catch {
    projectsFileCache.delete(projectsPath)
    return null
  }
  const cached = projectsFileCache.get(projectsPath)
  if (
    cached &&
    cached.ino === st.ino &&
    cached.mtimeMs === st.mtimeMs &&
    cached.ctimeMs === st.ctimeMs &&
    cached.size === st.size
  ) {
    return cached
  }
  try {
    const raw = JSON.parse(readFileSync(projectsPath, 'utf-8'))
    const projects = Array.isArray(raw)
      ? raw.map((project) => withProjectLocation(project as Project))
      : []
    const byId = new Map<string, Project>()
    for (const project of projects) {
      byId.set(project.id, project)
    }
    const entry = {
      ino: st.ino,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      size: st.size,
      projects,
      byId
    }
    projectsFileCache.set(projectsPath, entry)
    return entry
  } catch {
    projectsFileCache.delete(projectsPath)
    return null
  }
}

function readProjects(): Project[] {
  const entry = readProjectsEntry()
  return entry ? entry.projects.map((project) => ({ ...project })) : []
}

function writeProjects(projects: Project[]): void {
  ensureDir()
  const path = getProjectsPath()
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(temporary, JSON.stringify(projects, null, 2), 'utf-8')
  renameSync(temporary, path)
  projectsFileCache.delete(path)
}

function gitOutput(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
  } catch {
    return null
  }
}

export function readProjectGitStatus(
  workingDirectory: string,
  options?: { useCache?: boolean; bypassCache?: boolean }
): ProjectGitStatus | undefined {
  const now = Date.now()
  if (options?.useCache && !options?.bypassCache) {
    const cached = projectGitStatusCache.get(workingDirectory)
    if (cached && cached.expiresAt > now) {
      return cached.status ? { ...cached.status } : undefined
    }
  }

  // Single `git status --porcelain=v1 --branch` replaces 3-4 sequential `git` subprocess spawns.
  const porcelain = gitOutput(workingDirectory, ['status', '--porcelain=v1', '--branch'])
  let result: ProjectGitStatus | undefined
  if (porcelain !== null) {
    const lines = porcelain.split(/\r?\n/).filter((line) => line.length > 0)
    const header = lines[0] ?? ''
    const dirty = lines.length > 1
    let branch = 'detached'
    if (header.startsWith('## ')) {
      const rest = header.slice(3).trim()
      const unbornMatch = /^(?:No commits yet on|Initial commit on)\s+(.+)$/u.exec(rest)
      if (unbornMatch) {
        branch = unbornMatch[1].trim() || 'detached'
      } else if (rest.startsWith('HEAD (no branch)')) {
        branch = gitOutput(workingDirectory, ['rev-parse', '--short', 'HEAD']) || 'detached'
      } else {
        const dotIdx = rest.indexOf('...')
        branch = (dotIdx >= 0 ? rest.slice(0, dotIdx) : rest).trim() || 'detached'
      }
    }
    result = { branch, dirty }
  }

  if (projectGitStatusCache.size >= MAX_GIT_STATUS_CACHE_ENTRIES) {
    const oldest = projectGitStatusCache.keys().next().value
    if (oldest !== undefined) projectGitStatusCache.delete(oldest)
  }
  projectGitStatusCache.set(workingDirectory, {
    expiresAt: now + GIT_STATUS_CACHE_TTL_MS,
    status: result
  })
  return result ? { ...result } : undefined
}

/** Local project directories the user already added. Does not read Git status. */
export function listLocalProjectAllowRoots(): string[] {
  const roots: string[] = []
  for (const stored of readProjects()) {
    if (stored.location.kind !== 'local') continue
    const project = normalizeProjectAvailability(stored)
    if (!project.pathAvailable) continue
    roots.push(project.workingDirectory)
    if (
      project.workingDirectoryRealPath &&
      project.workingDirectoryRealPath !== project.workingDirectory
    ) {
      roots.push(project.workingDirectoryRealPath)
    }
  }
  return roots
}

function isFiniteSortOrder(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function sortStoredProjects(projects: readonly Project[]): Project[] {
  return [...projects].sort((a, b) => {
    const aOrder = isFiniteSortOrder(a.sortOrder) ? a.sortOrder : undefined
    const bOrder = isFiniteSortOrder(b.sortOrder) ? b.sortOrder : undefined
    if (aOrder !== undefined && bOrder !== undefined && aOrder !== bOrder) {
      return aOrder - bOrder
    }
    if (aOrder !== undefined || bOrder !== undefined) {
      return aOrder !== undefined ? -1 : 1
    }
    return b.createdAt < a.createdAt ? -1 : b.createdAt > a.createdAt ? 1 : 0
  })
}

/** Fast stat-cached project records without spawning `git status` or `realpathSync`. */
export function listStoredProjects(): Project[] {
  return readProjects()
}

/** Fast O(1) stat-cached project metadata lookup without spawning `git status` or `realpathSync`. */
export function listStoredProjectSummaries(): Array<{
  id: string
  name: string
  workingDirectory: string
}> {
  return readProjects().map((project) => ({
    id: project.id,
    name: project.name,
    workingDirectory: project.workingDirectory
  }))
}

function nextPrependedSortOrder(projects: readonly Project[]): number | undefined {
  let minOrder: number | undefined
  for (const project of projects) {
    if (!isFiniteSortOrder(project.sortOrder)) continue
    minOrder = minOrder === undefined ? project.sortOrder : Math.min(minOrder, project.sortOrder)
  }
  return minOrder === undefined ? undefined : minOrder - 1
}

export function listProjects(): Project[] {
  const hostProfileCache = new Map<string, ReturnType<typeof getRemoteHostProfile>>()
  const resolveHostProfile = (hostProfileId: string): ReturnType<typeof getRemoteHostProfile> => {
    if (!hostProfileCache.has(hostProfileId)) {
      hostProfileCache.set(hostProfileId, getRemoteHostProfile(hostProfileId))
    }
    return hostProfileCache.get(hostProfileId)
  }
  return sortStoredProjects(readProjects())
    .map((project) => normalizeProjectAvailability(project, resolveHostProfile))
    .map((project) => ({
      ...project,
      gitStatus:
        project.location.kind === 'local' && project.pathAvailable
          ? readProjectGitStatus(project.workingDirectory, { useCache: true })
          : undefined
    }))
}

export function reorderProjects(orderedIds: readonly string[]): Project[] {
  const existing = sortStoredProjects(readProjects())
  if (existing.length <= 1) return listProjects()

  const byId = new Map(existing.map((project) => [project.id, project]))
  const seen = new Set<string>()
  const reordered: Project[] = []

  for (const id of orderedIds) {
    if (seen.has(id)) continue
    const project = byId.get(id)
    if (!project) continue
    seen.add(id)
    reordered.push(project)
  }

  for (const project of existing) {
    if (!seen.has(project.id)) {
      reordered.push(project)
    }
  }

  writeProjects(reordered.map((project, index) => ({ ...project, sortOrder: index })))
  return listProjects()
}

export function getProject(id: string): Project | undefined {
  const found = readProjectsEntry()?.byId.get(id)
  return found ? { ...found } : undefined
}

/** Lightweight in-memory lookup for an SSH project by anchor/working/remote path without git I/O. */
export function findSshProjectByCwd(cwd: string, agentDir = getPhiAgentDir()): Project | undefined {
  const entry = readProjectsEntry()
  if (!entry) return undefined
  const anchorProjectId = remoteProjectIdFromAnchorPath(cwd, agentDir)
  if (anchorProjectId) {
    const byAnchor = entry.byId.get(anchorProjectId)
    if (byAnchor?.location.kind === 'ssh') return { ...byAnchor }
  }
  const found = entry.projects.find(
    (project) =>
      project.location.kind === 'ssh' &&
      (project.workingDirectory === cwd ||
        project.location.remoteRoot === cwd ||
        project.location.canonicalRoot === cwd)
  )
  return found ? { ...found } : undefined
}

export function requireProject(id: string): Project {
  const project = getProject(id)
  if (!project) throw new Error('项目不存在')
  return project
}

export function getProjectByCwd(cwd: string): Project | undefined {
  const projects = readProjects()
  const localProjects = projects.filter((project) => project.location.kind === 'local')
  const exact = localProjects.find((project) => project.workingDirectory === cwd)
  if (exact) return exact
  if (
    projects.some(
      (project) => project.location.kind === 'ssh' && project.location.remoteRoot === cwd
    )
  ) {
    return undefined
  }
  let realPath: string | undefined
  try {
    realPath = realpathSync(cwd)
  } catch {
    realPath = undefined
  }

  return localProjects.find(
    (project) => realPath !== undefined && project.workingDirectoryRealPath === realPath
  )
}

export function assertProjectPathAvailable(workingDirectory: string): void {
  const projects = readProjects()
  const project = projects.find(
    (item) => item.location.kind === 'local' && item.workingDirectory === workingDirectory
  )
  if (project && !normalizeProjectAvailability(project).pathAvailable) {
    throw new Error('项目路径不可用，请移除或重新添加该项目')
  }
  if (
    !project &&
    projects.some(
      (item) => item.location.kind === 'ssh' && item.location.remoteRoot === workingDirectory
    )
  ) {
    throw new Error('远程项目不能作为本地目录打开')
  }
}

export function updateProjectPermissionMode(id: string, permissionMode: PermissionMode): Project {
  const projects = readProjects()
  const index = projects.findIndex((project) => project.id === id)
  if (index < 0) {
    throw new Error('项目不存在')
  }

  const project = { ...projects[index], permissionMode }
  projects[index] = project
  writeProjects(projects)
  return normalizeProjectAvailability(project)
}

export function updateProjectMemory(id: string, settings: unknown): Project {
  const projects = readProjects()
  const index = projects.findIndex((project) => project.id === id)
  if (index < 0) {
    throw new Error('项目不存在')
  }

  const project = { ...projects[index], memory: normalizeProjectMemorySettings(settings) }
  projects[index] = project
  writeProjects(projects)
  return normalizeProjectAvailability(project)
}

export function updateProjectsMemoryBatch(
  projectIds: readonly string[],
  patch: Partial<ProjectMemorySettings>
): Project[] {
  const targetIds = new Set(projectIds.filter((id) => typeof id === 'string' && id.trim()))
  if (targetIds.size === 0) return []

  const projects = readProjects()
  const updated: Project[] = []
  let changed = false
  for (let index = 0; index < projects.length; index++) {
    const existing = projects[index]
    if (!targetIds.has(existing.id)) continue
    const current = normalizeProjectMemorySettings(existing.memory)
    const next = normalizeProjectMemorySettings({
      ...current,
      ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
      ...(typeof patch.learn === 'boolean' ? { learn: patch.learn } : {})
    })
    const nextProject = { ...existing, memory: next }
    projects[index] = nextProject
    updated.push(normalizeProjectAvailability(nextProject))
    changed = true
  }
  if (changed) writeProjects(projects)
  return updated
}

export function updateProjectDefaults(
  id: string,
  defaults: {
    defaultModel?: ModelSelection | null
    defaultThinkingLevel?: ThinkingLevel | null
  }
): Project {
  const projects = readProjects()
  const index = projects.findIndex((project) => project.id === id)
  if (index < 0) {
    throw new Error('项目不存在')
  }

  const project = { ...projects[index] }
  if (defaults.defaultModel !== undefined) {
    if (defaults.defaultModel === null) delete project.defaultModel
    else project.defaultModel = defaults.defaultModel
  }
  if (defaults.defaultThinkingLevel !== undefined) {
    if (defaults.defaultThinkingLevel === null) delete project.defaultThinkingLevel
    else project.defaultThinkingLevel = defaults.defaultThinkingLevel
  }
  projects[index] = project
  writeProjects(projects)
  return normalizeProjectAvailability(project)
}

export function createProject(input: {
  name: string
  workingDirectory: string
  permissionMode: PermissionMode
  memoryEnabled?: boolean
}): Project {
  const workingDirectoryRealPath = resolveProjectRealPath(input.workingDirectory)
  const projects = readProjects()
  if (
    projects.some(
      (project) =>
        project.location.kind === 'local' &&
        project.workingDirectoryRealPath === workingDirectoryRealPath
    )
  ) {
    throw new Error('项目已存在')
  }

  const sortOrder = nextPrependedSortOrder(projects)
  const project: Project = {
    id: randomUUID(),
    name: input.name.trim() || basename(input.workingDirectory) || '未命名项目',
    location: {
      kind: 'local',
      path: input.workingDirectory,
      realPath: workingDirectoryRealPath
    },
    workingDirectory: input.workingDirectory,
    workingDirectoryRealPath,
    permissionMode: input.permissionMode,
    memory: {
      enabled: input.memoryEnabled ?? readAppSettings().defaultProjectMemoryEnabled,
      learn: false
    },
    pathAvailable: true,
    createdAt: new Date().toISOString(),
    ...(sortOrder !== undefined ? { sortOrder } : {})
  }
  projects.push(project)
  writeProjects(projects)
  return project
}

/** Canonicalize on the server; a remote path must never enter local realpath or Git operations. */
export async function createRemoteProject(
  input: {
    name: string
    hostProfileId: string
    remoteRoot: string
    permissionMode: PermissionMode
    memoryEnabled?: boolean
  },
  options: { connectImpl?: ConnectImpl } = {}
): Promise<Project> {
  const profile = getRemoteHostProfile(input.hostProfileId)
  if (!profile) throw new Error('SSH 服务器档案不存在')
  const remoteRoot = input.remoteRoot
  if (!remoteRoot.startsWith('/') || /[\r\n\0]/.test(remoteRoot)) {
    throw new Error('远程项目目录必须是服务器上的绝对路径')
  }
  const session = await (options.connectImpl ?? connectRemoteSshSession)({
    ...remoteConnectionConfigForProfile(profile)
  })
  let canonicalRoot: string
  try {
    const result = await session.exec(`cd ${shellQuote(remoteRoot)} && pwd -P`)
    canonicalRoot = result.stdout.replace(/\r?\n$/, '')
    if (result.code !== 0 || !canonicalRoot.startsWith('/') || /[\r\n\0]/.test(canonicalRoot)) {
      throw new Error('无法在服务器上确认项目目录')
    }
  } finally {
    await session.close()
  }
  canonicalRoot = posix.normalize(canonicalRoot)
  const projects = readProjects()
  if (
    projects.some(
      (project) =>
        project.location.kind === 'ssh' &&
        project.location.hostProfileId === input.hostProfileId &&
        project.location.canonicalRoot === canonicalRoot
    )
  ) {
    throw new Error('该服务器上的项目目录已存在')
  }

  const sortOrder = nextPrependedSortOrder(projects)
  const project: Project = {
    id: randomUUID(),
    name: input.name.trim() || posix.basename(canonicalRoot) || '未命名项目',
    location: {
      kind: 'ssh',
      hostProfileId: input.hostProfileId,
      remoteRoot,
      canonicalRoot
    },
    workingDirectory: remoteRoot,
    workingDirectoryRealPath: canonicalRoot,
    permissionMode: input.permissionMode,
    memory: {
      enabled: input.memoryEnabled ?? readAppSettings().defaultProjectMemoryEnabled,
      learn: false
    },
    pathAvailable: true,
    createdAt: new Date().toISOString(),
    ...(sortOrder !== undefined ? { sortOrder } : {})
  }
  projects.push(project)
  writeProjects(projects)
  setRemoteProjectConnectionState(project.id, { phase: 'reachable' })
  return normalizeProjectAvailability(project)
}

export function setRemoteProjectConnectionState(
  id: string,
  state: RemoteProjectConnectionState
): void {
  const project = getProject(id)
  if (!project || project.location.kind !== 'ssh') throw new Error('远程项目不存在')
  const previous = remoteConnectionByProjectId.get(id)
  remoteConnectionByProjectId.set(id, state)
  if (isSameRemoteConnectionPresentation(previous, state)) return
  for (const listener of remoteConnectionListeners) {
    try {
      listener(id, state)
    } catch {
      // A status observer must not change a file or command operation's result.
    }
  }
}

/**
 * A connected kernel proves its server answers. Projects there that were never checked, or whose
 * check is still waiting, become reachable, so opening one confirms its folder quietly instead of
 * showing "connecting" for a server that is already connected.
 */
/** The connection state this run of the app has seen; project records on disk never carry it. */
export function getRemoteProjectConnectionState(
  id: string
): RemoteProjectConnectionState | undefined {
  return remoteConnectionByProjectId.get(id)
}

export function markServerProjectsReachable(hostProfileId: string): void {
  for (const project of readProjects()) {
    if (project.location.kind !== 'ssh' || project.location.hostProfileId !== hostProfileId)
      continue
    const current = remoteConnectionByProjectId.get(project.id)
    // A known result stands; a check still waiting (without download progress) is overtaken.
    if (current && !(current.phase === 'connecting' && !current.startupProgress)) continue
    setRemoteProjectConnectionState(project.id, {
      phase: 'reachable',
      checkedAt: new Date().toISOString()
    })
  }
}

export function subscribeRemoteProjectConnection(
  listener: (projectId: string, state: RemoteProjectConnectionState) => void
): () => void {
  remoteConnectionListeners.add(listener)
  return () => remoteConnectionListeners.delete(listener)
}

export function renameProject(id: string, name: string): Project {
  const projects = readProjects()
  const index = projects.findIndex((project) => project.id === id)
  if (index < 0) throw new Error('项目不存在')
  const trimmed = name.trim()
  if (!trimmed) throw new Error('项目名称不能为空')
  const updated = { ...projects[index], name: trimmed }
  projects[index] = updated
  writeProjects(projects)
  return updated
}

export function updateProjectWrapperDefault(
  id: string,
  wrapperCanonicalId: string,
  patch: ProjectWrapperDefault | null
): Project {
  const projects = readProjects()
  const index = projects.findIndex((project) => project.id === id)
  if (index < 0) {
    throw new Error('项目不存在')
  }

  const project = { ...projects[index] }
  const wrapperDefaults = { ...(project.wrapperDefaults ?? {}) }
  if (patch === null) {
    delete wrapperDefaults[wrapperCanonicalId]
  } else {
    wrapperDefaults[wrapperCanonicalId] = {
      ...wrapperDefaults[wrapperCanonicalId],
      ...patch
    }
  }
  project.wrapperDefaults = wrapperDefaults
  projects[index] = project
  writeProjects(projects)
  return project
}

/** Adds or replaces one project binding to an OpenSSH host profile. */
export function updateProjectRemoteConnection(
  id: string,
  connectionId: string,
  patch: ProjectRemoteConnection | null
): Project {
  const projects = readProjects()
  const index = projects.findIndex((project) => project.id === id)
  if (index < 0) {
    throw new Error('项目不存在')
  }

  const project = { ...projects[index] }
  const remoteConnections = (project.remoteConnections ?? []).filter(
    (connection) => connection.id !== connectionId
  )
  if (patch !== null) {
    if (!getRemoteHostProfile(patch.hostProfileId)) {
      throw new Error('所选 SSH 服务器档案不存在，请先添加服务器')
    }
    if (patch.inputPathMapping) {
      if (project.location.kind !== 'local') {
        throw new Error('远程项目不能配置本机输入路径映射')
      }
      const mappingErrors = validateInputPathMapping(patch.inputPathMapping)
      if (mappingErrors.length > 0) throw new Error(mappingErrors.join('；'))
    }
    remoteConnections.push({
      ...patch,
      ...(patch.runtimeRoot !== undefined
        ? { runtimeRoot: normalizeRemoteRuntimeRoot(patch.runtimeRoot) }
        : {}),
      ...(patch.inputPathMapping
        ? {
            inputPathMapping: {
              localRoot: resolve(patch.inputPathMapping.localRoot),
              remoteRoot: posix.normalize(patch.inputPathMapping.remoteRoot)
            }
          }
        : {})
    })
  } else if (project.defaultRemoteConnectionId === connectionId) {
    delete project.defaultRemoteConnectionId
  }
  project.remoteConnections = remoteConnections
  projects[index] = project
  writeProjects(projects)
  return normalizeProjectAvailability(project)
}

export function updateProjectRemoteDefaults(
  id: string,
  defaults: {
    defaultRemoteConnectionId?: string | null
    remoteWorkspaceRoot?: string | null
  }
): Project {
  const projects = readProjects()
  const index = projects.findIndex((project) => project.id === id)
  if (index < 0) {
    throw new Error('项目不存在')
  }

  const project = { ...projects[index] }
  if (defaults.defaultRemoteConnectionId !== undefined) {
    if (defaults.defaultRemoteConnectionId === null) delete project.defaultRemoteConnectionId
    else project.defaultRemoteConnectionId = defaults.defaultRemoteConnectionId
  }
  if (defaults.remoteWorkspaceRoot !== undefined) {
    if (defaults.remoteWorkspaceRoot === null) delete project.remoteWorkspaceRoot
    else project.remoteWorkspaceRoot = defaults.remoteWorkspaceRoot
  }
  projects[index] = project
  writeProjects(projects)
  return normalizeProjectAvailability(project)
}

// Removes the project shortcut only — its working directory and any session
// history under it (discoverable by cwd regardless of this registry) are untouched.
export function deleteProject(id: string): void {
  writeProjects(readProjects().filter((project) => project.id !== id))
  remoteConnectionByProjectId.delete(id)
}
