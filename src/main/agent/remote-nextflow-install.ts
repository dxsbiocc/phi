import { getRemoteHostProfile, remoteConnectionConfigForProfile } from './remote-hosts'
import type { RemoteNextflowInstallResult } from '../../shared/remoteDoctorTypes'
import { readHostRemoteEnvironmentPaths } from './remote-environment-store'
import {
  installRemoteMicromambaForHost,
  installRemoteMicromambaWithAutoConfirm
} from './remote-micromamba-settings'
import { readHostRuntimeRoot } from './remote-runtime-root-store'
import { resolveRemoteRuntimeRoot } from './remote-runtime-root'
import { resolveRemoteMicromambaBin, shellPathExpr } from './remote-tool-resolution'
import { getPhiAgentDir } from './runtime-paths'
import type { ConnectImpl } from './wrappers/executor-remote'
import {
  connectRemoteSshSession,
  shellQuote,
  type RemoteSshSession
} from './wrappers/remote-ssh-session'
import { buildRemoteMicromambaShellCommand } from './workspace-host/remote-micromamba-command'
import { currentRemoteMicromambaVersion } from './workspace-host/remote-micromamba-profile'
import { checkRemoteRuntimeRoot } from './workspace-host/runtime-root-check'

const INSTALL_TIMEOUT_MS = 10 * 60_000
const NEXTFLOW_ENVIRONMENT_NAME = 'phi-nextflow'

export function buildRemoteNextflowEnvironmentCommand(input: {
  micromambaPath: string
  runtimeRoot: string
  prefix: string
}): string {
  return buildRemoteMicromambaShellCommand({
    binary: input.micromambaPath,
    runtimeRoot: input.runtimeRoot,
    subcommand: 'create',
    args: [
      '--yes',
      '--prefix',
      input.prefix,
      '--channel',
      'conda-forge',
      '--channel',
      'bioconda',
      'nextflow',
      'openjdk>=17'
    ]
  })
}

export interface RemoteNextflowInstallDependencies {
  agentDir?: string
  connectImpl?: ConnectImpl
  micromambaVersion?: string
  /** Optional custom parent directory where `phi-nextflow` will be created (defaults to `${runtimeRoot}/envs`). */
  envParentDir?: string
  resolveRuntimeRoot?: (
    session: RemoteSshSession,
    hostProfileId: string,
    agentDir: string
  ) => Promise<string>
  installMicromamba?: typeof installRemoteMicromambaForHost
}

function isMicromambaExecutable(path: string | undefined): boolean {
  return Boolean(path && /(?:^|\/)micromamba$/.test(path))
}

async function expandRemoteDirectory(session: RemoteSshSession, rawPath: string): Promise<string> {
  const trimmed = rawPath.trim().replace(/\/+$/, '') || '/'
  if (trimmed === '~' || trimmed.startsWith('~/')) {
    const home = await session.exec(`bash -lc ${shellQuote('printf "%s" "$HOME"')}`)
    const expandedHome = home.code === 0 ? home.stdout.trim().replace(/\/+$/, '') : ''
    if (!expandedHome.startsWith('/')) {
      throw new Error('Could not resolve remote $HOME for the selected installation path.')
    }
    return trimmed === '~' ? expandedHome : `${expandedHome}/${trimmed.slice(2)}`
  }
  return trimmed
}

async function defaultRuntimeRoot(
  session: RemoteSshSession,
  hostProfileId: string,
  agentDir: string
): Promise<string> {
  const configured = resolveRemoteRuntimeRoot({
    hostOverride: readHostRuntimeRoot(hostProfileId, agentDir)
  }).configured
  const check = await checkRemoteRuntimeRoot(session, configured)
  if (check.status !== 'checked' || !check.expandedPath || check.hardErrors.length > 0) {
    throw new Error(
      'The Phi runtime root is unavailable on this server. Check Remote Hosts settings before installing Nextflow.'
    )
  }
  return check.expandedPath
}

function environmentReadyCommand(prefix: string): string {
  const binDir = `${prefix}/bin`
  const nextflow = `${binDir}/nextflow`
  const java = `${binDir}/java`
  return `bash -lc ${shellQuote(
    [
      `test -x ${shellPathExpr(nextflow)}`,
      `test -x ${shellPathExpr(java)}`,
      `unset JAVA_HOME JAVA_CMD`,
      `JAVA_CMD=${shellPathExpr(java)} PATH=${shellPathExpr(binDir)}:"$PATH" NXF_DISABLE_CHECK_LATEST=true NXF_ANSI_LOG=false ${shellPathExpr(nextflow)} -version >/dev/null 2>&1`,
      `${shellPathExpr(java)} -version >/dev/null 2>&1`
    ].join(' && ')
  )}`
}

async function ensureRemoteNextflowMicromamba(input: {
  session: RemoteSshSession
  hostProfileId: string
  runtimeRoot: string
  micromambaPath: string
  hasExplicitMicromambaOverride: boolean
  agentDir: string
  connect: ConnectImpl
  installMicromamba?: typeof installRemoteMicromambaForHost
}): Promise<string> {
  if (input.hasExplicitMicromambaOverride || !input.installMicromamba) {
    return input.micromambaPath
  }
  const probe = await input.session.exec(
    `bash -lc ${shellQuote(`test -x ${shellPathExpr(input.micromambaPath)} || command -v ${shellPathExpr(input.micromambaPath)} >/dev/null 2>&1`)}`
  )
  if (probe.code === 0) return input.micromambaPath
  const installed = await installRemoteMicromambaWithAutoConfirm(
    input.hostProfileId,
    { runtimeRoot: input.runtimeRoot },
    { agentDir: input.agentDir, connect: input.connect },
    input.installMicromamba
  )
  if (
    (installed.status === 'installed' || installed.status === 'already-installed') &&
    installed.installPath
  ) {
    return installed.installPath
  }
  return input.micromambaPath
}

function resolveInitialMicromambaPath(input: {
  hostProfileId: string
  runtimeRoot: string
  micromambaVersion?: string
  agentDir: string
}): { path: string; hasExplicitOverride: boolean } {
  const savedOverride = readHostRemoteEnvironmentPaths(
    input.hostProfileId,
    input.agentDir
  ).micromamba
  const hasExplicitOverride = isMicromambaExecutable(savedOverride)
  const path = resolveRemoteMicromambaBin({
    ...input,
    readPaths: (id, dir) => {
      const paths = readHostRemoteEnvironmentPaths(id, dir)
      return isMicromambaExecutable(paths.micromamba) ? paths : { ...paths, micromamba: undefined }
    }
  })
  if (!path) throw new Error('The bundled remote micromamba version is unavailable.')
  return { path, hasExplicitOverride }
}

/** Create/reuse Nextflow and Java in Phi's isolated micromamba runtime. */
export async function installRemoteNextflow(
  hostProfileId: string,
  dependencies: RemoteNextflowInstallDependencies = {}
): Promise<RemoteNextflowInstallResult> {
  const agentDir = dependencies.agentDir ?? getPhiAgentDir()
  const profile = getRemoteHostProfile(hostProfileId, agentDir)
  if (!profile) throw new Error('SSH server profile not found. Select the server again.')
  const connect = dependencies.connectImpl ?? connectRemoteSshSession
  const session = await connect({
    ...remoteConnectionConfigForProfile(profile),
    execTimeoutMs: INSTALL_TIMEOUT_MS
  })
  try {
    const runtimeRoot = await expandRemoteDirectory(
      session,
      await (dependencies.resolveRuntimeRoot ?? defaultRuntimeRoot)(
        session,
        hostProfileId,
        agentDir
      )
    )
    const micromambaVersion = dependencies.micromambaVersion ?? currentRemoteMicromambaVersion()
    const initialMamba = resolveInitialMicromambaPath({
      hostProfileId,
      runtimeRoot,
      micromambaVersion,
      agentDir
    })
    const envParent = dependencies.envParentDir?.trim()
      ? await expandRemoteDirectory(session, dependencies.envParentDir)
      : `${runtimeRoot}/envs`
    const prefix = `${envParent}/${NEXTFLOW_ENVIRONMENT_NAME}`
    const path = `${prefix}/bin/nextflow`
    const ready = environmentReadyCommand(prefix)
    if ((await session.exec(ready)).code === 0) return { path, alreadyInstalled: true }

    const micromambaPath = await ensureRemoteNextflowMicromamba({
      session,
      hostProfileId,
      runtimeRoot,
      micromambaPath: initialMamba.path,
      hasExplicitMicromambaOverride: initialMamba.hasExplicitOverride,
      agentDir,
      connect,
      installMicromamba:
        dependencies.installMicromamba ??
        (!dependencies.connectImpl ? installRemoteMicromambaForHost : undefined)
    })

    const created = await session.exec(
      buildRemoteNextflowEnvironmentCommand({
        micromambaPath,
        runtimeRoot,
        prefix
      })
    )
    if (created.code !== 0) {
      throw new Error(
        'The Phi-managed Nextflow environment could not be created. Check the remote runtime root, micromamba, and server package access.'
      )
    }
    const verified = await session.exec(ready)
    if (verified.code !== 0) {
      throw new Error(
        'The Phi-managed Nextflow environment was created but Nextflow or Java could not be verified.'
      )
    }
    return { path, alreadyInstalled: false }
  } finally {
    await session.close().catch(() => undefined)
  }
}
