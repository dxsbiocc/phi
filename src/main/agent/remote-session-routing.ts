import type {
  PlanRunFinishedEvent,
  PlanRunTimelineSnapshot,
  ResearchPlanPausedEvent
} from '../../shared/planRunTypes'
import type { RemoteSkillSyncNotice } from '../../shared/remoteSkillSyncNotice'
import type { Project } from './projects'
import type { SessionRunnerRegistry } from './session/session-runner-registry'
import { createRuntimeSessionManager, type RuntimeSessionManager } from './runtime/runtime-adapter'
import { phiOnlySessionPath } from './session/sessions'
import {
  getPhiEngine,
  installKernelSessionRouting,
  reclaimSupersededRemoteKernelHost
} from './engine/in-process-engine'
import { isNotControllerError } from './remote-project-connection'
import type { DesktopMcpAdapter } from './engine/rpc/desktop-mcp-types'
import type { RemoteStartupDiagnosticSink } from './engine/rpc/remote-startup-diagnostics'
import { resolveRemoteWorkspaceHostBinding } from './remote-workspace-boundary'
import { openRemoteRuntimeWorkspace } from './remote-runtime/workspace'
import { createAppKernelSessionLaunchers } from './app-kernel-session-launchers'
import { getPhiAgentDir } from './runtime-paths'
import {
  advancePolicySnapshotVersionFloor,
  buildSessionToolPolicySnapshot,
  currentPolicySnapshotVersion,
  installLiveSessionPolicyListeners
} from './session/session-policy-snapshot'

export interface AppRemoteDesktopResources {
  readonly desktopMcp?: DesktopMcpAdapter
  close?(): void | Promise<void>
}

/** Phi locators are handed to the kernel history planner, never opened as desktop journals. */
export function createAppRemoteSessionManager(
  cwd: string,
  phiSessionId: string,
  resume: boolean
): RuntimeSessionManager {
  const manager = createRuntimeSessionManager(cwd)
  if (resume) {
    manager.kind = 'open'
    manager.path = phiOnlySessionPath(phiSessionId)
  }
  return manager
}

export interface AppRemoteSessionRoutingOptions {
  startupDiagnostics?: RemoteStartupDiagnosticSink
  runners: SessionRunnerRegistry
  appPaths(): {
    appPath: string
    resourcesPath: string
    isPackaged: boolean
    version?: string
    userDataPath?: string
  }
  configuredRoot(project: Project): string
  onRemoteSkillSyncNotice?(phiSessionId: string, notice: RemoteSkillSyncNotice): void
  onPlanRunFinished?(phiSessionId: string, event: PlanRunFinishedEvent): void
  onHostDisconnected?: import('./engine/kernel-session-support').KernelSessionFactoryOptions['onHostDisconnected']
  onHostConnected?: import('./engine/kernel-session-support').KernelSessionFactoryOptions['onHostConnected']
  onResearchPlanUpdate?(
    phiSessionId: string,
    runId: string,
    pause?: ResearchPlanPausedEvent,
    snapshot?: PlanRunTimelineSnapshot
  ): void
  loadDesktopTools?(
    identity: {
      runtimeSessionId: string
      sessionId: string
      projectId: string
      cwd: string
      resourceCwd: string
      excludedMcpServerNames?: readonly string[]
    },
    signal: AbortSignal
  ): Promise<AppRemoteDesktopResources>
}

export interface AppRemoteSessionRoutingDependencies {
  resolveBinding?: typeof resolveRemoteWorkspaceHostBinding
  openWorkspace?: typeof openRemoteRuntimeWorkspace
  getProject?: (projectId: string) => Project | undefined
  openModelProxy?: (
    params: import('./engine/types').PhiSessionCreateParams,
    target: {
      remote: NonNullable<import('./engine/types').PhiSessionCreateParams['remoteProject']>
      binding: ReturnType<typeof resolveRemoteWorkspaceHostBinding>
      session: Awaited<
        ReturnType<ReturnType<typeof resolveRemoteWorkspaceHostBinding>['config']['connect']>
      >
    },
    signal: AbortSignal
  ) => Promise<{
    gateway: {
      localPort: number
      bearerToken: string
      models: import('../../shared/kernel-protocol').ModelAccessConfigureParams['models']
      cursor?: { localPort: number; bearerToken: string }
      closed?: Promise<void>
      close(): Promise<void>
    }
    tunnel: import('./wrappers/remote-ssh-session').RemoteReverseTunnel
    cursorTunnel: import('./wrappers/remote-ssh-session').RemoteReverseTunnel | undefined
  }>
  launchRemoteKernel?: typeof import('./engine/kernel-client/remote').launchRemoteKernel
  reattachRemoteKernel?: typeof import('./engine/kernel-client/remote').reattachRemoteKernel
}

export function installAppRemoteSessionRouting(
  options: AppRemoteSessionRoutingOptions,
  dependencies: AppRemoteSessionRoutingDependencies = {}
): () => void {
  const kernelInstall = createAppKernelSessionLaunchers(options, dependencies)
  const removePolicyListeners = installLiveSessionPolicyListeners()
  const removeKernel = installKernelSessionRouting({
    launchLocal: kernelInstall.launchLocal,
    launchRemote: kernelInstall.launchRemote,
    localAgentDir: getPhiAgentDir,
    hostCapabilities: kernelInstall.hostCapabilities,
    configureClient: kernelInstall.configureClient,
    buildPolicySnapshot: buildSessionToolPolicySnapshot,
    currentPolicyVersion: currentPolicySnapshotVersion,
    advancePolicyVersionFloor: advancePolicySnapshotVersionFloor,
    ...(options.onPlanRunFinished ? { onPlanRunFinished: options.onPlanRunFinished } : {}),
    ...(options.onHostDisconnected ? { onHostDisconnected: options.onHostDisconnected } : {}),
    ...(options.onHostConnected ? { onHostConnected: options.onHostConnected } : {}),
    onResearchPlanUpdate: options.onResearchPlanUpdate,
    onDiagnostic: (error) =>
      options.startupDiagnostics?.({
        phiSessionId: 'kernel-host',
        status: 'failed',
        totalMs: 0,
        steps: [
          {
            step: `kernel_host:${error.name}`,
            durationMs: 0,
            remoteCommands: 0,
            channels: {}
          }
        ]
      })
  })
  return () => {
    removePolicyListeners()
    removeKernel()
    void kernelInstall.close()
  }
}

export function createRemoteStartupDiagnostics(
  writeLog: (entry: { event: string; sessionId: string; metadata: Record<string, unknown> }) => void
): NonNullable<AppRemoteSessionRoutingOptions['startupDiagnostics']> {
  return ({ phiSessionId, status, totalMs, steps }) => {
    if (status === 'ready' && process.env.PHI_REMOTE_STARTUP_DIAGNOSTICS !== '1') return
    writeLog({
      event: 'remote_session_startup_profile',
      sessionId: phiSessionId,
      metadata: { status, totalMs, steps }
    })
  }
}

export function createRemoteHostConnectionHandlers(options: {
  noteHostDisconnected: (projectId: string, error?: Error) => void
  noteHostConnected: (hostProfileId: string) => void
  invalidateRemoteHostSessions: (
    hostProfileId: string,
    filter?: { onlyMatching?: (result: { session: { runtimeSessionId: string } }) => boolean }
  ) => Promise<unknown>
}): {
  onHostDisconnected: NonNullable<AppRemoteSessionRoutingOptions['onHostDisconnected']>
  onHostConnected: NonNullable<AppRemoteSessionRoutingOptions['onHostConnected']>
  reclaimRemoteHost: (hostProfileId: string) => Promise<void>
} {
  return {
    onHostDisconnected: ({ projectIds, error }) =>
      projectIds.forEach((id) => options.noteHostDisconnected(id, error)),
    onHostConnected: ({ hostKey }) => {
      if (!hostKey.startsWith('ssh:')) return
      const hostProfileId = hostKey.slice(4)
      options.noteHostConnected(hostProfileId)
      void options
        .invalidateRemoteHostSessions(hostProfileId, {
          onlyMatching: (result) =>
            isNotControllerError(
              getPhiEngine().sessions.interruption?.(result.session.runtimeSessionId)
            )
        })
        .catch(() => undefined)
    },
    reclaimRemoteHost: async (hostProfileId) => {
      await reclaimSupersededRemoteKernelHost(hostProfileId)
      await options.invalidateRemoteHostSessions(hostProfileId)
    }
  }
}
