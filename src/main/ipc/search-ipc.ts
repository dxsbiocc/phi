import type { IpcMain } from 'electron'
import { isRecord } from '../../shared/guards'
import { IPC } from '../../shared/ipcChannels'
import type {
  SearchIndexStatus,
  SearchScope,
  SearchSessionsRequest,
  SearchSessionsResponse,
  WorkspaceFileSearchRequest,
  WorkspaceFileSearchResponse
} from '../../shared/searchTypes'
import {
  listLocalProjectAllowRoots,
  listStoredProjects,
  listStoredProjectSummaries
} from '../agent/projects'
import { isLocalFilePathAllowedByRoots, localFileAllowRoots } from '../agent/local-file-access'
import { isRemoteProjectAnchorPath } from '../agent/remote-project-anchor'
import { getPhiAgentDir } from '../agent/runtime-paths'
import { registerSearchSessionHooks } from '../agent/search/search-hooks'
import { createSearchService, type SearchService } from '../agent/search/search-service'
import { searchWorkspaceFiles } from '../agent/search/workspace-file-search'

export interface SearchIpcOptions {
  ipcMain: Pick<IpcMain, 'handle'>
  getCurrentCwd?: () => string
  getAgentDir?: () => string
  searchService?: SearchService
}

function parseSearchScope(value: unknown): SearchScope {
  if (value === 'current_project' || value === 'title_only' || value === 'all') {
    return value
  }
  return 'all'
}

function parseSearchSessionsRequest(value: unknown): SearchSessionsRequest {
  if (!isRecord(value)) {
    return { query: '', scope: 'all', requestId: 0 }
  }
  return {
    query: typeof value.query === 'string' ? value.query : '',
    scope: parseSearchScope(value.scope),
    currentProjectId: typeof value.currentProjectId === 'string' ? value.currentProjectId : null,
    limit:
      typeof value.limit === 'number' && Number.isFinite(value.limit)
        ? Math.trunc(value.limit)
        : undefined,
    requestId:
      typeof value.requestId === 'number' && Number.isFinite(value.requestId)
        ? Math.trunc(value.requestId)
        : 0
  }
}

function parseWorkspaceFileSearchRequest(value: unknown): WorkspaceFileSearchRequest | null {
  if (!isRecord(value) || typeof value.workingDirectory !== 'string') return null
  return {
    query: typeof value.query === 'string' ? value.query : '',
    workingDirectory: value.workingDirectory,
    limit:
      typeof value.limit === 'number' && Number.isFinite(value.limit)
        ? Math.trunc(value.limit)
        : undefined,
    requestId:
      typeof value.requestId === 'number' && Number.isFinite(value.requestId)
        ? Math.trunc(value.requestId)
        : 0
  }
}

export function registerSearchIpc(options: SearchIpcOptions): SearchService {
  const getAgentDir = options.getAgentDir ?? getPhiAgentDir
  const service =
    options.searchService ??
    createSearchService({
      getAgentDir,
      listProjects: listStoredProjectSummaries
    })

  registerSearchSessionHooks({
    onSessionChanged: (sessionId) => service.notifySessionChanged(sessionId),
    onSessionDeleted: (sessionId) => service.notifySessionDeleted(sessionId)
  })
  service.startBackgroundReconcile(500)

  if (!options.searchService) {
    process.once('exit', () => {
      service.close()
    })
  }

  options.ipcMain.handle(
    IPC.search.query,
    async (_event, rawRequest: unknown): Promise<SearchSessionsResponse> => {
      const request = parseSearchSessionsRequest(rawRequest)
      return service.querySessions(request)
    }
  )

  options.ipcMain.handle(IPC.search.status, async (): Promise<SearchIndexStatus> => {
    return service.getStatus()
  })

  options.ipcMain.handle(
    IPC.search.workspaceFiles,
    async (_event, rawRequest: unknown): Promise<WorkspaceFileSearchResponse> => {
      const request = parseWorkspaceFileSearchRequest(rawRequest)
      if (!request) {
        return { requestId: 0, hits: [], truncated: false }
      }

      const agentDir = getAgentDir()
      const currentCwd = options.getCurrentCwd?.() ?? ''
      const sshProjects = listStoredProjects().filter((project) => project.location?.kind === 'ssh')
      const matchesSshWorkspace = (candidatePath: string): boolean => {
        if (!candidatePath) return false
        if (isRemoteProjectAnchorPath(candidatePath, agentDir)) return true
        return sshProjects.some(
          (project) =>
            project.workingDirectory === candidatePath ||
            (project.location?.kind === 'ssh' &&
              (project.location.canonicalRoot === candidatePath ||
                project.location.remoteRoot === candidatePath))
        )
      }
      if (matchesSshWorkspace(request.workingDirectory)) {
        return { requestId: request.requestId ?? 0, hits: [], truncated: false }
      }
      const safeLocalSessionCwd = matchesSshWorkspace(currentCwd) ? '' : currentCwd
      const allowRoots = localFileAllowRoots({
        agentDir,
        sessionCwd: safeLocalSessionCwd,
        projectRoots: listLocalProjectAllowRoots()
      })
      if (!isLocalFilePathAllowedByRoots(request.workingDirectory, allowRoots)) {
        return { requestId: request.requestId ?? 0, hits: [], truncated: false }
      }

      return searchWorkspaceFiles(request)
    }
  )

  return service
}
