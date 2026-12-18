import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { EnvSetupState } from '../../../shared/envSetupTypes'
import { broadcastEnvSetupState } from './env-setup-events'
import { ensurePhiREnvironment, type EnsurePhiRResult, type PhiRLock } from './phi-r'
import { ensurePhiREnvironmentFromSpec } from './phi-r-spec'
import type { PhiPlatform } from './platform'
import { ensureUvEnvironment, type EnsureUvResult } from './uv'

export interface PlatformUnavailableRecord {
  platform: string
  modules: string[]
  reason: string
  alternative?: string
}

export type EnvironmentBackendResolution =
  | { backend: 'unavailable'; record: PlatformUnavailableRecord }
  | { backend: 'uv'; lockPath: string }
  | { backend: 'phi-r'; lockPath: string; specPath?: undefined }
  | { backend: 'phi-r'; specPath: string; lockPath?: undefined }
  | { backend: 'conda' }

function readJsonFile<T>(filePath: string): T {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch (err) {
    throw new Error(
      `invalid JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

function unavailableCandidates(platform: PhiPlatform): string[] {
  if (platform === 'win32-x64') return ['win-x64.unavailable.json', 'win32-x64.unavailable.json']
  return [`${platform}.unavailable.json`]
}

/**
 * Resolves which environment backend should materialize `specDir` on `platform`:
 * 1. Explicit `<platform>.unavailable.json` -> unavailable (with reason & alternative)
 * 2. `uv.lock` -> uv (supported platforms; e.g. darwin-x64 may be gated by step 1)
 * 3. `r.lock.json` on Windows/macOS -> phi-r (preferred pre-locked path)
 * 4. `r.yaml` on Windows/macOS -> phi-r (spec fallback when r.lock.json is absent)
 * 5. Otherwise -> legacy conda backend (Linux R always uses conda)
 */
export function detectEnvironmentBackend(
  specDir: string,
  platform: PhiPlatform
): EnvironmentBackendResolution {
  for (const fileName of unavailableCandidates(platform)) {
    const filePath = join(specDir, fileName)
    if (existsSync(filePath)) {
      const record = readJsonFile<PlatformUnavailableRecord>(filePath)
      return { backend: 'unavailable', record }
    }
  }

  const uvLock = join(specDir, 'uv.lock')
  if (existsSync(uvLock)) {
    return { backend: 'uv', lockPath: uvLock }
  }

  if (platform !== 'linux-x64') {
    const rLock = join(specDir, 'r.lock.json')
    if (existsSync(rLock)) {
      return { backend: 'phi-r', lockPath: rLock }
    }
    const rSpec = join(specDir, 'r.yaml')
    if (existsSync(rSpec)) {
      return { backend: 'phi-r', specPath: rSpec }
    }
  }

  return { backend: 'conda' }
}

export interface EnsureModernBackendOptions {
  root: string
  envId: string
  envName: string
  specDir: string
  platform: PhiPlatform
  indexUrl?: string
  uvExecutable?: string
  fetch?: typeof globalThis.fetch
  /** Broadcast state updates to renderer top-bar indicator. Defaults to true. */
  broadcastTopBar?: boolean
  /** Return true when the caller plans to fall back cleanly instead of surfacing this error. */
  suppressError?: (err: unknown) => boolean
  onSetupState?: (state: EnvSetupState) => void
}

export type EnsureModernBackendResult =
  { backend: 'uv'; result: EnsureUvResult } | { backend: 'phi-r'; result: EnsurePhiRResult }

export async function ensureModernBackendEnvironment(
  options: EnsureModernBackendOptions
): Promise<EnsureModernBackendResult> {
  const resolution = detectEnvironmentBackend(options.specDir, options.platform)
  const shouldBroadcast = options.broadcastTopBar !== false
  const publish = (state: EnvSetupState): void => {
    if (shouldBroadcast) broadcastEnvSetupState(state)
    options.onSetupState?.(state)
  }

  if (resolution.backend === 'unavailable') {
    const alt = resolution.record.alternative
      ? ` (alternative: ${resolution.record.alternative})`
      : ''
    throw new Error(
      `Environment ${options.envName} is unavailable on ${options.platform}: ${resolution.record.reason}${alt}`
    )
  }

  if (resolution.backend === 'conda') {
    throw new Error(`Environment ${options.envName} uses conda backend on ${options.platform}`)
  }

  const runtime = resolution.backend === 'phi-r' ? 'r' : 'python'
  publish({
    stage: 'preparing',
    envName: options.envName,
    runtime,
    percent: 0,
    message: `Preparing ${runtime === 'r' ? 'R' : 'Python'} environment ${options.envName}`
  })

  try {
    if (resolution.backend === 'uv') {
      const result = await ensureUvEnvironment({
        root: options.root,
        envId: options.envId,
        specDir: options.specDir,
        platform: options.platform,
        indexUrl: options.indexUrl,
        uvExecutable: options.uvExecutable,
        onProgress: (ev) => {
          publish({
            stage: ev.phase === 'done' ? 'done' : 'preparing',
            envName: options.envName,
            runtime,
            percent: ev.percent,
            message: ev.message
          })
        }
      })
      return { backend: 'uv', result }
    }

    const onPhiRProgress = (ev: { phase: string; percent: number; message: string }): void => {
      publish({
        stage: ev.phase === 'done' ? 'done' : 'preparing',
        envName: options.envName,
        runtime,
        percent: ev.percent,
        message: ev.message
      })
    }

    const result =
      resolution.lockPath !== undefined
        ? await ensurePhiREnvironment({
            root: options.root,
            envId: options.envId,
            lock: readJsonFile<PhiRLock>(resolution.lockPath),
            platform: options.platform,
            fetch: options.fetch,
            onProgress: onPhiRProgress
          })
        : await ensurePhiREnvironmentFromSpec({
            root: options.root,
            envId: options.envId,
            specPath: resolution.specPath,
            platform: options.platform,
            fetch: options.fetch,
            onProgress: onPhiRProgress
          })
    return { backend: 'phi-r', result }
  } catch (err) {
    if (!options.suppressError?.(err)) {
      publish({
        stage: 'error',
        envName: options.envName,
        runtime,
        percent: 0,
        message: err instanceof Error ? err.message : String(err)
      })
    }
    throw err
  }
}
