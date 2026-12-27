import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import type { ScriptTool, ValidatedSkill } from '../content/skill'
import { scriptToolsOf, validateSkill } from '../content/skill'
import { scriptToolApproval } from '../content/script-tools'
import { resolveSkillEnvironment } from '../content/environment-refs'
import type { SkillNotReady } from '../content/skill-host'
import type { SkillRunResult } from '../content/skill-run'
import type { ScriptToolResult } from '../content/script-tools'
import type { ScriptToolDescriptor } from '../content/skill-tool-types'
import { buildRemoteMicromambaHostCommand } from '../workspace-host/remote-micromamba-command'
import { buildRemoteUvRunHostCommand } from '../workspace-host/remote-uv-command'
import type { CommandResult, HostCommand } from '../workspace-host/types'
import {
  remoteBaseEnvironmentPlatform,
  resolveRemoteBaseEnvironmentFromDir,
  type ResolvedRemoteBaseEnvironment
} from './base-environment'
import { RemoteEnvironmentService } from './environment-service'
import { remoteScriptArguments } from './script-arguments'
import {
  assertCombinedRemoteSkillLimits,
  prepareRemoteSkillBundle,
  prepareRemoteSkillBundleFiles,
  collectRemoteSkillBundleFiles,
  collectRemoteSkillPackageLayout,
  validateRemoteSkillBundleFiles
} from './skill-bundle'
import { diagnoseRemoteCommandFailure, type RemoteWriteDiagnosis } from './write-diagnostics'
import {
  checkedRawArgs,
  checkedScript,
  abortedSkillResult,
  descriptor,
  errorText,
  interpreter,
  missingToolEnvironment,
  notReady,
  projectCwd,
  requiredRequestId,
  scriptToolResult,
  skillResult,
  translatedRun,
  validRunRequest,
  validScriptToolRequest,
  type RemoteScriptToolRequest
} from './skill-service-helpers'
import type {
  OpenRemoteRuntimeWorkspace,
  RemoteEnvironmentHandle,
  RemoteRuntimeWorkspace,
  RemoteSkillBundleFile,
  RemoteSkillPackageLayout,
  RemoteSkillSource
} from './types'

const DEFAULT_TIMEOUT_MS = 10 * 60_000
const DEFAULT_MACHINE_PHASE_TIMEOUT_MS = 60_000
const DEFAULT_OUTPUT_BYTES = 1024 * 1024
const WRITE_PROBE_TIMEOUT_MS = 10_000
const WRITE_PROBE_OUTPUT_BYTES = 8 * 1024
const MAX_CANCELLED_REQUEST_IDS = 512
const MAX_CACHED_VALIDATED_SKILLS = 256
const MAX_REMEMBERED_RUNTIME_SESSIONS = 128
const validatedRemoteSkillCache = new Map<string, ReturnType<typeof validateSkill>>()

function snapshotSignature(files: readonly RemoteSkillBundleFile[]): string {
  const hash = createHash('sha256')
  for (const file of files) {
    hash
      .update(file.relativePath)
      .update('\0')
      .update(file.contentHash)
      .update(file.executable ? ':1\n' : ':0\n')
  }
  return hash.digest('hex')
}
interface RememberedTool {
  skill: ValidatedSkill
  tool: ScriptTool
  source: RemoteSkillSource
}

export interface RemoteSkillResourceOwner {
  readonly toolOwner: string
  readonly allowedSkills: readonly string[]
}

export interface RemoteSkillRunControl {
  readonly signal?: AbortSignal
}

export class RemoteSkillPhaseTimeoutError extends Error {
  readonly phase: string
  readonly timeoutMs: number

  constructor(phase: string, timeoutMs: number) {
    super(`Remote skill phase '${phase}' timed out after ${timeoutMs}ms.`)
    this.name = 'RemoteSkillPhaseTimeoutError'
    this.phase = phase
    this.timeoutMs = timeoutMs
  }
}

export interface RemoteSkillServiceOptions {
  openWorkspace: OpenRemoteRuntimeWorkspace
  environments: RemoteEnvironmentService
  listSkills: (runtimeSessionId?: string) => Promise<readonly RemoteSkillSource[]>
  /** Desktop-captured authority; never selected from a tool's wire parameters. */
  resourceOwner?: () => RemoteSkillResourceOwner | undefined
  timeoutMs?: number
  /** Bounds pure-machine pre-execution phases (`openWorkspace`, `prepareBundle`). */
  machinePhaseTimeoutMs?: number
  maxOutputBytes?: number
}

export class RemoteSkillService {
  private readonly remembered = new Map<string, RememberedTool>()
  private readonly rememberedSessionTools = new Map<string, Set<string>>()
  private readonly latestRemembered = new Map<string, RememberedTool>()
  private readonly runs = new Map<string, AbortController>()
  private readonly cancelled = new Set<string>()
  private readonly machinePhaseTimeoutMs: number

  constructor(private readonly options: RemoteSkillServiceOptions) {
    this.machinePhaseTimeoutMs = validateMachinePhaseTimeoutMs(
      options.machinePhaseTimeoutMs ?? DEFAULT_MACHINE_PHASE_TIMEOUT_MS
    )
  }

  async scriptTools(
    params?: unknown
  ): Promise<{ tools: ScriptToolDescriptor[]; problems: string[] }> {
    const tools: ScriptToolDescriptor[] = []
    const problems: string[] = []
    const seen = new Set<string>()
    const runtimeSessionId = field(params, 'runtimeSessionId')
    const sharedRootMemo = new Map<string, readonly RemoteSkillBundleFile[] | undefined>()
    for (const listed of await this.options.listSkills(runtimeSessionId)) {
      // The executable bytes and declaration share one trusted selection snapshot.
      let source: RemoteSkillSource
      try {
        const packageLayout =
          listed.packageLayout ??
          (!listed.remoteProject
            ? collectRemoteSkillPackageLayout(
                listed.dir,
                { allowedRoot: listed.allowedRoot },
                sharedRootMemo
              )
            : undefined)
        const files =
          listed.files ??
          (!listed.remoteProject
            ? collectRemoteSkillBundleFiles(listed.dir, { allowedRoot: listed.allowedRoot })
            : undefined)
        if (files) {
          assertCombinedRemoteSkillLimits(files, packageLayout)
        }
        source = {
          ...listed,
          files,
          ...(packageLayout ? { packageLayout } : {})
        }
      } catch (error) {
        problems.push(`${listed.name}: ${errorText(error)}`)
        continue
      }
      const prepared = this.withValidatedSource(source, problems, (skill) => {
        const prefix = source.toolPrefix ?? skill.phi?.toolPrefix
        return { skill, tools: prefix ? scriptToolsOf(skill, { prefix }) : [] }
      })
      if (!prepared) continue
      for (const tool of prepared.tools) {
        if (seen.has(tool.name)) {
          problems.push(`duplicate script tool name '${tool.name}'`)
          continue
        }
        seen.add(tool.name)
        const remembered = {
          skill: prepared.skill,
          tool,
          source
        }
        const key = toolKey(runtimeSessionId, tool.name)
        this.remembered.set(key, remembered)
        if (runtimeSessionId) this.trackRememberedSessionKey(runtimeSessionId, key)
        this.latestRemembered.set(tool.name, remembered)
        tools.push(descriptor(tool, prepared.skill.name))
      }
    }
    return { tools, problems }
  }

  forgetSession(runtimeSessionId: string): void {
    const keys = this.rememberedSessionTools.get(runtimeSessionId)
    if (!keys) return
    for (const key of keys) this.remembered.delete(key)
    this.rememberedSessionTools.delete(runtimeSessionId)
  }

  private trackRememberedSessionKey(runtimeSessionId: string, key: string): void {
    let keys = this.rememberedSessionTools.get(runtimeSessionId)
    if (keys) {
      this.rememberedSessionTools.delete(runtimeSessionId)
    } else {
      if (this.rememberedSessionTools.size >= MAX_REMEMBERED_RUNTIME_SESSIONS) {
        const oldestSessionId = this.rememberedSessionTools.keys().next().value
        if (oldestSessionId !== undefined) this.forgetSession(oldestSessionId)
      }
      keys = new Set<string>()
    }
    keys.add(key)
    this.rememberedSessionTools.set(runtimeSessionId, keys)
  }

  async run(
    params: unknown,
    control?: RemoteSkillRunControl
  ): Promise<SkillRunResult | SkillNotReady> {
    const input = validRunRequest(params)
    if (control?.signal?.aborted) {
      this.cancelled.delete(input.requestId)
      return abortedSkillResult()
    }
    const controller = this.begin(input.requestId)
    const unlinkSignal = linkAbortSignal(controller, control?.signal)
    let workspace: RemoteRuntimeWorkspace | undefined
    try {
      if (controller.signal.aborted) return abortedSkillResult()
      const resolved = await this.resolveSkill(
        input.skill,
        input.allowedSkills,
        input.runtimeSessionId
      )
      workspace = await this.openWorkspaceBounded(input.runtimeSessionId, controller.signal)
      const bundle = await this.prepareBundleBounded(resolved.source, workspace, controller.signal)
      const script = checkedScript(bundle, input.script)
      const cwd = await projectCwd(workspace, input.runCwd)
      const selected = await this.environmentFor(
        workspace,
        resolved.skill,
        resolved.source,
        input.runtimeSessionId,
        controller.signal,
        input.sessionEnvironment,
        input.script
      )
      if (selected.aborted) return abortedSkillResult()
      if (!selected.environment) {
        return selected.notReadyMessage
          ? { notReady: { ref: selected.ref, envId: '', message: selected.notReadyMessage } }
          : notReady(selected.ref)
      }
      const args = checkedRawArgs(input.args, workspace, bundle)
      const argv: [string, ...string[]] = [interpreter(input.script), script, ...args]
      const startedAt = performance.now()
      let result: CommandResult
      let displayCommand: readonly string[]
      if (selected.environment.backend === 'uv') {
        displayCommand = argv
        result = await this.executeUvRun(
          workspace,
          selected.environment.prefix,
          argv,
          cwd,
          controller.signal
        )
      } else {
        const command: [string, 'run', ...string[]] = [
          this.options.environments.micromambaPath(workspace),
          'run',
          '-p',
          selected.environment.prefix,
          ...argv
        ]
        displayCommand = command
        result = await this.executeMicromambaRun(workspace, command, cwd, controller.signal)
      }
      return skillResult(
        result,
        selected.environment,
        displayCommand,
        controller.signal,
        performance.now() - startedAt,
        selected.warnings
      )
    } catch (error) {
      if (controller.signal.aborted) return abortedSkillResult()
      throw error
    } finally {
      unlinkSignal()
      await workspace?.close?.().catch(() => undefined)
      this.end(input.requestId, controller)
    }
  }

  async scriptTool(params: unknown, control?: RemoteSkillRunControl): Promise<ScriptToolResult> {
    const input = validScriptToolRequest(params)
    if (control?.signal?.aborted) {
      this.cancelled.delete(input.requestId)
      return { ok: false, error: 'aborted', warnings: [] }
    }
    const controller = this.begin(input.requestId)
    const unlinkSignal = linkAbortSignal(controller, control?.signal)
    let workspace: RemoteRuntimeWorkspace | undefined
    try {
      if (controller.signal.aborted) return { ok: false, error: 'aborted', warnings: [] }
      const remembered =
        this.remembered.get(toolKey(input.runtimeSessionId, input.tool)) ??
        this.remembered.get(toolKey(undefined, input.tool))
      if (!remembered) throw new Error(`unknown script tool '${input.tool}'`)
      this.assertScriptOwner(remembered)
      const current = await this.refreshRemoteSource(input.runtimeSessionId, remembered)
      workspace = await this.openWorkspaceBounded(input.runtimeSessionId, controller.signal)
      return await this.executeScriptTool(workspace, current, input, controller.signal)
    } catch (error) {
      if (controller.signal.aborted) return { ok: false, error: 'aborted', warnings: [] }
      if (error instanceof RemoteSkillPhaseTimeoutError) throw error
      return { ok: false, error: errorText(error), warnings: [] }
    } finally {
      unlinkSignal()
      await workspace?.close?.().catch(() => undefined)
      this.end(input.requestId, controller)
    }
  }

  cancel(params: unknown): void {
    const requestId = requiredRequestId(params)
    const controller = this.runs.get(requestId)
    if (controller) {
      controller.abort()
      return
    }
    this.cancelled.delete(requestId)
    this.cancelled.add(requestId)
    if (this.cancelled.size > MAX_CANCELLED_REQUEST_IDS) {
      const oldest = this.cancelled.values().next().value
      if (oldest !== undefined) this.cancelled.delete(oldest)
    }
  }

  approvalFor(toolName: string, input: unknown): 'exec' | 'read' | 'write' | undefined {
    if (toolName === 'skill_run') {
      this.assertAllowedSkill(field(input, 'skill'))
      return 'exec'
    }
    const runtimeSessionId = field(input, 'runtimeSessionId')
    const remembered =
      this.remembered.get(toolKey(runtimeSessionId, toolName)) ??
      this.remembered.get(toolKey(undefined, toolName)) ??
      (!runtimeSessionId ? this.latestRemembered.get(toolName) : undefined)
    if (!remembered) return undefined
    this.assertScriptOwner(remembered)
    return scriptToolApproval(remembered.tool, input)
  }

  private assertAllowedSkill(name: string | undefined): RemoteSkillResourceOwner | undefined {
    const owner = this.options.resourceOwner?.()
    if (owner && (!name || !owner.allowedSkills.includes(name)))
      throw new Error(`skill '${name ?? ''}' is not allowed for '${owner.toolOwner}'`)
    return owner
  }

  private assertScriptOwner(remembered: RememberedTool): void {
    const owner = this.assertAllowedSkill(remembered.skill.name)
    const toolOwner = owner?.toolOwner ?? 'main'
    const attached =
      remembered.tool.attachTo.includes(toolOwner) ||
      (toolOwner === 'PlanStep' && remembered.tool.attachTo.includes('main'))
    if (!attached)
      throw new Error(`script tool '${remembered.tool.name}' is not attached to '${toolOwner}'`)
  }

  private withValidatedSource<T>(
    source: RemoteSkillSource,
    problems: string[],
    consume: (skill: ValidatedSkill) => T
  ): T | undefined {
    if (source.remoteUnsupportedReason) {
      problems.push(`${source.name}: ${source.remoteUnsupportedReason}`)
      return undefined
    }
    let temporaryRoot: string | undefined
    try {
      let dir = source.dir
      let result: ReturnType<typeof validateSkill>
      if (source.files && !source.remoteProject) {
        const files = validateRemoteSkillBundleFiles(source.files)
        const cacheKey = `${source.dir}\0${source.insidePlugin ? '1' : '0'}\0${source.name}\0${snapshotSignature(files)}`
        const cached = validatedRemoteSkillCache.get(cacheKey)
        if (cached) {
          result = cached
        } else {
          result = validateSkill(dir, {
            insidePlugin: source.insidePlugin,
            expectedName: source.name
          })
          if (validatedRemoteSkillCache.size >= MAX_CACHED_VALIDATED_SKILLS) {
            const oldest = validatedRemoteSkillCache.keys().next().value
            if (oldest !== undefined) validatedRemoteSkillCache.delete(oldest)
          }
          validatedRemoteSkillCache.set(cacheKey, result)
        }
      } else {
        if (source.files) {
          const files = validateRemoteSkillBundleFiles(source.files)
          temporaryRoot = mkdtempSync(join(tmpdir(), 'phi-remote-skill-validation-'))
          dir = join(temporaryRoot, 'skill')
          materializeSkillSnapshot(dir, files)
        } else if (source.remoteProject) {
          throw new Error(
            'The server project Skill has no discovered file snapshot. No local fallback was used.'
          )
        }
        result = validateSkill(dir, {
          insidePlugin: source.insidePlugin,
          expectedName: source.name
        })
      }
      if (result.ok && result.skill) {
        return consume(result.skill)
      }
      const problem = result.errors[0]
      problems.push(
        problem
          ? `invalid skill '${source.name}': ${problem.path}: ${problem.message}`
          : `invalid skill '${source.name}'`
      )
    } catch (error) {
      problems.push(`invalid skill '${source.name}': ${errorText(error)}`)
    } finally {
      if (temporaryRoot) rmSync(temporaryRoot, { recursive: true, force: true })
    }
    return undefined
  }

  private async resolveSkill(
    name: string,
    allowed: readonly string[] | undefined,
    runtimeSessionId: string
  ): Promise<{ skill: ValidatedSkill; source: RemoteSkillSource }> {
    if (allowed && !allowed.includes(name)) throw new Error(`skill '${name}' is disabled`)
    this.assertAllowedSkill(name)
    const source = (await this.options.listSkills(runtimeSessionId)).find(
      (candidate) => candidate.name === name
    )
    if (!source) throw new Error(`unknown skill '${name}'`)
    if (source.remoteUnsupportedReason) throw new Error(source.remoteUnsupportedReason)
    const problems: string[] = []
    const skill = this.withValidatedSource(source, problems, (value) => value)
    if (!skill) throw new Error(problems[0] ?? `invalid skill '${name}'`)
    return { skill, source }
  }

  private resolveSkillLocalBase(
    source: RemoteSkillSource,
    skill: ValidatedSkill,
    workspace: RemoteRuntimeWorkspace
  ): ResolvedRemoteBaseEnvironment {
    const platform = remoteBaseEnvironmentPlatform(workspace.runtimeHost.capabilities().platform)
    let temporaryRoot: string | undefined
    try {
      let dir = source.dir
      if (source.files && source.remoteProject) {
        const files = validateRemoteSkillBundleFiles(source.files)
        temporaryRoot = mkdtempSync(join(tmpdir(), 'phi-remote-skill-env-'))
        dir = join(temporaryRoot, 'skill')
        materializeSkillSnapshot(dir, files)
      } else if (source.remoteProject) {
        throw new Error(
          'The server project Skill has no discovered file snapshot. No local fallback was used.'
        )
      }
      return resolveRemoteBaseEnvironmentFromDir(dir, `skill:${skill.name}`, platform)
    } finally {
      if (temporaryRoot) rmSync(temporaryRoot, { recursive: true, force: true })
    }
  }

  private async environmentFor(
    workspace: RemoteRuntimeWorkspace,
    skill: ValidatedSkill,
    source: RemoteSkillSource,
    runtimeSessionId: string,
    signal: AbortSignal,
    sessionEnvironment?: string,
    scriptPath?: string
  ): Promise<{
    environment?: RemoteEnvironmentHandle
    ref: string
    warnings: string[]
    aborted?: boolean
    notReadyMessage?: string
  }> {
    const choice = resolveSkillEnvironment(skill, sessionEnvironment, scriptPath)
    if (choice.ref === './environment.yml') {
      const base = this.resolveSkillLocalBase(source, skill, workspace)
      const ensured = await this.options.environments.ensureSkillLocalInWorkspace(
        workspace,
        {
          runtimeSessionId,
          skillName: skill.name,
          base,
          reason: `Prepare local environment for skill ${skill.name}`
        },
        signal
      )
      const ref = `skill:${skill.name}`
      if (ensured.status === 'ready') {
        return { ref, warnings: choice.warnings, environment: ensured.handle }
      }
      return {
        ref: choice.ref,
        warnings: choice.warnings,
        ...(ensured.status === 'aborted' ? { aborted: true } : {}),
        notReadyMessage: ensured.message
      }
    }
    const resolved = await this.options.environments.resolveInWorkspaceWithStatus(
      choice.ref,
      workspace,
      signal
    )
    if (resolved.status === 'ready') {
      return { ref: choice.ref, warnings: choice.warnings, environment: resolved.handle }
    }
    if (
      resolved.status === 'missing' &&
      (choice.ref.startsWith('phi:') ||
        (choice.ref.startsWith('plugin:') && Boolean(source.pluginId)))
    ) {
      const ensured = await this.options.environments.ensureBaseInWorkspace(
        workspace,
        {
          runtimeSessionId,
          ref: choice.ref,
          ...(choice.ref.startsWith('plugin:') && source.pluginId
            ? { pluginId: source.pluginId }
            : {}),
          reason: `Prepare environment ${choice.ref} for skill ${skill.name}`
        },
        signal
      )
      if (ensured.status === 'ready') {
        return { ref: choice.ref, warnings: choice.warnings, environment: ensured.handle }
      }
      return {
        ref: choice.ref,
        warnings: choice.warnings,
        ...(ensured.status === 'aborted' ? { aborted: true } : {}),
        notReadyMessage: ensured.message
      }
    }
    return { ref: choice.ref, warnings: choice.warnings }
  }

  private async refreshRemoteSource(
    runtimeSessionId: string,
    remembered: RememberedTool
  ): Promise<RememberedTool> {
    const current = (await this.options.listSkills(runtimeSessionId)).find(
      (candidate) =>
        candidate.name === remembered.source.name &&
        candidate.filePath === remembered.source.filePath &&
        candidate.remoteProject === remembered.source.remoteProject &&
        candidate.pluginId === remembered.source.pluginId &&
        candidate.toolPrefix === remembered.source.toolPrefix
    )
    const packageLayout =
      current &&
      (current.packageLayout ??
        (!current.remoteProject
          ? collectRemoteSkillPackageLayout(current.dir, { allowedRoot: current.allowedRoot })
          : undefined))
    const source = current && {
      ...current,
      files:
        current.files ??
        (!current.remoteProject
          ? collectRemoteSkillBundleFiles(current.dir, { allowedRoot: current.allowedRoot })
          : undefined),
      ...(packageLayout ? { packageLayout } : {})
    }
    if (
      !source?.files ||
      !sameSkillSnapshot(remembered.source.files, source.files) ||
      !samePackageLayout(remembered.source.packageLayout, source.packageLayout)
    ) {
      throw new Error(
        `Skill '${remembered.source.name}' is no longer trusted or its content has changed. Refresh and trust it again before running.`
      )
    }
    return { ...remembered, source }
  }

  private execute(
    workspace: RemoteRuntimeWorkspace,
    command: HostCommand,
    cwd: string,
    signal: AbortSignal,
    timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  ): Promise<CommandResult> {
    return workspace.projectHost.exec.run(command as [string, ...string[]], {
      cwd,
      signal,
      timeoutMs,
      maxOutputBytes: this.options.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES
    })
  }

  private async executeUvRun(
    workspace: RemoteRuntimeWorkspace,
    prefixPath: string,
    args: readonly [string, ...string[]],
    cwd: string,
    signal: AbortSignal,
    timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  ): Promise<CommandResult> {
    const result = await this.execute(
      workspace,
      buildRemoteUvRunHostCommand({
        runtimeRoot: workspace.runtimeRoot,
        prefixPath,
        args
      }),
      cwd,
      signal,
      timeoutMs
    )
    const diagnosis = await this.diagnoseFailure(workspace, result, signal)
    return diagnosis && diagnosis.kind !== 'other'
      ? { ...result, stderr: appendMessage(result.stderr, diagnosis.message) }
      : result
  }

  private async executeMicromambaRun(
    workspace: RemoteRuntimeWorkspace,
    command: readonly [string, 'run', ...string[]],
    cwd: string,
    signal: AbortSignal,
    timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  ): Promise<CommandResult> {
    const [binary, , ...args] = command
    const result = await this.execute(
      workspace,
      buildRemoteMicromambaHostCommand({
        binary,
        runtimeRoot: workspace.runtimeRoot,
        subcommand: 'run',
        args
      }),
      cwd,
      signal,
      timeoutMs
    )
    const diagnosis = await this.diagnoseFailure(workspace, result, signal)
    return diagnosis && diagnosis.kind !== 'other'
      ? { ...result, stderr: appendMessage(result.stderr, diagnosis.message) }
      : result
  }

  private async prepareBundle(
    source: RemoteSkillSource,
    workspace: RemoteRuntimeWorkspace,
    signal: AbortSignal
  ): ReturnType<typeof prepareRemoteSkillBundle> {
    try {
      return source.files
        ? await prepareRemoteSkillBundleFiles(source.files, workspace, signal, {
            ...(source.packageLayout ? { packageLayout: source.packageLayout } : {})
          })
        : await prepareRemoteSkillBundle(source.dir, workspace, signal, {
            allowedRoot: source.allowedRoot
          })
    } catch (error) {
      signal.throwIfAborted()
      const message = errorText(error)
      if (
        !/^(?:Remote Skill bundle (?:verification|upload) failed: |远程 Skill bundle (?:校验|上传)失败：)/u.test(
          message
        )
      )
        throw error
      // Classify server output, not Phi's English failure label.
      const detail = message.replace(/^Remote Skill bundle (?:verification|upload) failed: /u, '')
      const diagnosis = await this.diagnoseFailure(
        workspace,
        { code: 1, stdout: '', stderr: detail, signal: null, truncated: false },
        signal
      )
      if (diagnosis && diagnosis.kind !== 'other') {
        throw new Error(appendMessage(message, diagnosis.message))
      }
      throw error
    }
  }

  private diagnoseFailure(
    workspace: RemoteRuntimeWorkspace,
    result: CommandResult,
    signal: AbortSignal
  ): Promise<RemoteWriteDiagnosis | undefined> {
    return diagnoseRemoteCommandFailure(result, workspace.runtimeRoot, (script) =>
      workspace.execWithInput(script, {
        signal,
        timeoutMs: WRITE_PROBE_TIMEOUT_MS,
        maxOutputBytes: WRITE_PROBE_OUTPUT_BYTES
      })
    ).catch(() => undefined)
  }

  private async executeScriptTool(
    workspace: RemoteRuntimeWorkspace,
    remembered: RememberedTool,
    input: RemoteScriptToolRequest,
    signal: AbortSignal
  ): Promise<ScriptToolResult> {
    const bundle = await this.prepareBundleBounded(remembered.source, workspace, signal)
    const inferredScriptPath = remembered.tool.run.find((item) =>
      /\.(?:r|rmd|py|sh)$/i.test(item.trim())
    )
    const selected = await this.environmentFor(
      workspace,
      remembered.skill,
      remembered.source,
      input.runtimeSessionId,
      signal,
      input.sessionEnvironment,
      inferredScriptPath
    )
    if (selected.aborted) {
      return {
        ok: false,
        error: selected.notReadyMessage || 'aborted',
        warnings: selected.warnings
      }
    }
    if (!selected.environment) {
      return selected.notReadyMessage
        ? { ok: false, error: selected.notReadyMessage, warnings: selected.warnings }
        : missingToolEnvironment(remembered.skill, input.sessionEnvironment)
    }
    const { flags } = await remoteScriptArguments(workspace, remembered.tool.args, input.args, {
      bundle,
      ...(remembered.source.packageLayout ? { packageLayout: remembered.source.packageLayout } : {})
    })
    const run = translatedRun(remembered.skill, remembered.tool, bundle)
    const timeout = (remembered.tool.timeoutSeconds ?? DEFAULT_TIMEOUT_MS / 1000) * 1000
    let result: CommandResult
    if (selected.environment.backend === 'uv') {
      const argv = [...run, ...flags]
      if (argv.length === 0) {
        throw new Error(`script tool '${remembered.tool.name}' has an empty command`)
      }
      result = await this.executeUvRun(
        workspace,
        selected.environment.prefix,
        argv as [string, ...string[]],
        workspace.projectRoot,
        signal,
        timeout
      )
    } else {
      const command: [string, 'run', ...string[]] = [
        this.options.environments.micromambaPath(workspace),
        'run',
        '-p',
        selected.environment.prefix,
        ...run,
        ...flags
      ]
      result = await this.executeMicromambaRun(
        workspace,
        command,
        workspace.projectRoot,
        signal,
        timeout
      )
    }
    return scriptToolResult(
      result,
      remembered.tool,
      selected.environment,
      signal,
      selected.warnings
    )
  }

  private openWorkspaceBounded(
    runtimeSessionId: string,
    signal: AbortSignal
  ): Promise<RemoteRuntimeWorkspace> {
    return this.runMachinePhase('openWorkspace', signal, async (phaseSignal) => {
      const opened = await this.options.openWorkspace(runtimeSessionId, phaseSignal)
      if (phaseSignal.aborted) {
        await opened.close?.().catch(() => undefined)
        throw phaseSignal.reason ?? new Error('Remote workspace open aborted.')
      }
      return opened
    })
  }

  private prepareBundleBounded(
    source: RemoteSkillSource,
    workspace: RemoteRuntimeWorkspace,
    signal: AbortSignal
  ): ReturnType<typeof prepareRemoteSkillBundle> {
    return this.runMachinePhase('prepareBundle', signal, (phaseSignal) =>
      this.prepareBundle(source, workspace, phaseSignal)
    )
  }

  private runMachinePhase<T>(
    phaseName: string,
    parentSignal: AbortSignal,
    operation: (phaseSignal: AbortSignal) => Promise<T>
  ): Promise<T> {
    parentSignal.throwIfAborted()
    const phaseController = new AbortController()
    const unlinkParent = linkAbortSignal(phaseController, parentSignal)
    return new Promise<T>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        unlinkParent()
        parentSignal.removeEventListener('abort', onParentAbort)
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
      const onParentAbort = (): void => {
        finishReject(abortErrorForSignal(parentSignal))
      }
      timer = setTimeout(() => {
        const timeoutError = new RemoteSkillPhaseTimeoutError(phaseName, this.machinePhaseTimeoutMs)
        phaseController.abort(timeoutError)
        finishReject(timeoutError)
      }, this.machinePhaseTimeoutMs)
      timer.unref?.()
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
      Promise.resolve()
        .then(() => operation(phaseController.signal))
        .then(finishResolve, finishReject)
    })
  }

  private begin(requestId: string): AbortController {
    if (this.runs.has(requestId)) {
      throw new Error(`Duplicate active remote skill request: ${requestId}`)
    }
    const controller = new AbortController()
    if (this.cancelled.delete(requestId)) controller.abort()
    this.runs.set(requestId, controller)
    return controller
  }

  private end(requestId: string, controller: AbortController): void {
    if (this.runs.get(requestId) === controller) this.runs.delete(requestId)
  }
}

function validateMachinePhaseTimeoutMs(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(
      `machinePhaseTimeoutMs must be a positive finite number, got ${String(timeoutMs)}`
    )
  }
  return timeoutMs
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

function abortErrorForSignal(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error(
    typeof reason === 'string' && reason.length > 0 ? reason : 'Remote skill request was aborted.'
  )
  error.name = 'AbortError'
  return error
}

function appendMessage(output: string, message: string): string {
  const trimmed = output.trimEnd()
  return trimmed ? `${trimmed}\n${message}` : message
}

function materializeSkillSnapshot(root: string, files: readonly RemoteSkillBundleFile[]): void {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  for (const file of files) {
    const path = join(root, ...file.relativePath.split('/'))
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, file.content, { mode: file.executable ? 0o700 : 0o600 })
  }
}

function toolKey(runtimeSessionId: string | undefined, toolName: string): string {
  return `${runtimeSessionId ?? ''}\0${toolName}`
}

function field(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const item = (value as Record<string, unknown>)[key]
  return typeof item === 'string' && item ? item : undefined
}

function samePackageLayout(
  left: RemoteSkillPackageLayout | undefined,
  right: RemoteSkillPackageLayout | undefined
): boolean {
  if (!left && !right) return true
  if (!left || !right) return false
  return (
    left.skillSubdir === right.skillSubdir && sameSkillSnapshot(left.sharedFiles, right.sharedFiles)
  )
}

function sameSkillSnapshot(
  left: readonly RemoteSkillBundleFile[] | undefined,
  right: readonly RemoteSkillBundleFile[]
): boolean {
  if (!left) return false
  const checkedLeft = validateRemoteSkillBundleFiles(left)
  const checkedRight = validateRemoteSkillBundleFiles(right)
  return (
    checkedLeft.length === checkedRight.length &&
    checkedLeft.every((file, index) => {
      const other = checkedRight[index]
      return (
        other !== undefined &&
        file.relativePath === other.relativePath &&
        file.contentHash === other.contentHash &&
        file.executable === other.executable
      )
    })
  )
}
