import { realpathSync } from 'node:fs'
import { basename, resolve } from 'node:path'

import { listInstalledPlugins, loadedPlugins, type LoadedPlugin } from '../plugins/loader'
import { installedSkillPackageIdForDir } from '../packages/store'

import { getRuntimeRoot, type PhiPlatform } from '../envs'
import { applyOverrides } from '../envs/project-environments'
import { collectArtifacts, type ReadArtifactOk } from './artifacts'
import type { ScriptTool, ValidatedSkill } from './skill'
import type { EnvironmentBuilds } from './environment-builds'
import { ensureEnvironmentReady, isBuilding, type ConfirmBuildRequest } from './environment-gate'
import { validateSkillRunTimeoutMs } from './skill-run'
import {
  EnvironmentNotReadyError,
  describeEnvironment,
  resolveSkillEnvironment,
  runScriptTool,
  runSkillScript,
  scriptToolApproval,
  scriptToolsOf,
  validateSkill,
  type ScriptToolResult,
  type SkillRunResult,
  type SkillValidationResult
} from './index'
import { scriptPathFromRun, type ScriptToolDescriptor } from './skill-tool-types'

import { errorMessage } from '../../../shared/errorCodes'

export type { ConfirmBuildRequest }

export interface SkillNotReady {
  notReady: {
    ref: string
    envId: string
    message: string
  }
}

export interface PresentArtifactsRequest {
  runtimeSessionId: string
  toolCallId: string
  artifacts: ReadArtifactOk[]
  envId: string
}

export interface SkillHostRunOptions {
  signal?: AbortSignal
  /** Bounds the machine script execution stage only; never cuts off environment confirmation. */
  timeoutMs?: number
}

export interface SkillHost {
  scriptTools(params: unknown): Promise<{ tools: ScriptToolDescriptor[]; problems: string[] }>
  run(params: unknown, options?: SkillHostRunOptions): Promise<SkillRunResult | SkillNotReady>
  scriptTool(
    params: unknown,
    options?: Pick<SkillHostRunOptions, 'signal'>
  ): Promise<ScriptToolResult>
  cancel(params: unknown): void
  approvalFor(toolName: string, input: unknown): 'exec' | 'read' | 'write' | undefined
  listToolClassifications(cwd?: string): Record<string, 'exec' | 'read' | 'write'>
}

interface RememberedTool {
  skill: ValidatedSkill
  tool: ScriptTool
  pluginId?: string
}

interface ResolvedSkill {
  skill: ValidatedSkill
  pluginId?: string
}

type EnvironmentGate =
  | { action: 'continue'; warnings: string[] }
  | { action: 'notReady'; notReady: SkillNotReady['notReady']; warnings: string[] }
  | { action: 'aborted'; envId: string; warnings: string[] }

const MAX_CANCELLED_REQUEST_IDS = 512
const DEFAULT_POST_STEP_TIMEOUT_MS = 60_000

const APPROVAL_SEVERITY: Readonly<Record<'read' | 'write' | 'exec', number>> = {
  read: 1,
  write: 2,
  exec: 3
}

function stricterApproval(
  a: 'read' | 'write' | 'exec',
  b: 'read' | 'write' | 'exec'
): 'read' | 'write' | 'exec' {
  return APPROVAL_SEVERITY[a] >= APPROVAL_SEVERITY[b] ? a : b
}

/**
 * Main-process handlers for `skills.*`. A missing environment is not replaced by the host.
 * With a `runtimeSessionId`, the user can confirm a build; otherwise the call stays not-ready.
 */
export function createSkillHost({
  runtimeRoot = getRuntimeRoot(),
  listSkillDirs,
  environmentsDir,
  platform,
  builds,
  confirmBuild,
  presentArtifacts,
  presentArtifactsTimeoutMs = DEFAULT_POST_STEP_TIMEOUT_MS,
  agentDir
}: {
  runtimeRoot?: string
  listSkillDirs: (cwd: string) => Promise<string[]>
  environmentsDir?: string
  platform?: PhiPlatform
  builds?: EnvironmentBuilds
  confirmBuild?: (request: ConfirmBuildRequest) => Promise<boolean>
  presentArtifacts?: (request: PresentArtifactsRequest) => Promise<void> | void
  /** Bounds the post-execution artifact presentation machine step; never cuts off confirmBuild. */
  presentArtifactsTimeoutMs?: number
  /** Phi agent directory override used by tests and isolated runtime instances. */
  agentDir?: string
}): SkillHost {
  const validatedPostStepTimeoutMs = validatePostStepTimeoutMs(presentArtifactsTimeoutMs)
  const rememberedByCwd = new Map<string, Map<string, RememberedTool>>()
  const runs = new Map<string, AbortController>()
  const cancelled = new Set<string>()

  function begin(requestId: string): AbortController {
    if (runs.has(requestId)) {
      throw new Error(`Duplicate active skill request: ${requestId}`)
    }
    const controller = new AbortController()
    if (cancelled.delete(requestId)) controller.abort()
    runs.set(requestId, controller)
    return controller
  }

  function end(requestId: string, controller: AbortController): void {
    if (runs.get(requestId) === controller) runs.delete(requestId)
  }

  function canonicalDirKey(dirPath: string): string {
    try {
      return realpathSync(dirPath)
    } catch {
      return resolve(dirPath)
    }
  }

  function pluginOwnsSkillDir(plugin: LoadedPlugin, skillDirKey: string): boolean {
    return plugin.components.skills.some(
      (componentDir) => canonicalDirKey(componentDir) === skillDirKey
    )
  }

  function owningPlugin(skillDir: string, projectDir: string): LoadedPlugin | undefined {
    const skillDirKey = canonicalDirKey(skillDir)
    return loadedPlugins({ ...(agentDir ? { agentDir } : {}), projectDir }).find((plugin) =>
      pluginOwnsSkillDir(plugin, skillDirKey)
    )
  }

  async function resolveSkill(
    cwd: string,
    name: string,
    allowedSkills?: readonly string[],
    requestedPluginId?: string
  ): Promise<ResolvedSkill> {
    if (allowedSkills && !allowedSkills.includes(name))
      throw new Error(`skill '${name}' is disabled`)
    const requestedPlugin = requestedPluginId
      ? listInstalledPlugins(agentDir ? { agentDir } : {}).find(
          (plugin) => plugin.id === requestedPluginId
        )
      : undefined
    const dirs = [...(await listSkillDirs(cwd)), ...(requestedPlugin?.components.skills ?? [])]
    const dir = dirs.find(
      (candidate) =>
        basename(candidate) === name || installedSkillPackageIdForDir(candidate, agentDir) === name
    )
    if (!dir) throw new Error(`unknown skill '${name}'`)
    const dirKey = canonicalDirKey(dir)
    const plugin =
      owningPlugin(dir, cwd) ??
      (requestedPlugin && pluginOwnsSkillDir(requestedPlugin, dirKey) ? requestedPlugin : undefined)
    let validation: SkillValidationResult
    try {
      validation = validateSkill(dir, {
        insidePlugin: plugin !== undefined,
        expectedName: installedSkillPackageIdForDir(dir, agentDir)
      })
    } catch (error) {
      const message = errorMessage(error)
      throw new Error(`invalid skill '${name}': ${message}`)
    }
    if (!validation.ok || !validation.skill) {
      const detail = validation.errors
        .map((problem) => `${problem.path}: ${problem.message}`)
        .join('; ')
      throw new Error(`invalid skill '${name}': ${detail || 'validation failed'}`)
    }
    const pluginId = plugin?.id
    return { skill: validation.skill, ...(pluginId ? { pluginId } : {}) }
  }

  async function gateEnvironment(input: {
    skill: ValidatedSkill
    projectDir: string
    scriptPath?: string
    sessionEnvironment?: string
    runtimeSessionId?: string
    pluginId?: string
    signal: AbortSignal
  }): Promise<EnvironmentGate> {
    const choice = resolveSkillEnvironment(input.skill, input.sessionEnvironment, input.scriptPath)
    const applied = applyOverrides(choice.ref, input.projectDir)
    const warnings = [...choice.warnings, ...applied.warnings]
    let descriptor: ReturnType<typeof describeEnvironment>
    try {
      descriptor = describeEnvironment(applied.ref, {
        skill: input.skill,
        projectDir: input.projectDir,
        pluginId: input.pluginId,
        agentDir,
        ...(environmentsDir ? { environmentsDir } : {}),
        ...(platform ? { platform } : {})
      })
    } catch {
      // An unusable reference is reported by the executor in its own result shape.
      return { action: 'continue', warnings }
    }
    const outcome = await ensureEnvironmentReady({
      root: runtimeRoot,
      descriptor,
      ref: applied.ref,
      requester: { skill: input.skill.name },
      ...(input.runtimeSessionId ? { runtimeSessionId: input.runtimeSessionId } : {}),
      ...(builds ? { builds } : {}),
      ...(confirmBuild ? { confirmBuild } : {}),
      signal: input.signal
    })
    if (outcome.status === 'ready') return { action: 'continue', warnings }
    if (outcome.status === 'aborted') return { action: 'aborted', envId: outcome.envId, warnings }
    // Without a session to ask, the executor reports its own not-ready text.
    if (
      !isBuilding(builds, outcome.envId) &&
      (!input.runtimeSessionId || !confirmBuild || !builds)
    ) {
      return { action: 'continue', warnings }
    }
    return {
      action: 'notReady',
      warnings,
      notReady: { ref: outcome.ref, envId: outcome.envId, message: outcome.message }
    }
  }

  function normalizeCwdKey(cwd: string): string {
    let canonical: string
    try {
      canonical = realpathSync(cwd)
    } catch {
      canonical = resolve(cwd)
    }
    return process.platform === 'win32' ? canonical.toLowerCase() : canonical
  }

  return {
    async scriptTools(params) {
      const cwd = requireString(requireRecord(params), 'cwd')
      const cwdKey = normalizeCwdKey(cwd)
      const dirs = await listSkillDirs(cwd)
      const tools: ScriptToolDescriptor[] = []
      const problems: string[] = []
      const seenNames = new Set<string>()
      const cwdRemembered = new Map<string, RememberedTool>()
      const activePlugins = loadedPlugins({ ...(agentDir ? { agentDir } : {}), projectDir: cwd })
      const pluginBySkillDir = new Map<
        string,
        { plugin: LoadedPlugin; validatedSkill?: ValidatedSkill }
      >()
      for (const plugin of activePlugins) {
        const skillByDirKey = new Map(
          plugin.skills.map((skill) => [canonicalDirKey(skill.dir), skill] as const)
        )
        for (const componentDir of plugin.components.skills) {
          const key = canonicalDirKey(componentDir)
          pluginBySkillDir.set(key, {
            plugin,
            validatedSkill: skillByDirKey.get(key)
          })
        }
      }

      for (const dir of dirs) {
        const dirKey = canonicalDirKey(dir)
        const pluginMatch = pluginBySkillDir.get(dirKey)
        const plugin = pluginMatch?.plugin
        let skill: ValidatedSkill | undefined = pluginMatch?.validatedSkill
        if (!skill) {
          let validation: SkillValidationResult
          try {
            validation = validateSkill(dir, {
              insidePlugin: plugin !== undefined,
              expectedName: installedSkillPackageIdForDir(dir, agentDir)
            })
          } catch (error) {
            const message = errorMessage(error)
            problems.push(`invalid skill '${basename(dir)}': ${message}`)
            continue
          }
          if (!validation.ok || !validation.skill) {
            const error = validation.errors[0]
            problems.push(
              error
                ? `invalid skill '${basename(dir)}': ${error.path}: ${error.message}`
                : `invalid skill '${basename(dir)}'`
            )
            continue
          }
          skill = validation.skill
        }
        const prefix = plugin?.toolPrefix ?? skill.phi?.toolPrefix
        if (!prefix) continue
        for (const tool of scriptToolsOf(skill, { prefix })) {
          if (seenNames.has(tool.name)) {
            problems.push(`duplicate script tool name '${tool.name}'`)
            continue
          }
          seenNames.add(tool.name)
          const scriptPath = scriptPathFromRun(tool.run)
          tools.push({
            name: tool.name,
            description: tool.description,
            parameters: tool.args,
            attachTo: [...tool.attachTo],
            skill: skill.name,
            approval: tool.approval,
            ...(scriptPath ? { script: scriptPath } : {})
          })
          const rememberedEntry: RememberedTool = {
            skill,
            tool,
            ...(plugin ? { pluginId: plugin.id } : {})
          }
          cwdRemembered.set(tool.name, rememberedEntry)
        }
      }

      rememberedByCwd.set(cwdKey, cwdRemembered)
      return { tools, problems }
    },

    async run(params, options) {
      const record = requireRecord(params)
      const requestId = requireString(record, 'requestId')
      const cwd = requireString(record, 'cwd')
      const skillName = requireString(record, 'skill')
      const script = requireString(record, 'script')
      const args = optionalStringArray(record, 'args')
      const runCwd = optionalString(record, 'runCwd')
      const sessionEnvironment = optionalString(record, 'sessionEnvironment')
      const runtimeSessionId = optionalSessionId(record)
      const allowedSkills = optionalStringArray(record, 'allowedSkills')
      const requestedPluginId = optionalString(record, 'pluginId')
      if (options?.timeoutMs !== undefined) validateSkillRunTimeoutMs(options.timeoutMs)
      if (options?.signal?.aborted) {
        cancelled.delete(requestId)
        return abortedRun('', [])
      }
      const resolved = await resolveSkill(cwd, skillName, allowedSkills, requestedPluginId)
      const skill = resolved.skill
      const pluginId = resolved.pluginId ?? requestedPluginId
      const controller = begin(requestId)
      const unlinkSignal = linkAbortSignal(controller, options?.signal)
      try {
        if (controller.signal.aborted) return abortedRun('', [])
        const gate = await gateEnvironment({
          skill,
          projectDir: cwd,
          scriptPath: script,
          ...(sessionEnvironment !== undefined ? { sessionEnvironment } : {}),
          ...(runtimeSessionId !== undefined ? { runtimeSessionId } : {}),
          ...(pluginId !== undefined ? { pluginId } : {}),
          signal: controller.signal
        })
        if (gate.action === 'aborted') return abortedRun(gate.envId, gate.warnings)
        if (gate.action === 'notReady') return { notReady: gate.notReady }
        if (controller.signal.aborted) return abortedRun('', gate.warnings)
        return await runSkillScript({
          root: runtimeRoot,
          projectDir: cwd,
          skill,
          script,
          ...(args ? { args } : {}),
          ...(runCwd !== undefined ? { cwd: runCwd } : {}),
          ...(sessionEnvironment !== undefined ? { sessionEnvironment } : {}),
          ...(pluginId !== undefined ? { pluginId } : {}),
          ...(agentDir !== undefined ? { agentDir } : {}),
          ...(environmentsDir ? { environmentsDir } : {}),
          ...(platform ? { platform } : {}),
          ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          signal: controller.signal
        })
      } catch (error) {
        if (error instanceof EnvironmentNotReadyError) {
          return {
            notReady: {
              ref: error.ref,
              envId: error.envId,
              message: `environment ${error.ref} is not ready; the user must build it first`
            }
          }
        }
        if (controller.signal.aborted || isAbortError(error)) {
          return abortedRun('', [])
        }
        throw error
      } finally {
        unlinkSignal()
        end(requestId, controller)
      }
    },

    async scriptTool(params, options) {
      const record = requireRecord(params)
      const requestId = requireString(record, 'requestId')
      const cwd = requireString(record, 'cwd')
      const toolName = requireString(record, 'tool')
      if (!Object.hasOwn(record, 'args')) throw new Error('args is required')
      const cwdMap = rememberedByCwd.get(normalizeCwdKey(cwd))
      const entry = cwdMap?.get(toolName)
      if (!entry) throw new Error(`unknown script tool '${toolName}'`)
      const sessionEnvironment = optionalString(record, 'sessionEnvironment')
      const pluginId = entry.pluginId ?? optionalString(record, 'pluginId')
      const runtimeSessionId = optionalSessionId(record)
      const toolCallId = optionalString(record, 'toolCallId')
      if (options?.signal?.aborted) {
        cancelled.delete(requestId)
        return { ok: false, error: 'aborted', warnings: [] }
      }
      const controller = begin(requestId)
      const unlinkSignal = linkAbortSignal(controller, options?.signal)
      try {
        if (controller.signal.aborted) return { ok: false, error: 'aborted', warnings: [] }
        const gate = await gateEnvironment({
          skill: entry.skill,
          projectDir: cwd,
          scriptPath:
            entry.tool.run.find((tok) => /\.(?:py|r|rmd)$/i.test(tok)) ?? entry.tool.run[0],
          ...(sessionEnvironment !== undefined ? { sessionEnvironment } : {}),
          ...(runtimeSessionId !== undefined ? { runtimeSessionId } : {}),
          ...(pluginId !== undefined ? { pluginId } : {}),
          signal: controller.signal
        })
        if (gate.action === 'aborted') {
          return { ok: false, error: 'aborted', envId: gate.envId, warnings: gate.warnings }
        }
        if (gate.action === 'notReady') {
          return {
            ok: false,
            error: gate.notReady.message,
            envId: gate.notReady.envId,
            warnings: gate.warnings
          }
        }
        if (controller.signal.aborted) {
          return { ok: false, error: 'aborted', warnings: gate.warnings }
        }
        const result = await runScriptTool({
          root: runtimeRoot,
          projectDir: cwd,
          skill: entry.skill,
          tool: entry.tool,
          args: record.args,
          ...(sessionEnvironment !== undefined ? { sessionEnvironment } : {}),
          ...(pluginId !== undefined ? { pluginId } : {}),
          ...(agentDir !== undefined ? { agentDir } : {}),
          ...(environmentsDir ? { environmentsDir } : {}),
          ...(platform ? { platform } : {}),
          signal: controller.signal
        })
        if (!result.ok) return result
        const collected = collectArtifacts(cwd, result.output)
        const presentWarnings =
          collected.artifacts.length > 0 && runtimeSessionId && toolCallId && presentArtifacts
            ? await presentCollectedArtifacts({
                presentArtifacts,
                timeoutMs: validatedPostStepTimeoutMs,
                signal: controller.signal,
                request: {
                  runtimeSessionId,
                  toolCallId,
                  artifacts: collected.artifacts,
                  envId: result.envId
                }
              })
            : []
        return {
          ok: true,
          output: result.output,
          envId: result.envId,
          warnings: [...result.warnings, ...collected.warnings, ...presentWarnings],
          presented: collected.artifacts.map((artifact) => artifact.relativePath),
          presentedArtifacts: collected.artifacts.map((artifact) => ({
            title: artifact.descriptor.title,
            path: artifact.relativePath
          }))
        }
      } finally {
        unlinkSignal()
        end(requestId, controller)
      }
    },

    cancel(params) {
      const requestId = requireString(requireRecord(params), 'requestId')
      const controller = runs.get(requestId)
      if (controller) {
        controller.abort()
        return
      }
      cancelled.delete(requestId)
      cancelled.add(requestId)
      if (cancelled.size > MAX_CANCELLED_REQUEST_IDS) {
        const oldest = cancelled.values().next().value
        if (oldest !== undefined) cancelled.delete(oldest)
      }
    },

    approvalFor(toolName, input) {
      if (toolName === 'skill_run') return 'exec'
      let strictest: 'exec' | 'read' | 'write' | undefined
      for (const cwdTools of rememberedByCwd.values()) {
        const entry = cwdTools.get(toolName)
        if (!entry) continue
        const next = scriptToolApproval(entry.tool, input)
        strictest = strictest ? stricterApproval(strictest, next) : next
      }
      return strictest
    },

    listToolClassifications(cwd) {
      const classifications: Record<string, 'exec' | 'read' | 'write'> = { skill_run: 'exec' }
      if (cwd) {
        const cwdTools = rememberedByCwd.get(normalizeCwdKey(cwd))
        if (cwdTools) {
          for (const [toolName, entry] of cwdTools) {
            classifications[toolName] = scriptToolApproval(entry.tool, {})
          }
          return classifications
        }
      }
      for (const cwdTools of rememberedByCwd.values()) {
        for (const [toolName, entry] of cwdTools) {
          const next = scriptToolApproval(entry.tool, {})
          const existing = classifications[toolName]
          classifications[toolName] = existing ? stricterApproval(existing, next) : next
        }
      }
      return classifications
    }
  }
}

async function presentCollectedArtifacts(input: {
  presentArtifacts: (request: PresentArtifactsRequest) => Promise<void> | void
  timeoutMs: number
  signal: AbortSignal
  request: PresentArtifactsRequest
}): Promise<string[]> {
  if (input.signal.aborted) {
    return ['artifacts were not presented: aborted']
  }
  try {
    await runBoundedPostStep(input.timeoutMs, input.signal, 'presenting skill artifacts', () =>
      Promise.resolve(input.presentArtifacts(input.request))
    )
    return []
  } catch (error) {
    if (input.signal.aborted) {
      return ['artifacts were not presented: aborted']
    }
    // Artifact contract § 3: presentation problems are warnings; the call succeeded.
    const message = errorMessage(error)
    return [`artifacts were not presented: ${message}`]
  }
}

function validatePostStepTimeoutMs(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(
      `presentArtifactsTimeoutMs must be a positive finite number, got ${String(timeoutMs)}`
    )
  }
  return timeoutMs
}

function runBoundedPostStep<T>(
  timeoutMs: number,
  signal: AbortSignal,
  label: string,
  operation: () => Promise<T>
): Promise<T> {
  if (signal.aborted) {
    const error = new Error(`Aborted while ${label}`)
    error.name = 'AbortError'
    return Promise.reject(error)
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      signal.removeEventListener('abort', onAbort)
    }
    const finishResolve = (value: T): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const finishReject = (error: unknown): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onAbort = (): void => {
      const error = new Error(`Aborted while ${label}`)
      error.name = 'AbortError'
      finishReject(error)
    }
    timer = setTimeout(() => {
      finishReject(new Error(`Timed out after ${timeoutMs}ms while ${label}`))
    }, timeoutMs)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve().then(operation).then(finishResolve, finishReject)
  })
}

function linkAbortSignal(controller: AbortController, signal: AbortSignal | undefined): () => void {
  if (!signal) return () => undefined
  if (signal.aborted) {
    controller.abort(signal.reason)
    return () => undefined
  }
  const onAbort = (): void => {
    controller.abort(signal.reason)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  return () => {
    signal.removeEventListener('abort', onAbort)
  }
}

function abortedRun(envId: string, warnings: string[]): SkillRunResult {
  return {
    envId,
    resolvedCommand: '',
    exitCode: null,
    terminated: 'aborted',
    stdout: '',
    stderr: '',
    truncated: { stdout: false, stderr: false },
    durationMs: 0,
    warnings
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('expected an object')
  }
  return value as Record<string, unknown>
}

function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${key} is required`)
  return value
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  if (record[key] === undefined) return undefined
  if (typeof record[key] !== 'string') throw new Error(`${key} must be a string`)
  return record[key]
}

function optionalSessionId(record: Record<string, unknown>): string | undefined {
  const value = optionalString(record, 'runtimeSessionId')
  return value && value.length > 0 ? value : undefined
}

function optionalStringArray(record: Record<string, unknown>, key: string): string[] | undefined {
  if (record[key] === undefined) return undefined
  const value = record[key]
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`${key} must be an array of strings`)
  }
  return value as string[]
}
