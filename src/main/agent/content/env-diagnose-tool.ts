import type { PhiTool } from '../engine/types'
import {
  diagnoseLocalEnvironment,
  formatDiagnosticReportSummary,
  type DiagnoseLocalEnvironmentOptions,
  type EnvironmentDiagnoseTopic,
  type EnvironmentDiagnosticRemoteHostProbe,
  type EnvironmentDiagnosticReport
} from '../environment/diagnose'
import type { RemoteContainerRuntime } from '../../../shared/wrapperRemoteTypes'
import {
  readHostPreferredWrapperRuntime,
  readHostRemoteEnvironmentPaths
} from '../remote-environment-store'
import {
  probeRemoteHostEnvironment,
  type ProbeRemoteHostOptions,
  type RemoteHostProbeTarget
} from '../environment/remote-diagnose'
import type { RemoteConnectionConfig } from '../wrappers/remote-ssh-session'
import type { SkillHostRequest } from './skill-tools'

import { isRecord } from '../../../shared/guards'
import { errorMessage } from '../../../shared/errorCodes'

export const PHI_ENV_DIAGNOSE_DESCRIPTION =
  'Read-only diagnostic of Phi runtime environments on the active execution target (local machine or connected remote SSH/HPC host): OS/arch, CPU/memory/disk resources, HPC node role and detected job schedulers/queues (Slurm, PBSPro/Torque, LSF, SGE), WSL2 readiness on Windows, container and workflow runtimes (Nextflow, Docker, Singularity/Apptainer, micromamba, conda/mamba), existing managed environments, configured remote SSH/HPC hosts, and actionable remediation steps.'

const TOPICS: readonly EnvironmentDiagnoseTopic[] = [
  'all',
  'nextflow',
  'wsl',
  'managed',
  'remote',
  'scheduler'
]

const PROPERTIES = {
  topic: {
    type: 'string',
    enum: [...TOPICS],
    description:
      'Optional diagnostic scope: "all" (default), "nextflow", "wsl", "managed", "remote", or "scheduler".'
  },
  ref: {
    type: 'string',
    description:
      'Optional environment reference to focus on (for example "phi:nextflow@1", "phi:r@1", "phi:python@1", or "plugin:viz").'
  },
  profile: {
    type: 'string',
    description:
      'Optional Nextflow profile being requested (for example "conda", "docker", or "singularity").'
  },
  package: {
    type: 'string',
    description:
      'Optional package name or comma-separated list of package names to filter and rank ready managed environments by coverage (for example "WGCNA" or "DESeq2,clusterProfiler,org.Hs.eg.db"). Matches conda/R/Bioconductor naming variants.'
  }
} as const

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
  details?: unknown
}

export interface EnvDiagnoseToolOptions {
  runtimeSessionId: string
  agentRunId?: string
}

export function buildEnvDiagnoseTool(
  request: SkillHostRequest,
  options: EnvDiagnoseToolOptions
): PhiTool {
  return {
    name: 'env_diagnose',
    label: 'Diagnose Phi Environments',
    description: PHI_ENV_DIAGNOSE_DESCRIPTION,
    site: 'host',
    loadMode: 'essential',
    approval: 'read',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: PROPERTIES
    },
    async execute(_toolCallId, params, _onUpdate, ctx, signal) {
      return runEnvDiagnose(request, params, ctx.cwd, signal, options)
    }
  }
}

async function runEnvDiagnose(
  request: SkillHostRequest,
  params: unknown,
  cwd: string,
  signal: AbortSignal | undefined,
  options: EnvDiagnoseToolOptions
): Promise<ToolResult> {
  if (signal?.aborted) {
    return { content: [{ type: 'text', text: 'aborted' }], isError: true }
  }
  const input = isRecord(params) ? params : {}
  const topic = optionalTopic(input.topic)
  if (input.topic !== undefined && !topic) {
    return {
      content: [{ type: 'text', text: `topic must be one of: ${TOPICS.join(', ')}` }],
      isError: true
    }
  }
  const ref = optionalNonEmptyString(input.ref)
  if (input.ref !== undefined && !ref) {
    return {
      content: [{ type: 'text', text: 'ref must be a non-empty string' }],
      isError: true
    }
  }
  const profile = optionalNonEmptyString(input.profile)
  if (input.profile !== undefined && !profile) {
    return {
      content: [{ type: 'text', text: 'profile must be a non-empty string' }],
      isError: true
    }
  }
  const packageQuery = optionalNonEmptyString(input.package)
  if (input.package !== undefined && !packageQuery) {
    return {
      content: [{ type: 'text', text: 'package must be a non-empty string' }],
      isError: true
    }
  }

  try {
    const result = await request(
      'environments.diagnose',
      {
        runtimeSessionId: options.runtimeSessionId,
        cwd,
        ...(topic ? { topic } : {}),
        ...(ref ? { ref } : {}),
        ...(profile ? { profile } : {}),
        ...(packageQuery ? { package: packageQuery } : {})
      },
      options.agentRunId ? { agentRunId: options.agentRunId } : undefined
    )
    if (!isDiagnosticReport(result)) {
      return {
        content: [{ type: 'text', text: 'environments.diagnose returned an unexpected result' }],
        isError: true
      }
    }
    return {
      content: [{ type: 'text', text: formatDiagnosticReportSummary(result) }],
      details: result
    }
  } catch (error) {
    return {
      content: [{ type: 'text', text: errorMessage(error) }],
      isError: true
    }
  }
}

export interface HandleEnvironmentDiagnoseRemoteTarget {
  projectId: string
  configuredRoot?: string
  nextflowPath?: string
  singularityPath?: string
  dockerPath?: string
  micromambaPath?: string
  preferredWrapperRuntime?: RemoteContainerRuntime
  hostProfileId?: string
  hostAlias?: string
  hostLabel?: string
  workspacePath?: string
  connection?: RemoteConnectionConfig
}

export interface HandleEnvironmentDiagnoseOptions extends DiagnoseLocalEnvironmentOptions {
  remoteTarget?: HandleEnvironmentDiagnoseRemoteTarget
  signal?: AbortSignal
  probeRemoteHost?: (
    target: RemoteHostProbeTarget,
    options?: ProbeRemoteHostOptions
  ) => Promise<EnvironmentDiagnosticRemoteHostProbe>
  remoteProbeOptions?: Omit<ProbeRemoteHostOptions, 'signal'>
}

function resolveRemoteDiagnoseSession(
  input: Record<string, unknown>,
  overrides: HandleEnvironmentDiagnoseOptions
): { isRemoteSession: boolean; remoteSession: DiagnoseLocalEnvironmentOptions['remoteSession'] } {
  const remoteProjectId =
    overrides.remoteSession?.projectId ??
    overrides.remoteTarget?.projectId ??
    optionalNonEmptyString(input.projectId)
  const isRemoteSession = Boolean(
    overrides.remoteSession ||
    overrides.remoteTarget ||
    optionalNonEmptyString(input.remoteSessionId) ||
    remoteProjectId
  )
  if (overrides.remoteSession) {
    return { isRemoteSession, remoteSession: overrides.remoteSession }
  }
  if (!isRemoteSession || !remoteProjectId) {
    return { isRemoteSession, remoteSession: undefined }
  }
  const target = overrides.remoteTarget
  return {
    isRemoteSession,
    remoteSession: {
      projectId: remoteProjectId,
      ...(target?.hostLabel ? { hostLabel: target.hostLabel } : {}),
      ...(target?.configuredRoot ? { configuredRuntimeRoot: target.configuredRoot } : {}),
      ...(target?.micromambaPath ? { micromambaPath: target.micromambaPath } : {})
    }
  }
}

function readSavedRemoteHostConfig(
  hostProfileId: string,
  agentDir: string | undefined
): {
  nextflow?: string
  singularity?: string
  docker?: string
  micromamba?: string
  preferredWrapperRuntime?: RemoteContainerRuntime
} {
  try {
    const savedPaths = readHostRemoteEnvironmentPaths(hostProfileId, agentDir)
    const preferredWrapperRuntime = readHostPreferredWrapperRuntime(hostProfileId, agentDir)
    return {
      ...savedPaths,
      ...(preferredWrapperRuntime ? { preferredWrapperRuntime } : {})
    }
  } catch {
    return {}
  }
}

function buildRemoteProbeTarget(
  target: HandleEnvironmentDiagnoseRemoteTarget | undefined,
  cwd: string | undefined,
  agentDir: string | undefined
): RemoteHostProbeTarget | undefined {
  if (!target?.hostProfileId) return undefined
  const saved = readSavedRemoteHostConfig(target.hostProfileId, agentDir)
  const workspacePath = target.workspacePath ?? cwd
  const nextflowPath = target.nextflowPath ?? saved.nextflow
  const singularityPath = target.singularityPath ?? saved.singularity
  const dockerPath = target.dockerPath ?? saved.docker
  const micromambaPath = target.micromambaPath ?? saved.micromamba
  const preferredWrapperRuntime = target.preferredWrapperRuntime ?? saved.preferredWrapperRuntime
  return {
    hostProfileId: target.hostProfileId,
    hostAlias: target.hostAlias ?? target.hostLabel ?? target.hostProfileId,
    ...(target.hostLabel ? { hostLabel: target.hostLabel } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    ...(target.configuredRoot ? { configuredRuntimeRoot: target.configuredRoot } : {}),
    ...(nextflowPath ? { nextflowPath } : {}),
    ...(singularityPath ? { singularityPath } : {}),
    ...(dockerPath ? { dockerPath } : {}),
    ...(micromambaPath ? { micromambaPath } : {}),
    ...(preferredWrapperRuntime ? { preferredWrapperRuntime } : {}),
    ...(target.connection ? { connection: target.connection } : {})
  }
}

/** Host RPC handler for `environments.diagnose`. Always read-only. */
export async function handleEnvironmentDiagnoseRequest(
  params: unknown,
  overrides: HandleEnvironmentDiagnoseOptions = {}
): Promise<EnvironmentDiagnosticReport> {
  const input = isRecord(params) ? params : {}
  const topic = optionalTopic(input.topic)
  const ref = optionalNonEmptyString(input.ref)
  const profile = optionalNonEmptyString(input.profile)
  const packageQuery = optionalNonEmptyString(input.package)
  const cwd = optionalNonEmptyString(input.cwd)
  const { isRemoteSession, remoteSession } = resolveRemoteDiagnoseSession(input, overrides)
  const { remoteTarget, signal, probeRemoteHost, remoteProbeOptions, ...localOverrides } = overrides
  const probeTarget = !localOverrides.remoteHost
    ? buildRemoteProbeTarget(remoteTarget, cwd, localOverrides.agentDir)
    : undefined

  const runRemoteProbe = async (): Promise<EnvironmentDiagnosticRemoteHostProbe | undefined> => {
    if (localOverrides.remoteHost) return localOverrides.remoteHost
    if (!probeTarget) return undefined
    try {
      return await (probeRemoteHost ?? probeRemoteHostEnvironment)(probeTarget, {
        ...remoteProbeOptions,
        ...(signal ? { signal } : {})
      })
    } catch (error) {
      return {
        hostProfileId: probeTarget.hostProfileId,
        hostAlias: probeTarget.hostAlias,
        ...(probeTarget.hostLabel ? { hostLabel: probeTarget.hostLabel } : {}),
        ...(probeTarget.workspacePath ? { workspacePath: probeTarget.workspacePath } : {}),
        ...(probeTarget.configuredRuntimeRoot
          ? { configuredRuntimeRoot: probeTarget.configuredRuntimeRoot }
          : {}),
        tools: [],
        managedEnvironments: [],
        probeError: errorMessage(error),
        probedAt: new Date().toISOString()
      }
    }
  }

  const [report, remoteHost] = await Promise.all([
    diagnoseLocalEnvironment({
      ...localOverrides,
      ...(cwd && !isRemoteSession && !localOverrides.projectDir ? { projectDir: cwd } : {}),
      ...(remoteSession ? { remoteSession } : {}),
      ...(topic ? { topic } : {}),
      ...(ref ? { ref } : {}),
      ...(profile ? { profile } : {})
    }),
    runRemoteProbe()
  ])

  return {
    ...report,
    ...(remoteHost ? { remoteHost } : {}),
    ...(packageQuery ? { packageQuery } : {})
  }
}

function optionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function optionalTopic(value: unknown): EnvironmentDiagnoseTopic | undefined {
  if (typeof value !== 'string') return undefined
  return (TOPICS as readonly string[]).includes(value)
    ? (value as EnvironmentDiagnoseTopic)
    : undefined
}

function isDiagnosticReport(value: unknown): value is EnvironmentDiagnosticReport {
  return (
    isRecord(value) &&
    isRecord(value.platform) &&
    Array.isArray(value.hostDependencies) &&
    Array.isArray(value.managedEnvironments) &&
    Array.isArray(value.remoteHosts)
  )
}
