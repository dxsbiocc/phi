import type {
  RemoteDoctorCheck,
  RemoteDoctorOptions,
  RemoteDoctorStatus,
  RemoteHostCapabilityProfile
} from '../../../shared/remoteDoctorTypes'
import { posix } from 'node:path'
import { DEFAULT_REMOTE_RUNTIME, isBatchController } from '../../../shared/wrapperRemoteTypes'
import { shellPathExpr } from '../remote-tool-resolution'
import { remotePreflightRequirements } from '../wrappers/composition/remote-config'
import { shellQuote } from '../wrappers/remote-ssh-session'
import { doctorCheckFromCapability, selectedRuntimeCapability } from './capability-doctor'

interface CommandCheckInput {
  id: string
  command: string
  success: string
  missing: string
  missingStatus: RemoteDoctorStatus
  suggestion: string
}

interface ToolchainCheckContext {
  profile?: RemoteHostCapabilityProfile
  options: RemoteDoctorOptions
  deferTools: boolean
  run: (input: CommandCheckInput) => Promise<RemoteDoctorCheck>
}

function availableCommand(candidates: string[]): string {
  const probe = candidates
    .map((binary) => `command -v -- ${shellPathExpr(binary)} >/dev/null 2>&1`)
    .join(' || ')
  return `bash -lc ${shellQuote(probe)}`
}

function status(condition: boolean): RemoteDoctorStatus {
  return condition ? 'warning' : 'error'
}

async function nextflowCheck(
  context: ToolchainCheckContext,
  command: string
): Promise<RemoteDoctorCheck> {
  const { options, profile, deferTools, run } = context
  const batchController = isBatchController(options.controller)
  const input = {
    id: 'nextflow',
    command: availableCommand([command]),
    success: 'Nextflow command found',
    missing: 'Nextflow not found',
    missingStatus: status(batchController || deferTools),
    suggestion: batchController
      ? 'The controller starts as a batch job on a compute node. Ensure the compute node startup commands provide Nextflow.'
      : 'Run module load nextflow, or use the phi-base environment provided by the administrator.'
  }
  const standardCommand = !options.nextflowBin || options.nextflowBin === 'nextflow'
  return profile && standardCommand
    ? doctorCheckFromCapability(profile.toolchain.nextflow, input)
    : run(input)
}

async function javaCheck(context: ToolchainCheckContext): Promise<RemoteDoctorCheck> {
  const { options, profile, deferTools, run } = context
  const configuredJava =
    options.nextflowBin?.startsWith('/') || options.nextflowBin?.startsWith('~/')
      ? posix.join(posix.dirname(options.nextflowBin), 'java')
      : undefined
  const batchController = isBatchController(options.controller)
  const input = {
    id: 'java',
    command: availableCommand([...(configuredJava ? [configuredJava] : []), 'java']),
    success: 'Java command found',
    missing: 'Java not found',
    missingStatus: status(batchController || deferTools),
    suggestion: batchController
      ? 'Ensure the compute node startup commands provide Java.'
      : 'Run module load java, or use the phi-base environment provided by the administrator.'
  }
  return profile && !configuredJava
    ? doctorCheckFromCapability(profile.toolchain.java, input)
    : run(input)
}

async function schedulerChecks(
  context: ToolchainCheckContext,
  requiresSbatch: boolean
): Promise<RemoteDoctorCheck[]> {
  const scheduler = context.options.scheduler ?? 'local'
  if (scheduler === 'pbspro' || scheduler === 'pbs' || scheduler === 'sge') {
    const labelPrefix = scheduler === 'sge' ? 'SGE' : 'PBS'
    const definitions = [
      [`${scheduler}_submit`, 'qsub', `${labelPrefix} submission command`],
      [`${scheduler}_status`, 'qstat', `${labelPrefix} status command`],
      [`${scheduler}_cancel`, 'qdel', `${labelPrefix} cancellation command`]
    ] as const
    return Promise.all(
      definitions.map(([id, binary, label]) =>
        context.run({
          id,
          command: availableCommand([binary]),
          success: `${label} found`,
          missing: `${label} not found`,
          missingStatus: status(context.deferTools),
          suggestion: `Ensure ${binary} is on PATH or load the cluster scheduler module.`
        })
      )
    )
  }
  if (scheduler === 'lsf') {
    const definitions = [
      ['lsf_submit', 'bsub', 'LSF submission command'],
      ['lsf_status', 'bjobs', 'LSF status command'],
      ['lsf_cancel', 'bkill', 'LSF cancellation command']
    ] as const
    return Promise.all(
      definitions.map(([id, binary, label]) =>
        context.run({
          id,
          command: availableCommand([binary]),
          success: `${label} found`,
          missing: `${label} not found`,
          missingStatus: status(context.deferTools),
          suggestion: `Ensure ${binary} is on PATH or load the LSF module.`
        })
      )
    )
  }
  const definitions = [
    ['slurm_submit', 'sbatch', 'Slurm submission command'],
    ['slurm_status', 'squeue', 'Slurm status command'],
    ['slurm_detail', 'scontrol', 'Slurm detail command'],
    ['slurm_cancel', 'scancel', 'Slurm cancellation command']
  ] as const
  return Promise.all(
    definitions.map(([id, binary, label]) => {
      const input = {
        id,
        command: availableCommand([binary]),
        success: `${label} found`,
        missing: `${label} not found`,
        missingStatus: status(!requiresSbatch || context.deferTools),
        suggestion: requiresSbatch
          ? 'Run module load slurm. If the site has no module, contact the cluster administrator.'
          : 'This command is only required when using Slurm.'
      }
      return context.profile && id === 'slurm_submit'
        ? doctorCheckFromCapability(context.profile.toolchain.sbatch, input)
        : context.run(input)
    })
  )
}

async function runtimeCheck(
  context: ToolchainCheckContext,
  candidates: string[]
): Promise<RemoteDoctorCheck> {
  const runtime = context.options.runtime ?? DEFAULT_REMOTE_RUNTIME
  const isCluster = (context.options.scheduler ?? 'local') !== 'local'
  const input = {
    id: 'runtime',
    command: availableCommand(candidates),
    success: `${runtime} runtime found on the login node`,
    missing: `${runtime} runtime not found on the login node`,
    missingStatus: status(isCluster || context.deferTools),
    suggestion: isCluster
      ? 'Some clusters provide container runtimes only on compute nodes. Check the job node environment and runtime configuration.'
      : `Run module load ${runtime}, or use the phi-base environment provided by the administrator.`
  }
  const capability = context.profile
    ? selectedRuntimeCapability(context.profile, runtime)
    : undefined
  const hasExplicitRuntimeOverride =
    runtime === 'conda'
      ? Boolean(context.options.micromambaBin)
      : Boolean(context.options.containerRuntimeBin)
  return capability && !hasExplicitRuntimeOverride
    ? doctorCheckFromCapability(capability, input)
    : context.run(input)
}

export async function capabilityToolchainChecks(
  context: ToolchainCheckContext
): Promise<RemoteDoctorCheck[]> {
  const requirements = remotePreflightRequirements(
    {
      scheduler: context.options.scheduler ?? 'local',
      controller: context.options.controller,
      nextflowBin: context.options.nextflowBin,
      containerRuntimeBin: context.options.containerRuntimeBin,
      micromambaBin: context.options.micromambaBin
    },
    context.options.runtime ?? DEFAULT_REMOTE_RUNTIME
  )
  const checks = [
    await nextflowCheck(context, requirements.nextflow),
    await javaCheck(context),
    ...(await schedulerChecks(context, requirements.requiresSbatch)),
    await runtimeCheck(context, requirements.runtimeCandidates)
  ]
  if (
    context.options.scheduler &&
    context.options.scheduler !== 'local' &&
    !isBatchController(context.options.controller)
  ) {
    checks.push({
      id: 'login_controller',
      status: 'warning',
      message: 'The Nextflow controller will keep running on the login node',
      suggestion:
        'If the cluster prohibits long-running processes on login nodes, change the controller mode to batch job.'
    })
  }
  return checks
}
