import { accessSync, constants as fsConstants } from 'node:fs'
import { delimiter, join } from 'node:path'

import { isRecord } from '../../../../shared/guards'
import type { RemoteHostClusterCapabilities } from '../../../../shared/remoteDoctorTypes'
import type { RemoteHpcSettings } from '../../../../shared/wrapperRemoteTypes'
import { getProject, listProjects } from '../../projects'
import { getRemoteHostProfile } from '../../remote-hosts'
import { readCapabilityProfile } from '../../workspace-host/capability-profile-store'
import { detectLocalClusterCapabilities } from '../../workspace-host/cluster-probe'
import {
  buildClusterExecutionEnvContext,
  formatClusterExecutionEnvBlock,
  type ClusterExecutionEnvContext
} from '../phi-extension/lib/cluster-execution-env'

const LOCAL_CLUSTER_CACHE_TTL_MS = 30_000
let localClusterCache:
  | {
      readonly key: string
      readonly expiresAt: number
      readonly value: RemoteHostClusterCapabilities
    }
  | undefined

function createPathCommandChecker(pathEnv: string | undefined): (name: string) => boolean {
  const dirs = (pathEnv ?? '').split(delimiter).filter(Boolean)
  if (dirs.length === 0) return () => false
  return (name: string): boolean => {
    for (const dir of dirs) {
      try {
        accessSync(join(dir, name), fsConstants.X_OK)
        return true
      } catch {
        // Continue checking remaining PATH entries.
      }
    }
    return false
  }
}

function localClusterCacheKey(env: NodeJS.ProcessEnv): string {
  return [
    env.PATH ?? '',
    env.SLURM_JOB_ID ?? '',
    env.PBS_JOBID ?? '',
    env.LSB_JOBID ?? '',
    env.SGE_ROOT ?? '',
    env.JOB_ID ?? ''
  ].join('\0')
}

function readStringField(
  record: Record<string, unknown>,
  keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

export function resolveSavedHpcSettings(
  projectId: string | undefined,
  hostProfileId: string | undefined,
  projectRoot: string | undefined
): RemoteHpcSettings | undefined {
  try {
    const project = projectId ? getProject(projectId) : undefined
    const directConnections = project?.remoteConnections ?? []
    const matchedDirect = directConnections.find(
      (conn) => !hostProfileId || conn.hostProfileId === hostProfileId
    )
    if (matchedDirect?.hpc) return matchedDirect.hpc
    if (!hostProfileId) return undefined
    for (const candidate of listProjects()) {
      if (projectRoot && candidate.workingDirectoryRealPath !== projectRoot) continue
      const match = candidate.remoteConnections?.find(
        (conn) => conn.hostProfileId === hostProfileId && conn.hpc
      )
      if (match?.hpc) return match.hpc
    }
  } catch {
    // Best-effort lookup; never block session creation.
  }
  return undefined
}

export function resolveSessionClusterExecutionEnv(input: {
  record: Record<string, unknown>
  agentDir: string
  isSshHost: boolean
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  hasCommand?: (name: string) => boolean
}): ClusterExecutionEnvContext | undefined {
  const { record, agentDir, isSshHost } = input
  if (isSshHost) {
    const remoteProject = isRecord(record.remoteProject) ? record.remoteProject : undefined
    const projectId =
      (remoteProject ? readStringField(remoteProject, ['projectId']) : undefined) ??
      readStringField(record, ['projectId'])
    const hostProfileId =
      (remoteProject
        ? readStringField(remoteProject, ['hostProfileId', 'remoteHostProfileId'])
        : undefined) ?? readStringField(record, ['hostProfileId', 'remoteHostProfileId'])
    const projectRoot =
      (remoteProject
        ? readStringField(remoteProject, ['canonicalRoot', 'remoteRoot', 'projectRoot', 'cwd'])
        : undefined) ?? readStringField(record, ['remoteRoot', 'projectRoot'])
    const profile = hostProfileId ? getRemoteHostProfile(hostProfileId, agentDir) : undefined
    const capabilityProfile =
      profile && projectRoot
        ? readCapabilityProfile({ hostAlias: profile.hostAlias, projectRoot }, { agentDir })
        : undefined
    const hpcSettings = resolveSavedHpcSettings(projectId, hostProfileId, projectRoot)
    return buildClusterExecutionEnvContext({
      target: 'remote',
      ...(capabilityProfile ? { capabilityProfile } : {}),
      ...(hpcSettings ? { hpcSettings } : {})
    })
  }

  const platform = input.platform ?? process.platform
  if (platform === 'win32') return undefined
  const env = input.env ?? process.env
  const useDefaultCache = !input.hasCommand && platform === process.platform
  if (useDefaultCache) {
    const key = localClusterCacheKey(env)
    const now = Date.now()
    if (localClusterCache && localClusterCache.key === key && localClusterCache.expiresAt > now) {
      return buildClusterExecutionEnvContext({
        target: 'local',
        cluster: localClusterCache.value
      })
    }
    const checker = platform === 'linux' ? createPathCommandChecker(env.PATH) : () => false
    const localCluster = detectLocalClusterCapabilities(checker, env)
    localClusterCache = { key, expiresAt: now + LOCAL_CLUSTER_CACHE_TTL_MS, value: localCluster }
    return buildClusterExecutionEnvContext({
      target: 'local',
      cluster: localCluster
    })
  }

  const hasCommand =
    input.hasCommand ?? (platform === 'linux' ? createPathCommandChecker(env.PATH) : () => false)
  const localCluster = detectLocalClusterCapabilities(hasCommand, env)
  return buildClusterExecutionEnvContext({
    target: 'local',
    cluster: localCluster
  })
}

export function formatMainClusterPromptOption(context: ClusterExecutionEnvContext | undefined): {
  clusterExecutionEnvBlock?: string
} {
  return context
    ? { clusterExecutionEnvBlock: formatClusterExecutionEnvBlock(context, 'main') }
    : {}
}

export function formatSpecialistClusterPromptOption(
  context: ClusterExecutionEnvContext | undefined,
  agentName: string,
  isPlanStep: boolean
): { clusterExecutionEnvBlock?: string } {
  if (!context) return {}
  const surface = agentName === 'Wrapper' ? 'wrapper' : isPlanStep ? 'plan-step' : 'general'
  return { clusterExecutionEnvBlock: formatClusterExecutionEnvBlock(context, surface) }
}
