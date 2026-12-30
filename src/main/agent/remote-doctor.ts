import { spawnSync } from 'node:child_process'
import type {
  RemoteDoctorCheck,
  RemoteDoctorOptions,
  RemoteDoctorReport,
  RemoteDoctorStatus
} from '../../shared/remoteDoctorTypes'
import type { RemoteRuntimeRootCheckResult } from '../../shared/remoteRuntimeRootTypes'
import { selectedRemoteDoctorRuntimeRoot } from './remote-doctor-runtime-root'
import { getRemoteHostProfile, remoteConnectionConfigForProfile } from './remote-hosts'
import { readHostRuntimeRoot } from './remote-runtime-root-store'
import { resolveRemoteHpcToolPaths } from './remote-tool-resolution'
import { scheduleRemoteHostToolDiscovery } from './remote-tool-discovery'
import { getPhiAgentDir } from './runtime-paths'
import { saveSshHostAvailability } from './ssh-host-availability'
import type { SshHostAvailabilityStatus } from '../../shared/sshHostAvailability'
import { DEFAULT_REMOTE_RUNTIME, isRemoteScheduler } from '../../shared/wrapperRemoteTypes'
import {
  getCapabilityProfile,
  saveCapabilityProfile
} from './workspace-host/capability-profile-store'
import { capabilityToolchainChecks } from './workspace-host/capability-toolchain-checks'
import { reconcileRemoteHelperProfile } from './workspace-host/helper-installer'
import {
  connectionProfileWithMicromamba,
  currentRemoteMicromambaVersion,
  runtimeRootProfileWithMicromamba,
  type MicromambaProfileResolver
} from './workspace-host/remote-micromamba-profile'
import { checkRemoteRuntimeRoot } from './workspace-host/runtime-root-check'
import type { ConnectImpl } from './wrappers/executor-remote'
import {
  diagnoseSshConnectionFailure,
  RemoteSshConnectionError,
  sshConnectionDiagnosis
} from './wrappers/remote-ssh-diagnostics'
import {
  connectRemoteSshSession,
  shellQuote,
  type RemoteSshSession
} from './wrappers/remote-ssh-session'

const CHECK_TIMEOUT_MS = 15_000
const CONNECT_TIMEOUT_MS = 15_000
const PROBE_TIMEOUT_MS = 30_000

export interface RemoteDoctorDependencies {
  agentDir?: string
  connectImpl?: ConnectImpl
  userInitiated?: boolean
  sftpAvailable?: () => boolean
  checkTimeoutMs?: number
  connectTimeoutMs?: number
  probeTimeoutMs?: number
  runtimeRootTimeoutMs?: number
  micromambaProfile?: MicromambaProfileResolver
  now?: () => Date
  /** Tool checks are repeated after saved setup at launch; Doctor never executes setup lines. */
  deferToolChecksToLaunch?: boolean
  /** Persist SSH host availability when the doctor run completes (default: true). */
  persistAvailability?: boolean
  /** Bypass in-flight deduplication for isolated tests. */
  skipInFlightDedupe?: boolean
}

let cachedSystemSftpAvailable: boolean | undefined

function systemSftpAvailable(): boolean {
  if (cachedSystemSftpAvailable === true) return true
  const result = spawnSync('sftp', ['-h'], { stdio: 'ignore', timeout: 2_000 })
  const available = !result.error
  if (available) cachedSystemSftpAvailable = true
  return available
}

class DoctorTimeoutError extends Error {}

async function bounded<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new DoctorTimeoutError()), timeoutMs)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function optionalBinPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= 512 ? trimmed : undefined
}

function normalizedRootOverride(
  raw: unknown
): RemoteDoctorOptions['runtimeRootOverride'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  if (rec.source !== 'host' && rec.source !== 'project') return undefined
  return {
    source: rec.source,
    ...(typeof rec.configured === 'string' ? { configured: rec.configured } : {})
  }
}

const VALID_SCOPES = new Set(['connection', 'workspace', 'full'])
const VALID_CONTROLLERS = new Set(['login', 'sbatch', 'batch'])
const VALID_RUNTIMES = new Set(['singularity', 'conda', 'docker'])

function optionalEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<string>
): T | undefined {
  return typeof value === 'string' && allowed.has(value) ? (value as T) : undefined
}

function normalizedOptions(input: unknown): RemoteDoctorOptions {
  const value = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  const nextflowBin = optionalBinPath(value.nextflowBin)
  const containerRuntimeBin = optionalBinPath(value.containerRuntimeBin)
  const micromambaBin = optionalBinPath(value.micromambaBin)
  const runtimeRootOverride = normalizedRootOverride(value.runtimeRootOverride)
  const scope = optionalEnum<NonNullable<RemoteDoctorOptions['scope']>>(value.scope, VALID_SCOPES)
  const controller = optionalEnum<NonNullable<RemoteDoctorOptions['controller']>>(
    value.controller,
    VALID_CONTROLLERS
  )
  const runtime = optionalEnum<NonNullable<RemoteDoctorOptions['runtime']>>(
    value.runtime,
    VALID_RUNTIMES
  )
  return {
    ...(scope ? { scope } : {}),
    ...(isRemoteScheduler(value.scheduler) ? { scheduler: value.scheduler } : {}),
    ...(controller ? { controller } : {}),
    ...(runtime ? { runtime } : {}),
    ...(nextflowBin ? { nextflowBin } : {}),
    ...(containerRuntimeBin ? { containerRuntimeBin } : {}),
    ...(micromambaBin ? { micromambaBin } : {}),
    ...(value.refreshCapabilities === true ? { refreshCapabilities: true } : {}),
    ...(runtimeRootOverride ? { runtimeRootOverride } : {})
  }
}

function validRemotePath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.startsWith('/') &&
    path.length <= 4096 &&
    !/[\r\n\0]/.test(path)
  )
}

function report(
  hostProfileId: string,
  checks: RemoteDoctorCheck[],
  now: () => Date,
  capabilityProfile?: RemoteDoctorReport['capabilityProfile'],
  runtimeRootCheck?: RemoteRuntimeRootCheckResult
): RemoteDoctorReport {
  const hasError =
    checks.some((check) => check.status === 'error') || Boolean(runtimeRootCheck?.hardErrors.length)
  const hasWarning =
    checks.some((check) => check.status === 'warning') ||
    Boolean(
      runtimeRootCheck &&
      (runtimeRootCheck.status !== 'checked' || runtimeRootCheck.warnings.length > 0)
    )
  const readiness = hasError ? 'blocked' : hasWarning ? 'deferred' : 'verified'
  return {
    hostProfileId,
    checkedAt: now().toISOString(),
    ok: !hasError,
    readiness,
    checks,
    ...(capabilityProfile ? { capabilityProfile } : {}),
    ...(runtimeRootCheck ? { runtimeRootCheck } : {})
  }
}

async function commandCheck(
  session: RemoteSshSession,
  timeoutMs: number,
  input: {
    id: string
    command: string
    success: string
    missing: string
    missingStatus: RemoteDoctorStatus
    suggestion: string
  }
): Promise<RemoteDoctorCheck> {
  try {
    const result = await bounded(session.exec(input.command), timeoutMs)
    return result.code === 0
      ? { id: input.id, status: 'ok', message: input.success }
      : {
          id: input.id,
          status: input.missingStatus,
          message: input.missing,
          suggestion: input.suggestion
        }
  } catch (error) {
    return {
      id: input.id,
      status: input.missingStatus,
      message:
        error instanceof DoctorTimeoutError
          ? 'Remote check timed out'
          : 'Remote check did not complete',
      suggestion: 'Check the SSH connection and server status, then retry.'
    }
  }
}

const inFlightRemoteDoctors = new Map<
  string,
  {
    hostProfileId: string
    agentDir: string
    userInitiated: boolean
    promise: Promise<RemoteDoctorReport>
  }
>()
const latestDoctorSeq = new Map<string, number>()

function doctorHostSeqKey(agentDir: string, hostProfileId: string): string {
  return JSON.stringify([agentDir, hostProfileId])
}

function sshAvailabilityStatusFromReport(result: RemoteDoctorReport): SshHostAvailabilityStatus {
  const ssh = result.checks.find((check) => check.id === 'ssh')
  if (ssh?.status === 'ok') return 'available'
  if (ssh?.status === 'warning') return 'attention'
  return 'unavailable'
}

function recordRemoteDoctorAvailability(
  hostProfileId: string,
  result: RemoteDoctorReport,
  agentDir: string
): void {
  try {
    saveSshHostAvailability(
      {
        hostId: hostProfileId,
        status: sshAvailabilityStatusFromReport(result),
        checkedAt: result.checkedAt
      },
      agentDir
    )
  } catch {
    // Availability caching is best-effort and must not fail doctor calls.
  }
}

/** Joins an already-running doctor probe for this host without starting a new SSH connection. */
export async function waitForPendingRemoteDoctor(
  hostProfileId: string,
  agentDir = getPhiAgentDir()
): Promise<RemoteDoctorReport | null> {
  const pending = [...inFlightRemoteDoctors.values()].find(
    (entry) => entry.hostProfileId === hostProfileId && entry.agentDir === agentDir
  )
  if (!pending) return null
  try {
    return await pending.promise
  } catch {
    return null
  }
}

/** Read-only server and candidate-directory checks, usable before a project exists. */
export async function remoteDoctor(
  hostProfileId: string,
  remotePath?: string,
  options: RemoteDoctorOptions = {},
  dependencies: RemoteDoctorDependencies = {}
): Promise<RemoteDoctorReport> {
  const agentDir = dependencies.agentDir ?? getPhiAgentDir()
  const selected = normalizedOptions(options)
  const userInitiated = dependencies.userInitiated === true
  const dedupeKey = JSON.stringify([agentDir, hostProfileId, remotePath ?? null, selected])
  const bypassDedupe = dependencies.skipInFlightDedupe === true
  if (!bypassDedupe) {
    const existing = inFlightRemoteDoctors.get(dedupeKey)
    if (existing && (!userInitiated || existing.userInitiated)) return existing.promise
  }
  const hostSeqKey = doctorHostSeqKey(agentDir, hostProfileId)
  const seq = (latestDoctorSeq.get(hostSeqKey) ?? 0) + 1
  latestDoctorSeq.set(hostSeqKey, seq)
  const task = runRemoteDoctor({
    hostProfileId,
    remotePath,
    selected,
    agentDir,
    dependencies,
    hostSeqKey,
    seq
  })
  if (bypassDedupe) return task
  inFlightRemoteDoctors.set(dedupeKey, { hostProfileId, agentDir, userInitiated, promise: task })
  try {
    return await task
  } finally {
    if (inFlightRemoteDoctors.get(dedupeKey)?.promise === task) {
      inFlightRemoteDoctors.delete(dedupeKey)
    }
  }
}

async function runRemoteDoctor(params: {
  readonly hostProfileId: string
  readonly remotePath: string | undefined
  readonly selected: RemoteDoctorOptions
  readonly agentDir: string
  readonly dependencies: RemoteDoctorDependencies
  readonly hostSeqKey: string
  readonly seq: number
}): Promise<RemoteDoctorReport> {
  const { hostProfileId, remotePath, selected, agentDir, dependencies, hostSeqKey, seq } = params
  const checks: RemoteDoctorCheck[] = []
  const now = dependencies.now ?? (() => new Date())
  const profile = getRemoteHostProfile(hostProfileId, agentDir)
  if (!profile) {
    checks.push({
      id: 'ssh',
      status: 'error',
      message: 'SSH server profile not found',
      suggestion: 'Add a server in remote settings, or select an existing profile again.'
    })
    return report(hostProfileId, checks, now)
  }
  const finalize = (
    capabilityProfile?: Parameters<typeof report>[3],
    runtimeRootCheck?: Parameters<typeof report>[4]
  ): RemoteDoctorReport => {
    const result = report(hostProfileId, checks, now, capabilityProfile, runtimeRootCheck)
    if (dependencies.persistAvailability !== false && latestDoctorSeq.get(hostSeqKey) === seq) {
      recordRemoteDoctorAvailability(hostProfileId, result, agentDir)
    }
    if (
      !dependencies.connectImpl &&
      checks.some((check) => check.id === 'ssh' && check.status === 'ok')
    ) {
      scheduleRemoteHostToolDiscovery(hostProfileId, { agentDir })
    }
    return result
  }
  const checkTimeoutMs = dependencies.checkTimeoutMs ?? CHECK_TIMEOUT_MS
  const connectTimeoutMs = dependencies.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
  const probeTimeoutMs = dependencies.probeTimeoutMs ?? PROBE_TIMEOUT_MS
  const runtimeRootTimeoutMs = dependencies.runtimeRootTimeoutMs ?? CHECK_TIMEOUT_MS
  const connect = dependencies.connectImpl ?? connectRemoteSshSession
  let session: RemoteSshSession
  try {
    session = await bounded(
      connect({
        ...remoteConnectionConfigForProfile(profile),
        readyTimeoutMs: connectTimeoutMs,
        execTimeoutMs: Math.max(checkTimeoutMs, probeTimeoutMs + 1_000),
        ...(dependencies.userInitiated ? { userInitiated: true } : {})
      }),
      connectTimeoutMs + 1_000
    )
  } catch (error) {
    const diagnosis =
      error instanceof RemoteSshConnectionError
        ? error.diagnosis
        : error instanceof DoctorTimeoutError
          ? sshConnectionDiagnosis('timeout')
          : diagnoseSshConnectionFailure(error)
    checks.push({
      id: 'ssh',
      status: 'error',
      message: diagnosis.message,
      suggestion: diagnosis.suggestion
    })
    return finalize()
  }

  checks.push({ id: 'ssh', status: 'ok', message: 'Non-interactive SSH connection succeeded' })
  try {
    const rootResolution = selectedRemoteDoctorRuntimeRoot(
      selected,
      readHostRuntimeRoot(hostProfileId, agentDir)
    )
    const runtimeRootCheck = await checkRemoteRuntimeRoot(session, rootResolution.configured, {
      timeoutMs: runtimeRootTimeoutMs,
      now
    })
    if (selected.scope === 'connection') {
      const withRuntimeRoot = await connectionProfileWithMicromamba({
        session,
        hostAlias: profile.hostAlias,
        configuredRoot: rootResolution.configured,
        source: rootResolution.source,
        check: runtimeRootCheck,
        agentDir,
        resolve: dependencies.micromambaProfile
      })
      return finalize(withRuntimeRoot, runtimeRootCheck)
    }
    checks.push(
      (dependencies.sftpAvailable ?? systemSftpAvailable)()
        ? { id: 'sftp', status: 'ok', message: 'System SFTP is available' }
        : {
            id: 'sftp',
            status: 'error',
            message: 'System SFTP is unavailable',
            suggestion: 'Ensure the system can run sftp; remote Wrapper uploads require it.'
          }
    )
    if (remotePath !== undefined) {
      if (!validRemotePath(remotePath)) {
        checks.push({
          id: 'path',
          status: 'error',
          message: 'The candidate directory must be an absolute remote path',
          suggestion: 'Enter a server directory path starting with /.'
        })
      } else {
        const directory = await commandCheck(session, checkTimeoutMs, {
          id: 'path',
          command: `test -d ${shellQuote(remotePath)}`,
          success: 'The candidate directory exists',
          missing: 'The candidate path is missing or is not a directory',
          missingStatus: 'error',
          suggestion: 'Check the absolute path on the server.'
        })
        checks.push(directory)
        if (directory.status === 'ok') {
          const [pathRead, pathWrite] = await Promise.all([
            commandCheck(session, checkTimeoutMs, {
              id: 'path_read',
              command: `test -r ${shellQuote(remotePath)} && test -x ${shellQuote(remotePath)}`,
              success: 'The candidate directory can be read and entered',
              missing: 'The candidate directory cannot be read or entered',
              missingStatus: 'error',
              suggestion: 'Check read and execute permissions on the server directory.'
            }),
            commandCheck(session, checkTimeoutMs, {
              id: 'path_write',
              command: `test -w ${shellQuote(remotePath)}`,
              success: 'The candidate directory is writable',
              missing: 'The candidate directory is not writable',
              missingStatus: 'error',
              suggestion: 'Choose a writable working directory.'
            })
          ])
          checks.push(pathRead, pathWrite)
        }
      }
    }

    const shell = await commandCheck(session, checkTimeoutMs, {
      id: 'shell',
      command: `bash -lc ${shellQuote('printf phi-doctor-ready')}`,
      success: 'Bash login shell is available',
      missing: 'Bash login shell is unavailable',
      missingStatus: 'error',
      suggestion: 'Ensure the login shell can start Bash; Wrapper preflight checks use Bash.'
    })
    checks.push(shell)
    if (shell.status !== 'ok') {
      return finalize(undefined, runtimeRootCheck)
    }
    const profileKey = remotePath
      ? { hostAlias: profile.hostAlias, projectRoot: remotePath }
      : undefined
    const detectedProfile =
      remotePath && validRemotePath(remotePath) && session.execWithInput
        ? await getCapabilityProfile(
            session,
            { hostAlias: profile.hostAlias, projectRoot: remotePath },
            {
              agentDir,
              refresh: selected.refreshCapabilities,
              expectedMicromambaVersion: currentRemoteMicromambaVersion(),
              timeoutMs: probeTimeoutMs,
              now
            }
          )
        : undefined
    const detectedWithRuntimeRoot =
      detectedProfile && rootResolution && runtimeRootCheck
        ? {
            ...detectedProfile,
            runtimeRoot: await runtimeRootProfileWithMicromamba({
              session,
              configuredRoot: rootResolution.configured,
              source: rootResolution.source,
              platform: detectedProfile.platform,
              check: runtimeRootCheck,
              previous: detectedProfile.runtimeRoot?.micromamba,
              resolve: dependencies.micromambaProfile
            })
          }
        : detectedProfile
    if (detectedWithRuntimeRoot && profileKey) {
      saveCapabilityProfile(profileKey, detectedWithRuntimeRoot, agentDir)
    }
    const capabilityProfile =
      detectedWithRuntimeRoot && profileKey
        ? reconcileRemoteHelperProfile(detectedWithRuntimeRoot, { profileKey, agentDir })
        : detectedWithRuntimeRoot
    if (selected.scope === 'workspace') {
      return finalize(capabilityProfile, runtimeRootCheck)
    }

    const resolvedHpc = resolveRemoteHpcToolPaths(
      {
        scheduler: selected.scheduler ?? 'local',
        controller: selected.controller,
        runtime: selected.runtime ?? DEFAULT_REMOTE_RUNTIME,
        ...(selected.nextflowBin ? { nextflowBin: selected.nextflowBin } : {}),
        ...(selected.containerRuntimeBin
          ? { containerRuntimeBin: selected.containerRuntimeBin }
          : {}),
        ...(selected.micromambaBin ? { micromambaBin: selected.micromambaBin } : {})
      },
      hostProfileId,
      agentDir,
      undefined,
      {
        ...(rootResolution ? { runtimeRoot: rootResolution.configured } : {})
      }
    )
    const effectiveOptions: RemoteDoctorOptions = {
      ...selected,
      ...(resolvedHpc?.nextflowBin ? { nextflowBin: resolvedHpc.nextflowBin } : {}),
      ...(resolvedHpc?.containerRuntimeBin
        ? { containerRuntimeBin: resolvedHpc.containerRuntimeBin }
        : {}),
      ...(resolvedHpc?.micromambaBin ? { micromambaBin: resolvedHpc.micromambaBin } : {})
    }
    const deferTools = dependencies.deferToolChecksToLaunch === true
    checks.push(
      ...(await capabilityToolchainChecks({
        profile: capabilityProfile,
        options: effectiveOptions,
        deferTools,
        run: (input) => commandCheck(session, checkTimeoutMs, input)
      }))
    )
    return finalize(capabilityProfile, runtimeRootCheck)
  } finally {
    await bounded(session.close(), 3_000).catch(() => undefined)
  }
}
