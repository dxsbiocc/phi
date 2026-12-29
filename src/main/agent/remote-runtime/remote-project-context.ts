import type { SessionState } from '../../app-state/session-state'
import type { SessionResolution } from '../../session-runtime/session-resolution'
import { isRemoteProjectAnchorPath } from '../remote-project-anchor'
import type { RemoteProjectSkillContext } from '../content/remote-project-skill-service'
import { findSshProjectByCwd, getProject, type Project } from '../projects'

export interface RemoteProjectContextServices {
  getProject: typeof getProject
  findSshProjectByCwd?: typeof findSshProjectByCwd
  isRemoteProjectAnchorPath: typeof isRemoteProjectAnchorPath
}

const defaultServices: RemoteProjectContextServices = {
  getProject,
  findSshProjectByCwd,
  isRemoteProjectAnchorPath
}

export interface RemoteProjectContextDeps {
  sessionState: Pick<SessionState, 'sessionKey' | 'sessionPath' | 'cwd'>
  sessionResolution: Pick<SessionResolution, 'findPhiManifestForSession'>
  agentDir: string
  services?: RemoteProjectContextServices
}

export interface RemoteProjectSkillRunHint {
  readonly phiSessionId?: string
  readonly projectId?: string
}

export interface RemoteProjectContext {
  currentRemoteAnalysisProject: (
    targetCwd: string
  ) => { project: Project; sessionId: string } | null
  isRemoteResourceScope: (cwd?: string) => boolean
  remoteSkillProjectContext: (
    cwd?: string,
    run?: RemoteProjectSkillRunHint
  ) => RemoteProjectSkillContext
}

function resolveExplicitRunProject(
  services: RemoteProjectContextServices,
  agentDir: string,
  target: string,
  run?: RemoteProjectSkillRunHint
): RemoteProjectSkillContext | null {
  if (!run?.projectId) return null
  const explicitProject = services.getProject(run.projectId)
  if (explicitProject?.location.kind !== 'ssh') return null
  return {
    sessionId: run.phiSessionId ?? `project:${explicitProject.id}`,
    projectId: explicitProject.id,
    cwd: target,
    agentDir
  }
}

export function createRemoteProjectContext(deps: RemoteProjectContextDeps): RemoteProjectContext {
  const services = deps.services ?? defaultServices

  const currentRemoteAnalysisProject: RemoteProjectContext['currentRemoteAnalysisProject'] = (
    targetCwd
  ) => {
    const manifest = deps.sessionResolution.findPhiManifestForSession(
      deps.sessionState.sessionKey,
      deps.sessionState.sessionPath,
      deps.sessionState.cwd
    )
    const project = manifest?.projectId ? services.getProject(manifest.projectId) : undefined
    if (!manifest || !project || project.location.kind !== 'ssh') return null
    const accepted = new Set([
      manifest.cwd,
      project.workingDirectory,
      project.location.remoteRoot,
      project.location.canonicalRoot
    ])
    return accepted.has(targetCwd) ? { project, sessionId: manifest.sessionId } : null
  }

  const isRemoteResourceScope: RemoteProjectContext['isRemoteResourceScope'] = (cwd) => {
    return (
      services.isRemoteProjectAnchorPath(deps.sessionState.cwd, deps.agentDir) ||
      (typeof cwd === 'string' && services.isRemoteProjectAnchorPath(cwd, deps.agentDir))
    )
  }

  const resolveActiveForegroundRemote = (
    cwd: string | undefined,
    target: string
  ): { project: Project; sessionId: string } | null => {
    const direct = currentRemoteAnalysisProject(target)
    if (direct) return direct
    if (cwd !== undefined && cwd !== deps.sessionState.cwd) return null
    return currentRemoteAnalysisProject(deps.sessionState.cwd)
  }

  const remoteSkillProjectContext: RemoteProjectContext['remoteSkillProjectContext'] = (
    cwd,
    run
  ) => {
    const target = cwd ?? deps.sessionState.cwd
    const explicit = resolveExplicitRunProject(services, deps.agentDir, target, run)
    if (explicit) return explicit
    const remote = resolveActiveForegroundRemote(cwd, target)
    if (remote) {
      return {
        sessionId: run?.phiSessionId ?? remote.sessionId,
        projectId: remote.project.id,
        cwd: target,
        agentDir: deps.agentDir
      }
    }
    const lookupProject = services.findSshProjectByCwd ?? findSshProjectByCwd
    const matchedProject = lookupProject(target, deps.agentDir)
    if (matchedProject) {
      return {
        sessionId: run?.phiSessionId ?? `project:${matchedProject.id}`,
        projectId: matchedProject.id,
        cwd: target,
        agentDir: deps.agentDir
      }
    }
    throw new Error('远程项目 Skill 请求缺少有效的当前项目会话')
  }

  return {
    currentRemoteAnalysisProject,
    isRemoteResourceScope,
    remoteSkillProjectContext
  }
}
