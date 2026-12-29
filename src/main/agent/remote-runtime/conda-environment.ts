import { posix } from 'node:path'

import {
  installRemoteMicromambaForHost,
  installRemoteMicromambaWithAutoConfirm
} from '../remote-micromamba-settings'
import { buildRemoteMicromambaHostCommand } from '../workspace-host/remote-micromamba-command'
import type { CommandResult } from '../workspace-host/types'
import {
  createArguments,
  isCondaConnectivityFailure,
  isFile,
  isStaleNonCondaPrefixFailure,
  throwCondaConnectivityFailure,
  throwCreateFailure,
  throwForTermination,
  type EnvironmentRecord
} from './environment-record'
import { installRemoteRSpecPackages } from './r-yaml-environment'
import { installRemoteSourcePackages } from './source-packages'
import type { RemoteRuntimeWorkspace } from './types'

const SETTINGS_GUIDANCE =
  'Open Settings → Remote Hosts and select “Install micromamba”, or check the micromamba path and restore Phi-managed defaults before retrying. Phi did not fall back to creating the environment locally.'

export interface MaterializeRemoteCondaEnvironmentInput {
  binary: string
  record: EnvironmentRecord
  envName: string
  signal: AbortSignal
  timeoutMs: number
  maxOutputBytes: number
  agentDir?: string
  installMicromamba?: typeof installRemoteMicromambaForHost
  ensureMicromamba?: () => Promise<string | undefined>
  onProgress: (percent: number, message: string) => void
  onPrefixTouched: () => void
  cleanupFailedPrefix: () => Promise<void>
  onCommandFailure: (result: CommandResult) => Promise<void>
}

async function ensureMicromambaForWorkspace(
  workspace: RemoteRuntimeWorkspace,
  input: MaterializeRemoteCondaEnvironmentInput
): Promise<string | undefined> {
  if (input.ensureMicromamba) return input.ensureMicromamba()
  if (!workspace.hostProfileId) return undefined
  const installed = await installRemoteMicromambaWithAutoConfirm(
    workspace.hostProfileId,
    {
      runtimeRoot: workspace.runtimeRoot,
      onProgress: (event) => input.onProgress(6, event.message)
    },
    input.agentDir ? { agentDir: input.agentDir } : {},
    input.installMicromamba ?? installRemoteMicromambaForHost
  )
  if (
    (installed.status === 'installed' || installed.status === 'already-installed') &&
    installed.installPath
  ) {
    return installed.installPath
  }
  throw new Error(installed.message || `micromamba installation status: ${installed.status}`)
}

export async function materializeRemoteCondaEnvironment(
  workspace: RemoteRuntimeWorkspace,
  input: MaterializeRemoteCondaEnvironmentInput
): Promise<boolean> {
  const { record, envName, signal, timeoutMs, maxOutputBytes } = input
  let effectiveBinary = input.binary
  const checkBinaryAvailable = async (candidate: string): Promise<boolean> => {
    const rel = posix.relative(workspace.runtimeRoot, candidate)
    if (rel !== '..' && !rel.startsWith('../') && !posix.isAbsolute(rel)) {
      return isFile(workspace, rel)
    }
    if (!input.ensureMicromamba && !workspace.hostProfileId) {
      return true
    }
    const probe = await workspace.projectHost.exec
      .run(['sh', '-c', '[ -f "$1" ] && [ -x "$1" ]', 'phi-mm-check', candidate], {
        cwd: workspace.projectRoot,
        signal,
        timeoutMs: 10_000,
        maxOutputBytes: 4096
      })
      .catch(() => undefined)
    return probe?.code === 0
  }
  if (!(await checkBinaryAvailable(effectiveBinary))) {
    let installedPath: string | undefined
    if (input.ensureMicromamba || workspace.hostProfileId) {
      input.onProgress(5, 'Installing micromamba on the server...')
      try {
        installedPath = await ensureMicromambaForWorkspace(workspace, input)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        throw new Error(
          `No usable micromamba was found on the server and automatic installation failed (${reason}). ${SETTINGS_GUIDANCE}`
        )
      }
      signal.throwIfAborted()
    }
    if (installedPath) {
      effectiveBinary = installedPath
    }
    const relInstalled = posix.relative(workspace.runtimeRoot, effectiveBinary)
    const outsideRoot =
      relInstalled === '..' || relInstalled.startsWith('../') || posix.isAbsolute(relInstalled)
    const verified =
      Boolean(installedPath && outsideRoot) || (await checkBinaryAvailable(effectiveBinary))
    if (!verified) {
      throw new Error(
        `No usable micromamba was found in the server runtime root. ${SETTINGS_GUIDANCE}`
      )
    }
  }
  workspace.micromambaPath = effectiveBinary

  const runCreate = (args: readonly string[]): Promise<CommandResult> =>
    workspace.projectHost.exec.run(
      buildRemoteMicromambaHostCommand({
        binary: effectiveBinary,
        runtimeRoot: workspace.runtimeRoot,
        subcommand: 'create',
        args
      }),
      {
        cwd: workspace.projectRoot,
        signal,
        timeoutMs,
        maxOutputBytes
      }
    )

  input.onProgress(
    10,
    `Building remote environment ${envName} (${record.packages.length} conda packages)...`
  )
  const args = createArguments(record)
  input.onPrefixTouched()
  let result = await runCreate(args)
  if (result.code !== 0 && !result.terminationReason && isStaleNonCondaPrefixFailure(result)) {
    await input.cleanupFailedPrefix()
    signal.throwIfAborted()
    result = await runCreate(args)
  }

  let usedLocalCache = false
  throwForTermination(result)
  if (result.code !== 0) {
    if (isCondaConnectivityFailure(result)) {
      input.onProgress(35, `Retrying remote environment ${envName} from local cache...`)
      const offline = await runCreate(createArguments(record, true))
      throwForTermination(offline)
      if (offline.code === 0) {
        usedLocalCache = true
      } else {
        await input.onCommandFailure(offline)
        throwCondaConnectivityFailure()
      }
    } else {
      await input.onCommandFailure(result)
      throwCreateFailure(result)
    }
  }

  signal.throwIfAborted()
  if (record.sourcePackages?.length) {
    await installRemoteSourcePackages(workspace, {
      binary: effectiveBinary,
      prefix: record.prefix,
      sourcePackages: record.sourcePackages,
      signal,
      timeoutMs,
      maxOutputBytes,
      onPackageStart: ({ pkg, index, total }) => {
        const percent = Math.round(70 + (index / total) * 25)
        input.onProgress(
          percent,
          `Installing remote R source package ${pkg.name} (${index + 1}/${total})...`
        )
      }
    })
    signal.throwIfAborted()
  }
  if (record.rSpec) {
    await installRemoteRSpecPackages(workspace, {
      binary: effectiveBinary,
      prefix: record.prefix,
      rSpec: record.rSpec,
      signal,
      timeoutMs,
      maxOutputBytes,
      onProgress: input.onProgress
    })
    signal.throwIfAborted()
  }
  return usedLocalCache
}
