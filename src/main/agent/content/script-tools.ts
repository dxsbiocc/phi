import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv'
import Ajv2020 from 'ajv/dist/2020.js'

import { listInstalledPlugins } from '../plugins/loader'
import { runInEnvironment, type EnvHandle, type PhiPlatform, type RunResult } from '../envs'
import { applyOverrides } from '../envs/project-environments'
import type { ScriptTool, ValidatedSkill } from './skill'
import {
  EnvironmentNotReadyError,
  describeEnvironment,
  readyEnvironment,
  resolveSkillEnvironment
} from './environment-refs'

import { isRecord } from '../../../shared/guards'
import { errorMessage } from '../../../shared/errorCodes'
import { emitScriptToolOutputSidecars } from '../scientific-context/producer'
import { isPathInsideRoot as isInside } from '../../../shared/pathContainment'

const DEFAULT_TIMEOUT_SECONDS = 600
const STDERR_TAIL = 2000

const AJV_OPTIONS = { allErrors: true, strict: false } as const
const DRAFT_2020 = 'https://json-schema.org/draft/2020-12/schema'
const ajv = new Ajv(AJV_OPTIONS)
const ajv2020 = new Ajv2020(AJV_OPTIONS)
// Path formats are checked against the project tree, not by Ajv.
for (const compiler of [ajv, ajv2020]) {
  compiler.addFormat('input-path', true)
  compiler.addFormat('project-path', true)
}
const validators = new WeakMap<object, ValidateFunction>()

export interface PresentedArtifactSummary {
  title: string
  path: string
}

export type ScriptToolResult =
  | {
      ok: true
      output: Record<string, unknown>
      envId: string
      warnings: string[]
      /** Project-relative paths of the valid artifacts, in listed order. */
      presented?: string[]
      /** Titles for `presented`, in the same order. Not written back to the descriptor. */
      presentedArtifacts?: PresentedArtifactSummary[]
    }
  | { ok: false; error: string; envId?: string; warnings: string[] }

export interface RunScriptToolInput {
  root: string
  projectDir: string
  skill: ValidatedSkill
  tool: ScriptTool
  args: unknown
  sessionEnvironment?: string
  pluginId?: string
  agentDir?: string
  environmentsDir?: string
  platform?: PhiPlatform
  signal?: AbortSignal
}

export async function runScriptTool(input: RunScriptToolInput): Promise<ScriptToolResult> {
  const warnings: string[] = []
  let validate: ValidateFunction
  try {
    validate = validatorFor(input.tool.args)
  } catch (error) {
    const message = errorMessage(error)
    return { ok: false, error: `invalid arguments schema: ${message}`, warnings }
  }
  if (!validate(input.args)) {
    return { ok: false, error: formatErrors(validate.errors), warnings }
  }
  if (!isRecord(input.args)) {
    return { ok: false, error: 'arguments must be an object', warnings }
  }

  const allowedInputRoots = [
    input.skill.dir,
    ...(input.pluginId
      ? (() => {
          const plugin = listInstalledPlugins(
            input.agentDir ? { agentDir: input.agentDir } : {}
          ).find((item) => item.id === input.pluginId)
          return plugin ? [plugin.dir] : []
        })()
      : [])
  ]
  let args: Record<string, unknown>
  try {
    args = resolveArgumentPaths(input.projectDir, input.tool.args, input.args, allowedInputRoots)
  } catch (error) {
    const message = errorMessage(error)
    return { ok: false, error: message, warnings }
  }

  const scriptHint = input.tool.run.find((tok) => /\.(?:py|r|rmd)$/i.test(tok)) ?? input.tool.run[0]
  const choice = resolveSkillEnvironment(input.skill, input.sessionEnvironment, scriptHint)
  const applied = applyOverrides(choice.ref, input.projectDir)
  warnings.push(...choice.warnings, ...applied.warnings)
  let env: EnvHandle
  try {
    const descriptor = describeEnvironment(applied.ref, {
      skill: input.skill,
      projectDir: input.projectDir,
      pluginId: input.pluginId,
      agentDir: input.agentDir,
      environmentsDir: input.environmentsDir,
      platform: input.platform
    })
    env = readyEnvironment(input.root, descriptor)
  } catch (error) {
    if (error instanceof EnvironmentNotReadyError) {
      return { ok: false, error: error.message, envId: error.envId, warnings }
    }
    return { ok: false, error: errorMessage(error), warnings }
  }

  let cwd: string
  try {
    cwd = realpathSync(input.projectDir)
  } catch (error) {
    const message = errorMessage(error)
    return {
      ok: false,
      error: `project directory does not exist: ${input.projectDir} (${message})`,
      envId: env.envId,
      warnings
    }
  }

  let result: RunResult
  try {
    result = await runInEnvironment(env, [...input.tool.run, ...flagsFor(input.tool.args, args)], {
      cwd,
      signal: input.signal,
      timeoutMs: (input.tool.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000
    })
  } catch (error) {
    return { ok: false, error: errorMessage(error), envId: env.envId, warnings }
  }

  if (result.terminated === 'timeout') {
    return { ok: false, error: 'timed out', envId: result.envId, warnings }
  }
  if (result.terminated === 'aborted') {
    return { ok: false, error: 'aborted', envId: result.envId, warnings }
  }
  if (result.exitCode !== 0) {
    return {
      ok: false,
      error: failureMessage(result.stdout, result.stderr, result.exitCode),
      envId: result.envId,
      warnings
    }
  }

  return finalizeScriptToolOutput(input, cwd, result.stdout, result.envId, warnings)
}

export function finalizeScriptToolOutput(
  input: Pick<RunScriptToolInput, 'tool' | 'args'>,
  cwd: string,
  stdout: string,
  envId: string,
  warnings: string[] = []
): ScriptToolResult {
  let output: unknown
  try {
    output = JSON.parse(stdout) as unknown
  } catch {
    return { ok: false, error: 'stdout is not a JSON object', envId, warnings }
  }
  if (!isRecord(output)) {
    return { ok: false, error: 'stdout is not a JSON object', envId, warnings }
  }
  if (input.tool.outputSchema) {
    let check: ValidateFunction
    try {
      check = validatorFor(input.tool.outputSchema)
    } catch (error) {
      const message = errorMessage(error)
      return {
        ok: false,
        error: `output schema is invalid: ${message}`,
        envId,
        warnings
      }
    }
    const schemaDeclaresContext = Object.hasOwn(
      objectProperties(input.tool.outputSchema),
      'scientificContext'
    )
    const validationTarget =
      !schemaDeclaresContext && Object.hasOwn(output, 'scientificContext')
        ? omitScientificContextKey(output)
        : output
    if (!check(validationTarget)) {
      return {
        ok: false,
        error: `output does not match the schema: ${formatErrors(check.errors)}`,
        envId,
        warnings
      }
    }
  }
  if (
    output.scientificContext !== undefined &&
    scriptToolApproval(input.tool, input.args) === 'write'
  ) {
    const emitted = emitScriptToolOutputSidecars({
      projectDir: cwd,
      toolName: input.tool.name,
      envId,
      rawContextMap: output.scientificContext
    })
    warnings.push(...emitted.warnings)
  }
  return { ok: true, output, envId, warnings }
}

/**
 * § 5.6. `write` tools, and any tool that declares a `project-path` argument, need approval.
 * A `read` tool whose path arguments are all `input-path` does not.
 */
export function scriptToolApproval(tool: ScriptTool, args: unknown): 'read' | 'write' {
  if (tool.approval === 'write') return 'write'
  if (schemaHasProjectPath(tool.args) || suppliedProjectPath(tool.args, args)) return 'write'
  return 'read'
}

/** True when a tool parameter schema contains zero `project-path` write parameters. */
export function isPureReadOnlyScriptToolSchema(schema: unknown): boolean {
  return !isRecord(schema) || !schemaHasProjectPath(schema)
}

function omitScientificContextKey(output: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...output }
  delete rest.scientificContext
  return rest
}

function validatorFor(schema: Record<string, unknown>): ValidateFunction {
  const key = schema as object
  const cached = validators.get(key)
  if (cached) return cached
  const compiler = schema.$schema === DRAFT_2020 ? ajv2020 : ajv
  const compiled = compiler.compile(schema)
  validators.set(key, compiled)
  return compiled
}

function formatErrors(errors: ErrorObject[] | null | undefined): string {
  const list = errors ?? []
  if (list.length === 0) return 'is invalid'
  return list
    .map((error) => {
      const message = error.message ?? 'is invalid'
      return error.instancePath ? `${error.instancePath} ${message}` : message
    })
    .join('; ')
}

function resolveArgumentPaths(
  projectDir: string,
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
  allowedInputRoots: readonly string[] = []
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...args }
  for (const [name, prop] of Object.entries(objectProperties(schema))) {
    if (!Object.hasOwn(next, name) || next[name] === undefined) continue
    const format = pathFormat(prop)
    if (!format) continue
    const value = next[name]
    if (isRecord(prop) && prop.type === 'array') {
      if (!Array.isArray(value)) continue
      next[name] = value.map((item) =>
        resolveFormattedPath(projectDir, format, item, name, allowedInputRoots)
      )
      continue
    }
    next[name] = resolveFormattedPath(projectDir, format, value, name, allowedInputRoots)
  }
  return next
}

function resolveFormattedPath(
  projectDir: string,
  format: 'input-path' | 'project-path',
  value: unknown,
  name: string,
  allowedInputRoots: readonly string[] = []
): string {
  if (typeof value !== 'string') throw new Error(`${name} must be a string path`)
  return format === 'input-path'
    ? resolveInputPath(projectDir, value, allowedInputRoots)
    : resolveProjectPath(projectDir, value)
}

function resolveInputPath(
  projectDir: string,
  value: string,
  allowedInputRoots: readonly string[] = []
): string {
  if (value.length === 0) throw new Error(`input-path '${value}' is outside the project`)
  const absolute = isAbsolute(value) ? resolve(value) : resolve(projectDir, value)
  if (!isAbsolute(value) && !isInside(resolve(projectDir), absolute)) {
    throw new Error(`input-path '${value}' is outside the project`)
  }
  let real: string
  let realRoot: string
  try {
    real = realpathSync(absolute)
    realRoot = realpathSync(projectDir)
  } catch {
    throw new Error(`input-path '${value}' does not exist`)
  }
  if (isInside(realRoot, real)) return real
  if (isAbsolute(value)) {
    for (const extraRoot of allowedInputRoots) {
      try {
        if (isInside(realpathSync(extraRoot), real)) return real
      } catch {
        // Ignore missing extra root.
      }
    }
  }
  throw new Error(`input-path '${value}' is outside the project`)
}

function resolveProjectPath(projectDir: string, value: string): string {
  if (value.length === 0) throw new Error(`project-path '${value}' is outside the project`)
  const resolvedProjectDir = resolve(projectDir)
  const absolute = isAbsolute(value) ? resolve(value) : resolve(resolvedProjectDir, value)
  if (!isAbsolute(value) && !isInside(resolvedProjectDir, absolute)) {
    throw new Error(`project-path '${value}' is outside the project`)
  }
  const realRoot = realpathSync(resolvedProjectDir)
  if (!isInside(resolvedProjectDir, absolute) && !isInside(realRoot, absolute)) {
    throw new Error(`project-path '${value}' is outside the project`)
  }
  if (absolute === resolvedProjectDir || absolute === realRoot) {
    return realRoot
  }
  const realParent = resolveProjectParent(dirname(absolute), value)
  if (!isInside(realRoot, realParent)) {
    throw new Error(`project-path '${value}' is outside the project`)
  }
  const resolved = join(realParent, basename(absolute))
  if (!isInside(realRoot, resolved)) {
    throw new Error(`project-path '${value}' is outside the project`)
  }
  return resolveProjectTarget(absolute, realRoot, resolved, value)
}

function resolveProjectParent(parent: string, value: string): string {
  try {
    return realpathSync(parent)
  } catch {
    throw new Error(`project-path '${value}' parent does not exist`)
  }
}

function resolveProjectTarget(
  absolute: string,
  realRoot: string,
  fallback: string,
  value: string
): string {
  try {
    const real = realpathSync(absolute)
    if (!isInside(realRoot, real)) {
      throw new Error(`project-path '${value}' is outside the project`)
    }
    return real
  } catch (error) {
    if (error instanceof Error && error.message.includes('outside the project')) throw error
    return fallback
  }
}

function flagsFor(schema: Record<string, unknown>, args: Record<string, unknown>): string[] {
  const argv: string[] = []
  for (const [name, prop] of Object.entries(objectProperties(schema))) {
    if (!Object.hasOwn(args, name) || args[name] === undefined) continue
    const value = args[name]
    const type = isRecord(prop) && typeof prop.type === 'string' ? prop.type : undefined
    if (type === 'boolean') {
      if (value === true) argv.push(`--${name}`)
      continue
    }
    if (type === 'array') {
      if (!Array.isArray(value)) continue
      for (const item of value) argv.push(`--${name}`, String(item))
      continue
    }
    argv.push(`--${name}`, String(value))
  }
  return argv
}

function failureMessage(stdout: string, stderr: string, exitCode: number | null): string {
  const reported = stdoutError(stdout)
  if (reported !== undefined) return reported
  if (stderr.length > 0) return stderr.slice(-STDERR_TAIL)
  return `exit code ${exitCode}`
}

function stdoutError(stdout: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout)
    if (!isRecord(parsed)) return undefined
    if (typeof parsed.error !== 'string' || parsed.error.length === 0) return undefined
    return parsed.error
  } catch {
    return undefined
  }
}

function schemaHasProjectPath(schema: Record<string, unknown>): boolean {
  return Object.values(objectProperties(schema)).some((prop) => pathFormat(prop) === 'project-path')
}

function suppliedProjectPath(schema: Record<string, unknown>, args: unknown): boolean {
  if (!isRecord(args)) return false
  const properties = objectProperties(schema)
  return Object.entries(args).some(([name, value]) => {
    if (value === undefined) return false
    return pathFormat(properties[name]) === 'project-path'
  })
}

function objectProperties(schema: Record<string, unknown>): Record<string, unknown> {
  return isRecord(schema.properties) ? schema.properties : {}
}

function pathFormat(schema: unknown): 'input-path' | 'project-path' | undefined {
  if (!isRecord(schema)) return undefined
  if (schema.type === 'array') return pathFormat(schema.items)
  if (schema.type !== 'string') return undefined
  if (schema.format === 'input-path' || schema.format === 'project-path') return schema.format
  return undefined
}
