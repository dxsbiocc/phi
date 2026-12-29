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
  'ask_user_form',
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

function planDenialReason(mode: 'plan' | 'plan_execute'): string {
  return mode === 'plan'
    ? 'Plan review permits read-only investigation and the session PLAN.md draft only.'
    : 'Structured plan review permits read-only investigation only.'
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
    return { allowed: false, reason: planDenialReason(mode) }
  }
  if (mode === 'plan') {
    const allowed =
      manualPlanningTools.has(toolName) ||
      isReadOnlyCustomTool?.(toolName, input) === true ||
      (toolName === RPC_MARKDOWN_PLAN_PROPOSAL_TOOL && authenticatedMarkdownProposal) ||
      ((toolName === 'write' || toolName === 'edit') && exactPlanDraftMutation(toolName, input))
    return allowed ? { allowed: true } : { allowed: false, reason: planDenialReason('plan') }
  }
  return structuredPlanningTools.has(toolName) || isReadOnlyCustomTool?.(toolName, input) === true
    ? { allowed: true }
    : { allowed: false, reason: 'Structured plan review permits read-only investigation only.' }
}
export interface RpcPromptCapabilityWrapper {
  readonly id: string
  readonly packageId?: string
  readonly entry?: string
  readonly title?: string
  readonly summary?: string
  readonly tools?: readonly string[]
  readonly tags?: readonly string[]
  readonly aliases?: readonly string[]
  readonly wrapperKind?: 'module' | 'subworkflow' | 'workflow'
  readonly familyId?: string
  readonly operation?: string
  readonly stage?: string
  readonly requiredSteps?: readonly string[]
  readonly includedTools?: readonly string[]
  readonly inputs?: readonly string[]
  readonly outputs?: readonly string[]
  readonly platforms?: readonly string[]
  readonly executionLocality?: string
}
export interface RpcPromptCapabilitySkill {
  readonly name: string
  readonly description?: string
  readonly hide?: boolean
  readonly attachTo?: readonly string[]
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
  readonly entry?: string
  readonly category?: string
  readonly wrapperKind?: 'module' | 'subworkflow' | 'workflow'
  readonly familyId?: string
  readonly operation?: string
  readonly stage?: string
  readonly platforms?: readonly string[]
  readonly executionLocality?: string
  readonly authRequired?: boolean
  readonly tags?: readonly string[]
  readonly aliases?: readonly string[]
  readonly tools?: readonly string[]
  readonly requiredSteps?: readonly string[]
  readonly includedTools?: readonly string[]
  readonly inputs?: readonly string[]
  readonly outputs?: readonly string[]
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
  /** Whether desktop_remote_safe MCP egress is authorized for this remote session (§5.3). */
  readonly egressAuthorized?: boolean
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

const isRpcWrapperKind = (v: unknown): v is 'module' | 'subworkflow' | 'workflow' =>
  v === 'module' || v === 'subworkflow' || v === 'workflow'

const RPC_CATALOG_TYPES = new Set(['wrapper', 'skill', 'mcp', 'plugin'])

function validateOptStringList(
  raw: unknown,
  maxItems = 32,
  maxLen = 64
): readonly string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > maxItems)
    throw new Error('Invalid trusted Phi prompt capabilities')
  const items: string[] = []
  for (const entry of raw) {
    if (!text(entry, maxLen) || entry.trim().length === 0)
      throw new Error('Invalid trusted Phi prompt capabilities')
    items.push(entry)
  }
  return items.length > 0 ? Object.freeze(items) : undefined
}

function validateRpcWrapperItem(item: unknown): Readonly<RpcPromptCapabilityWrapper> {
  if (
    !record(item) ||
    !hasOnlyKeys(item, [
      'id',
      'packageId',
      'entry',
      'title',
      'summary',
      'tools',
      'tags',
      'aliases',
      'wrapperKind',
      'familyId',
      'operation',
      'stage',
      'requiredSteps',
      'includedTools',
      'inputs',
      'outputs',
      'platforms',
      'executionLocality'
    ]) ||
    !text(item.id, 256) ||
    item.id.trim().length === 0 ||
    (item.wrapperKind !== undefined && !isRpcWrapperKind(item.wrapperKind))
  ) {
    throw new Error('Invalid trusted Phi prompt capabilities')
  }
  const out: Record<string, unknown> = { id: item.id }
  const textFields: Array<[string, number]> = [
    ['packageId', 256],
    ['entry', 256],
    ['title', 256],
    ['summary', 1024],
    ['familyId', 128],
    ['operation', 128],
    ['stage', 64],
    ['executionLocality', 64]
  ]
  for (const [k, maxLen] of textFields) {
    if (item[k] === undefined) continue
    if (!text(item[k], maxLen)) throw new Error('Invalid trusted Phi prompt capabilities')
    out[k] = item[k]
  }
  if (item.wrapperKind !== undefined) out.wrapperKind = item.wrapperKind
  for (const [key, maxItems, maxLen] of [
    ['tools', 32, 256],
    ['tags', 32, 256],
    ['aliases', 32, 256],
    ['requiredSteps', 48, 128],
    ['includedTools', 32, 64],
    ['inputs', 64, 256],
    ['outputs', 64, 256],
    ['platforms', 16, 32]
  ] as const) {
    const list = validateOptStringList(item[key], maxItems, maxLen)
    if (list) out[key] = list
  }
  return Object.freeze(out as unknown as RpcPromptCapabilityWrapper)
}

function validateRpcSkillItem(item: unknown): Readonly<RpcPromptCapabilitySkill> {
  if (
    !record(item) ||
    !hasOnlyKeys(item, ['name', 'description', 'hide', 'attachTo']) ||
    !text(item.name, 256) ||
    item.name.trim().length === 0 ||
    (item.description !== undefined && !text(item.description, 512)) ||
    (item.hide !== undefined && typeof item.hide !== 'boolean')
  ) {
    throw new Error('Invalid trusted Phi prompt capabilities')
  }
  const attachTo = validateOptStringList(item.attachTo, 16, 64)
  return Object.freeze({
    name: item.name,
    ...(item.description !== undefined ? { description: item.description } : {}),
    ...(item.hide !== undefined ? { hide: item.hide } : {}),
    ...(attachTo ? { attachTo } : {})
  })
}

function validateRpcSpecialistItem(item: unknown): Readonly<RpcPromptCapabilitySpecialist> {
  if (
    !record(item) ||
    !hasOnlyKeys(item, ['name', 'description', 'delegation']) ||
    !text(item.name, 256) ||
    item.name.trim().length === 0 ||
    (item.description !== undefined && !text(item.description, 512)) ||
    (item.delegation !== undefined && !text(item.delegation, 512))
  ) {
    throw new Error('Invalid trusted Phi prompt capabilities')
  }
  return Object.freeze({
    name: item.name,
    ...(item.description !== undefined ? { description: item.description } : {}),
    ...(item.delegation !== undefined ? { delegation: item.delegation } : {})
  })
}

const RPC_CATALOG_ALLOWED_KEYS = [
  'id',
  'type',
  'title',
  'summary',
  'installed',
  'entry',
  'category',
  'wrapperKind',
  'familyId',
  'operation',
  'stage',
  'platforms',
  'executionLocality',
  'authRequired',
  'tags',
  'aliases',
  'tools',
  'requiredSteps',
  'includedTools',
  'inputs',
  'outputs'
]

const RPC_CATALOG_TEXT_LIMITS: ReadonlyArray<readonly [string, number]> = [
  ['title', 256],
  ['summary', 1024],
  ['entry', 256],
  ['category', 128],
  ['familyId', 128],
  ['operation', 128],
  ['stage', 64],
  ['executionLocality', 64]
]

const RPC_CATALOG_LIST_LIMITS: ReadonlyArray<readonly [string, number, number]> = [
  ['tags', 32, 256],
  ['aliases', 32, 256],
  ['tools', 32, 256],
  ['platforms', 16, 32],
  ['requiredSteps', 48, 128],
  ['includedTools', 32, 64],
  ['inputs', 64, 256],
  ['outputs', 64, 256]
]

function copyValidatedTextFields(
  item: Record<string, unknown>,
  out: Record<string, unknown>,
  limits: ReadonlyArray<readonly [string, number]>
): void {
  for (const [key, maxLen] of limits) {
    if (item[key] === undefined) continue
    if (!text(item[key], maxLen)) throw new Error('Invalid trusted Phi prompt capabilities')
    out[key] = item[key]
  }
}

function copyValidatedListFields(
  item: Record<string, unknown>,
  out: Record<string, unknown>,
  limits: ReadonlyArray<readonly [string, number, number]>
): void {
  for (const [key, maxItems, maxLen] of limits) {
    const list = validateOptStringList(item[key], maxItems, maxLen)
    if (list) out[key] = list
  }
}

function copyValidatedBoolFields(
  item: Record<string, unknown>,
  out: Record<string, unknown>,
  keys: readonly string[]
): void {
  for (const key of keys) {
    if (item[key] === undefined) continue
    if (typeof item[key] !== 'boolean') throw new Error('Invalid trusted Phi prompt capabilities')
    out[key] = item[key]
  }
}

function validateRpcItemList<T>(
  raw: unknown,
  maxItems: number,
  validator: (item: unknown) => T
): readonly T[] {
  if (!Array.isArray(raw) || raw.length > maxItems) {
    throw new Error('Invalid trusted Phi prompt capabilities')
  }
  return Object.freeze(raw.map(validator))
}

function validateRpcCatalogPackageItem(item: unknown): Readonly<RpcPromptCapabilityCatalogPackage> {
  if (
    !record(item) ||
    !hasOnlyKeys(item, RPC_CATALOG_ALLOWED_KEYS) ||
    !text(item.id, 256) ||
    item.id.trim().length === 0 ||
    typeof item.type !== 'string' ||
    !RPC_CATALOG_TYPES.has(item.type) ||
    (item.wrapperKind !== undefined && !isRpcWrapperKind(item.wrapperKind))
  ) {
    throw new Error('Invalid trusted Phi prompt capabilities')
  }
  const out: Record<string, unknown> = { id: item.id, type: item.type }
  if (item.wrapperKind !== undefined) out.wrapperKind = item.wrapperKind
  copyValidatedBoolFields(item, out, ['installed', 'authRequired'])
  copyValidatedTextFields(item, out, RPC_CATALOG_TEXT_LIMITS)
  copyValidatedListFields(item, out, RPC_CATALOG_LIST_LIMITS)
  return Object.freeze(out as unknown as RpcPromptCapabilityCatalogPackage)
}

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
  ) {
    throw new Error('Invalid trusted Phi prompt capabilities')
  }
  const result: Record<string, unknown> = {}
  if (value.wrappers !== undefined) {
    result.wrappers = validateRpcItemList(value.wrappers, 128, validateRpcWrapperItem)
  }
  if (value.skills !== undefined) {
    result.skills = validateRpcItemList(value.skills, 128, validateRpcSkillItem)
  }
  if (value.specialists !== undefined) {
    result.specialists = validateRpcItemList(value.specialists, 64, validateRpcSpecialistItem)
  }
  if (value.unavailableMcpServers !== undefined) {
    result.unavailableMcpServers =
      validateOptStringList(value.unavailableMcpServers, 128, 256) ?? Object.freeze([])
  }
  if (value.catalogPackages !== undefined) {
    result.catalogPackages = validateRpcItemList(
      value.catalogPackages,
      256,
      validateRpcCatalogPackageItem
    )
  }
  return Object.freeze(result as RpcPromptCapabilities)
}

function validateRpcContextFiles(
  contextFiles: readonly unknown[],
  contextRoot: string,
  hostAlias: string
): void {
  const paths = new Set<string>()
  const root = contextRoot === '/' ? '/' : contextRoot.replace(/\/$/, '') + '/'
  for (const file of contextFiles) {
    if (
      !record(file) ||
      Object.keys(file).sort().join(',') !== 'content,path' ||
      !text(file.path, 4096) ||
      !text(file.content, 64 * 1024) ||
      paths.has(file.path)
    ) {
      throw new Error('Invalid remote prompt context')
    }
    const url = new URL(file.path)
    if (
      url.protocol !== 'ssh:' ||
      url.host !== hostAlias ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !decodeURIComponent(url.pathname).startsWith(root)
    ) {
      throw new Error('Remote prompt context escaped its original host or project')
    }
    paths.add(file.path)
  }
}

function validateRpcRuntimeField(runtime: unknown): void {
  if (
    !record(runtime) ||
    Object.keys(runtime).some(
      (key) =>
        ![
          'rootLabel',
          'source',
          'micromambaStatus',
          'ripgrepStatus',
          'micromambaPathLabel',
          'clusterExecutionEnvBlock'
        ].includes(key)
    ) ||
    !text(runtime.rootLabel, 4096) ||
    !['default', 'host', 'project'].includes(String(runtime.source)) ||
    !['installed', 'not-installed', 'outdated', 'unusable', 'unchecked'].includes(
      String(runtime.micromambaStatus)
    ) ||
    !['system', 'managed', 'not-installed'].includes(String(runtime.ripgrepStatus)) ||
    (runtime.micromambaPathLabel !== undefined && !text(runtime.micromambaPathLabel, 4096)) ||
    (runtime.clusterExecutionEnvBlock !== undefined &&
      !text(runtime.clusterExecutionEnvBlock, 4096))
  ) {
    throw new Error('Invalid trusted remote runtime prompt')
  }
}

const RPC_POLICY_ALLOWED_KEYS = [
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
  'capabilities',
  'egressAuthorized'
]

const VALID_RPC_WORK_MODES = new Set(['auto', 'direct', 'plan', 'plan_execute'])

function isValidRpcRequiredEnvelopeFields(value: Record<string, unknown>): boolean {
  if (value.schema !== 1) return false
  for (const field of [value.nonce, value.phiSessionId, value.projectId, value.hostAlias]) {
    if (!text(field, 256) || !field || /[\r\n]/.test(field)) return false
  }
  return (
    text(value.projectRoot, 4096) &&
    value.projectRoot.startsWith('/') &&
    text(value.contextRoot, 4096) &&
    value.contextRoot.startsWith('/') &&
    Number.isSafeInteger(value.generation) &&
    Number(value.generation) >= 1 &&
    Array.isArray(value.contextFiles) &&
    value.contextFiles.length <= 3
  )
}

function isValidRpcOptionalEnvelopeFields(value: Record<string, unknown>): boolean {
  if (
    value.workMode !== undefined &&
    (typeof value.workMode !== 'string' || !VALID_RPC_WORK_MODES.has(value.workMode))
  ) {
    return false
  }
  if (value.personaMarkdown !== undefined && !text(value.personaMarkdown, 64 * 1024)) return false
  if (
    value.personaPath !== undefined &&
    (!text(value.personaPath, 4096) || !value.personaPath.startsWith('/'))
  ) {
    return false
  }
  if (value.memoryBlock !== undefined && !text(value.memoryBlock, 64 * 1024)) return false
  if (value.recoverySummary !== undefined && !text(value.recoverySummary, 16 * 1024)) return false
  return value.egressAuthorized === undefined || typeof value.egressAuthorized === 'boolean'
}

function validateRpcPolicyEnvelope(value: unknown): Record<string, unknown> {
  if (
    !record(value) ||
    !hasOnlyKeys(value, RPC_POLICY_ALLOWED_KEYS) ||
    !isValidRpcRequiredEnvelopeFields(value) ||
    !isValidRpcOptionalEnvelopeFields(value)
  ) {
    throw new Error('Invalid trusted Phi prompt policy')
  }
  return value
}

/** Main-owned immutable publication. No file, URL, resource or tool is discovered from this DTO. */
export function rpcPromptPolicy(value: unknown): Readonly<RpcPromptPolicy> {
  const checked = validateRpcPolicyEnvelope(value)
  validateRpcContextFiles(
    checked.contextFiles as readonly unknown[],
    checked.contextRoot as string,
    checked.hostAlias as string
  )
  if (checked.runtime !== undefined) validateRpcRuntimeField(checked.runtime)
  const frozenCapabilities =
    Object.hasOwn(checked, 'capabilities') && checked.capabilities !== undefined
      ? validateRpcPromptCapabilities(checked.capabilities)
      : undefined
  const frozen = Object.freeze({
    ...checked,
    contextFiles: Object.freeze(
      (checked.contextFiles as Array<Record<string, unknown>>).map((file) =>
        Object.freeze({ ...file })
      )
    ),
    ...(checked.runtime ? { runtime: Object.freeze({ ...(checked.runtime as object) }) } : {}),
    ...(frozenCapabilities ? { capabilities: frozenCapabilities } : {})
  }) as unknown as Readonly<RpcPromptPolicy>
  if (Buffer.byteLength(JSON.stringify(frozen)) > RPC_PROMPT_POLICY_MAX_BYTES)
    throw new Error('Phi prompt policy exceeded its bound')
  return frozen
}
export function rpcPromptPolicyHash(policy: Readonly<RpcPromptPolicy>): string {
  return createHash('sha256').update(JSON.stringify(policy)).digest('hex')
}
