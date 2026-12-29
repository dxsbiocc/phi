import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import {
  isSameRemoteConnectionPresentation,
  type RemoteProjectConnectionChange
} from '../../shared/projectLocation'
import type { PermissionMode, Project, ProjectRemoteConnection, ThinkingLevel } from './types'
import { appCopy } from './lib/appCopy'

export function applyRemoteProjectConnectionChange(
  projects: Project[],
  change: RemoteProjectConnectionChange
): Project[] {
  let changed = false
  const next = projects.map((project) => {
    if (project.id !== change.projectId || project.location.kind !== 'ssh') return project
    if (
      project.remoteReachability === change.state.phase &&
      isSameRemoteConnectionPresentation(project.remoteConnection, change.state)
    ) {
      return project
    }
    changed = true
    return {
      ...project,
      remoteConnection: change.state,
      remoteReachability: change.state.phase
    }
  })
  return changed ? next : projects
}

export type ProjectsState = {
  projects: Project[]
  setProjects: (projects: Project[] | ((prev: Project[]) => Project[])) => void
  projectsRef: MutableRefObject<Project[]>
  /** Replaces one project after a settings panel saved it through its own IPC call. */
  onProjectUpdated: (project: Project) => void
  onProjectsUpdated: (updated: readonly Project[]) => void
  updatingPermissionProjectId: string | null
  updatingRemoteProjectId: string | null
  refreshProjects: () => Promise<void>
  onReorderProjects: (orderedIds: string[]) => Promise<void>
  onUpdateProjectPermissionMode: (
    projectId: string,
    permissionMode: PermissionMode
  ) => Promise<void>
  onUpdateProjectDefaults: (
    projectId: string,
    defaults: {
      defaultModel?: { providerId: string; modelId: string } | null
      defaultThinkingLevel?: ThinkingLevel | null
    }
  ) => Promise<void>
  onUpdateProjectRemoteConnection: (
    projectId: string,
    connectionId: string,
    patch: ProjectRemoteConnection | null
  ) => Promise<void>
  onUpdateProjectRemoteDefaults: (
    projectId: string,
    defaults: {
      defaultRemoteConnectionId?: string | null
      remoteWorkspaceRoot?: string | null
    }
  ) => Promise<void>
}

export function useProjects(
  showSnackbarError: (error: unknown, fallback: string) => void
): ProjectsState {
  const [projects, setProjects] = useState<Project[]>([])
  const projectsRef = useRef<Project[]>([])
  const [updatingPermissionProjectId, setUpdatingPermissionProjectId] = useState<string | null>(
    null
  )
  const [updatingRemoteProjectId, setUpdatingRemoteProjectId] = useState<string | null>(null)

  useEffect(() => {
    projectsRef.current = projects
  }, [projects])

  useEffect(
    () =>
      window.api.onRemoteProjectConnectionChanged((change) => {
        setProjects((current) => {
          const next = applyRemoteProjectConnectionChange(current, change)
          projectsRef.current = next
          return next
        })
      }),
    []
  )

  const projectsRequestSeqRef = useRef(0)

  const refreshProjects = useCallback(async (): Promise<void> => {
    const seq = ++projectsRequestSeqRef.current
    const list = await window.api.listProjects()
    if (seq !== projectsRequestSeqRef.current) return
    projectsRef.current = list
    setProjects(list)
  }, [])

  const onReorderProjects = useCallback(
    async (orderedIds: string[]): Promise<void> => {
      const previous = projectsRef.current
      if (previous.length <= 1) return
      const previousOrder = previous.map((project) => project.id)
      const seq = ++projectsRequestSeqRef.current
      const byId = new Map(previous.map((project) => [project.id, project]))
      const seen = new Set<string>()
      const optimistic: Project[] = []
      for (const id of orderedIds) {
        if (seen.has(id)) continue
        const project = byId.get(id)
        if (!project) continue
        seen.add(id)
        optimistic.push(project)
      }
      for (const project of previous) {
        if (!seen.has(project.id)) optimistic.push(project)
      }
      const nextOptimistic = optimistic.map((project, index) => ({ ...project, sortOrder: index }))
      projectsRef.current = nextOptimistic
      setProjects(nextOptimistic)

      try {
        const persisted = await window.api.reorderProjects(orderedIds)
        if (seq !== projectsRequestSeqRef.current) return
        projectsRef.current = persisted
        setProjects(persisted)
      } catch (error) {
        if (seq === projectsRequestSeqRef.current) {
          const currentById = new Map(projectsRef.current.map((project) => [project.id, project]))
          const restored: Project[] = []
          for (const id of previousOrder) {
            const current = currentById.get(id)
            if (current) restored.push(current)
          }
          for (const project of projectsRef.current) {
            if (!previousOrder.includes(project.id)) restored.push(project)
          }
          const rolledBack = restored.map((project, index) => ({ ...project, sortOrder: index }))
          projectsRef.current = rolledBack
          setProjects(rolledBack)
        }
        showSnackbarError(error, appCopy.reorderProjectsFailed)
      }
    },
    [showSnackbarError]
  )

  const onUpdateProjectPermissionMode = useCallback(
    async (projectId: string, permissionMode: PermissionMode): Promise<void> => {
      setUpdatingPermissionProjectId(projectId)
      try {
        const project = await window.api.updateProjectPermissionMode(projectId, permissionMode)
        setProjects((prev) => prev.map((item) => (item.id === project.id ? project : item)))
      } finally {
        setUpdatingPermissionProjectId(null)
      }
    },
    []
  )

  const onUpdateProjectDefaults = useCallback(
    async (
      projectId: string,
      defaults: {
        defaultModel?: { providerId: string; modelId: string } | null
        defaultThinkingLevel?: ThinkingLevel | null
      }
    ): Promise<void> => {
      setUpdatingPermissionProjectId(projectId)
      try {
        const project = await window.api.updateProjectDefaults(projectId, defaults)
        setProjects((prev) => prev.map((item) => (item.id === project.id ? project : item)))
      } catch (error) {
        showSnackbarError(error, appCopy.updateProjectModelFailed)
      } finally {
        setUpdatingPermissionProjectId(null)
      }
    },
    [showSnackbarError]
  )

  const onUpdateProjectRemoteConnection = useCallback(
    async (
      projectId: string,
      connectionId: string,
      patch: ProjectRemoteConnection | null
    ): Promise<void> => {
      setUpdatingRemoteProjectId(projectId)
      try {
        const project = await window.api.updateProjectRemoteConnection(
          projectId,
          connectionId,
          patch
        )
        setProjects((prev) => prev.map((item) => (item.id === project.id ? project : item)))
      } catch (error) {
        showSnackbarError(error, appCopy.updateRemoteConnectionFailed)
        throw error
      } finally {
        setUpdatingRemoteProjectId(null)
      }
    },
    [showSnackbarError]
  )

  const onUpdateProjectRemoteDefaults = useCallback(
    async (
      projectId: string,
      defaults: {
        defaultRemoteConnectionId?: string | null
        remoteWorkspaceRoot?: string | null
      }
    ): Promise<void> => {
      setUpdatingRemoteProjectId(projectId)
      try {
        const project = await window.api.updateProjectRemoteDefaults(projectId, defaults)
        setProjects((prev) => prev.map((item) => (item.id === project.id ? project : item)))
      } catch (error) {
        showSnackbarError(error, appCopy.updateRemoteDefaultsFailed)
        throw error
      } finally {
        setUpdatingRemoteProjectId(null)
      }
    },
    [showSnackbarError]
  )

  const onProjectUpdated = useCallback((project: Project): void => {
    setProjects((prev) => prev.map((item) => (item.id === project.id ? project : item)))
  }, [])

  const onProjectsUpdated = useCallback((updated: readonly Project[]): void => {
    if (updated.length === 0) return
    const byId = new Map(updated.map((project) => [project.id, project]))
    setProjects((prev) => prev.map((item) => byId.get(item.id) ?? item))
  }, [])

  return {
    projects,
    setProjects,
    onProjectUpdated,
    onProjectsUpdated,
    projectsRef,
    updatingPermissionProjectId,
    updatingRemoteProjectId,
    refreshProjects,
    onReorderProjects,
    onUpdateProjectPermissionMode,
    onUpdateProjectDefaults,
    onUpdateProjectRemoteConnection,
    onUpdateProjectRemoteDefaults
  }
}
