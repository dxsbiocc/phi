import type {
  RemoteHostCapabilityProfile,
  RemoteHostClusterCapabilities
} from '../../../../../shared/remoteDoctorTypes'
import type {
  ClusterSchedulerKind,
  HostEnvironmentRole,
  RemoteContainerRuntime,
  RemoteController,
  RemoteHpcSettings,
  RemoteScheduler
} from '../../../../../shared/wrapperRemoteTypes'

export type ClusterPromptSurface = 'main' | 'wrapper' | 'general' | 'plan-step'

export interface ClusterExecutionEnvContext {
  readonly target: 'local' | 'remote'
  readonly role: HostEnvironmentRole
  readonly insideJob?: {
    readonly scheduler: ClusterSchedulerKind
    readonly jobId: string
  }
  readonly detectedScheduler?: ClusterSchedulerKind
  readonly schedulerStatus: 'verified' | 'degraded' | 'unknown' | 'none'
  readonly configuredScheduler?: RemoteScheduler
  readonly configuredController?: RemoteController
  readonly configuredRuntime?: RemoteContainerRuntime
  readonly configuredQueue?: string
  readonly hasConfiguredAccount?: boolean
  readonly defaultQueue?: string
  readonly queues?: readonly string[]
  readonly recommendedRuntime?: 'apptainer' | 'singularity' | 'conda' | 'docker'
  readonly recommendedController?: 'login' | 'batch'
  readonly sharedFileSystem?: boolean
  readonly moduleAvailable?: boolean
}

export interface BuildClusterExecutionEnvInput {
  readonly target: 'local' | 'remote'
  readonly capabilityProfile?: {
    readonly cluster?: RemoteHostClusterCapabilities
    readonly storage?: RemoteHostCapabilityProfile['storage']
    readonly toolchain?: Partial<RemoteHostCapabilityProfile['toolchain']>
  }
  readonly cluster?: RemoteHostClusterCapabilities
  readonly hpcSettings?: RemoteHpcSettings
}

function sanitizeAttr(value: string): string {
  return value.replace(/[^A-Za-z0-9._,@:/-]/g, '')
}

function deriveSchedulerStatus(
  cluster: RemoteHostClusterCapabilities | undefined,
  sbatchState: RemoteHostCapabilityProfile['toolchain']['sbatch']['state'] | undefined,
  moduleAvailable: boolean
): ClusterExecutionEnvContext['schedulerStatus'] {
  if (cluster?.primaryScheduler) {
    const state = cluster.schedulers[cluster.primaryScheduler]?.state
    if (state === 'available') return 'verified'
    if (state === 'degraded') return 'degraded'
  }
  if (sbatchState === 'available') return 'verified'
  if (sbatchState === 'degraded') return 'degraded'
  if (!cluster) return 'unknown'
  if (moduleAvailable && cluster.environmentRole === 'hpc-login') return 'degraded'
  return 'none'
}

export function buildClusterExecutionEnvContext(
  input: BuildClusterExecutionEnvInput
): ClusterExecutionEnvContext | undefined {
  const profile = input.capabilityProfile
  const cluster = input.cluster ?? profile?.cluster
  const moduleAvailable = profile?.toolchain?.module?.state === 'available'
  const sharedFileSystem = profile?.storage?.sharedFileSystem?.state === 'available'
  const sbatchState = profile?.toolchain?.sbatch?.state
  const detectedScheduler =
    cluster?.primaryScheduler ??
    (sbatchState === 'available' || sbatchState === 'degraded' ? 'slurm' : undefined)
  const role: HostEnvironmentRole =
    cluster?.environmentRole ??
    (detectedScheduler ? 'hpc-login' : input.target === 'remote' ? 'unknown' : 'workstation')
  const schedulerStatus = deriveSchedulerStatus(cluster, sbatchState, moduleAvailable)

  // Keep local laptop/workstation prompts clean when no HPC signals exist.
  if (
    input.target === 'local' &&
    role !== 'hpc-login' &&
    role !== 'hpc-compute' &&
    !detectedScheduler
  ) {
    return undefined
  }

  const queues = cluster?.queues?.map((q) => q.name).filter(Boolean)
  const hpc = input.hpcSettings
  return {
    target: input.target,
    role,
    ...(cluster?.insideJob ? { insideJob: cluster.insideJob } : {}),
    ...(detectedScheduler ? { detectedScheduler } : {}),
    schedulerStatus,
    ...(hpc?.scheduler ? { configuredScheduler: hpc.scheduler } : {}),
    ...(hpc?.controller ? { configuredController: hpc.controller } : {}),
    ...(hpc?.runtime ? { configuredRuntime: hpc.runtime } : {}),
    ...(hpc?.queue?.trim() ? { configuredQueue: hpc.queue.trim() } : {}),
    ...(hpc?.account?.trim() ? { hasConfiguredAccount: true } : {}),
    ...(cluster?.defaultQueue ? { defaultQueue: cluster.defaultQueue } : {}),
    ...(queues && queues.length > 0 ? { queues } : {}),
    ...(cluster?.recommendedRuntime ? { recommendedRuntime: cluster.recommendedRuntime } : {}),
    ...(cluster?.recommendedController
      ? { recommendedController: cluster.recommendedController }
      : {}),
    ...(sharedFileSystem ? { sharedFileSystem: true } : {}),
    ...(moduleAvailable ? { moduleAvailable: true } : {})
  }
}

export function formatClusterExecutionEnvBlock(
  context: ClusterExecutionEnvContext,
  surface: ClusterPromptSurface
): string {
  const attrs: string[] = [
    `target="${context.target}"`,
    `role="${context.role}"`,
    `scheduler_status="${context.schedulerStatus}"`
  ]
  if (context.detectedScheduler) {
    attrs.push(`detected_scheduler="${context.detectedScheduler}"`)
  }
  if (context.insideJob) {
    attrs.push(
      `inside_job="${context.insideJob.scheduler}:${sanitizeAttr(context.insideJob.jobId)}"`
    )
  }
  if (context.configuredScheduler) {
    attrs.push(`configured_scheduler="${context.configuredScheduler}"`)
  }
  if (context.configuredController) {
    attrs.push(`configured_controller="${context.configuredController}"`)
  }
  if (context.configuredRuntime) {
    attrs.push(`configured_runtime="${context.configuredRuntime}"`)
  }
  if (context.configuredQueue) {
    attrs.push(`configured_queue="${sanitizeAttr(context.configuredQueue)}"`)
  }
  if (context.defaultQueue) {
    attrs.push(`default_queue="${sanitizeAttr(context.defaultQueue)}"`)
  }
  if (context.queues && context.queues.length > 0) {
    attrs.push(`queues="${context.queues.slice(0, 8).map(sanitizeAttr).join(',')}"`)
  }
  if (context.recommendedRuntime) {
    attrs.push(`recommended_runtime="${context.recommendedRuntime}"`)
  }
  if (context.recommendedController) {
    attrs.push(`recommended_controller="${context.recommendedController}"`)
  }
  if (context.sharedFileSystem) {
    attrs.push('shared_fs="true"')
  }
  if (context.moduleAvailable) {
    attrs.push('module="available"')
  }

  const tag = `<phi_execution_env ${attrs.join(' ')} />`
  const rules: string[] = []
  const isHpcLogin = context.role === 'hpc-login'
  const hasClusterScheduler = Boolean(context.detectedScheduler)
  const localConfigOnHpc =
    isHpcLogin &&
    hasClusterScheduler &&
    (context.configuredScheduler === undefined || context.configuredScheduler === 'local')

  if (surface === 'main') {
    if (isHpcLogin && hasClusterScheduler) {
      rules.push(
        `This host is an HPC login node (${context.detectedScheduler}). Do not run heavy CPU/memory computation directly in shell; prefer Nextflow wrappers (\`Wrapper\`) or cluster scheduler submission.`
      )
    }
    if (
      context.recommendedController === 'batch' &&
      (context.configuredController === undefined || context.configuredController === 'login')
    ) {
      rules.push(
        'Probe recommends running the Nextflow controller as a cluster batch job (`controller="batch"`); mention this option to the user if login-node limits or kills occur.'
      )
    }
    if (hasClusterScheduler || context.schedulerStatus === 'degraded') {
      rules.push(
        'Never invent cluster partition/queue or account names; use detected/configured values or ask the user when required. Call `env_diagnose` with `topic="scheduler"` if detailed queue or module diagnostics are needed.'
      )
    }
    if (localConfigOnHpc) {
      rules.push(
        `Detected \`${context.detectedScheduler}\` on this host, while saved remote settings currently use \`scheduler="${context.configuredScheduler ?? 'local'}"\`. Mention that the user can switch the remote host scheduler in settings to dispatch Nextflow tasks to the cluster.`
      )
    }
  } else if (surface === 'wrapper') {
    rules.push(
      'Respect the detected cluster facts and saved host scheduler/controller/runtime settings; never bypass `wrapper_run` by invoking Nextflow or cluster submission commands (`sbatch`/`qsub`/`bsub`) directly in `bash`.'
    )
    if (localConfigOnHpc) {
      rules.push(
        `Note: this host is an HPC login node with \`${context.detectedScheduler}\` available, but saved host settings use \`scheduler="${context.configuredScheduler ?? 'local'}"\`. Do not hard-block lightweight test runs, but warn the caller and recommend switching the host scheduler for heavy pipelines.`
      )
    }
    if (
      context.recommendedController === 'batch' &&
      (context.configuredController === undefined || context.configuredController === 'login')
    ) {
      rules.push(
        'Probe recommends running the Nextflow controller as a cluster batch job (`controller="batch"`); mention this option to the user if login-node limits or kills occur.'
      )
    }
    if (hasClusterScheduler || context.schedulerStatus === 'degraded') {
      rules.push(
        'When reporting scheduler or environment blockers (missing account/queue, login-node controller kill, unloaded modules), cite the observed error and known cluster facts rather than guessing queue/account names.'
      )
    }
  } else {
    // general | plan-step
    if (isHpcLogin) {
      rules.push(
        'This host is an HPC login node. Restrict direct shell commands to lightweight inspection and file operations; do not run heavy CPU/memory computation directly on the login node.'
      )
    }
    if (hasClusterScheduler) {
      rules.push(
        'Never invent cluster queue/partition or account names; use detected/configured values or report what is missing.'
      )
    }
  }

  return rules.length > 0 ? `${tag}\n${rules.map((r) => `- ${r}`).join('\n')}` : tag
}
