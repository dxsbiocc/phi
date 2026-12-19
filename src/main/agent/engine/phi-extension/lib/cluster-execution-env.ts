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

function buildHpcConfigFields(
  hpc: RemoteHpcSettings | undefined
): Partial<ClusterExecutionEnvContext> {
  if (!hpc) return {}
  return {
    ...(hpc.scheduler ? { configuredScheduler: hpc.scheduler } : {}),
    ...(hpc.controller ? { configuredController: hpc.controller } : {}),
    ...(hpc.runtime ? { configuredRuntime: hpc.runtime } : {}),
    ...(hpc.queue?.trim() ? { configuredQueue: hpc.queue.trim() } : {}),
    ...(hpc.account?.trim() ? { hasConfiguredAccount: true } : {})
  }
}

function buildClusterProbeFields(
  cluster: RemoteHostClusterCapabilities | undefined
): Partial<ClusterExecutionEnvContext> {
  if (!cluster) return {}
  const queues = cluster.queues?.map((q) => q.name).filter(Boolean)
  return {
    ...(cluster.insideJob ? { insideJob: cluster.insideJob } : {}),
    ...(cluster.defaultQueue ? { defaultQueue: cluster.defaultQueue } : {}),
    ...(queues && queues.length > 0 ? { queues } : {}),
    ...(cluster.recommendedRuntime ? { recommendedRuntime: cluster.recommendedRuntime } : {}),
    ...(cluster.recommendedController
      ? { recommendedController: cluster.recommendedController }
      : {})
  }
}

function resolveDetectedScheduler(
  cluster: RemoteHostClusterCapabilities | undefined,
  sbatchState: RemoteHostCapabilityProfile['toolchain']['sbatch']['state'] | undefined
): ClusterSchedulerKind | undefined {
  if (cluster?.primaryScheduler) return cluster.primaryScheduler
  return sbatchState === 'available' || sbatchState === 'degraded' ? 'slurm' : undefined
}

function resolveHostRole(
  cluster: RemoteHostClusterCapabilities | undefined,
  detectedScheduler: ClusterSchedulerKind | undefined,
  target: 'local' | 'remote'
): HostEnvironmentRole {
  if (cluster?.environmentRole) return cluster.environmentRole
  if (detectedScheduler) return 'hpc-login'
  return target === 'remote' ? 'unknown' : 'workstation'
}

function isLocalNonHpc(
  target: 'local' | 'remote',
  role: HostEnvironmentRole,
  detectedScheduler: ClusterSchedulerKind | undefined
): boolean {
  return target === 'local' && role !== 'hpc-login' && role !== 'hpc-compute' && !detectedScheduler
}

function buildProfileFlagFields(
  sharedFileSystem: boolean,
  moduleAvailable: boolean
): Partial<ClusterExecutionEnvContext> {
  return {
    ...(sharedFileSystem ? { sharedFileSystem: true } : {}),
    ...(moduleAvailable ? { moduleAvailable: true } : {})
  }
}

export function buildClusterExecutionEnvContext(
  input: BuildClusterExecutionEnvInput
): ClusterExecutionEnvContext | undefined {
  const profile = input.capabilityProfile
  const cluster = input.cluster ?? profile?.cluster
  const moduleAvailable = profile?.toolchain?.module?.state === 'available'
  const sharedFileSystem = profile?.storage?.sharedFileSystem?.state === 'available'
  const sbatchState = profile?.toolchain?.sbatch?.state
  const detectedScheduler = resolveDetectedScheduler(cluster, sbatchState)
  const role = resolveHostRole(cluster, detectedScheduler, input.target)
  if (isLocalNonHpc(input.target, role, detectedScheduler)) return undefined

  return {
    target: input.target,
    role,
    ...(detectedScheduler ? { detectedScheduler } : {}),
    schedulerStatus: deriveSchedulerStatus(cluster, sbatchState, moduleAvailable),
    ...buildHpcConfigFields(input.hpcSettings),
    ...buildClusterProbeFields(cluster),
    ...buildProfileFlagFields(sharedFileSystem, moduleAvailable)
  }
}

function buildClusterEnvTag(context: ClusterExecutionEnvContext): string {
  const pairs: Array<readonly [string, string | undefined]> = [
    ['target', context.target],
    ['role', context.role],
    ['scheduler_status', context.schedulerStatus],
    ['detected_scheduler', context.detectedScheduler],
    [
      'inside_job',
      context.insideJob
        ? `${context.insideJob.scheduler}:${sanitizeAttr(context.insideJob.jobId)}`
        : undefined
    ],
    ['configured_scheduler', context.configuredScheduler],
    ['configured_controller', context.configuredController],
    ['configured_runtime', context.configuredRuntime],
    [
      'configured_queue',
      context.configuredQueue ? sanitizeAttr(context.configuredQueue) : undefined
    ],
    ['default_queue', context.defaultQueue ? sanitizeAttr(context.defaultQueue) : undefined],
    [
      'queues',
      context.queues && context.queues.length > 0
        ? context.queues.slice(0, 8).map(sanitizeAttr).join(',')
        : undefined
    ],
    ['recommended_runtime', context.recommendedRuntime],
    ['recommended_controller', context.recommendedController],
    ['shared_fs', context.sharedFileSystem ? 'true' : undefined],
    ['module', context.moduleAvailable ? 'available' : undefined]
  ]
  const attrs = pairs
    .filter((pair): pair is readonly [string, string] => Boolean(pair[1]))
    .map(([key, value]) => `${key}="${value}"`)
  return `<phi_execution_env ${attrs.join(' ')} />`
}

function shouldRecommendBatchController(context: ClusterExecutionEnvContext): boolean {
  return (
    context.recommendedController === 'batch' &&
    (context.configuredController === undefined || context.configuredController === 'login')
  )
}

function buildMainGuardrails(
  context: ClusterExecutionEnvContext,
  localConfigOnHpc: boolean
): string[] {
  const rules: string[] = []
  const hasClusterScheduler = Boolean(context.detectedScheduler)
  if (context.role === 'hpc-login' && hasClusterScheduler) {
    rules.push(
      `This host is an HPC login node (${context.detectedScheduler}). Do not run heavy CPU/memory computation directly in shell; prefer Nextflow wrappers (\`Wrapper\`) or cluster scheduler submission.`
    )
  }
  if (shouldRecommendBatchController(context)) {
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
  return rules
}

function buildWrapperGuardrails(
  context: ClusterExecutionEnvContext,
  localConfigOnHpc: boolean
): string[] {
  const rules: string[] = [
    'Respect the detected cluster facts and saved host scheduler/controller/runtime settings; never bypass `wrapper_run` by invoking Nextflow or cluster submission commands (`sbatch`/`qsub`/`bsub`) directly in `bash`.'
  ]
  if (localConfigOnHpc) {
    rules.push(
      `Note: this host is an HPC login node with \`${context.detectedScheduler}\` available, but saved host settings use \`scheduler="${context.configuredScheduler ?? 'local'}"\`. Do not hard-block lightweight test runs, but warn the caller and recommend switching the host scheduler for heavy pipelines.`
    )
  }
  if (shouldRecommendBatchController(context)) {
    rules.push(
      'Probe recommends running the Nextflow controller as a cluster batch job (`controller="batch"`); mention this option to the user if login-node limits or kills occur.'
    )
  }
  if (context.detectedScheduler || context.schedulerStatus === 'degraded') {
    rules.push(
      'When reporting scheduler or environment blockers (missing account/queue, login-node controller kill, unloaded modules), cite the observed error and known cluster facts rather than guessing queue/account names.'
    )
  }
  return rules
}

function buildSpecialistGuardrails(context: ClusterExecutionEnvContext): string[] {
  const rules: string[] = []
  if (context.role === 'hpc-login') {
    rules.push(
      'This host is an HPC login node. Restrict direct shell commands to lightweight inspection and file operations; do not run heavy CPU/memory computation directly on the login node.'
    )
  }
  if (context.detectedScheduler) {
    rules.push(
      'Never invent cluster queue/partition or account names; use detected/configured values or report what is missing.'
    )
  }
  return rules
}

export function formatClusterExecutionEnvBlock(
  context: ClusterExecutionEnvContext,
  surface: ClusterPromptSurface
): string {
  const tag = buildClusterEnvTag(context)
  const localConfigOnHpc =
    context.role === 'hpc-login' &&
    Boolean(context.detectedScheduler) &&
    (context.configuredScheduler === undefined || context.configuredScheduler === 'local')
  const rules =
    surface === 'main'
      ? buildMainGuardrails(context, localConfigOnHpc)
      : surface === 'wrapper'
        ? buildWrapperGuardrails(context, localConfigOnHpc)
        : buildSpecialistGuardrails(context)
  return rules.length > 0 ? `${tag}\n${rules.map((r) => `- ${r}`).join('\n')}` : tag
}
