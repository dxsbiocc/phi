import { posix } from 'node:path'

import { broadcastEnvSetupState } from '../envs/env-setup-events'
import type { installRemoteMicromambaForHost } from '../remote-micromamba-settings'
import type { CommandResult } from '../workspace-host/types'
import { shellQuote } from '../wrappers/remote-ssh-session'
import type { ResolvedRemoteBaseEnvironment } from './base-environment'
import { materializeRemoteCondaEnvironment } from './conda-environment'
import {
  errorText,
  inferRemoteRuntimeKind,
  json,
  safeId,
  type EnvironmentRecord
} from './environment-record'
import { publishEnvironmentMarker } from './environment-transport'
import type { RemoteRuntimeWorkspace } from './types'
import { materializeRemoteUvEnvironment } from './uv-environment'
import { diagnoseRemoteCommandFailure, type RemoteWriteProbeFailure } from './write-diagnostics'

const DEFAULT_TIMEOUT_MS = 10 * 60_000
const DEFAULT_OUTPUT_BYTES = 1024 * 1024
const WRITE_PROBE_TIMEOUT_MS = 10_000
const WRITE_PROBE_OUTPUT_BYTES = 32 * 1024
const CLEANUP_TIMEOUT_MS = 10_000

export interface MaterializeRemoteEnvironmentOptions {
  workspace: RemoteRuntimeWorkspace
  record: EnvironmentRecord
  base: ResolvedRemoteBaseEnvironment
  micromambaBinary: string
  signal: AbortSignal
  agentDir?: string
  uvManifestPath?: string
  uvFetch?: typeof globalThis.fetch
  installMicromamba?: typeof installRemoteMicromambaForHost
  timeoutMs?: number
  maxOutputBytes?: number
  writeProbeFailure?: RemoteWriteProbeFailure
}

export async function materializeRemoteEnvironment(
  options: MaterializeRemoteEnvironmentOptions
): Promise<boolean> {
  const { workspace, record, base, micromambaBinary, signal } = options
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES
  const runtime = inferRemoteRuntimeKind(record)
  const envName = record.baseRef
  const publish = (
    stage: 'idle' | 'preparing' | 'done' | 'error',
    percent: number,
    message: string
  ): void => {
    broadcastEnvSetupState({ stage, envName, runtime, percent, message })
  }

  const throwDiagnosedFailure = async (result: CommandResult): Promise<void> => {
    const diagnosis = await diagnoseRemoteCommandFailure(
      result,
      workspace.runtimeRoot,
      async (script) =>
        workspace.projectHost.exec.run(['sh', '-c', script], {
          cwd: workspace.projectRoot,
          signal,
          timeoutMs: Math.min(timeoutMs, WRITE_PROBE_TIMEOUT_MS),
          maxOutputBytes: Math.min(maxOutputBytes, WRITE_PROBE_OUTPUT_BYTES)
        }),
      options.writeProbeFailure
    )
    if (diagnosis && diagnosis.kind !== 'other') throw new Error(diagnosis.message)
  }

  if (record.backend === 'uv') {
    if (!base.uvLockText) {
      throw new Error(`Missing uv.lock payload for remote uv environment ${envName}`)
    }
    let prefixTouched = false
    try {
      await materializeRemoteUvEnvironment(workspace, {
        envId: record.envId,
        envName,
        prefix: record.prefix,
        uvLockText: base.uvLockText,
        ...(base.pyprojectText !== undefined ? { pyprojectText: base.pyprojectText } : {}),
        ...(record.pythonVersion ? { pythonVersion: record.pythonVersion } : {}),
        addedPackages: record.added,
        signal,
        timeoutMs,
        maxOutputBytes,
        toolchain: {
          ...(options.agentDir ? { agentDir: options.agentDir } : {}),
          ...(options.uvManifestPath ? { manifestPath: options.uvManifestPath } : {}),
          ...(options.uvFetch ? { fetch: options.uvFetch } : {})
        },
        onProgress: (percent, message) => publish('preparing', percent, message),
        onCommandFailure: throwDiagnosedFailure
      })
      prefixTouched = true
      signal.throwIfAborted()
      await publishEnvironmentMarker(workspace, record.envId, json(record), signal)
      publish('done', 100, `Remote environment ${envName} is ready`)
      return false
    } catch (error) {
      if (signal.aborted) {
        publish('idle', 0, '')
      } else {
        publish('error', 0, errorText(error))
      }
      if (prefixTouched) {
        await cleanupFailedRemotePrefix(workspace, record)
      }
      throw error
    }
  }

  let prefixTouched = false
  try {
    const usedLocalCache = await materializeRemoteCondaEnvironment(workspace, {
      binary: micromambaBinary,
      record,
      envName,
      signal,
      timeoutMs,
      maxOutputBytes,
      ...(options.agentDir ? { agentDir: options.agentDir } : {}),
      ...(options.installMicromamba ? { installMicromamba: options.installMicromamba } : {}),
      onProgress: (percent, message) => publish('preparing', percent, message),
      onPrefixTouched: () => {
        prefixTouched = true
      },
      cleanupFailedPrefix: () => cleanupFailedRemotePrefix(workspace, record),
      onCommandFailure: throwDiagnosedFailure
    })
    await publishEnvironmentMarker(workspace, record.envId, json(record), signal)
    publish('done', 100, `Remote environment ${envName} is ready`)
    return usedLocalCache
  } catch (error) {
    if (signal.aborted) {
      publish('idle', 0, '')
    } else {
      publish('error', 0, errorText(error))
    }
    if (prefixTouched) {
      await cleanupFailedRemotePrefix(workspace, record)
    }
    throw error
  }
}

async function cleanupFailedRemotePrefix(
  workspace: RemoteRuntimeWorkspace,
  record: EnvironmentRecord
): Promise<void> {
  if (!safeId(record.envId)) return
  const targetPrefix = posix.join(workspace.runtimeRoot, 'envs', record.envId)
  try {
    await workspace.execWithInput(`rm -rf -- ${shellQuote(targetPrefix)}\n`, {
      timeoutMs: CLEANUP_TIMEOUT_MS,
      maxOutputBytes: WRITE_PROBE_OUTPUT_BYTES
    })
  } catch {
    // Best-effort cleanup of an unmarked partial prefix.
  }
}
