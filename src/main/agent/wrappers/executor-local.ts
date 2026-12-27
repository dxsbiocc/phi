import { spawn, type ChildProcess } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'

import {
  formatEnvironmentGuidanceText,
  type EnvironmentIssueGuidance
} from '../environment/diagnose'
import { classifyRuntimeFailure } from '../environment/failure-classifier'
import { listAvailableRemoteHostProfiles, type RemoteHostProfile } from '../remote-hosts'
import { getPhiAgentDir } from '../runtime-paths'
import { emitLocalWrapperOutputSidecars } from '../scientific-context/producer'
import { toWslPath, wslProcessEnvironment } from '../envs/wsl'
import { findWrapperCatalogEntry } from './catalog'
import { readWrapperMirrorSettings } from '../app-settings'
import { resolveEffectiveWrapperMirrors } from '../../../shared/wrapperMirrorTypes'
import { prepareNextflowProfile } from './composition/conda-profile'
import { buildContainerMirrorNextflowConfig } from './composition/mirror-config'
import { missingPrimaryOutputs } from './composition/validate'
import { readTail } from './composition/stored-job-status'
import { readWrapperRun } from './store'
import {
  nextflowLaunchRecord,
  resolveNextflowLaunch,
  type NextflowLaunchContext
} from './composition/nextflow-launch'
import {
  trackWslNextflowProcess,
  wslNextflowParams,
  wslNextflowProcess
} from './composition/nextflow-wsl'
import { checkLocalDoctor } from './doctor'
import { buildNextflowInvocation } from './executor-nextflow'
import { renderLocalResourceLimitsConfig } from './local-preflight'
import { captureLocalRuntimeProvenance } from './runtime-provenance'
import {
  appendWrapperAuditEvent,
  appendWrapperRunEvent,
  getWrapperRunsDir,
  writeWrapperRun,
  writeWrapperRuntimeProvenance
} from './store'
import { startWeblogListener, type WeblogListenerHandle } from './weblog-listener'
import type { WrapperManifest } from './manifest-types'
import type { WrapperOutputRecord, WrapperRun, WrapperRunPlan, WrapperRunState } from './types'

import { errorMessage } from '../../../shared/errorCodes'
/** Matches `node:child_process`'s `spawn` — injectable so tests can fake Nextflow without it installed. */
export type SpawnImpl = typeof spawn

export interface RunLocalWrapperOptions {
  agentDir?: string
  spawnImpl?: SpawnImpl
  /**
   * Injectable so tests can simulate host runtime checks (currently Docker)
   * without it actually being installed. Defaults to the real local doctor.
   */
  doctorImpl?: typeof checkLocalDoctor
  /** Managed/explicit-host Nextflow resolution inputs. No runtime session means no build prompt. */
  nextflowLaunch?: Omit<
    NextflowLaunchContext,
    'profile' | 'runtimeSessionId' | 'wrapperId' | 'signal'
  >
  /** Bundled micromamba override used by tests for the conda-profile setup. */
  micromambaPath?: string
}

function ensureDir(path: string): void {
  if (!existsSync(path)) mkdirSync(path, { recursive: true })
}

function collectOutputs(manifest: WrapperManifest, absoluteOutDir: string): WrapperOutputRecord[] {
  return manifest.outputs.map((output) => {
    if (output.path.trim() === '') {
      return {
        id: output.id,
        path: output.path,
        exists: false,
        primary: output.primary,
        location: 'local'
      }
    }
    const path = join(absoluteOutDir, output.path)
    const exists = existsSync(path)
    let bytes: number | undefined
    if (exists) {
      try {
        bytes = statSync(path).size
      } catch {
        bytes = undefined
      }
    }
    return { id: output.id, path, exists, bytes, primary: output.primary, location: 'local' }
  })
}

function transition(
  run: WrapperRun,
  agentDir: string,
  state: WrapperRunState,
  patch: Partial<WrapperRun> = {}
): WrapperRun {
  const updated: WrapperRun = { ...run, ...patch, state, updatedAt: new Date().toISOString() }
  writeWrapperRun(updated, agentDir)
  appendWrapperRunEvent(
    run.runId,
    { type: 'run_state_changed', timestamp: updated.updatedAt, state },
    agentDir
  )
  appendWrapperAuditEvent(
    {
      type: 'run_state_changed',
      timestamp: updated.updatedAt,
      actor: run.actor,
      runId: run.runId,
      planId: run.planId,
      wrapperId: run.wrapper.canonicalId,
      wrapperVersion: run.wrapper.version,
      detail: { state }
    },
    agentDir
  )
  return updated
}

function failRun(
  run: WrapperRun,
  agentDir: string,
  reason: string,
  patch: Partial<WrapperRun> = {}
): WrapperRun {
  const failed = transition(run, agentDir, 'failed', {
    ...patch,
    completedAt: new Date().toISOString()
  })
  appendWrapperAuditEvent(
    {
      type: 'run_state_changed',
      timestamp: failed.updatedAt,
      actor: run.actor,
      runId: run.runId,
      planId: run.planId,
      wrapperId: run.wrapper.canonicalId,
      wrapperVersion: run.wrapper.version,
      detail: { state: 'failed', reason }
    },
    agentDir
  )
  return failed
}

function readStream(stream: NodeJS.ReadableStream | null, onChunk: (chunk: Buffer) => void): void {
  stream?.on('data', (chunk: Buffer) => onChunk(chunk))
}

function safeRemoteHosts(agentDir: string): RemoteHostProfile[] {
  try {
    return listAvailableRemoteHostProfiles(agentDir)
  } catch {
    return []
  }
}

function classifyLocalRunFailure(input: {
  errorText: string
  exitCode?: number
  agentDir: string
}): { failureGuidance: EnvironmentIssueGuidance; environmentError: string } | undefined {
  const guidance = classifyRuntimeFailure({
    errorText: input.errorText,
    ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
    ref: 'phi:nextflow@1',
    platform: process.platform,
    remoteHosts: safeRemoteHosts(input.agentDir)
  })
  if (!guidance) return undefined
  return {
    failureGuidance: guidance,
    environmentError: formatEnvironmentGuidanceText(guidance)
  }
}

/**
 * Drives one local run from `created` through `running` to a terminal
 * state, spawning the wrapper's fixed Nextflow entrypoint as a real child
 * process. `spawnImpl` is injectable so CI can fake Nextflow's behavior —
 * a real local Nextflow smoke run is a manual step, not a CI dependency.
 */
export async function runLocalWrapperExecution(
  run: WrapperRun,
  plan: WrapperRunPlan,
  options: RunLocalWrapperOptions = {}
): Promise<WrapperRun> {
  const agentDir = options.agentDir ?? getPhiAgentDir()
  const spawnImpl = options.spawnImpl ?? spawn
  const doctorImpl = options.doctorImpl ?? checkLocalDoctor

  const entry = findWrapperCatalogEntry(run.wrapper.canonicalId, run.wrapper.version, agentDir)
  if (!entry) {
    return failRun(
      run,
      agentDir,
      `Installed Wrapper not found: ${run.wrapper.canonicalId}@${run.wrapper.version}`
    )
  }
  const manifest = entry.manifest
  const nextflowProfile = plan.nextflowProfile ?? plan.profile
  const resolved = await resolveNextflowLaunch({
    ...options.nextflowLaunch,
    profile: nextflowProfile,
    wrapperId: run.wrapper.canonicalId
  })
  if (!resolved.ok) {
    return failRun(run, agentDir, resolved.error, {
      environmentError: resolved.error,
      ...(resolved.guidance ? { failureGuidance: resolved.guidance } : {})
    })
  }
  const launch = resolved.launch
  const wsl = launch.source === 'managed' ? launch.wsl : undefined

  const requiresDocker =
    manifest.engine.profiles.find((profile) => profile.id === run.profile)?.containerRuntime ===
    'docker'
  const doctor = doctorImpl({ requireDocker: !wsl && requiresDocker, workspaceDir: run.cwd })
  if (!doctor.ok) {
    const failedChecks = doctor.checks.filter((check) => !check.ok)
    const missing = failedChecks
      .map((check) => {
        const parts = [check.label]
        if (check.detail) parts.push(check.detail)
        if (check.suggestion) parts.push(check.suggestion)
        return parts.join('：')
      })
      .join('；')
    const reason = `Local environment check failed: ${missing}`
    return failRun(run, agentDir, reason, { environmentError: reason })
  }

  const runDir = join(getWrapperRunsDir(agentDir), run.runId)
  const logsDir = join(runDir, 'logs')
  ensureDir(runDir)
  ensureDir(logsDir)

  const absoluteOutDir = join(run.cwd, run.outDir)
  ensureDir(absoluteOutDir)

  const mirrors = resolveEffectiveWrapperMirrors(readWrapperMirrorSettings(agentDir))
  let preparedProfile: ReturnType<typeof prepareNextflowProfile>
  try {
    preparedProfile = prepareNextflowProfile(
      nextflowProfile,
      launch.runtimeRoot,
      launch.env,
      options.micromambaPath,
      wsl,
      mirrors.condaMirrorBaseUrl
    )
  } catch (error) {
    const reason = errorMessage(error)
    const classified = classifyLocalRunFailure({ errorText: reason, agentDir })
    return failRun(run, agentDir, reason, {
      environmentError: classified?.environmentError ?? reason,
      ...(classified ? { failureGuidance: classified.failureGuidance } : {})
    })
  }

  let weblog: WeblogListenerHandle | undefined
  // The local weblog listener binds Windows loopback, which is not reachable
  // from Linux under the default WSL2 NAT mode. The regular run logs still stream.
  if (!wsl && run.steps && run.steps.length > 0) {
    weblog = await startWeblogListener(run.runId, run.steps, agentDir)
  }

  const invocation = buildNextflowInvocation(
    manifest,
    plan,
    entry.installedPath,
    absoluteOutDir,
    weblog?.url
  )
  writeFileSync(join(runDir, 'params.json'), invocation.paramsJson, 'utf-8')
  writeFileSync(
    join(runDir, 'nextflow.json'),
    `${JSON.stringify(nextflowLaunchRecord(launch), null, 2)}\n`,
    'utf-8'
  )
  try {
    const runtime = await captureLocalRuntimeProvenance({
      launch,
      profile: nextflowProfile,
      wrapperMainNf: join(entry.installedPath, manifest.engine.entrypoint)
    })
    writeWrapperRuntimeProvenance(run.runId, runtime, agentDir)
  } catch {
    // Runtime provenance is best-effort and must never block execution.
  }

  if (preparedProfile.config) {
    const configPath = join(runDir, 'conda.config')
    writeFileSync(configPath, preparedProfile.config, 'utf-8')
    invocation.args.push('-c', configPath)
  }

  const mirrorConfig = buildContainerMirrorNextflowConfig({
    profile: nextflowProfile,
    mirrors,
    wrapperMainNf: join(entry.installedPath, manifest.engine.entrypoint)
  })
  if (mirrorConfig) {
    const mirrorConfigPath = join(runDir, 'mirrors.config')
    writeFileSync(mirrorConfigPath, mirrorConfig, 'utf-8')
    invocation.args.push('-c', mirrorConfigPath)
  }

  if (plan.localPreflight?.localCaps) {
    const resourceConfigPath = join(runDir, 'local-resources.config')
    writeFileSync(
      resourceConfigPath,
      renderLocalResourceLimitsConfig(plan.localPreflight.localCaps),
      'utf-8'
    )
    invocation.args.push('-c', resourceConfigPath)
  }

  let processPlan: { executable: string; args: string[] } = {
    executable: launch.command,
    args: invocation.args
  }
  if (wsl) {
    try {
      const pathParams = ['outdir', ...manifest.inputs.map((input) => input.id)]
      const params = wslNextflowParams(JSON.parse(invocation.paramsJson), pathParams, (path) =>
        toWslPath(wsl.ready, path)
      )
      writeFileSync(join(runDir, 'params.wsl.json'), JSON.stringify(params, null, 2), 'utf-8')
      invocation.args[invocation.args.indexOf('-params-file') + 1] = 'params.wsl.json'
      processPlan = wslNextflowProcess(wsl, {
        command: launch.command,
        args: invocation.args,
        cwd: runDir,
        env: preparedProfile.env,
        graceMs: 10_000
      })
    } catch (error) {
      const reason = errorMessage(error)
      return failRun(run, agentDir, reason, { environmentError: reason })
    }
  }

  transition(run, agentDir, 'provisioning')
  const running = transition(run, agentDir, 'running', { startedAt: new Date().toISOString() })

  const exitCode = await spawnAndCaptureNextflow(spawnImpl, processPlan, {
    wsl: Boolean(wsl),
    runDir,
    logsDir,
    env: preparedProfile.env
  })
  await weblog?.stop()
  const latestStepStates = readWrapperRun(run.runId, agentDir)?.stepStates
  const runningWithSteps = latestStepStates ? { ...running, stepStates: latestStepStates } : running
  if (exitCode !== 0) {
    const combinedLogs = [
      readTail(join(logsDir, 'stderr.log'), 8192),
      readTail(join(logsDir, 'stdout.log'), 8192)
    ]
      .filter(Boolean)
      .join('\n')
    const classified = classifyLocalRunFailure({
      errorText: combinedLogs,
      exitCode,
      agentDir
    })
    return transition(runningWithSteps, agentDir, 'failed', {
      completedAt: new Date().toISOString(),
      exitCode,
      ...(classified ?? {})
    })
  }
  return finalizeLocalRunOutputs(
    runningWithSteps,
    manifest,
    runDir,
    absoluteOutDir,
    agentDir,
    exitCode
  )
}

async function spawnAndCaptureNextflow(
  spawnImpl: SpawnImpl,
  processPlan: { executable: string; args: string[] },
  options: { wsl: boolean; runDir: string; logsDir: string; env: NodeJS.ProcessEnv }
): Promise<number> {
  return new Promise<number>((resolve) => {
    let child: ChildProcess
    try {
      child = spawnImpl(processPlan.executable, processPlan.args, {
        ...(options.wsl
          ? { env: wslProcessEnvironment(), windowsHide: true }
          : { cwd: options.runDir, env: options.env }),
        stdio: [options.wsl ? 'pipe' : 'ignore', 'pipe', 'pipe']
      })
      if (options.wsl) trackWslNextflowProcess(child)
    } catch {
      resolve(1)
      return
    }

    const stdoutPath = join(options.logsDir, 'stdout.log')
    const stderrPath = join(options.logsDir, 'stderr.log')
    writeFileSync(stdoutPath, '')
    writeFileSync(stderrPath, '')
    readStream(child.stdout, (chunk) => {
      try {
        appendFileSync(stdoutPath, chunk)
      } catch {
        // Streaming stdout capture is best-effort.
      }
    })
    readStream(child.stderr, (chunk) => {
      try {
        appendFileSync(stderrPath, chunk)
      } catch {
        // Streaming stderr capture is best-effort.
      }
    })
    child.on('error', () => resolve(1))
    child.on('close', (code) => {
      resolve(code ?? 1)
    })
  })
}

function finalizeLocalRunOutputs(
  running: WrapperRun,
  manifest: WrapperManifest,
  runDir: string,
  absoluteOutDir: string,
  agentDir: string,
  exitCode: number
): WrapperRun {
  const collecting = transition(running, agentDir, 'collecting')
  const outputs = collectOutputs(manifest, absoluteOutDir)
  const missingOutputs = missingPrimaryOutputs(outputs)
  writeFileSync(
    join(runDir, 'outputs.json'),
    `${JSON.stringify({ runId: running.runId, outputs }, null, 2)}\n`
  )
  writeFileSync(
    join(runDir, 'summary.json'),
    `${JSON.stringify(
      {
        runId: running.runId,
        state: missingOutputs.length > 0 ? 'failed' : 'completed',
        outputs,
        missingOutputs
      },
      null,
      2
    )}\n`
  )

  if (missingOutputs.length > 0) {
    return failRun(collecting, agentDir, `Missing primary outputs: ${missingOutputs.join(', ')}`, {
      exitCode,
      outputs,
      missingOutputs
    })
  }

  let runParams: Record<string, unknown> = {}
  try {
    const paramsPath = join(runDir, 'params.json')
    if (existsSync(paramsPath)) {
      const parsed = JSON.parse(readFileSync(paramsPath, 'utf-8')) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        runParams = parsed as Record<string, unknown>
      }
    }
  } catch {
    // Default to empty params if params.json cannot be parsed.
  }
  emitLocalWrapperOutputSidecars({
    wrapperId: running.wrapper.canonicalId,
    runId: running.runId,
    outputs,
    declarationsByOutputId: Object.fromEntries(
      manifest.outputs.map((out) => [out.id, out.scientificContext])
    ),
    params: runParams,
    baseDir: running.cwd
  })

  return transition(collecting, agentDir, 'completed', {
    completedAt: new Date().toISOString(),
    exitCode,
    outputs,
    missingOutputs
  })
}
