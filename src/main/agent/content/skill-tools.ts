import { createHash, randomUUID } from 'node:crypto'

import type { PhiTool } from '../engine/types'

import type { ScriptToolResult } from './script-tools'
import type { SkillNotReady } from './skill-host'
import type { SkillRunResult } from './skill-run'
import type { ScriptToolDescriptor } from './skill-tool-types'

import { isRecord } from '../../../shared/guards'
import { errorMessage } from '../../../shared/errorCodes'

export const PHI_SKILL_RUN_DESCRIPTION =
  "Run one program from an installed skill's scripts/ directory inside that skill's environment. The interpreter is chosen from the script extension. args are passed after the script path. cwd is a project-relative working directory."

export type { ScriptToolDescriptor } from './skill-tool-types'

/** Trusted run identity for a host call made by a specialist session. */
export type SkillHostRequestContext = { agentRunId?: string }

/** Host call used by the agent worker. `skills.cancel` is sent when the tool call aborts. */
export type SkillHostRequest = (
  method: string,
  params: unknown,
  context?: SkillHostRequestContext
) => Promise<unknown>

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
  details?: unknown
}

const SKILL_RUN_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['skill', 'script'],
  properties: {
    skill: {
      type: 'string',
      description: 'Installed, enabled skill name.'
    },
    script: {
      type: 'string',
      description: 'Path relative to the skill scripts/ directory.'
    },
    args: {
      type: 'array',
      items: { type: 'string' },
      description: 'Arguments passed verbatim after the script path.'
    },
    cwd: {
      type: 'string',
      description: 'Project-relative working directory. Defaults to the project root.'
    }
  }
} as const

const STRICT_FORBIDDEN = new Set([
  'format',
  'pattern',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minItems',
  'maxItems',
  'uniqueItems',
  'multipleOf',
  'default',
  'const',
  'nullable',
  'not',
  'if',
  'then',
  'else'
])

export interface SkillToolHostOptions {
  runtimeSessionId?: string
  /** Agent run that owns this specialist session; binds run-scoped host requests. */
  agentRunId?: string
  /** Skills this session may execute through the generic skill_run tool. */
  allowedSkills?: readonly string[]
  /** Plugin that owns the bound specialist session. */
  pluginId?: string
  /** Environment the specialist session is bound to. The skill's own ref still wins. */
  sessionEnvironment?: string
  /**
   * Per-ecosystem environment refs (`{ python?, r? }`) so a Python binding is
   * never blindly applied to an R script or vice versa (§2.1).
   */
  sessionEnvironments?: Readonly<Partial<Record<'python' | 'r', string>>>
  /** Optional live per-ecosystem resolver (e.g. backed by `ManagedEnvShimController`). */
  resolveEcosystemEnvironment?: (ecosystem: 'python' | 'r') => string | undefined
  /**
   * Live binding shared with `env_request`. `ref` is read on each call and wins
   * over `sessionEnvironment` when its ecosystem matches the target script.
   */
  environmentBinding?: { ref: string; variables?: Readonly<Record<string, string>> }
  /** Verified remote identity forwarded only to the remote runtime controller. */
  remoteProject?: { sessionId: string; projectId: string }
}

export function buildSkillRunTool(
  request: SkillHostRequest,
  runtimeSessionIdOrOptions?: string | SkillToolHostOptions
): PhiTool {
  const options = skillHostOptions(runtimeSessionIdOrOptions)
  return {
    name: 'skill_run',
    label: 'Run Skill Script',
    description: PHI_SKILL_RUN_DESCRIPTION,
    site: 'host',
    loadMode: 'essential',
    approval: 'exec',
    parameters: SKILL_RUN_PARAMETERS,
    async execute(toolCallId, params, _onUpdate, ctx, signal) {
      return runSkillTool({ request, params, cwd: ctx.cwd, signal, options, toolCallId })
    }
  }
}

function skillHostOptions(value: string | SkillToolHostOptions | undefined): SkillToolHostOptions {
  if (typeof value === 'string') return { runtimeSessionId: value }
  return value ?? {}
}

export function inferScriptEcosystem(scriptPath: string | undefined): 'python' | 'r' | undefined {
  if (!scriptPath) return undefined
  const lower = scriptPath.trim().toLowerCase()
  if (lower.endsWith('.py')) return 'python'
  if (lower.endsWith('.r') || lower.endsWith('.rmd')) return 'r'
  return undefined
}

function variablesMatchEcosystem(
  variables: Readonly<Record<string, string>> | undefined,
  ecosystem: 'python' | 'r'
): boolean | undefined {
  if (!variables) return undefined
  const runtime = variables.PHI_ENV_RUNTIME?.trim().toLowerCase()
  if (runtime === 'python' || runtime === 'r') return runtime === ecosystem
  if (variables.VIRTUAL_ENV && !variables.R_HOME) return ecosystem === 'python'
  if (variables.R_HOME && !variables.VIRTUAL_ENV) return ecosystem === 'r'
  return undefined
}

function refMatchesEcosystem(
  ref: string,
  ecosystem: 'python' | 'r',
  variables?: Readonly<Record<string, string>>
): boolean {
  const fromVars = variablesMatchEcosystem(variables, ecosystem)
  if (fromVars !== undefined) return fromVars
  const lower = ref.toLowerCase()
  const looksR =
    /(?:^|[:/_-])phi[:-]r(?:$|[-@:_/])/.test(lower) ||
    /(?:^|[:/_-])(?:r-env|r-bio|r-base|rscript|bioconductor|seurat|deseq2|tidyverse)(?:$|[-@:_/])/.test(
      lower
    ) ||
    /(?:[-_:])r(?:$|[-@:])/.test(lower)
  const looksPython =
    /(?:^|[:/_-])phi[:-](?:python|base)(?:$|[-@:_/])/.test(lower) ||
    /(?:^|[:/_-])(?:python|base|py3|py-env|venv|scanpy|anndata|pytorch)(?:$|[-@:_/])/.test(lower)
  return ecosystem === 'python' ? !(looksR && !looksPython) : !(looksPython && !looksR)
}

function liveSessionEnvironment(
  options: SkillToolHostOptions,
  scriptPath?: string
): string | undefined {
  const ecosystem = inferScriptEcosystem(scriptPath)
  const live = options.environmentBinding?.ref
  if (
    live &&
    (!ecosystem || refMatchesEcosystem(live, ecosystem, options.environmentBinding?.variables))
  ) {
    return live
  }
  const resolved = ecosystem
    ? (options.resolveEcosystemEnvironment?.(ecosystem) ?? options.sessionEnvironments?.[ecosystem])
    : undefined
  if (resolved) return resolved
  const fallback = options.sessionEnvironment
  if (fallback && (!ecosystem || refMatchesEcosystem(fallback, ecosystem))) return fallback
  return undefined
}

export function buildScriptTools(
  descriptors: readonly ScriptToolDescriptor[],
  request: SkillHostRequest,
  runtimeSessionIdOrOptions?: string | SkillToolHostOptions
): PhiTool[] {
  const options = skillHostOptions(runtimeSessionIdOrOptions)
  return descriptors.map((descriptor) => {
    const tool: PhiTool = {
      name: descriptor.name,
      label: descriptor.name,
      description: descriptor.description,
      site: 'host',
      loadMode: 'essential',
      parameters: descriptor.parameters as PhiTool['parameters'],
      approval: descriptor.approval,
      async execute(toolCallId, params, _onUpdate, ctx, signal) {
        return runScriptToolCall(
          request,
          descriptor.name,
          params,
          ctx.cwd,
          signal,
          options,
          toolCallId,
          descriptor.script
        )
      }
    }
    if (isStrictToolSchema(descriptor.parameters)) tool.strict = true
    return tool
  })
}

const MAX_SKILL_REQUEST_ID_LENGTH = 512

function deriveSkillRequestId(
  kind: 'skill_run' | 'script_tool',
  toolCallId: string | undefined,
  options: SkillToolHostOptions,
  target: string
): string {
  const normalizedToolCallId =
    typeof toolCallId === 'string' && toolCallId.trim().length > 0 ? toolCallId.trim() : undefined
  if (!normalizedToolCallId) return randomUUID()
  const scope = options.runtimeSessionId?.trim() ?? ''
  const raw = `${kind}:${scope}:${target}:${normalizedToolCallId}`
  if (raw.length <= MAX_SKILL_REQUEST_ID_LENGTH) return raw
  const digest = createHash('sha256').update(raw).digest('hex')
  return `${kind}:${digest}`
}

async function runSkillTool(call: {
  request: SkillHostRequest
  params: unknown
  cwd: string
  signal: AbortSignal | undefined
  options: SkillToolHostOptions
  toolCallId?: string
}): Promise<ToolResult> {
  const { request, params, cwd, signal, options, toolCallId } = call
  const input = isRecord(params) ? params : {}
  const skill = typeof input.skill === 'string' ? input.skill : ''
  const script = typeof input.script === 'string' ? input.script : ''
  if (!skill || !script) return errorResult('skill and script are required')
  if (input.args !== undefined && !isStringArray(input.args)) {
    return errorResult('args must be an array of strings')
  }
  if (input.cwd !== undefined && typeof input.cwd !== 'string') {
    return errorResult('cwd must be a string')
  }

  const requestId = deriveSkillRequestId('skill_run', toolCallId, options, `${skill}/${script}`)
  const body: Record<string, unknown> = { requestId, cwd, skill, script }
  if (isStringArray(input.args)) body.args = input.args
  if (typeof input.cwd === 'string') body.runCwd = input.cwd
  if (options.runtimeSessionId) body.runtimeSessionId = options.runtimeSessionId
  if (options.allowedSkills) body.allowedSkills = [...options.allowedSkills]
  const sessionEnvironment = liveSessionEnvironment(options, script)
  if (sessionEnvironment) body.sessionEnvironment = sessionEnvironment
  if (options.pluginId) body.pluginId = options.pluginId
  if (options.remoteProject) {
    body.remoteSessionId = options.remoteProject.sessionId
    body.projectId = options.remoteProject.projectId
  }

  try {
    const result = await callHost(request, 'skills.run', body, signal, skillHostContext(options))
    if (isNotReady(result)) {
      return {
        content: [{ type: 'text', text: result.notReady.message }],
        isError: true,
        details: result.notReady
      }
    }
    if (!isSkillRunResult(result)) return errorResult('skill run returned an unexpected result')
    const failed = result.exitCode !== 0 || result.terminated !== undefined
    return {
      content: [{ type: 'text', text: formatSkillRun(result) }],
      ...(failed ? { isError: true } : {}),
      details: result
    }
  } catch (error) {
    return errorResult(errorMessage(error))
  }
}

async function runScriptToolCall(
  request: SkillHostRequest,
  tool: string,
  params: unknown,
  cwd: string,
  signal: AbortSignal | undefined,
  options: SkillToolHostOptions,
  toolCallId: string,
  scriptPath?: string
): Promise<ToolResult> {
  const requestId = deriveSkillRequestId('script_tool', toolCallId, options, tool)
  const sessionEnv = liveSessionEnvironment(options, scriptPath)
  try {
    const result = await callHost(
      request,
      'skills.scriptTool',
      {
        requestId,
        cwd,
        tool,
        args: params ?? {},
        ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
        ...(sessionEnv ? { sessionEnvironment: sessionEnv } : {}),
        ...(options.pluginId ? { pluginId: options.pluginId } : {}),
        ...(options.remoteProject
          ? {
              remoteSessionId: options.remoteProject.sessionId,
              projectId: options.remoteProject.projectId
            }
          : {}),
        ...(toolCallId ? { toolCallId } : {})
      },
      signal,
      skillHostContext(options)
    )
    if (isScriptSuccess(result)) {
      return {
        content: [{ type: 'text', text: formatScriptSuccess(result) }],
        details: result
      }
    }
    if (isScriptFailure(result)) {
      return {
        content: [{ type: 'text', text: result.error }],
        isError: true,
        details: result
      }
    }
    return errorResult('script tool returned an unexpected result')
  } catch (error) {
    return errorResult(errorMessage(error))
  }
}

function skillHostContext(options: SkillToolHostOptions): SkillHostRequestContext | undefined {
  return options.agentRunId ? { agentRunId: options.agentRunId } : undefined
}

async function callHost(
  request: SkillHostRequest,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  context?: SkillHostRequestContext
): Promise<unknown> {
  const requestId = params.requestId
  const cancel = (): void => {
    if (typeof requestId !== 'string') return
    void request(
      'skills.cancel',
      {
        requestId,
        ...(typeof params.runtimeSessionId === 'string'
          ? { runtimeSessionId: params.runtimeSessionId }
          : {}),
        ...(typeof params.remoteSessionId === 'string'
          ? { remoteSessionId: params.remoteSessionId }
          : {}),
        ...(typeof params.projectId === 'string' ? { projectId: params.projectId } : {})
      },
      context
    ).catch(() => undefined)
  }
  if (signal?.aborted) cancel()
  else signal?.addEventListener('abort', cancel, { once: true })
  try {
    return await request(method, params, context)
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
}

function formatSkillRun(result: SkillRunResult): string {
  const lines = [
    `exit code: ${result.exitCode === null ? 'null' : String(result.exitCode)}`,
    `env: ${result.envId}`,
    `command: ${result.resolvedCommand}`
  ]
  if (result.terminated) lines.push(`terminated: ${result.terminated}`)
  lines.push(`durationMs: ${result.durationMs}`)
  if (result.warnings.length > 0) {
    lines.push('warnings:', ...result.warnings.map((warning) => `- ${warning}`))
  }
  lines.push(result.truncated.stdout ? 'stdout: [truncated]' : 'stdout:', result.stdout)
  lines.push(stderrTruncatedLabel(result), result.stderr)
  return lines.join('\n')
}

function stderrTruncatedLabel(result: SkillRunResult): string {
  return result.truncated.stderr ? 'stderr: [truncated]' : 'stderr:'
}

function formatScriptSuccess(result: Extract<ScriptToolResult, { ok: true }>): string {
  const sections = [JSON.stringify(result.output, null, 2)]
  const presented = result.presentedArtifacts ?? []
  if (presented.length > 0) {
    sections.push(
      `artifacts:\n${presented.map((artifact) => `- ${artifact.title}: ${artifact.path}`).join('\n')}`
    )
  }
  if (result.warnings.length > 0) {
    sections.push(`warnings:\n${result.warnings.map((warning) => `- ${warning}`).join('\n')}`)
  }
  return sections.join('\n\n')
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true }
}

/** OpenAI-strict shape: closed objects, every property required, no decorative keywords. */
export function isStrictToolSchema(schema: unknown): boolean {
  if (!isRecord(schema)) return false
  for (const key of Object.keys(schema)) {
    if (STRICT_FORBIDDEN.has(key)) return false
  }
  if (typeof schema.type !== 'string') return false
  if (schema.type === 'object') {
    if (schema.additionalProperties !== false || !isRecord(schema.properties)) return false
    const names = Object.keys(schema.properties)
    const required = schema.required
    if (required === undefined) return names.length === 0
    if (!Array.isArray(required) || required.some((item) => typeof item !== 'string')) return false
    if (required.length !== names.length || new Set(required).size !== names.length) return false
    const requiredSet = new Set(required)
    for (const name of names) {
      if (!requiredSet.has(name)) return false
      if (!isStrictToolSchema(schema.properties[name])) return false
    }
    return true
  }
  if (schema.type === 'array') return isStrictToolSchema(schema.items)
  return (
    schema.type === 'string' ||
    schema.type === 'number' ||
    schema.type === 'integer' ||
    schema.type === 'boolean'
  )
}

function isNotReady(value: unknown): value is SkillNotReady {
  if (!isRecord(value) || !isRecord(value.notReady)) return false
  const notReady = value.notReady
  return (
    typeof notReady.ref === 'string' &&
    typeof notReady.envId === 'string' &&
    typeof notReady.message === 'string'
  )
}

function isSkillRunResult(value: unknown): value is SkillRunResult {
  if (!isRecord(value)) return false
  return (
    typeof value.envId === 'string' &&
    typeof value.resolvedCommand === 'string' &&
    (typeof value.exitCode === 'number' || value.exitCode === null) &&
    typeof value.stdout === 'string' &&
    typeof value.stderr === 'string' &&
    typeof value.durationMs === 'number' &&
    Array.isArray(value.warnings) &&
    isRecord(value.truncated)
  )
}

function isScriptSuccess(value: unknown): value is Extract<ScriptToolResult, { ok: true }> {
  return (
    isRecord(value) && value.ok === true && isRecord(value.output) && Array.isArray(value.warnings)
  )
}

function isScriptFailure(value: unknown): value is Extract<ScriptToolResult, { ok: false }> {
  return (
    isRecord(value) &&
    value.ok === false &&
    typeof value.error === 'string' &&
    Array.isArray(value.warnings)
  )
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}
