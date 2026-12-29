import { randomUUID } from 'node:crypto'

import type { PhiTool } from '../engine/types'

import type { SkillHostRequest } from './skill-tools'

import { isRecord } from '../../../shared/guards'
import { errorMessage } from '../../../shared/errorCodes'

const R_REF_RE = /(?:^|[:/_-])(?:phi[:-]r|r-env|r-bio|r-base|r)(?:$|[-@:_/])/i
const R_OR_BIOC_SPEC_RE = /^(?:[^:\s]+::)?(?:r-base\b|r-|bioconductor-)/i
const PYTHON_PROJECT_REF_RE = /^project:(?:phi-)?(?:base|python)(?:-x\d+)?$/i
const UV_R_REJECTION_RE = /Cannot install R\/Bioconductor package .* into uv Python environment/i

function classifyBindingEcosystem(
  ref: string | undefined,
  variables: Readonly<Record<string, string>>
): 'python' | 'r' {
  const explicit = variables.PHI_ENV_RUNTIME?.trim().toLowerCase()
  if (explicit === 'r') return 'r'
  if (explicit === 'python') return 'python'
  if (ref && R_REF_RE.test(ref)) return 'r'
  if (variables.R_HOME) return 'r'
  if (variables.VIRTUAL_ENV) return 'python'
  return 'python'
}

function isNonPluginSession(options: EnvRequestToolOptions): boolean {
  return (
    !options.pluginId && !options.binding?.pluginId && !options.binding?.ref.startsWith('plugin:')
  )
}

function isPureRPackageBatch(packages: unknown): boolean {
  if (!isStringArray(packages) || packages.length === 0) return false
  return packages.every((pkg) => R_OR_BIOC_SPEC_RE.test(pkg.trim()))
}

function hasAnyRPackageSpec(packages: unknown): boolean {
  return isStringArray(packages) && packages.some((pkg) => R_OR_BIOC_SPEC_RE.test(pkg.trim()))
}

function isRedirectablePythonTarget(explicit: string, options: EnvRequestToolOptions): boolean {
  if (explicit === 'phi:base@1' || explicit === 'phi:python@1') return true
  if (PYTHON_PROJECT_REF_RE.test(explicit)) return true
  if (
    options.binding &&
    explicit === options.binding.ref &&
    classifyBindingEcosystem(options.binding.ref, options.binding.variables) === 'python'
  ) {
    return true
  }
  const activePyRef = options.resolveEcosystemEnvironment?.('python')
  return Boolean(activePyRef && explicit === activePyRef && !R_REF_RE.test(explicit))
}

function boundEcosystemOf(options: EnvRequestToolOptions): 'python' | 'r' | undefined {
  if (!options.binding) return undefined
  return classifyBindingEcosystem(options.binding.ref, options.binding.variables)
}

function shouldRedirectPureRRequest(
  explicit: string | undefined,
  options: EnvRequestToolOptions
): boolean {
  if (explicit === 'phi:base@1') return true
  if (!isNonPluginSession(options)) return false
  if (!explicit) return boundEcosystemOf(options) === 'python'
  return isRedirectablePythonTarget(explicit, options)
}

function shouldRedirectNonRRequest(
  explicit: string | undefined,
  packages: unknown,
  options: EnvRequestToolOptions
): boolean {
  if (explicit || !isNonPluginSession(options)) return false
  if (!isStringArray(packages) || packages.length === 0 || hasAnyRPackageSpec(packages)) {
    return false
  }
  return boundEcosystemOf(options) === 'r'
}

function resolveRequestedTargetEnvironment(
  explicit: string | undefined,
  packages: unknown,
  options: EnvRequestToolOptions
): string | undefined {
  if (isPureRPackageBatch(packages) && shouldRedirectPureRRequest(explicit, options)) {
    return options.resolveEcosystemEnvironment?.('r') ?? 'phi:r@1'
  }
  if (shouldRedirectNonRRequest(explicit, packages, options)) {
    return options.resolveEcosystemEnvironment?.('python') ?? 'phi:python@1'
  }
  return explicit ?? options.binding?.ref
}

export const PHI_ENV_REQUEST_DESCRIPTION =
  'Add conda packages to an environment in this project, or reuse an already-ready compatible environment without prompting or re-solving. When every requested spec is already satisfied by a ready target or compatible superset environment, Phi binds it immediately; otherwise Phi asks the user for confirmation, solves a new project environment, installs it, and (in a bound session) switches the session to it without modifying the original environment. Because any new build triggers a user approval prompt and a full conda solve, plan ahead and bundle all packages needed for the task into a single call (up to 20 specs) instead of making incremental or channel-split calls. On Linux/macOS both conda-forge and bioconda are searched automatically. R packages use `r-<lowercase>` (CRAN) or `bioconductor-<lowercase>` names and target `phi:r@1` (never a `uv` Python environment); a requested `r-*` package missing from conda but present on CRAN is built from CRAN source automatically (its dependencies still come from conda), so never fall back to install.packages or re-implementing the package. If a solve fails, identify the offending spec and retry once with the complete corrected package list. Before requesting standalone bioinformatics CLI tools (e.g. BLAST, FastQC, SAMtools, aligners, assemblers), check `capability_search` first for an official Phi Wrapper.'

/** Live session binding. `env_request` replaces `ref` and `variables` after a successful rebind. */
export interface EnvRequestBinding {
  ref: string
  variables: Record<string, string>
  pluginId?: string
}

export interface EnvRequestToolOptions {
  runtimeSessionId: string
  /** Agent run that owns this specialist session; binds run-scoped host requests. */
  agentRunId?: string
  /** Bound specialist session. `environment` defaults to `binding.ref`. */
  binding?: EnvRequestBinding
  /** Owning installed plugin ID for unbound plugin specialists (e.g. Clinical). */
  pluginId?: string
  /** Live per-ecosystem active environment ref resolver (`'python' | 'r'`). */
  resolveEcosystemEnvironment?: (ecosystem: 'python' | 'r') => string | undefined
  /** Whether a successful request should mutate `options.binding` into a single bound ref (defaults to `Boolean(binding)`). */
  lockSessionBinding?: boolean
  /** Agent name sent to `environments.bindSession` after a bound request succeeds. */
  agent?: string
  /** Called once a newly created or updated environment is bound to this session. */
  onEnvironmentReady?: (binding: EnvRequestBinding) => void
  /** Main agent: the model must pass `environment`. Omitted approval would be treated as exec. */
  requireEnvironment?: boolean
  /** Verified remote identity. Enables cancellable remote routing without changing the public schema. */
  remoteProject?: { sessionId: string; projectId: string }
}

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
  details?: unknown
}

const PROPERTIES = {
  packages: {
    type: 'array',
    items: { type: 'string' },
    description:
      '1\u201320 conda match specs (name, name=1.2, name>=1.2,<2) bundled together for the whole task in one request. Optional conda-forge:: or bioconda:: channel prefixes are allowed (both channels are searched automatically on Linux/macOS); no other channel prefixes and no pip.'
  },
  reason: {
    type: 'string',
    description: 'Why these packages are needed (1\u2013500 characters). Shown to the user.'
  },
  environment: {
    type: 'string',
    description:
      'Environment reference to extend (phi:<name>@<major>, plugin:<name>, or project:<name>). Use phi:r@1 (or an existing R project: alias) for R/Bioconductor packages (`r-*`, `bioconductor-*`) and phi:python@1 (or an existing Python project: alias) for Python packages. SSH accepts supported phi: bases, plugin: bases owned by the requesting plugin, or existing server-created project: aliases. Required for the main agent. In a bound session, defaults to the matching ecosystem session environment.'
  }
} as const

export function buildEnvRequestTool(
  request: SkillHostRequest,
  options: EnvRequestToolOptions
): PhiTool {
  const required = options.requireEnvironment
    ? ['packages', 'reason', 'environment']
    : ['packages', 'reason']
  return {
    name: 'env_request',
    label: 'Request Environment Packages',
    description: PHI_ENV_REQUEST_DESCRIPTION,
    site: 'host',
    loadMode: 'essential',
    // The in-chat \u6dfb\u52a0/\u53d6\u6d88 question is the confirmation. `read` keeps this off the exec approval path; omitting approval is treated as exec.
    approval: 'read',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required,
      properties: PROPERTIES
    },
    async execute(_toolCallId, params, _onUpdate, ctx, signal) {
      return runEnvRequest(request, params, ctx.cwd, signal, options)
    }
  }
}

async function dispatchEnvRequestWithUvRFallback(
  scopedRequest: SkillHostRequest,
  body: Record<string, unknown>,
  requestId: string,
  signal: AbortSignal | undefined,
  options: EnvRequestToolOptions
): Promise<unknown> {
  const first = await callCancellable(
    scopedRequest,
    'environments.request',
    body,
    requestId,
    signal
  )
  if (
    isFailure(first) &&
    UV_R_REJECTION_RE.test(first.error) &&
    isNonPluginSession(options) &&
    isPureRPackageBatch(body.packages)
  ) {
    const rFallback = options.resolveEcosystemEnvironment?.('r') ?? 'phi:r@1'
    if (rFallback !== body.environment) {
      const retryId = randomUUID()
      return callCancellable(
        scopedRequest,
        'environments.request',
        { ...body, environment: rFallback, requestId: retryId },
        retryId,
        signal
      )
    }
  }
  return first
}

function resolveRequestPluginId(
  environment: string,
  options: EnvRequestToolOptions
): string | undefined {
  const candidatePluginId = options.binding?.pluginId ?? options.pluginId
  if (!candidatePluginId) return undefined
  const isOwnPluginRef =
    environment === options.binding?.ref ||
    (environment.startsWith('plugin:') && !environment.slice('plugin:'.length).includes('/'))
  return isOwnPluginRef ? candidatePluginId : undefined
}

async function runEnvRequest(
  request: SkillHostRequest,
  params: unknown,
  cwd: string,
  signal: AbortSignal | undefined,
  options: EnvRequestToolOptions
): Promise<ToolResult> {
  if (signal?.aborted) return errorResult('aborted')
  const input = isRecord(params) ? params : {}
  const environment = resolveRequestedTargetEnvironment(
    explicitEnvironment(input.environment),
    input.packages,
    options
  )
  if (!environment) return errorResult('environment is required')
  if (input.packages !== undefined && !isStringArray(input.packages)) {
    return errorResult('packages must contain 1 to 20 conda match specs')
  }
  if (input.reason !== undefined && typeof input.reason !== 'string') {
    return errorResult('reason must be 1 to 500 characters')
  }

  try {
    const requestId = randomUUID()
    const scopedRequest: SkillHostRequest = (method, p) =>
      request(method, p, options.agentRunId ? { agentRunId: options.agentRunId } : undefined)
    const effectivePluginId = resolveRequestPluginId(environment, options)
    const shouldLockBinding = options.lockSessionBinding ?? Boolean(options.binding)
    const body: Record<string, unknown> = {
      runtimeSessionId: options.runtimeSessionId,
      cwd,
      packages: input.packages,
      reason: input.reason,
      environment,
      ...(options.binding && !options.remoteProject ? { boundSession: true } : {}),
      requestId,
      ...(options.remoteProject
        ? {
            remoteSessionId: options.remoteProject.sessionId,
            projectId: options.remoteProject.projectId
          }
        : {}),
      ...(effectivePluginId ? { pluginId: effectivePluginId } : {})
    }
    const result = await dispatchEnvRequestWithUvRFallback(
      scopedRequest,
      body,
      requestId,
      signal,
      options
    )
    if (isDeclined(result)) {
      return {
        content: [{ type: 'text', text: '\u7528\u6237\u53d6\u6d88\u4e86\u6dfb\u52a0' }],
        isError: true,
        details: result
      }
    }
    if (isFailure(result)) return errorResult(result.error, result)
    if (!isSuccess(result)) return errorResult('environments.request returned an unexpected result')
    if (options.binding || options.onEnvironmentReady) {
      const rebound = await rebind(scopedRequest, options, result.ref, cwd, shouldLockBinding)
      if (rebound) return rebound
    }
    return {
      content: [
        {
          type: 'text',
          text: `\u5df2\u6dfb\u52a0 ${result.added.join('\u3001')}\u3002\u73af\u5883 ${result.name}\uff08${result.ref}\uff09${result.notice ? `\u3002${result.notice}` : ''}`
        }
      ],
      details: result
    }
  } catch (error) {
    return errorResult(errorMessage(error))
  }
}

async function rebind(
  request: SkillHostRequest,
  options: EnvRequestToolOptions,
  ref: string,
  cwd: string,
  shouldLockBinding: boolean
): Promise<ToolResult | undefined> {
  const binding = options.binding
  if (!binding && !options.onEnvironmentReady) return undefined
  if (!options.agent) return errorResult('environment binding requires an agent name')
  const effectivePluginId = binding?.pluginId ?? options.pluginId
  const bound = await request('environments.bindSession', {
    runtimeSessionId: options.runtimeSessionId,
    ref,
    agent: options.agent,
    cwd,
    ...(options.remoteProject
      ? {
          remoteSessionId: options.remoteProject.sessionId,
          projectId: options.remoteProject.projectId
        }
      : {}),
    ...(effectivePluginId ? { pluginId: effectivePluginId } : {})
  })
  if (!isRecord(bound)) return errorResult('environments.bindSession returned an unexpected result')
  if (isRecord(bound.notReady)) {
    const message = bound.notReady.message
    if (typeof message === 'string' && message.length > 0) return errorResult(message)
    return errorResult('environments.bindSession returned an unexpected result')
  }
  const variables = stringRecord(bound.variables)
  if (typeof bound.ref !== 'string' || bound.ref.length === 0 || !variables) {
    return errorResult('environments.bindSession returned an unexpected result')
  }
  if (binding) {
    if (
      !binding.ref ||
      classifyBindingEcosystem(binding.ref, binding.variables) ===
        classifyBindingEcosystem(bound.ref, variables)
    ) {
      binding.ref = bound.ref
      binding.variables = variables
      options.onEnvironmentReady?.(binding)
    } else {
      options.onEnvironmentReady?.({
        ref: bound.ref,
        variables,
        ...(effectivePluginId ? { pluginId: effectivePluginId } : {})
      })
    }
  } else {
    const nextBinding: EnvRequestBinding = {
      ref: bound.ref,
      variables,
      ...(effectivePluginId ? { pluginId: effectivePluginId } : {})
    }
    if (shouldLockBinding) {
      options.binding = nextBinding
    }
    options.onEnvironmentReady?.(nextBinding)
  }
  return undefined
}

async function callCancellable(
  request: SkillHostRequest,
  method: string,
  body: Record<string, unknown>,
  requestId: string,
  signal?: AbortSignal
): Promise<unknown> {
  const cancel = (): void => {
    void request('environments.cancel', {
      requestId,
      ...(typeof body.runtimeSessionId === 'string'
        ? { runtimeSessionId: body.runtimeSessionId }
        : {}),
      ...(typeof body.remoteSessionId === 'string'
        ? { remoteSessionId: body.remoteSessionId }
        : {}),
      ...(typeof body.projectId === 'string' ? { projectId: body.projectId } : {})
    }).catch(() => undefined)
  }
  if (signal?.aborted) cancel()
  else signal?.addEventListener('abort', cancel, { once: true })
  try {
    return await request(method, body)
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
}

function explicitEnvironment(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  return value
}

function isDeclined(value: unknown): value is { declined: true } {
  return isRecord(value) && value.declined === true
}

function isFailure(value: unknown): value is { error: string } {
  return isRecord(value) && typeof value.error === 'string' && value.error.length > 0
}

function isSuccess(
  value: unknown
): value is { ref: string; envId: string; name: string; added: string[]; notice?: string } {
  if (!isRecord(value)) return false
  return (
    typeof value.ref === 'string' &&
    value.ref.length > 0 &&
    typeof value.envId === 'string' &&
    value.envId.length > 0 &&
    typeof value.name === 'string' &&
    value.name.length > 0 &&
    isStringArray(value.added) &&
    (value.notice === undefined || typeof value.notice === 'string')
  )
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined
  const record: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') return undefined
    record[key] = item
  }
  return record
}

function errorResult(text: string, details?: unknown): ToolResult {
  return {
    content: [{ type: 'text', text }],
    isError: true,
    ...(details !== undefined ? { details } : {})
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}
