import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

import type { WrapperRunSharedAssetsSummary } from '../../../../shared/sharedReferenceTypes'
import type { WrapperOutputRecord } from '../types'
import { resolveCommand } from '../../envs'
import { toWslPath, wslProcessEnvironment, type ReadyWsl } from '../../envs/wsl'
import { readWrapperMirrorSettings } from '../../app-settings'
import { resolveEffectiveWrapperMirrors } from '../../../../shared/wrapperMirrorTypes'
import { prepareNextflowProfile } from './conda-profile'
import { buildContainerMirrorNextflowConfig } from './mirror-config'
import { parseWrapperCompositionManifest } from './manifest'
import {
  resolveNextflowLaunch,
  wslNextflowProfileError,
  type NextflowLaunch,
  type NextflowLaunchContext
} from './nextflow-launch'
import {
  stopWslNextflowProcesses,
  trackWslNextflowProcess,
  wslNextflowParams,
  wslNextflowProcess
} from './nextflow-wsl'
import { buildResourceConfig, type WrapperRunResources } from './resources'

/** Execution profile a wrapper can run under — see each `wrapper/nextflow.config`'s `profiles {}` block. */
export const WRAPPER_EXECUTION_PROFILES = ['docker', 'singularity', 'conda'] as const
export type WrapperExecutionProfile = (typeof WRAPPER_EXECUTION_PROFILES)[number]

/**
 * Runs the fixed smoke command from
 * resources/skills/create-wrapper/references/guide.md section 5/7:
 * `nextflow run wrapper/main.nf -params-file wrapper/params.json`, with
 * agent-supplied overrides merged into the wrapper's own default params.
 *
 * Which `nextflow` runs, and with which environment, is decided by
 * `resolveNextflowLaunch` (managed `phi:nextflow@1` by default, an explicitly chosen
 * host nextflow otherwise). The host PATH is never searched.
 */

export interface WrapperRunResult {
  success: boolean
  /** True when the run was stopped through `signal`; `success` is then false. */
  cancelled?: boolean
  exitCode: number
  /** Combined, tail-truncated stdout+stderr — enough to explain success/failure, not the full log. */
  output: string
  /** Remote runs only: contact was lost, so the true outcome is unknown (the run may still be going). */
  lost?: boolean
  /** Remote runs only: Phi stopped watching but left the run going on the cluster. */
  detached?: boolean
  /** Remote runs only: outputs as found on the cluster (a local `existsSync` cannot see them). */
  remote?: { outputs: WrapperOutputRecord[]; missingOutputs: string[] }
  /** Shared reference assets reused or published during this run. */
  sharedAssets?: WrapperRunSharedAssetsSummary
}

export interface RunWrapperOptions {
  /** Aborting stops Nextflow: SIGTERM to its whole process group, SIGKILL after `killGraceMs`. */
  signal?: AbortSignal
  killGraceMs?: number
}

export interface StartWrapperOptions extends RunWrapperOptions {
  /** Called with each chunk of Nextflow's combined stdout/stderr as it arrives. */
  onOutput?: (chunk: string) => void
  /** Overrides the wrapper's own cpus/memory/time for every process of this run. */
  resources?: WrapperRunResources
  /** Additional host directories to bind-mount read-only inside containers (e.g. shared reference roots). */
  readOnlyBindMounts?: readonly string[]
  /** The `nextflow` to spawn and its environment, from `resolveNextflowLaunch`. */
  launch: NextflowLaunch
  /** Phi agent directory for reading global mirror settings; defaults to the active agent dir. */
  agentDir?: string
}

export interface RunWrapperCompositionOptions extends RunWrapperOptions {
  /** Resolved with `resolveNextflowLaunch` when absent. */
  launch?: NextflowLaunch
  /** Passed to `resolveNextflowLaunch` when `launch` is absent. */
  launchContext?: Omit<NextflowLaunchContext, 'profile' | 'signal'>
}

/** A running (or already finished) Nextflow process. */
export interface WrapperProcess {
  pid: number | undefined
  /** Resolves once Nextflow has exited. Never rejects. */
  done: Promise<WrapperRunResult>
  /** Stops Nextflow (SIGTERM to its process group, SIGKILL after the grace period). Idempotent. */
  cancel: () => void
  /**
   * Remote runs only: stop watching without stopping the run, which carries on on the
   * cluster. `done` then resolves with `detached: true`. Absent for local runs, which
   * cannot outlive the app.
   */
  detach?: () => void
}

const DEFAULT_KILL_GRACE_MS = 10_000
const MAX_BUFFERED_OUTPUT = 64 * 1024

// Nextflow runs in its own process group so a cancel reaches java, the launcher
// script and anything they spawned. Live groups are tracked so quitting the app
// cannot leave an orphaned pipeline behind.
const activeGroups = new Set<number>()
let exitHookInstalled = false

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, signal)
  } catch {
    // Already gone.
  }
}

/** SIGTERM every live Nextflow process group. Called on app quit; also runs on process exit. */
export function killAllWrapperProcesses(): void {
  for (const pid of activeGroups) signalGroup(pid, 'SIGTERM')
  stopWslNextflowProcesses()
}

function uniqueBindMounts(paths: readonly string[]): string[] {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const raw of paths) {
    const trimmed = raw.trim()
    if (!trimmed || /[\0\r\n]/.test(trimmed)) continue
    const normalized = trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed
    if (seen.has(normalized)) continue
    seen.add(normalized)
    unique.push(normalized)
  }
  return unique
}

function installExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.once('exit', killAllWrapperProcesses)
}

/**
 * Starts Nextflow for `wrapperDir` and returns immediately. `wrapperDir` is the
 * `wrapper/` adapter directory (containing wrapper.yaml/main.nf/params.json);
 * Nextflow is launched with cwd set to its parent (the module/subworkflow
 * root), matching the fixed command's own relative path (`wrapper/main.nf`).
 * Throws synchronously for an unknown profile, or for the conda profile when the
 * bundled micromamba is missing.
 */
export function startWrapperComposition(
  wrapperDir: string,
  overrides: Record<string, unknown>,
  profile: WrapperExecutionProfile = 'docker',
  options: StartWrapperOptions
): WrapperProcess {
  if (!WRAPPER_EXECUTION_PROFILES.includes(profile)) {
    throw new Error(
      `Unknown execution profile: ${profile}. Must be one of ${WRAPPER_EXECUTION_PROFILES.join(', ')}.`
    )
  }
  const { signal } = options
  if (signal?.aborted) {
    return {
      pid: undefined,
      done: Promise.resolve({ success: false, cancelled: true, exitCode: -1, output: '' }),
      cancel: () => undefined
    }
  }

  const { launch } = options
  const wsl = launch.source === 'managed' ? launch.wsl : undefined
  if (wsl && profile !== 'conda') throw new Error(wslNextflowProfileError(profile))
  const mirrors = resolveEffectiveWrapperMirrors(readWrapperMirrorSettings(options.agentDir))
  // Built before anything is written, so a missing micromamba throws with nothing to clean up.
  const preparedProfile = prepareNextflowProfile(
    profile,
    launch.runtimeRoot,
    launch.env,
    undefined,
    wsl,
    mirrors.condaMirrorBaseUrl
  )
  const defaultParams = JSON.parse(
    readFileSync(join(wrapperDir, 'params.json'), 'utf-8')
  ) as Record<string, unknown>
  const mergedParams = { ...defaultParams, ...overrides }
  const params = wsl ? compositionWslParams(wrapperDir, mergedParams, wsl.ready) : mergedParams

  const tmpDir = mkdtempSync(join(tmpdir(), 'phi-wrapper-run-'))
  const graceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS
  let child: ReturnType<typeof spawn>
  try {
    const paramsFilePath = join(tmpDir, 'params.json')
    writeFileSync(paramsFilePath, JSON.stringify(params, null, 2))

    const componentDir = dirname(wrapperDir)
    // The launch env already sets NXF_DISABLE_CHECK_LATEST: the launcher otherwise curls
    // nextflow.io for a newer version, with no timeout.
    const env = { ...preparedProfile.env }
    if (
      profile === 'singularity' &&
      process.platform !== 'win32' &&
      !resolveCommand('singularity', env.PATH ?? '')
    ) {
      const apptainer = resolveCommand('apptainer', env.PATH ?? '')
      if (apptainer) {
        symlinkSync(apptainer, join(tmpDir, 'singularity'))
        env.PATH = [tmpDir, ...(env.PATH ?? '').split(delimiter).filter(Boolean)].join(delimiter)
      }
    }

    const args = ['run', 'wrapper/main.nf', '-params-file', paramsFilePath, '-profile', profile]
    if (preparedProfile.config) {
      const configPath = join(tmpDir, 'conda.config')
      writeFileSync(configPath, preparedProfile.config)
      args.push('-c', configPath)
    }
    if (profile === 'docker') {
      const existingOptionalMounts = (options.readOnlyBindMounts ?? []).filter((dir) =>
        existsSync(dir)
      )
      const mounts = uniqueBindMounts([componentDir, ...existingOptionalMounts])
      const volumeFlags = mounts
        .map((dir) => {
          const escapedDir = dir.replace(/(["\\$`])/g, '\\$1')
          return `-v "${escapedDir}:${escapedDir}:ro"`
        })
        .join(' ')
      const groovyLiteral = `-u $(id -u):$(id -g) ${volumeFlags}`
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
      const dockerConfigPath = join(tmpDir, 'docker-bundle.config')
      writeFileSync(
        dockerConfigPath,
        `// Mount wrapper component directory and shared reference roots read-only inside Docker.\ndocker.runOptions = '${groovyLiteral}'\n`
      )
      args.push('-c', dockerConfigPath)
    }
    if (profile === 'singularity' && options.readOnlyBindMounts?.length) {
      const mounts = uniqueBindMounts(options.readOnlyBindMounts).filter((dir) => existsSync(dir))
      if (mounts.length > 0) {
        const bindFlags = mounts
          .map((dir) => {
            const escapedDir = dir.replace(/(["\\$`])/g, '\\$1')
            return `-B "${escapedDir}:${escapedDir}:ro"`
          })
          .join(' ')
        const groovyLiteral = bindFlags.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
        const singularityConfigPath = join(tmpDir, 'singularity-mounts.config')
        writeFileSync(
          singularityConfigPath,
          `// Mount shared reference roots read-only inside Singularity.\nsingularity.runOptions = '${groovyLiteral}'\n`
        )
        args.push('-c', singularityConfigPath)
      }
    }
    const mirrorConfig = buildContainerMirrorNextflowConfig({
      profile,
      mirrors,
      wrapperMainNf: join(wrapperDir, 'main.nf')
    })
    if (mirrorConfig) {
      const mirrorConfigPath = join(tmpDir, 'mirrors.config')
      writeFileSync(mirrorConfigPath, mirrorConfig)
      args.push('-c', mirrorConfigPath)
    }
    const resourceConfig = buildResourceConfig(options.resources)
    if (resourceConfig) {
      const configPath = join(tmpDir, 'resources.config')
      writeFileSync(configPath, resourceConfig)
      args.push('-c', configPath)
    }

    installExitHook()
    child = spawnWrapperChild(launch, { args, cwd: componentDir, env, graceMs })
  } catch (error) {
    rmSync(tmpDir, { recursive: true, force: true })
    throw error
  }
  return monitorWrapperChild(child, { tmpDir, graceMs, viaWsl: wsl !== undefined }, options)
}

function monitorWrapperChild(
  child: ReturnType<typeof spawn>,
  { tmpDir, graceMs, viaWsl }: { tmpDir: string; graceMs: number; viaWsl: boolean },
  { signal, onOutput }: Pick<StartWrapperOptions, 'signal' | 'onOutput'>
): WrapperProcess {
  const stopWsl = viaWsl ? trackWslNextflowProcess(child) : undefined
  const pid = child.pid
  if (!viaWsl && pid !== undefined) activeGroups.add(pid)

  let combined = ''
  let cancelled = false
  let settled = false
  let killTimer: NodeJS.Timeout | undefined

  const cancel = (): void => {
    if (cancelled) return
    cancelled = true
    if (stopWsl) {
      stopWsl()
      return
    }
    if (pid === undefined) return
    signalGroup(pid, 'SIGTERM')
    killTimer = setTimeout(() => signalGroup(pid, 'SIGKILL'), graceMs)
    killTimer.unref()
  }
  signal?.addEventListener('abort', cancel, { once: true })

  const done = new Promise<WrapperRunResult>((resolve) => {
    const settle = (exitCode: number): void => {
      if (settled) return
      settled = true
      if (killTimer) clearTimeout(killTimer)
      signal?.removeEventListener('abort', cancel)
      if (pid !== undefined) activeGroups.delete(pid)
      rmSync(tmpDir, { recursive: true, force: true })
      resolve({
        success: exitCode === 0 && !cancelled,
        ...(cancelled ? { cancelled: true } : {}),
        exitCode,
        output: combined.length > 4000 ? combined.slice(-4000) : combined
      })
    }
    const onData = (chunk: Buffer): void => {
      const text = chunk.toString('utf-8')
      combined = (combined + text).slice(-MAX_BUFFERED_OUTPUT)
      onOutput?.(text)
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.on('close', (code) => settle(code ?? -1))
    child.on('error', (error) => {
      combined += String(error)
      settle(-1)
    })
  })

  return { pid, done, cancel }
}

function spawnWrapperChild(
  launch: NextflowLaunch,
  input: { args: string[]; cwd: string; env: Record<string, string>; graceMs: number }
): ReturnType<typeof spawn> {
  if (launch.source === 'managed' && launch.wsl) {
    const plan = wslNextflowProcess(launch.wsl, { command: launch.command, ...input })
    return spawn(plan.executable, plan.args, { env: wslProcessEnvironment(), windowsHide: true })
  }
  return spawn(launch.command, input.args, {
    cwd: input.cwd,
    env: input.env,
    detached: process.platform !== 'win32'
  })
}

function compositionWslParams(
  wrapperDir: string,
  params: Record<string, unknown>,
  wsl: ReadyWsl
): Record<string, unknown> {
  const manifest = parseWrapperCompositionManifest(
    readFileSync(join(wrapperDir, 'wrapper.yaml'), 'utf8')
  )
  const keys = Object.entries(manifest.params)
    .filter(([, declaration]) => declaration.kind !== 'option')
    .map(([key]) => key)
  return wslNextflowParams(params, keys, (path) => toWslPath(wsl, path))
}

/** Blocking form of {@link startWrapperComposition}: resolves when Nextflow exits. */
export async function runWrapperComposition(
  wrapperDir: string,
  overrides: Record<string, unknown>,
  profile: WrapperExecutionProfile = 'docker',
  options: RunWrapperCompositionOptions = {}
): Promise<WrapperRunResult> {
  if (options.signal?.aborted) {
    return { success: false, cancelled: true, exitCode: -1, output: '' }
  }
  let launch = options.launch
  if (!launch) {
    const resolved = await resolveNextflowLaunch({
      ...options.launchContext,
      profile,
      ...(options.signal ? { signal: options.signal } : {})
    })
    if (!resolved.ok) return { success: false, exitCode: -1, output: resolved.error }
    launch = resolved.launch
  }
  const { signal, killGraceMs } = options
  return startWrapperComposition(wrapperDir, overrides, profile, {
    launch,
    ...(signal ? { signal } : {}),
    ...(killGraceMs !== undefined ? { killGraceMs } : {})
  }).done
}
