import { errorMessage } from '../../../../shared/errorCodes'
import type { WrapperManifestEngineProfile } from '../../../../shared/wrapperManifestTypes'
import type { RemoteHpcSettings } from '../../../../shared/wrapperRemoteTypes'
import type { Project } from '../../projects'
import type { ResolvedRemoteTarget } from '../remote-connection-resolver'
import { chooseWrapperTarget, type WrapperTargetDoctorSnapshot } from '../target-policy'
import type { WrapperExecutor } from '../types'
import { WRAPPER_EXECUTION_PROFILES, type WrapperExecutionProfile } from './executor'
import type { WrapperJobControl } from './job-types'
import type { NextflowLaunch } from './nextflow-launch'

/** The head process as a Slurm job is `slurm-controller`; on the login node it is `slurm` or `remote-background`. */
export function remoteExecutorName(hpc: RemoteHpcSettings | undefined): WrapperExecutor {
  if (hpc?.controller === 'sbatch') return 'slurm-controller'
  return hpc?.scheduler === 'slurm' ? 'slurm' : 'remote-background'
}

export function compositionProfiles(
  remote: boolean,
  hpc?: RemoteHpcSettings
): WrapperManifestEngineProfile[] {
  return WRAPPER_EXECUTION_PROFILES.map((runtime) => ({
    id: runtime,
    executor: remote ? 'remote' : 'local',
    ...(remote
      ? {
          scheduler: hpc?.scheduler === 'slurm' ? ('slurm' as const) : ('none' as const),
          controller:
            hpc?.controller === 'sbatch' ? ('sbatch' as const) : ('detached_ssh' as const),
          containerRuntime: runtime
        }
      : {})
  }))
}

export function requireLaunch(launch: NextflowLaunch | undefined): NextflowLaunch {
  if (!launch) throw new Error('Nextflow was not resolved for a local run')
  return launch
}

class WrapperEnvironmentBlockedError extends Error {}

export function checkedRemoteDoctor(
  value: WrapperTargetDoctorSnapshot | { blocked: string }
): WrapperTargetDoctorSnapshot {
  if ('blocked' in value) throw new WrapperEnvironmentBlockedError(value.blocked)
  return value
}

export function remoteEnvironmentCheckError(error: unknown): string {
  return error instanceof WrapperEnvironmentBlockedError
    ? error.message
    : `远程环境检查失败：${errorMessage(error)}`
}

export function assertJobControlActive(control?: WrapperJobControl): void {
  control?.signal?.throwIfAborted()
  control?.assertCurrent?.()
}

export function jobEnvironmentCheckScope(
  originSessionId?: string,
  control?: WrapperJobControl
): { runtimeSessionId?: string; signal?: AbortSignal } {
  return {
    ...(originSessionId ? { runtimeSessionId: originSessionId } : {}),
    ...(control?.signal ? { signal: control.signal } : {})
  }
}

type ProjectWrapperTargetInput = {
  project: Project
  resolved?: ResolvedRemoteTarget
  explicitTarget?: 'local' | 'remote'
  profile: WrapperExecutionProfile
  remote: boolean
  envCheckScope: { runtimeSessionId?: string; signal?: AbortSignal }
  control?: WrapperJobControl
  checkRemoteEnvironment?: (request: {
    project: Project
    resolved: ResolvedRemoteTarget
    profile: WrapperExecutionProfile
    runtimeSessionId?: string
    signal?: AbortSignal
  }) => Promise<WrapperTargetDoctorSnapshot | { blocked: string }>
}

function buildProjectPolicyInput(
  input: ProjectWrapperTargetInput
): Parameters<typeof chooseWrapperTarget>[0] {
  const { project, resolved, profile, remote } = input
  const hostProfileId = !resolved
    ? undefined
    : project.location.kind === 'ssh'
      ? project.location.hostProfileId
      : project.remoteConnections?.find((c) => c.id === resolved.connectionId)?.hostProfileId
  const remoteCandidate =
    resolved && hostProfileId
      ? {
          hostProfileId,
          hostAlias: resolved.target.connection.host,
          connectionId: resolved.connectionId,
          workspaceRoot: resolved.target.workspaceRoot,
          hpc: {
            ...resolved.target.hpc,
            scheduler: resolved.target.hpc?.scheduler ?? 'local',
            runtime: profile
          }
        }
      : undefined
  return {
    projectLocation: project.location,
    explicitTarget: input.explicitTarget,
    selectedProfileId: profile,
    resourceClass: 'standard' as const,
    profiles: compositionProfiles(remote, resolved?.target.hpc),
    remote: remoteCandidate
  }
}

function collectDoctorWarnings(doctor: WrapperTargetDoctorSnapshot | undefined): string[] {
  const tracked = new Set(['nextflow', 'java', 'runtime', 'login_controller'])
  return (
    doctor?.report.checks
      .filter((check) => check.status === 'warning' && tracked.has(check.id))
      .map((check) => `${check.message}${check.suggestion ? `；${check.suggestion}` : ''}`) ?? []
  )
}

export async function evaluateProjectWrapperTarget(
  input: ProjectWrapperTargetInput
): Promise<
  { ok: true; environmentWarnings: string[]; targetReason: string } | { ok: false; error: string }
> {
  const policyInput = buildProjectPolicyInput(input)
  const preliminary = chooseWrapperTarget(policyInput)
  if (preliminary.kind === 'blocked' && preliminary.code !== 'doctor_unavailable') {
    return { ok: false, error: preliminary.reason }
  }
  let doctor: WrapperTargetDoctorSnapshot | undefined
  if (input.resolved && input.checkRemoteEnvironment) {
    try {
      doctor = checkedRemoteDoctor(
        await input.checkRemoteEnvironment({
          project: input.project,
          resolved: input.resolved,
          profile: input.profile,
          ...input.envCheckScope
        })
      )
    } catch (error) {
      input.control?.signal?.throwIfAborted()
      return { ok: false, error: remoteEnvironmentCheckError(error) }
    }
    assertJobControlActive(input.control)
  }
  const decision = chooseWrapperTarget({ ...policyInput, doctor })
  if (decision.kind === 'blocked') return { ok: false, error: decision.reason }
  if ((decision.target === 'remote') !== input.remote) {
    return { ok: false, error: 'Wrapper 执行目标与项目策略不一致，已停止提交。' }
  }
  return {
    ok: true,
    environmentWarnings: collectDoctorWarnings(doctor),
    targetReason: decision.reason
  }
}

export function remoteRunMeta(resolved: ResolvedRemoteTarget | undefined): {
  remote?: {
    host: string
    workspaceRoot: string
    executor: WrapperExecutor
    connectionId: string
    projectId: string
    hostProfileId: string
  }
} {
  if (!resolved) return {}
  return {
    remote: {
      host: resolved.target.connection.host,
      workspaceRoot: resolved.target.workspaceRoot,
      executor: remoteExecutorName(resolved.target.hpc),
      connectionId: resolved.connectionId,
      projectId: resolved.projectId,
      hostProfileId: resolved.hostProfileId
    }
  }
}
