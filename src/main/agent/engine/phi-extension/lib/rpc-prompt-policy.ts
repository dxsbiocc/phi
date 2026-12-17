import { createHash } from 'node:crypto'
import type { RemoteRuntimePromptContext } from './phi-main-system-prompt'
import { BLOCKED_PLANNING_CUSTOM_TOOLS } from './plan-mode'
import type { PhiWorkMode } from '../host'

export const RPC_PROMPT_POLICY_FILE = 'prompt-policy.json'
export const RPC_PROMPT_POLICY_MAX_BYTES = 512 * 1024
const structuredPlanningTools = new Set([
  'read',
  'glob',
  'grep',
  'find',
  'ls',
  'todo',
  'ask',
  'ask_user_question',
  'web_search',
  'capability_search',
  'find_skills',
  'env_diagnose',
  'check_environment',
  'inspect_dataset',
  'resource_search',
  'propose_plan_steps'
])
const manualPlanningTools = new Set(
  [...structuredPlanningTools].filter((name) => name !== 'propose_plan_steps')
)
export const RPC_MARKDOWN_PLAN_PROPOSAL_TOOL = 'propose_plan_markdown'

export function rpcManualPlanDraftRead(mode: PhiWorkMode | undefined, input: unknown): boolean {
  return (
    mode === 'plan' &&
    !!input &&
    typeof input === 'object' &&
    !Array.isArray(input) &&
    Object.keys(input).length === 1 &&
    (input as { path?: unknown }).path === 'local://PLAN.md'
  )
}

function exactPlanDraftMutation(toolName: string, input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const record = input as Record<string, unknown>
  if (record.path !== 'local://PLAN.md') return false
  const allowed =
    toolName === 'write'
      ? new Set(['path', 'content'])
      : new Set(['path', 'old_string', 'new_string', 'replace_all'])
  return Object.keys(record).every((key) => allowed.has(key))
}

/** Remote structured planning never admits workspace or draft writes. */
export function rpcPlanningToolDecision(
  mode: 'plan' | 'plan_execute',
  toolName: string,
  input: unknown,
  authenticatedMarkdownProposal = false,
  isReadOnlyCustomTool?: (toolName: string, input: unknown) => boolean
): { allowed: boolean; reason?: string } {
  if (BLOCKED_PLANNING_CUSTOM_TOOLS.has(toolName)) {
    return {
      allowed: false,
      reason:
        mode === 'plan'
          ? 'Plan review permits read-only investigation and the session PLAN.md draft only.'
          : 'Structured plan review permits read-only investigation only.'
    }
  }
  if (mode === 'plan') {
    if (manualPlanningTools.has(toolName) || isReadOnlyCustomTool?.(toolName, input) === true) {
      return { allowed: true }
    }
    if (toolName === RPC_MARKDOWN_PLAN_PROPOSAL_TOOL && authenticatedMarkdownProposal)
      return { allowed: true }
    if ((toolName === 'write' || toolName === 'edit') && exactPlanDraftMutation(toolName, input))
      return { allowed: true }
    return {
      allowed: false,
      reason: 'Plan review permits read-only investigation and the session PLAN.md draft only.'
    }
  }
  return structuredPlanningTools.has(toolName) || isReadOnlyCustomTool?.(toolName, input) === true
    ? { allowed: true }
    : { allowed: false, reason: 'Structured plan review permits read-only investigation only.' }
}
export interface RpcPromptCapabilityWrapper {
  readonly id: string
  readonly title?: string
  readonly summary?: string
  readonly tools?: readonly string[]
}
export interface RpcPromptCapabilitySkill {
  readonly name: string
  readonly description?: string
  readonly hide?: boolean
}
export interface RpcPromptCapabilitySpecialist {
  readonly name: string
  readonly description?: string
  readonly delegation?: string
}
export interface RpcPromptCapabilityCatalogPackage {
  readonly id: string
  readonly type: 'wrapper' | 'skill' | 'mcp' | 'plugin'
  readonly title?: string
  readonly summary?: string
  readonly installed?: boolean
  readonly tags?: readonly string[]
  readonly aliases?: readonly string[]
  readonly tools?: readonly string[]
}
export interface RpcPromptCapabilities {
  readonly wrappers?: readonly RpcPromptCapabilityWrapper[]
  readonly skills?: readonly RpcPromptCapabilitySkill[]
  readonly specialists?: readonly RpcPromptCapabilitySpecialist[]
  readonly unavailableMcpServers?: readonly string[]
  readonly catalogPackages?: readonly RpcPromptCapabilityCatalogPackage[]
}
export interface FacadePromptContext {
  readonly personaMarkdown?: string
  readonly personaPath?: string
  readonly contextFiles: readonly { readonly path: string; readonly content: string }[]
  readonly runtime?: RemoteRuntimePromptContext
  readonly recoverySummary?: string
  readonly capabilities?: RpcPromptCapabilities
}
export interface RpcPromptPolicy extends FacadePromptContext {
  readonly schema: 1
  readonly nonce: string
  readonly phiSessionId: string
  readonly projectId: string
  readonly projectRoot: string
  readonly contextRoot: string
  readonly hostAlias: string
  readonly generation: number
  /** Main-owned session mode, retained across RPC generation recovery. */
  readonly workMode?: PhiWorkMode
  readonly memoryBlock?: string
}
const record = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && !value.includes('\0') && Buffer.byteLength(value) <= max

const hasOnlyKeys = (value: Record<string, unknown>, allowed: readonly string[]): boolean =>
  Reflect.ownKeys(value).every((key) => typeof key === 'string' && allowed.includes(key))

function validateRpcPromptCapabilities(value: unknown): Readonly<RpcPromptCapabilities> {
  if (
    !record(value) ||
    !hasOnlyKeys(value, [
      'wrappers',
      'skills',
      'specialists',
      'unavailableMcpServers',
      'catalogPackages'
    ])
  )
    throw new Error('Invalid trusted Phi prompt capabilities')

  const result: {
    wrappers?: readonly RpcPromptCapabilityWrapper[]
    skills?: readonly RpcPromptCapabilitySkill[]
    specialists?: readonly RpcPromptCapabilitySpecialist[]
    unavailableMcpServers?: readonly string[]
    catalogPackages?: readonly RpcPromptCapabilityCatalogPackage[]
  } = {}

  if (value.wrappers !== undefined) {
    if (!Array.isArray(value.wrappers) || value.wrappers.length > 128)
      throw new Error('Invalid trusted Phi prompt capabilities')
    result.wrappers = Object.freeze(
      value.wrappers.map((item) => {
        if (
          !record(item) ||
          !hasOnlyKeys(item, ['id', 'title', 'summary', 'tools']) ||
          !text(item.id, 256) ||
          item.id.trim().length === 0 ||
          (item.title !== undefined && !text(item.title, 256)) ||
          (item.summary !== undefined && !text(item.summary, 512)) ||
          (item.tools !== undefined &&
            (!Array.isArray(item.tools) ||
              item.tools.length > 32 ||
              !item.tools.every((tool) => text(tool, 64) && tool.trim().length > 0)))
        )
          throw new Error('Invalid trusted Phi prompt capabilities')
        const tools =
          item.tools !== undefined ? Object.freeze([...(item.tools as string[])]) : undefined
        return Object.freeze({
          id: item.id,
          ...(item.title !== undefined ? { title: item.title } : {}),
          ...(item.summary !== undefined ? { summary: item.summary } : {}),
          ...(tools && tools.length > 0 ? { tools } : {})
        })
      })
    )
  }

  if (value.skills !== undefined) {
    if (!Array.isArray(value.skills) || value.skills.length > 128)
      throw new Error('Invalid trusted Phi prompt capabilities')
    result.skills = Object.freeze(
      value.skills.map((item) => {
        if (
          !record(item) ||
          !hasOnlyKeys(item, ['name', 'description', 'hide']) ||
          !text(item.name, 256) ||
          item.name.trim().length === 0 ||
          (item.description !== undefined && !text(item.description, 512)) ||
          (item.hide !== undefined && typeof item.hide !== 'boolean')
        )
          throw new Error('Invalid trusted Phi prompt capabilities')
        return Object.freeze({
          name: item.name,
          ...(item.description !== undefined ? { description: item.description } : {}),
          ...(item.hide !== undefined ? { hide: item.hide } : {})
        })
      })
    )
  }

  if (value.specialists !== undefined) {
    if (!Array.isArray(value.specialists) || value.specialists.length > 64)
      throw new Error('Invalid trusted Phi prompt capabilities')
    result.specialists = Object.freeze(
      value.specialists.map((item) => {
        if (
          !record(item) ||
          !hasOnlyKeys(item, ['name', 'description', 'delegation']) ||
          !text(item.name, 256) ||
          item.name.trim().length === 0 ||
          (item.description !== undefined && !text(item.description, 512)) ||
          (item.delegation !== undefined && !text(item.delegation, 512))
        )
          throw new Error('Invalid trusted Phi prompt capabilities')
        return Object.freeze({
          name: item.name,
          ...(item.description !== undefined ? { description: item.description } : {}),
          ...(item.delegation !== undefined ? { delegation: item.delegation } : {})
        })
      })
    )
  }

  if (value.unavailableMcpServers !== undefined) {
    if (!Array.isArray(value.unavailableMcpServers) || value.unavailableMcpServers.length > 128)
      throw new Error('Invalid trusted Phi prompt capabilities')
    const servers: string[] = []
    for (const item of value.unavailableMcpServers) {
      if (!text(item, 256) || item.trim().length === 0)
        throw new Error('Invalid trusted Phi prompt capabilities')
      servers.push(item)
    }
    result.unavailableMcpServers = Object.freeze(servers)
  }

  if (value.catalogPackages !== undefined) {
    if (!Array.isArray(value.catalogPackages) || value.catalogPackages.length > 256)
      throw new Error('Invalid trusted Phi prompt capabilities')
    const validateStringList = (raw: unknown): readonly string[] | undefined => {
      if (raw === undefined) return undefined
      if (!Array.isArray(raw) || raw.length > 32)
        throw new Error('Invalid trusted Phi prompt capabilities')
      const items: string[] = []
      for (const entry of raw) {
        if (!text(entry, 64) || entry.trim().length === 0)
          throw new Error('Invalid trusted Phi prompt capabilities')
        items.push(entry)
      }
      return items.length > 0 ? Object.freeze(items) : undefined
    }
    result.catalogPackages = Object.freeze(
      value.catalogPackages.map((item) => {
        if (
          !record(item) ||
          !hasOnlyKeys(item, [
            'id',
            'type',
            'title',
            'summary',
            'installed',
            'tags',
            'aliases',
            'tools'
          ]) ||
          !text(item.id, 256) ||
          item.id.trim().length === 0 ||
          (item.type !== 'wrapper' &&
            item.type !== 'skill' &&
            item.type !== 'mcp' &&
            item.type !== 'plugin') ||
          (item.title !== undefined && !text(item.title, 256)) ||
          (item.summary !== undefined && !text(item.summary, 512)) ||
          (item.installed !== undefined && typeof item.installed !== 'boolean')
        )
          throw new Error('Invalid trusted Phi prompt capabilities')
        const tags = validateStringList(item.tags)
        const aliases = validateStringList(item.aliases)
        const tools = validateStringList(item.tools)
        return Object.freeze({
          id: item.id,
          type: item.type,
          ...(item.title !== undefined ? { title: item.title } : {}),
          ...(item.summary !== undefined ? { summary: item.summary } : {}),
          ...(item.installed !== undefined ? { installed: item.installed } : {}),
          ...(tags ? { tags } : {}),
          ...(aliases ? { aliases } : {}),
          ...(tools ? { tools } : {})
        })
      })
    )
  }

  return Object.freeze(result)
}

/** Main-owned immutable publication. No file, URL, resource or tool is discovered from this DTO. */
export function rpcPromptPolicy(value: unknown): Readonly<RpcPromptPolicy> {
  if (
    !record(value) ||
    Reflect.ownKeys(value).some(
      (key) =>
        typeof key !== 'string' ||
        ![
          'schema',
          'nonce',
          'phiSessionId',
          'projectId',
          'projectRoot',
          'contextRoot',
          'hostAlias',
          'generation',
          'workMode',
          'personaMarkdown',
          'personaPath',
          'contextFiles',
          'runtime',
          'memoryBlock',
          'recoverySummary',
          'capabilities'
        ].includes(key)
    ) ||
    value.schema !== 1 ||
    ![value.nonce, value.phiSessionId, value.projectId, value.hostAlias].every(
      (item) => text(item, 256) && !!item && !/[\r\n]/.test(item)
    ) ||
    !text(value.projectRoot, 4096) ||
    !value.projectRoot.startsWith('/') ||
    !text(value.contextRoot, 4096) ||
    !value.contextRoot.startsWith('/') ||
    !Number.isSafeInteger(value.generation) ||
    Number(value.generation) < 1 ||
    (value.workMode !== undefined &&
      (typeof value.workMode !== 'string' ||
        !['auto', 'direct', 'plan', 'plan_execute'].includes(value.workMode))) ||
    (value.personaMarkdown !== undefined && !text(value.personaMarkdown, 64 * 1024)) ||
    (value.personaPath !== undefined &&
      (!text(value.personaPath, 4096) || !value.personaPath.startsWith('/'))) ||
    (value.memoryBlock !== undefined && !text(value.memoryBlock, 64 * 1024)) ||
    (value.recoverySummary !== undefined && !text(value.recoverySummary, 16 * 1024)) ||
    !Array.isArray(value.contextFiles) ||
    value.contextFiles.length > 3
  )
    throw new Error('Invalid trusted Phi prompt policy')
  const paths = new Set<string>()
  for (const file of value.contextFiles) {
    if (
      !record(file) ||
      Object.keys(file).sort().join(',') !== 'content,path' ||
      !text(file.path, 4096) ||
      !text(file.content, 64 * 1024) ||
      paths.has(file.path)
    )
      throw new Error('Invalid remote prompt context')
    const url = new URL(file.path)
    const root = value.contextRoot === '/' ? '/' : value.contextRoot.replace(/\/$/, '') + '/'
    if (
      url.protocol !== 'ssh:' ||
      url.host !== value.hostAlias ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !decodeURIComponent(url.pathname).startsWith(root)
    )
      throw new Error('Remote prompt context escaped its original host or project')
    paths.add(file.path)
  }
  if (value.runtime !== undefined) {
    const runtime = value.runtime
    if (
      !record(runtime) ||
      Object.keys(runtime).some(
        (key) =>
          ![
            'rootLabel',
            'source',
            'micromambaStatus',
            'ripgrepStatus',
            'micromambaPathLabel'
          ].includes(key)
      ) ||
      !text(runtime.rootLabel, 4096) ||
      !['default', 'host', 'project'].includes(String(runtime.source)) ||
      !['installed', 'not-installed', 'outdated', 'unusable', 'unchecked'].includes(
        String(runtime.micromambaStatus)
      ) ||
      !['system', 'managed', 'not-installed'].includes(String(runtime.ripgrepStatus)) ||
      (runtime.micromambaPathLabel !== undefined && !text(runtime.micromambaPathLabel, 4096))
    )
      throw new Error('Invalid trusted remote runtime prompt')
  }
  const frozenCapabilities =
    Object.hasOwn(value, 'capabilities') && value.capabilities !== undefined
      ? validateRpcPromptCapabilities(value.capabilities)
      : undefined
  const frozen = Object.freeze({
    ...value,
    contextFiles: Object.freeze(value.contextFiles.map((file) => Object.freeze({ ...file }))),
    ...(value.runtime ? { runtime: Object.freeze({ ...value.runtime }) } : {}),
    ...(frozenCapabilities ? { capabilities: frozenCapabilities } : {})
  }) as unknown as Readonly<RpcPromptPolicy>
  if (Buffer.byteLength(JSON.stringify(frozen)) > RPC_PROMPT_POLICY_MAX_BYTES)
    throw new Error('Phi prompt policy exceeded its bound')
  return frozen
}
export function rpcPromptPolicyHash(policy: Readonly<RpcPromptPolicy>): string {
  return createHash('sha256').update(JSON.stringify(policy)).digest('hex')
}
