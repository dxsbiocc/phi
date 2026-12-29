import { existsSync } from 'node:fs'
import { join, posix } from 'node:path'

import type { PhiTool } from '../engine/types'
import { detectEnvironmentBackend, getRuntimeRoot, type PhiPlatform } from '../envs'
import { applyOverrides } from '../envs/project-environments'
import { listInstalledPlugins } from '../plugins/loader'
import { getPhiAgentDir } from '../runtime-paths'
import type { EnvironmentBuilds } from './environment-builds'
import {
  ensureEnvironmentReady,
  type ConfirmBuildRequest,
  type EnvironmentReady
} from './environment-gate'
import { describeEnvironment } from './environment-refs'
import type { SkillHostRequest } from './skill-tools'

import { isRecord } from '../../../shared/guards'
import { errorMessage } from '../../../shared/errorCodes'

export const PHI_ENV_BUILD_DESCRIPTION =
  'Prepare or build a Phi-managed environment (such as phi:nextflow@1, phi:r@1, phi:python@1, or plugin:<name>) on behalf of the user with an in-chat confirmation prompt and progress reporting. If WSL2 is required on Windows but missing, returns structured remediation guidance without failing mid-build.'

const PROPERTIES = {
  ref: {
    type: 'string',
    description:
      'Managed environment reference to build or verify (for example "phi:nextflow@1", "phi:r@1", "phi:python@1", or "plugin:viz").'
  },
  pluginId: {
    type: 'string',
    description:
      'Optional owning plugin id when building a plugin:<name> environment (inferred automatically if unique among installed plugins).'
  },
  reason: {
    type: 'string',
    description: 'Short user-facing explanation of why this environment is being prepared.'
  }
} as const

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
  details?: unknown
}

export interface EnvBuildToolOptions {
  runtimeSessionId: string
  agentRunId?: string
}

export interface EnvBuildRpcResult {
  status: 'ready' | 'notReady' | 'aborted'
  ref: string
  envId?: string
  runtime?: 'native' | 'wsl2'
  backend?: 'conda' | 'uv' | 'r-yaml'
  pythonPath?: string
  message: string
  guidance?: Extract<EnvironmentReady, { status: 'notReady' }>['guidance']
}

/**
 * Normalize legacy or qualified `plugin:<pluginId>/<envName>` references into
 * canonical `plugin:<envName>` plus owning `pluginId`.
 */
export function normalizePluginEnvironmentRef(
  ref: string,
  pluginId?: string
): { ref: string; pluginId?: string } {
  const trimmedRef = ref.trim()
  const trimmedPluginId = pluginId?.trim() || undefined
  const match = /^plugin:([^/\s]+)\/([^/\s]+)$/.exec(trimmedRef)
  if (!match) {
    return { ref: trimmedRef, ...(trimmedPluginId ? { pluginId: trimmedPluginId } : {}) }
  }
  const [, embeddedPluginId, envName] = match
  if (trimmedPluginId && trimmedPluginId !== embeddedPluginId) {
    throw new Error(
      `conflicting pluginId '${trimmedPluginId}' for environment reference '${trimmedRef}'`
    )
  }
  return { ref: `plugin:${envName}`, pluginId: trimmedPluginId ?? embeddedPluginId }
}

/**
 * Normalize `plugin:<pluginId>/<envName>` and infer a unique owning `pluginId`
 * on a raw RPC params object (`ref` for `env_build`, `environment` for `env_request`).
 */
export function normalizePluginFieldParams(
  params: unknown,
  fieldKey: 'ref' | 'environment',
  agentDir: string
): unknown {
  if (!isRecord(params)) return params
  const rawRef = typeof params[fieldKey] === 'string' ? (params[fieldKey] as string).trim() : ''
  if (!rawRef) return params
  const explicitPluginId =
    typeof params.pluginId === 'string' && params.pluginId.trim()
      ? params.pluginId.trim()
      : undefined
  let normalized: { ref: string; pluginId?: string }
  try {
    normalized = normalizePluginEnvironmentRef(rawRef, explicitPluginId)
  } catch {
    return params
  }
  const resolvedPluginId = normalized.pluginId ?? inferPluginOwner(normalized.ref, agentDir)
  if (normalized.ref === rawRef && resolvedPluginId === explicitPluginId) return params
  return {
    ...params,
    [fieldKey]: normalized.ref,
    ...(resolvedPluginId ? { pluginId: resolvedPluginId } : {})
  }
}

export function formatEnvBuildReadyMessage(input: {
  ref: string
  envId?: string
  remote?: boolean
  runtime?: 'native' | 'wsl2'
  backend?: 'conda' | 'uv' | 'r-yaml'
  pythonPath?: string
}): string {
  const prefix = input.remote ? '远程环境' : '环境'
  const metaParts: string[] = []
  if (input.envId) metaParts.push(input.envId)
  if (input.backend) metaParts.push(input.backend)
  if (input.runtime === 'wsl2') metaParts.push('WSL2')
  const meta = metaParts.length > 0 ? `（${metaParts.join('，')}）` : ''
  const parts = [`${prefix} ${input.ref} 已就绪${meta}。`]
  if (input.pythonPath) {
    parts.push(`Python 解释器：${input.pythonPath}。`)
  }
  if (input.ref.startsWith('plugin:')) {
    parts.push(
      '提示：调用该插件对应的 Specialist 或声明工具会自动激活此环境；如需在脚本中直接调用，请使用上述解释器路径，勿用 find 探测其他环境。'
    )
  }
  return parts.join(' ')
}

export function shouldRegisterEnvBuildTool(executionHost: string | undefined = 'local'): boolean {
  return executionHost === 'local' || executionHost === 'ssh' || executionHost === undefined
}

export function buildEnvBuildTool(
  request: SkillHostRequest,
  options: EnvBuildToolOptions
): PhiTool {
  return {
    name: 'env_build',
    label: 'Build Managed Environment',
    description: PHI_ENV_BUILD_DESCRIPTION,
    site: 'host',
    loadMode: 'essential',
    // Build confirmation is shown in-chat via confirmEnvironmentBuild.
    approval: 'read',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['ref'],
      properties: PROPERTIES
    },
    async execute(_toolCallId, params, _onUpdate, ctx, signal) {
      return runEnvBuild(request, params, ctx.cwd, signal, options)
    }
  }
}

async function runEnvBuild(
  request: SkillHostRequest,
  params: unknown,
  cwd: string,
  signal: AbortSignal | undefined,
  options: EnvBuildToolOptions
): Promise<ToolResult> {
  if (signal?.aborted) {
    return { content: [{ type: 'text', text: 'aborted' }], isError: true }
  }
  const input = isRecord(params) ? params : {}
  const ref = optionalNonEmptyString(input.ref)
  if (!ref) {
    return { content: [{ type: 'text', text: 'ref is required' }], isError: true }
  }
  const pluginId = optionalNonEmptyString(input.pluginId)
  if (input.pluginId !== undefined && !pluginId) {
    return {
      content: [{ type: 'text', text: 'pluginId must be a non-empty string' }],
      isError: true
    }
  }
  let normalized: { ref: string; pluginId?: string }
  try {
    normalized = normalizePluginEnvironmentRef(ref, pluginId)
  } catch (error) {
    return { content: [{ type: 'text', text: errorMessage(error) }], isError: true }
  }
  const reason = optionalNonEmptyString(input.reason)

  try {
    const result = await request(
      'environments.build',
      {
        runtimeSessionId: options.runtimeSessionId,
        cwd,
        ref: normalized.ref,
        ...(normalized.pluginId ? { pluginId: normalized.pluginId } : {}),
        ...(reason ? { reason } : {})
      },
      options.agentRunId ? { agentRunId: options.agentRunId } : undefined
    )
    if (!isEnvBuildResult(result)) {
      return {
        content: [{ type: 'text', text: 'environments.build returned an unexpected result' }],
        isError: true
      }
    }
    return {
      content: [{ type: 'text', text: result.message }],
      ...(result.status !== 'ready' ? { isError: true } : {}),
      details: result
    }
  } catch (error) {
    return {
      content: [{ type: 'text', text: errorMessage(error) }],
      isError: true
    }
  }
}

export interface HandleEnvironmentBuildDeps {
  root?: string
  agentDir?: string
  environmentsDir?: string
  platform?: PhiPlatform
  builds?: EnvironmentBuilds
  confirmBuild?: (request: ConfirmBuildRequest) => Promise<boolean>
  probeWsl?: Parameters<typeof ensureEnvironmentReady>[0]['probeWsl']
  signal?: AbortSignal
}

/** Host RPC handler for `environments.build`. */
export async function handleEnvironmentBuildRequest(
  params: unknown,
  deps: HandleEnvironmentBuildDeps = {}
): Promise<EnvBuildRpcResult> {
  const input = isRecord(params) ? params : {}
  const runtimeSessionId = optionalNonEmptyString(input.runtimeSessionId)
  const ref = optionalNonEmptyString(input.ref)
  const cwd = optionalNonEmptyString(input.cwd)
  if (!ref) {
    return { status: 'notReady', ref: '', message: 'ref is required' }
  }
  if (optionalNonEmptyString(input.remoteSessionId) || optionalNonEmptyString(input.projectId)) {
    return {
      status: 'notReady',
      ref,
      message:
        '当前远程 SSH 会话未绑定远程环境构建控制器，无法执行 env_build；请确认远程连接状态后重试。'
    }
  }

  let normalizedInput: { ref: string; pluginId?: string }
  try {
    normalizedInput = normalizePluginEnvironmentRef(ref, optionalNonEmptyString(input.pluginId))
  } catch (error) {
    return { status: 'notReady', ref, message: errorMessage(error) }
  }

  const root = deps.root ?? getRuntimeRoot()
  const agentDir = deps.agentDir ?? getPhiAgentDir()
  const applied = cwd
    ? applyOverrides(normalizedInput.ref, cwd)
    : { ref: normalizedInput.ref, warnings: [] }
  const resolvedPluginId = normalizedInput.pluginId ?? inferPluginOwner(applied.ref, agentDir)

  let descriptor: ReturnType<typeof describeEnvironment>
  try {
    descriptor = describeEnvironment(applied.ref, {
      ...(cwd ? { projectDir: cwd } : {}),
      ...(resolvedPluginId ? { pluginId: resolvedPluginId } : {}),
      ...(deps.environmentsDir ? { environmentsDir: deps.environmentsDir } : {}),
      ...(deps.platform ? { platform: deps.platform } : {}),
      agentDir
    })
  } catch (error) {
    return {
      status: 'notReady',
      ref: applied.ref,
      message: `无法解析受管理环境 ${applied.ref}：${errorMessage(error)}`
    }
  }

  const outcome = await ensureEnvironmentReady({
    root,
    descriptor,
    ref: applied.ref,
    requester: { agent: 'Main' },
    ...(runtimeSessionId ? { runtimeSessionId } : {}),
    ...(deps.builds ? { builds: deps.builds } : {}),
    ...(deps.confirmBuild ? { confirmBuild: deps.confirmBuild } : {}),
    ...(deps.probeWsl ? { probeWsl: deps.probeWsl } : {}),
    signal: deps.signal ?? new AbortController().signal
  })

  if (outcome.status === 'ready') {
    return formatLocalReadyResult(applied.ref, descriptor, outcome.handle)
  }
  if (outcome.status === 'aborted') {
    return {
      status: 'aborted',
      ref: applied.ref,
      envId: outcome.envId,
      runtime: descriptor.runtime ?? 'native',
      message: `环境 ${applied.ref} 的构建已中止。`
    }
  }
  return {
    status: 'notReady',
    ref: applied.ref,
    envId: outcome.envId,
    runtime: descriptor.runtime ?? 'native',
    message: outcome.message,
    ...(outcome.guidance ? { guidance: outcome.guidance } : {})
  }
}

function formatLocalReadyResult(
  ref: string,
  descriptor: ReturnType<typeof describeEnvironment>,
  handle: Extract<EnvironmentReady, { status: 'ready' }>['handle']
): EnvBuildRpcResult {
  const detected = descriptor.sourceDir
    ? detectEnvironmentBackend(descriptor.sourceDir, descriptor.platform).backend
    : undefined
  const backend =
    detected === 'uv' || detected === 'conda'
      ? detected
      : detected === 'phi-r'
        ? 'r-yaml'
        : undefined
  const runtime = descriptor.runtime ?? 'native'
  const pythonPath = resolveLocalEnvPythonPath(handle.prefix, backend, runtime)
  return {
    status: 'ready',
    ref,
    envId: handle.envId,
    runtime,
    ...(backend ? { backend } : {}),
    ...(pythonPath ? { pythonPath } : {}),
    message: formatEnvBuildReadyMessage({
      ref,
      envId: handle.envId,
      runtime,
      backend,
      pythonPath
    })
  }
}

export function inferPluginOwner(ref: string, agentDir: string): string | undefined {
  const trimmed = ref.trim()
  if (!trimmed.startsWith('plugin:')) return undefined
  if (trimmed.includes('/')) {
    const normalized = normalizePluginEnvironmentRef(trimmed)
    if (normalized.pluginId) return normalized.pluginId
  }
  const envName = trimmed.slice('plugin:'.length)
  if (!envName) return undefined
  const owners = listInstalledPlugins({ agentDir })
    .filter((plugin) => Boolean(plugin.manifest.environments?.[envName]))
    .map((plugin) => plugin.id)
  return owners.length === 1 ? owners[0] : undefined
}

export function resolveLocalEnvPythonPath(
  prefix: string,
  backend: 'conda' | 'uv' | 'r-yaml' | undefined,
  runtime: 'native' | 'wsl2' = 'native',
  platform: NodeJS.Platform = process.platform
): string | undefined {
  if (backend === 'r-yaml') return undefined
  // WSL2 prefixes live inside the Linux guest filesystem, never the Windows host namespace.
  if (runtime === 'wsl2') {
    return backend === 'uv'
      ? posix.join(prefix, 'venv', 'bin', 'python')
      : posix.join(prefix, 'bin', 'python')
  }
  const candidates =
    backend === 'uv'
      ? platform === 'win32'
        ? [join(prefix, 'venv', 'Scripts', 'python.exe')]
        : [join(prefix, 'venv', 'bin', 'python')]
      : platform === 'win32'
        ? [join(prefix, 'python.exe'), join(prefix, 'venv', 'Scripts', 'python.exe')]
        : [join(prefix, 'bin', 'python'), join(prefix, 'venv', 'bin', 'python')]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return backend === 'uv' ? candidates[0] : undefined
}

function optionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function isEnvBuildResult(value: unknown): value is EnvBuildRpcResult {
  return (
    isRecord(value) &&
    (value.status === 'ready' || value.status === 'notReady' || value.status === 'aborted') &&
    typeof value.ref === 'string' &&
    typeof value.message === 'string'
  )
}
