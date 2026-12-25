import { errorCodeOf } from '../../shared/errorCodes'
import type { RemoteProjectConnectionState } from '../../shared/projectLocation'
import {
  getProject,
  getRemoteProjectConnectionState,
  setRemoteProjectConnectionState,
  type Project
} from './projects'
import {
  RemoteProjectRootChangedError,
  resolveRemoteWorkspacePath
} from './remote-workspace-boundary'
import { findPhiSessionById, type PhiSessionManifest } from './session/session-store'
import { RemoteSshConnectionError } from './wrappers/remote-ssh-diagnostics'
import { redactSensitiveText } from './redaction'
import { remoteWorkspaceHosts } from './workspace-host/remote-registry'

function connectionState(
  phase: RemoteProjectConnectionState['phase'],
  message?: string,
  suggestion?: string
): RemoteProjectConnectionState {
  return {
    phase,
    ...(message ? { message } : {}),
    ...(suggestion ? { suggestion } : {}),
    checkedAt: new Date().toISOString()
  }
}

function isPlainReachable(state: RemoteProjectConnectionState | undefined): boolean {
  return (
    state?.phase === 'reachable' &&
    state.message === undefined &&
    state.suggestion === undefined &&
    state.startupProgress === undefined
  )
}

/** Only a confirmed dead transport (or a rejected SSH identity) may drop the shared hosts. */
function releasesHosts(error: unknown): boolean {
  return error instanceof RemoteSshConnectionError || errorCodeOf(error) === 'TRANSPORT_LOST'
}

export function isNotControllerError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth += 1) {
    if (
      typeof current === 'object' &&
      (current as { code?: unknown }).code === 'NOT_CONTROLLER'
    ) {
      return true
    }
    if (current instanceof Error && /\[PHI_KERNEL:NOT_CONTROLLER\]/.test(current.message)) {
      return true
    }
    current =
      typeof current === 'object' ? (current as { cause?: unknown }).cause : undefined
  }
  return false
}

/** Only transport/root failures change the shared connection state; a missing file does not. */
export function classifyRemoteProjectConnectionError(
  error: unknown
): RemoteProjectConnectionState | null {
  if (error instanceof RemoteSshConnectionError) {
    const diagnosis = error.diagnosis
    const phase =
      error.code === 'host_key_changed' ||
      error.code === 'host_key_unknown' ||
      error.code === 'host_key_unverified'
        ? 'identity_failed'
        : error.code === 'authentication_failed'
          ? 'authentication_failed'
          : error.code === 'configuration_invalid' || error.code === 'ssh_missing'
            ? 'configuration_failed'
            : 'offline'
    return connectionState(phase, diagnosis.message, diagnosis.suggestion)
  }
  if (isNotControllerError(error)) {
    return connectionState(
      'offline',
      '远程内核已被另一个连接接管',
      '若需在此窗口继续控制，请重新连接并同步最新状态。'
    )
  }
  if (errorCodeOf(error) === 'TRANSPORT_LOST') {
    return connectionState(
      'offline',
      'SSH 连接中断或超时',
      '检查网络和服务器后重试读取；写入或命令结果未知时先到服务器核对。'
    )
  }
  if (error instanceof RemoteProjectRootChangedError) {
    return connectionState(
      'permission_failed',
      '远程项目目录已变化或不可访问',
      '检查服务器上的项目目录和访问权限。'
    )
  }
  return null
}

export interface RemoteProjectConnectionDependencies {
  getProject?: (id: string) => Project | undefined
  getManifest?: (id: string) => PhiSessionManifest | null
  setState?: (id: string, state: RemoteProjectConnectionState) => void
  resolvePath?: typeof resolveRemoteWorkspacePath
  releaseProjectHosts?: (projectId: string) => void
  /**
   * Called on an explicit user-initiated Reconnect after SSH reachability succeeds.
   * Evicts any superseded kernel execution host and invalidates interrupted cached
   * sessions sharing that SSH host so the next prompt cleanly reclaims control.
   */
  reclaimRemoteHost?: (hostProfileId: string) => Promise<void> | void
}

export interface RemoteProjectConnectionCheckOptions {
  userInitiated?: boolean
}

export class RemoteProjectConnectionTracker {
  private readonly revisions = new Map<string, number>()
  /**
   * Projects whose shared remote kernel controller was superseded (`NOT_CONTROLLER`).
   * Background workspace SSH checks/observations must not erase this state — only an
   * explicit user-initiated Reconnect or a fresh kernel controller connection clears it.
   */
  private readonly supersededProjects = new Map<
    string,
    { readonly hostProfileId: string; readonly state: RemoteProjectConnectionState }
  >()

  constructor(private readonly dependencies: RemoteProjectConnectionDependencies = {}) {}

  private projectFor(projectId: string): Project | undefined {
    return (this.dependencies.getProject ?? getProject)(projectId)
  }

  private markSuperseded(projectId: string, state: RemoteProjectConnectionState): void {
    const project = this.projectFor(projectId)
    if (project?.location.kind !== 'ssh') return
    this.supersededProjects.set(projectId, {
      hostProfileId: project.location.hostProfileId,
      state
    })
  }

  private snapshotSupersededHost(
    hostProfileId: string
  ): Map<string, { readonly hostProfileId: string; readonly state: RemoteProjectConnectionState }> {
    const snapshot = new Map<
      string,
      { readonly hostProfileId: string; readonly state: RemoteProjectConnectionState }
    >()
    for (const [projectId, entry] of this.supersededProjects.entries()) {
      if (entry.hostProfileId === hostProfileId) snapshot.set(projectId, entry)
    }
    return snapshot
  }

  private clearSupersededHost(
    hostProfileId: string,
    ready: RemoteProjectConnectionState,
    primaryProjectId?: string,
    expectedEntries?: ReadonlyMap<
      string,
      { readonly hostProfileId: string; readonly state: RemoteProjectConnectionState }
    >
  ): void {
    for (const [projectId, entry] of [...this.supersededProjects.entries()]) {
      if (entry.hostProfileId !== hostProfileId) continue
      // If a newer NOT_CONTROLLER arrived while an async Reconnect was in flight, never clobber it.
      if (expectedEntries && expectedEntries.get(projectId) !== entry) continue
      this.supersededProjects.delete(projectId)
      if (projectId === primaryProjectId) continue
      const revision = this.nextRevision(projectId)
      this.set(projectId, ready, revision)
    }
  }

  private releaseHosts(projectId: string): void {
    const release =
      this.dependencies.releaseProjectHosts ?? ((id) => remoteWorkspaceHosts.releaseProject(id))
    release(projectId)
  }

  // getProject reads the record on disk, which has no connection state; the live state is in memory.
  private currentPhase(projectId: string, project: Project | undefined): string | undefined {
    return (getRemoteProjectConnectionState(projectId) ?? project?.remoteConnection)?.phase
  }

  private nextRevision(projectId: string): number {
    const revision = (this.revisions.get(projectId) ?? 0) + 1
    this.revisions.set(projectId, revision)
    return revision
  }

  private validProject(projectId: string): boolean {
    return (this.dependencies.getProject ?? getProject)(projectId)?.location.kind === 'ssh'
  }

  private set(
    projectId: string,
    state: RemoteProjectConnectionState,
    revision: number,
    knownProject?: Project
  ): void {
    const valid = knownProject
      ? knownProject.location.kind === 'ssh'
      : this.validProject(projectId)
    if (!valid || this.revisions.get(projectId) !== revision) return
    const setState = this.dependencies.setState ?? setRemoteProjectConnectionState
    setState(projectId, state)
  }

  /**
   * A newer operation outdates an older result, except that nothing else will end "connecting":
   * an operation that fails with its own error, such as a missing file, reports no state at all.
   */
  private settle(
    projectId: string,
    state: RemoteProjectConnectionState,
    revision: number,
    knownProject?: Project
  ): void {
    const project = knownProject ?? this.projectFor(projectId)
    const connecting = this.currentPhase(projectId, project) === 'connecting'
    this.set(projectId, state, connecting ? this.revisions.get(projectId)! : revision, project)
  }

  private ownedRemoteProject(sessionId: string, projectId: string): Project {
    const manifest = (this.dependencies.getManifest ?? findPhiSessionById)(sessionId)
    const project = (this.dependencies.getProject ?? getProject)(projectId)
    if (
      !manifest ||
      !project ||
      project.location.kind !== 'ssh' ||
      manifest.projectId !== projectId ||
      manifest.projectLocation?.kind !== 'ssh'
    ) {
      throw new Error('远程项目会话归属无效')
    }
    return project
  }

  async check(
    sessionId: string,
    projectId: string,
    options: RemoteProjectConnectionCheckOptions = {}
  ): Promise<RemoteProjectConnectionState> {
    const project = this.ownedRemoteProject(sessionId, projectId)
    const superseded = this.supersededProjects.get(projectId)
    if (!options.userInitiated && superseded) {
      return superseded.state
    }
    const revision = this.nextRevision(projectId)
    const supersededSnapshot =
      options.userInitiated && project.location.kind === 'ssh'
        ? this.snapshotSupersededHost(project.location.hostProfileId)
        : undefined
    // A connection already known to work is verified quietly; a failure below still reports.
    if (this.currentPhase(projectId, project) !== 'reachable') {
      this.set(projectId, connectionState('connecting', '正在连接服务器'), revision, project)
    }
    try {
      await (this.dependencies.resolvePath ?? resolveRemoteWorkspacePath)(
        {
          sessionId,
          projectId,
          path: '.',
          mode: 'existing'
        },
        options.userInitiated ? { userInitiated: true } : {}
      )
      if (options.userInitiated && project.location.kind === 'ssh') {
        await this.dependencies.reclaimRemoteHost?.(project.location.hostProfileId)
      }
      const ready = connectionState('reachable')
      if (options.userInitiated && project.location.kind === 'ssh') {
        this.clearSupersededHost(
          project.location.hostProfileId,
          ready,
          projectId,
          supersededSnapshot
        )
      }
      // If a brand-new NOT_CONTROLLER arrived while Reconnect was awaiting, keep it intact.
      const currentSuperseded = this.supersededProjects.get(projectId)
      if (currentSuperseded) {
        return currentSuperseded.state
      }
      this.settle(projectId, ready, revision, project)
      return ready
    } catch (error) {
      if (releasesHosts(error)) this.releaseHosts(projectId)
      const failed =
        classifyRemoteProjectConnectionError(error) ??
        connectionState(
          'configuration_failed',
          '远程项目连接检查失败',
          error instanceof Error
            ? redactSensitiveText(error.message)
                .replace(/[\r\n\0]/g, ' ')
                .slice(0, 200)
            : '请重试；若仍失败，请查看 Phi 日志。'
        )
      if (isNotControllerError(error)) this.markSuperseded(projectId, failed)
      this.set(projectId, failed, revision)
      return failed
    }
  }

  async observe<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
    const project = this.projectFor(projectId)
    const isSsh = project?.location.kind === 'ssh'
    const revision = isSsh ? this.nextRevision(projectId) : 0
    try {
      const result = await operation()
      if (
        result &&
        typeof result === 'object' &&
        'status' in result &&
        result.status === 'unknown'
      ) {
        const reason = 'reason' in result ? result.reason : undefined
        if (reason !== 'cancelled') {
          this.releaseHosts(projectId)
          this.set(
            projectId,
            connectionState(
              'offline',
              'SSH 回执中断，操作结果未知',
              '先到服务器核对结果；不要自动重发写入或提交命令。'
            ),
            revision,
            project
          )
        }
      } else if (isSsh && !this.supersededProjects.has(projectId)) {
        // Fast path: when already plain reachable (and no custom setState observer is injected),
        // skip redundant state-write + IPC broadcast churn on every remote file/stat operation.
        const current = getRemoteProjectConnectionState(projectId)
        if (this.dependencies.setState || !isPlainReachable(current)) {
          this.settle(projectId, connectionState('reachable'), revision, project)
        }
      }
      return result
    } catch (error) {
      const failed = classifyRemoteProjectConnectionError(error)
      if (failed) {
        if (releasesHosts(error)) this.releaseHosts(projectId)
        if (isNotControllerError(error)) this.markSuperseded(projectId, failed)
        this.set(projectId, failed, revision)
      }
      throw error
    }
  }

  noteRemoteRunLost(projectId: string): void {
    const revision = this.validProject(projectId) ? this.nextRevision(projectId) : 0
    this.releaseHosts(projectId)
    this.set(
      projectId,
      connectionState(
        'offline',
        '远程作业状态暂时无法确认',
        '恢复连接后重新查看作业状态；不要重复提交。'
      ),
      revision
    )
  }

  noteHostDisconnected(projectId: string, error?: unknown): void {
    if (!this.validProject(projectId)) return
    const revision = this.nextRevision(projectId)
    this.releaseHosts(projectId)
    const classified = error ? classifyRemoteProjectConnectionError(error) : null
    const nextState =
      classified ??
      connectionState('offline', 'SSH 连接已断开', '恢复网络后下次操作将自动重新连接。')
    if (error && isNotControllerError(error)) {
      this.markSuperseded(projectId, nextState)
    }
    this.set(projectId, nextState, revision)
  }

  noteHostConnected(hostProfileId: string): void {
    if (!hostProfileId) return
    this.clearSupersededHost(hostProfileId, connectionState('reachable'))
  }
}
