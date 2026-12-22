import { posix } from 'node:path'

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
  onProgress: (percent: number, message: string) => void
  onPrefixTouched: () => void
  cleanupFailedPrefix: () => Promise<void>
  onCommandFailure: (result: CommandResult) => Promise<void>
}

export async function materializeRemoteCondaEnvironment(
  workspace: RemoteRuntimeWorkspace,
  input: MaterializeRemoteCondaEnvironmentInput
): Promise<boolean> {
  const { binary, record, envName, signal, timeoutMs, maxOutputBytes } = input
  if (
    !workspace.micromambaPath &&
    !(await isFile(workspace, posix.relative(workspace.runtimeRoot, binary)))
  ) {
    throw new Error(
      `No usable micromamba was found in the server runtime root. ${SETTINGS_GUIDANCE}`
    )
  }

  const runCreate = (args: readonly string[]): Promise<CommandResult> =>
    workspace.projectHost.exec.run(
      buildRemoteMicromambaHostCommand({
        binary,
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
      binary,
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
      binary,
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
