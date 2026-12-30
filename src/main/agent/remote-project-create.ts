import { spawnSync } from 'node:child_process'
import type { RemoteDoctorReport } from '../../shared/remoteDoctorTypes'
import type { RemoteProjectCreateInput } from '../../shared/projectLocation'
import { readAppUiLanguage } from './app-settings'
import { createRemoteProject, type Project } from './projects'
import { remoteDoctor } from './remote-doctor'
import {
  getRemoteHostProfile,
  remoteConnectionConfigForProfile,
  type RemoteHostProfile
} from './remote-hosts'
import { getPhiAgentDir } from './runtime-paths'
import { saveSshHostAvailability } from './ssh-host-availability'
import { readLatestCapabilityProfileForHost } from './workspace-host/capability-profile-store'
import type { ConnectImpl } from './wrappers/executor-remote'
import {
  diagnoseSshConnectionFailure,
  RemoteSshConnectionError,
  sshConnectionDiagnosis
} from './wrappers/remote-ssh-diagnostics'
import { shellQuote, type RemoteSshSession } from './wrappers/remote-ssh-session'
import { connectSharedSshSession } from './wrappers/shared-ssh-connection'

const REQUIRED_CHECKS = ['ssh', 'sftp', 'path', 'path_read', 'path_write', 'shell'] as const
const WORKSPACE_CHECK_SENTINEL = '__PHI_WSC_V1__'
const CREATE_CONNECT_TIMEOUT_MS = 15_000
const CREATE_EXEC_TIMEOUT_MS = 15_000
const CREATE_QUEUE_TIMEOUT_MS = 10_000

let cachedSystemSftpAvailable: boolean | undefined
const verifiedHostShells = new Set<string>()

function systemSftpAvailable(): boolean {
  if (cachedSystemSftpAvailable === true) return true
  const result = spawnSync('sftp', ['-h'], { stdio: 'ignore', timeout: 2_000 })
  const available = !result.error
  if (available) cachedSystemSftpAvailable = true
  return available
}

/** Clears the in-memory verified Bash login-shell cache (primarily for tests). */
export function clearVerifiedRemoteHostShellCache(): void {
  verifiedHostShells.clear()
}

function hostShellCacheKey(agentDir: string, profile: RemoteHostProfile): string {
  return JSON.stringify([
    agentDir,
    profile.id,
    profile.hostAlias,
    profile.user ?? '',
    profile.port ?? '',
    profile.identityFile ?? ''
  ])
}

function formatCheckFailureMessage(
  message: string,
  suggestion: string | undefined,
  isZh: boolean
): string {
  const detail =
    suggestion ?? (isZh ? '请检查服务器设置后重试。' : 'Check server settings and try again.')
  if (/[.!?。！？]$/.test(message)) {
    return /[.!?]$/.test(message) ? `${message} ${detail}` : `${message}${detail}`
  }
  return /[\u4e00-\u9fa5]/.test(message) ? `${message}。${detail}` : `${message}. ${detail}`
}

function recordVerifiedAvailability(
  hostId: string,
  checkedAt: string,
  saveAvailability: typeof saveSshHostAvailability
): void {
  try {
    saveAvailability({ hostId, status: 'available', checkedAt })
  } catch {
    // Availability caching is best-effort and must not block project creation.
  }
}

class CreateTimeoutError extends Error {}

async function bounded<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new CreateTimeoutError()), timeoutMs)
        timer.unref()
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Builds a single atomic POSIX sh command verifying path existence, permissions, canonical path, and optionally Bash login shell. */
export function buildCreateWorkspaceCheckCommand(
  remoteRoot: string,
  options: { checkLoginShell: boolean }
): string {
  const quotedPath = shellQuote(remoteRoot)
  const sentinel = shellQuote(WORKSPACE_CHECK_SENTINEL)
  const lines = [
    `p=${quotedPath}`,
    `if [ ! -d "$p" ]; then printf '%s\\0ERR\\0path\\0' ${sentinel}; exit 0; fi`,
    `if [ ! -r "$p" ] || [ ! -x "$p" ]; then printf '%s\\0ERR\\0path_read\\0' ${sentinel}; exit 0; fi`,
    `if [ ! -w "$p" ]; then printf '%s\\0ERR\\0path_write\\0' ${sentinel}; exit 0; fi`,
    `c=$(cd -P -- "$p" 2>/dev/null && pwd -P) || { printf '%s\\0ERR\\0canonical\\0' ${sentinel}; exit 0; }`,
    `[ -n "$c" ] || { printf '%s\\0ERR\\0canonical\\0' ${sentinel}; exit 0; }`
  ]
  if (options.checkLoginShell) {
    lines.push(
      `s=$(bash -lc 'printf phi-doctor-ready' 2>/dev/null) || { printf '%s\\0ERR\\0shell\\0' ${sentinel}; exit 0; }`,
      `case "$s" in *phi-doctor-ready*) ;; *) printf '%s\\0ERR\\0shell\\0' ${sentinel}; exit 0 ;; esac`
    )
  }
  lines.push(`printf '%s\\0OK\\0%s\\0' ${sentinel} "$c"`)
  return lines.join('; ')
}

type ParsedWorkspaceCheck =
  | { ok: true; canonicalRoot: string }
  | { ok: false; code: 'path' | 'path_read' | 'path_write' | 'shell' | 'canonical' | 'protocol' }

function parseCreateWorkspaceCheckOutput(stdout: string): ParsedWorkspaceCheck {
  const marker = `${WORKSPACE_CHECK_SENTINEL}\0`
  const markerIndex = stdout.lastIndexOf(marker)
  if (markerIndex < 0) return { ok: false, code: 'protocol' }
  const parts = stdout.slice(markerIndex + marker.length).split('\0')
  if (parts[0] === 'OK' && parts[1] && parts[1].startsWith('/') && !/[\r\n\0]/.test(parts[1])) {
    return { ok: true, canonicalRoot: parts[1] }
  }
  if (parts[0] === 'ERR') {
    const code = parts[1]
    if (
      code === 'path' ||
      code === 'path_read' ||
      code === 'path_write' ||
      code === 'shell' ||
      code === 'canonical'
    ) {
      return { ok: false, code }
    }
  }
  return { ok: false, code: 'protocol' }
}

function workspaceFailureMessage(
  code: 'path' | 'path_read' | 'path_write' | 'shell' | 'canonical' | 'protocol',
  isZh: boolean
): string {
  switch (code) {
    case 'path':
      return formatCheckFailureMessage(
        'The candidate path is missing or is not a directory',
        'Check the absolute path on the server.',
        isZh
      )
    case 'path_read':
      return formatCheckFailureMessage(
        'The candidate directory cannot be read or entered',
        'Check read and execute permissions on the server directory.',
        isZh
      )
    case 'path_write':
      return formatCheckFailureMessage(
        'The candidate directory is not writable',
        'Choose a writable working directory.',
        isZh
      )
    case 'shell':
      return formatCheckFailureMessage(
        'Bash login shell is unavailable',
        'Ensure the login shell can start Bash; Wrapper preflight checks use Bash.',
        isZh
      )
    case 'canonical':
      return '无法在服务器上确认项目目录'
    case 'protocol':
      return '远程目录检查未完成，请重试。'
  }
}

export interface CreateCheckedRemoteProjectDependencies {
  doctorImpl?: typeof remoteDoctor
  createImpl?: typeof createRemoteProject
  saveAvailabilityImpl?: typeof saveSshHostAvailability
  connectImpl?: ConnectImpl
  sftpAvailable?: () => boolean
  warmupDoctorImpl?: typeof remoteDoctor
  skipBackgroundWarmup?: boolean
  agentDir?: string
  now?: () => Date
}

function assertValidCreateInput(input: RemoteProjectCreateInput): void {
  if (
    !input ||
    typeof input.name !== 'string' ||
    typeof input.hostProfileId !== 'string' ||
    !input.hostProfileId.trim() ||
    typeof input.remoteRoot !== 'string' ||
    !['ask', 'auto', 'full'].includes(input.permissionMode)
  ) {
    throw new Error('远程项目设置无效')
  }
}

async function createWithInjectedDoctor(
  input: RemoteProjectCreateInput,
  doctorImpl: typeof remoteDoctor,
  dependencies: CreateCheckedRemoteProjectDependencies,
  isZh: boolean
): Promise<Project> {
  const report: RemoteDoctorReport = await doctorImpl(
    input.hostProfileId,
    input.remoteRoot,
    { scope: 'workspace' },
    { userInitiated: true }
  )
  for (const id of REQUIRED_CHECKS) {
    const check = report.checks.find((item) => item.id === id)
    if (!check || check.status !== 'ok') {
      throw new Error(
        check
          ? formatCheckFailureMessage(check.message, check.suggestion, isZh)
          : '远程目录检查未完成，请重试。'
      )
    }
  }
  recordVerifiedAvailability(
    input.hostProfileId,
    report.checkedAt,
    dependencies.saveAvailabilityImpl ?? saveSshHostAvailability
  )
  return (dependencies.createImpl ?? createRemoteProject)(input)
}

async function probeWorkspaceCanonicalRoot(
  profile: RemoteHostProfile,
  remoteRoot: string,
  checkLoginShell: boolean,
  connect: ConnectImpl,
  isZh: boolean
): Promise<string> {
  let session: RemoteSshSession
  try {
    session = await bounded(
      connect({
        ...remoteConnectionConfigForProfile(profile),
        readyTimeoutMs: CREATE_CONNECT_TIMEOUT_MS,
        execTimeoutMs: CREATE_EXEC_TIMEOUT_MS,
        userInitiated: true
      }),
      CREATE_CONNECT_TIMEOUT_MS + 1_000
    )
  } catch (error) {
    const diagnosis =
      error instanceof RemoteSshConnectionError
        ? error.diagnosis
        : error instanceof CreateTimeoutError
          ? sshConnectionDiagnosis('timeout')
          : diagnoseSshConnectionFailure(error)
    throw new Error(formatCheckFailureMessage(diagnosis.message, diagnosis.suggestion, isZh))
  }

  try {
    const command = buildCreateWorkspaceCheckCommand(remoteRoot, { checkLoginShell })
    const result = await bounded(session.exec(command), CREATE_EXEC_TIMEOUT_MS)
    if (result.code !== 0) {
      throw new Error(
        formatCheckFailureMessage(
          'Remote check did not complete',
          'Check the SSH connection and server status, then retry.',
          isZh
        )
      )
    }
    const parsed = parseCreateWorkspaceCheckOutput(result.stdout)
    if (!parsed.ok) throw new Error(workspaceFailureMessage(parsed.code, isZh))
    return parsed.canonicalRoot
  } catch (error) {
    if (error instanceof CreateTimeoutError) {
      throw new Error(
        formatCheckFailureMessage(
          'Remote check timed out',
          'Check the SSH connection and server status, then retry.',
          isZh
        )
      )
    }
    throw error
  } finally {
    await bounded(session.close(), 3_000).catch(() => undefined)
  }
}

/** Validate the candidate workspace before the registry can gain a remote project. */
export async function createCheckedRemoteProject(
  input: RemoteProjectCreateInput,
  dependencies: CreateCheckedRemoteProjectDependencies = {}
): Promise<Project> {
  const isZh = readAppUiLanguage() === 'zh-CN'
  assertValidCreateInput(input)

  if (dependencies.doctorImpl) {
    return createWithInjectedDoctor(input, dependencies.doctorImpl, dependencies, isZh)
  }

  const agentDir = dependencies.agentDir ?? getPhiAgentDir()
  const now = dependencies.now ?? (() => new Date())
  const profile = getRemoteHostProfile(input.hostProfileId, agentDir)
  if (!profile) {
    throw new Error(
      formatCheckFailureMessage(
        'SSH server profile not found',
        'Add a server in remote settings, or select an existing profile again.',
        isZh
      )
    )
  }
  if (
    !input.remoteRoot.startsWith('/') ||
    input.remoteRoot.length > 4096 ||
    /[\r\n\0]/.test(input.remoteRoot)
  ) {
    throw new Error(
      formatCheckFailureMessage(
        'The candidate directory must be an absolute remote path',
        'Enter a server directory path starting with /.',
        isZh
      )
    )
  }
  if (!(dependencies.sftpAvailable ?? systemSftpAvailable)()) {
    throw new Error(
      formatCheckFailureMessage(
        'System SFTP is unavailable',
        'Ensure the system can run sftp; remote Wrapper uploads require it.',
        isZh
      )
    )
  }

  const shellKey = hostShellCacheKey(agentDir, profile)
  const checkLoginShell = !verifiedHostShells.has(shellKey)
  const connect: ConnectImpl =
    dependencies.connectImpl ??
    ((config) =>
      connectSharedSshSession(config, undefined, {
        allowCommandOverflow: true,
        queueTimeoutMs: CREATE_QUEUE_TIMEOUT_MS
      }))

  const canonicalRoot = await probeWorkspaceCanonicalRoot(
    profile,
    input.remoteRoot,
    checkLoginShell,
    connect,
    isZh
  )

  if (checkLoginShell) verifiedHostShells.add(shellKey)
  recordVerifiedAvailability(
    input.hostProfileId,
    now().toISOString(),
    dependencies.saveAvailabilityImpl ?? saveSshHostAvailability
  )

  const project = await (dependencies.createImpl ?? createRemoteProject)(input, {
    verifiedCanonicalRoot: canonicalRoot
  })

  if (
    !dependencies.skipBackgroundWarmup &&
    !readLatestCapabilityProfileForHost(profile.hostAlias, { agentDir })
  ) {
    void (dependencies.warmupDoctorImpl ?? remoteDoctor)(
      input.hostProfileId,
      canonicalRoot,
      { scope: 'workspace' },
      { agentDir, userInitiated: false }
    ).catch(() => undefined)
  }

  return project
}
