import type { PhiExtensionEnvironmentBinding } from '../phi-extension'
import {
  resolveExecutionProfile,
  type ExecutionProfile,
  type ExecutionWorkMode
} from '../phi-extension/lib/execution-profile'
import type { MCPServerConfig } from '../mcp/omp-mcp'
import type { PhiAgentDefinition } from '../../agents/definition'
import { probeWsl } from '../../envs/wsl'
import type {
  CapabilityCatalogSnapshot,
  PrerouterCatalogPackage,
  PrerouterInstalledWrapper
} from './capability-prerouter'

import { isRecord } from './common'

export interface SessionContextFile {
  path: string
  content: string
}

export interface SessionMcpServer {
  name: string
  config: MCPServerConfig
}

export interface SessionEnvironmentInput {
  ref: string
  pluginId?: string
}

export interface SessionResourceSnapshot {
  personaMarkdown: string
  contextFiles?: SessionContextFile[]
  skills?: unknown[]
  /** The same mutable accepted list that owns the session's delegation tools. */
  phiAgents?: PhiAgentDefinition[]
  /** Desktop-provided wrapper + official catalog snapshot for local/remote pre-routing parity. */
  capabilityCatalog?: CapabilityCatalogSnapshot
  /** Mirrors the actual conditional skill_run registration in child sessions. */
  skillScriptToolsAvailable?: boolean
  /** Parent binding captured by each child runner. */
  agentParentEnvironmentBound?: boolean
}

type HostRequest = (method: string, params: unknown) => Promise<unknown>

const VALID_EXECUTION_LOCALITIES = new Set([
  'worker_local',
  'target_bound',
  'desktop_host_bound',
  'desktop_remote_safe',
  'remote_worker_supported'
])

function validExecutionLocality(value: unknown): string | undefined {
  return typeof value === 'string' && VALID_EXECUTION_LOCALITIES.has(value) ? value : undefined
}

function nonEmptyStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.filter((item): item is string => typeof item === 'string' && item.length > 0)
  return items.length > 0 ? items : undefined
}

export function sessionCapabilityCatalog(value: unknown): CapabilityCatalogSnapshot | undefined {
  if (!isRecord(value)) return undefined
  if (!Array.isArray(value.installedWrappers) || !Array.isArray(value.catalogPackages)) {
    return undefined
  }
  const generation =
    typeof value.generation === 'string' && value.generation.trim().length > 0
      ? value.generation.trim()
      : undefined
  const installedWrappers: PrerouterInstalledWrapper[] = []
  for (const item of value.installedWrappers) {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      !item.id ||
      typeof item.title !== 'string' ||
      !item.title ||
      typeof item.summary !== 'string'
    ) {
      continue
    }
    const tags = nonEmptyStrings(item.tags)
    const aliases = nonEmptyStrings(item.aliases)
    const tools = nonEmptyStrings(item.tools)
    const requiredSteps = nonEmptyStrings(item.requiredSteps)
    const includedTools = nonEmptyStrings(item.includedTools)
    const platforms = nonEmptyStrings(item.platforms)
    const inputs = nonEmptyStrings(item.inputs)
    const outputs = nonEmptyStrings(item.outputs)
    const executionLocality = validExecutionLocality(item.executionLocality)
    const wrapperKind =
      item.wrapperKind === 'module' ||
      item.wrapperKind === 'subworkflow' ||
      item.wrapperKind === 'workflow'
        ? item.wrapperKind
        : undefined
    installedWrappers.push({
      id: item.id,
      title: item.title,
      summary: item.summary,
      ...(typeof item.packageId === 'string' && item.packageId
        ? { packageId: item.packageId }
        : {}),
      ...(typeof item.entry === 'string' && item.entry ? { entry: item.entry } : {}),
      ...(wrapperKind ? { wrapperKind } : {}),
      ...(typeof item.familyId === 'string' && item.familyId ? { familyId: item.familyId } : {}),
      ...(typeof item.primaryTool === 'string' && item.primaryTool
        ? { primaryTool: item.primaryTool }
        : {}),
      ...(typeof item.operation === 'string' && item.operation
        ? { operation: item.operation }
        : {}),
      ...(typeof item.stage === 'string' && item.stage ? { stage: item.stage } : {}),
      ...(requiredSteps ? { requiredSteps } : {}),
      ...(includedTools ? { includedTools } : {}),
      ...(tags ? { tags } : {}),
      ...(aliases ? { aliases } : {}),
      ...(tools ? { tools } : {}),
      ...(typeof item.version === 'string' && item.version ? { version: item.version } : {}),
      ...(typeof item.source === 'string' && item.source ? { source: item.source } : {}),
      ...(platforms ? { platforms } : {}),
      ...(executionLocality ? { executionLocality } : {}),
      ...(inputs ? { inputs } : {}),
      ...(outputs ? { outputs } : {})
    })
  }
  const catalogPackages: PrerouterCatalogPackage[] = []
  for (const item of value.catalogPackages) {
    if (
      !isRecord(item) ||
      typeof item.type !== 'string' ||
      !item.type ||
      typeof item.id !== 'string' ||
      !item.id ||
      typeof item.title !== 'string' ||
      !item.title ||
      typeof item.summary !== 'string'
    ) {
      continue
    }
    const tags = nonEmptyStrings(item.tags)
    const aliases = nonEmptyStrings(item.aliases)
    const tools = nonEmptyStrings(item.tools)
    const requiredSteps = nonEmptyStrings(item.requiredSteps)
    const includedTools = nonEmptyStrings(item.includedTools)
    const platforms = nonEmptyStrings(item.platforms)
    const inputs = nonEmptyStrings(item.inputs)
    const outputs = nonEmptyStrings(item.outputs)
    const executionLocality = validExecutionLocality(item.executionLocality)
    const wrapperKind =
      item.wrapperKind === 'module' ||
      item.wrapperKind === 'subworkflow' ||
      item.wrapperKind === 'workflow'
        ? item.wrapperKind
        : undefined
    catalogPackages.push({
      type: item.type,
      id: item.id,
      title: item.title,
      summary: item.summary,
      ...(typeof item.entry === 'string' && item.entry ? { entry: item.entry } : {}),
      ...(typeof item.category === 'string' && item.category ? { category: item.category } : {}),
      ...(wrapperKind ? { wrapperKind } : {}),
      ...(typeof item.familyId === 'string' && item.familyId ? { familyId: item.familyId } : {}),
      ...(typeof item.primaryTool === 'string' && item.primaryTool
        ? { primaryTool: item.primaryTool }
        : {}),
      ...(typeof item.operation === 'string' && item.operation
        ? { operation: item.operation }
        : {}),
      ...(typeof item.stage === 'string' && item.stage ? { stage: item.stage } : {}),
      ...(requiredSteps ? { requiredSteps } : {}),
      ...(includedTools ? { includedTools } : {}),
      ...(typeof item.version === 'string' && item.version ? { version: item.version } : {}),
      ...(typeof item.source === 'string' && item.source ? { source: item.source } : {}),
      ...(tags ? { tags } : {}),
      ...(aliases ? { aliases } : {}),
      ...(tools ? { tools } : {}),
      ...(platforms ? { platforms } : {}),
      ...(executionLocality ? { executionLocality } : {}),
      ...(inputs ? { inputs } : {}),
      ...(outputs ? { outputs } : {}),
      ...(item.installed === true ? { installed: true } : {}),
      ...(typeof item.authRequired === 'boolean' ? { authRequired: item.authRequired } : {})
    })
  }
  const installedPluginIds = nonEmptyStrings(value.installedPluginIds)
  return {
    ...(generation ? { generation } : {}),
    installedWrappers,
    ...(installedPluginIds ? { installedPluginIds } : {}),
    catalogPackages
  }
}

export function sessionContextFiles(value: unknown): SessionContextFile[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error('contextFiles must be an array')
  return value.map((candidate) => {
    if (
      !isRecord(candidate) ||
      typeof candidate.path !== 'string' ||
      !candidate.path ||
      typeof candidate.content !== 'string'
    ) {
      throw new Error('contextFiles contains an invalid entry')
    }
    return { path: candidate.path, content: candidate.content }
  })
}

export function sessionMcpServers(value: unknown): SessionMcpServer[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error('mcpServers must be an array')
  const names = new Set<string>()
  return value.map((candidate) => {
    if (
      !isRecord(candidate) ||
      typeof candidate.name !== 'string' ||
      !candidate.name ||
      names.has(candidate.name) ||
      !mcpServerConfig(candidate.config)
    ) {
      throw new Error('mcpServers contains an invalid or duplicate entry')
    }
    names.add(candidate.name)
    return { name: candidate.name, config: structuredClone(candidate.config) }
  })
}

function optionalStringArray(value: unknown): boolean {
  return (
    value === undefined || (Array.isArray(value) && value.every((item) => typeof item === 'string'))
  )
}

function optionalStringRecord(value: unknown): boolean {
  return (
    value === undefined ||
    (isRecord(value) && Object.values(value).every((item) => typeof item === 'string'))
  )
}

function commonMcpConfig(value: Record<string, unknown>): boolean {
  return (
    (value.enabled === undefined || typeof value.enabled === 'boolean') &&
    (value.timeout === undefined || typeof value.timeout === 'number') &&
    (value.requestIdFormat === undefined ||
      value.requestIdFormat === 'string' ||
      value.requestIdFormat === 'number')
  )
}

function remoteMcpConfig(value: Record<string, unknown>): boolean {
  return typeof value.url === 'string' && !!value.url && optionalStringRecord(value.headers)
}

function stdioMcpConfig(value: Record<string, unknown>): boolean {
  return (
    (value.type === undefined || value.type === 'stdio') &&
    typeof value.command === 'string' &&
    !!value.command &&
    optionalStringArray(value.args) &&
    optionalStringRecord(value.env) &&
    (value.cwd === undefined || typeof value.cwd === 'string')
  )
}

function mcpServerConfig(value: unknown): value is MCPServerConfig {
  if (!isRecord(value)) return false
  if (!commonMcpConfig(value)) return false
  if (value.type === 'http' || value.type === 'sse') {
    return remoteMcpConfig(value)
  }
  return stdioMcpConfig(value)
}

function environmentInput(value: unknown): SessionEnvironmentInput | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || typeof value.ref !== 'string' || !value.ref) {
    throw new Error('environment requires a ref')
  }
  if (value.pluginId !== undefined && (typeof value.pluginId !== 'string' || !value.pluginId)) {
    throw new Error('environment pluginId must be a non-empty string')
  }
  return {
    ref: value.ref,
    ...(typeof value.pluginId === 'string' ? { pluginId: value.pluginId } : {})
  }
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined
  const entries = Object.entries(value)
  if (entries.some(([, item]) => typeof item !== 'string')) return undefined
  return Object.fromEntries(entries) as Record<string, string>
}

export async function bindSessionEnvironment(
  value: unknown,
  options: { sessionId: string; cwd: string; request: HostRequest }
): Promise<PhiExtensionEnvironmentBinding | undefined> {
  const input = environmentInput(value)
  if (!input) return undefined
  const result = await options.request('environments.bindSession', {
    runtimeSessionId: options.sessionId,
    ref: input.ref,
    agent: 'Main',
    cwd: options.cwd,
    ...(input.pluginId ? { pluginId: input.pluginId } : {})
  })
  if (!isRecord(result)) throw new Error('environments.bindSession returned an invalid result')
  if (isRecord(result.notReady)) {
    throw new Error(
      typeof result.notReady.message === 'string' && result.notReady.message
        ? result.notReady.message
        : `environment ${input.ref} is not ready`
    )
  }
  const variables = stringRecord(result.variables)
  if (typeof result.ref !== 'string' || !result.ref || !variables) {
    throw new Error('environments.bindSession returned an invalid result')
  }
  return {
    ref: result.ref,
    variables,
    ...(input.pluginId ? { pluginId: input.pluginId } : {})
  }
}

export function resolveSessionExecutionProfile(input: {
  isSshHost: boolean
  workMode?: ExecutionWorkMode
  egressAuthorized?: boolean
}): ExecutionProfile {
  let wslEnabled = false
  if (!input.isSshHost && process.platform === 'win32') {
    try {
      wslEnabled = probeWsl().status === 'ready'
    } catch {
      wslEnabled = false
    }
  }
  return resolveExecutionProfile({
    platform: input.isSshHost ? 'linux' : process.platform,
    ...(input.isSshHost ? { hostKind: 'ssh' as const } : { wslEnabled }),
    role: 'main',
    workMode: input.workMode ?? 'auto',
    ...(input.egressAuthorized !== undefined ? { egressAuthorized: input.egressAuthorized } : {})
  })
}
