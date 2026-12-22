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

/** Only a confirmed dead transport (or a rejected SSH identity) may drop the shared hosts. */
function releasesHosts(error: unknown): boolean {
  return error instanceof RemoteSshConnectionError || errorCodeOf(error) === 'TRANSPORT_LOST'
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
  if (
    (typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 'NOT_CONTROLLER') ||
    (error instanceof Error && /\[PHI_KERNEL:NOT_CONTROLLER\]/.test(error.message))
  ) {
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
}

export interface RemoteProjectConnectionCheckOptions {
  userInitiated?: boolean
}

export class RemoteProjectConnectionTracker {
  private readonly revisions = new Map<string, number>()

  constructor(private readonly dependencies: RemoteProjectConnectionDependencies = {}) {}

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

  private set(projectId: string, state: RemoteProjectConnectionState, revision: number): void {
    if (!this.validProject(projectId) || this.revisions.get(projectId) !== revision) return
    const setState = this.dependencies.setState ?? setRemoteProjectConnectionState
    setState(projectId, state)
  }

  /**
   * A newer operation outdates an older result, except that nothing else will end "connecting":
   * an operation that fails with its own error, such as a missing file, reports no state at all.
   */
  private settle(projectId: string, state: RemoteProjectConnectionState, revision: number): void {
    const project = (this.dependencies.getProject ?? getProject)(projectId)
    const connecting = this.currentPhase(projectId, project) === 'connecting'
    this.set(projectId, state, connecting ? this.revisions.get(projectId)! : revision)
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
    const revision = this.nextRevision(projectId)
    // A connection already known to work is verified quietly; a failure below still reports.
    if (this.currentPhase(projectId, project) !== 'reachable') {
      this.set(projectId, connectionState('connecting', '正在连接服务器'), revision)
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
      const ready = connectionState('reachable')
      this.settle(projectId, ready, revision)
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
      this.set(projectId, failed, revision)
      return failed
    }
  }

  async observe<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
    const revision = this.validProject(projectId) ? this.nextRevision(projectId) : 0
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
            revision
          )
        }
      } else {
        this.settle(projectId, connectionState('reachable'), revision)
      }
      return result
    } catch (error) {
      const failed = classifyRemoteProjectConnectionError(error)
      if (failed) {
        if (releasesHosts(error)) this.releaseHosts(projectId)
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
    this.set(
      projectId,
      classified ??
        connectionState('offline', 'SSH 连接已断开', '恢复网络后下次操作将自动重新连接。'),
      revision
    )
  }
}
