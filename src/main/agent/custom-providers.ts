import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'

import {
  DEFAULT_CUSTOM_CONTEXT_WINDOW,
  DEFAULT_CUSTOM_MAX_TOKENS,
  defaultDiscoveryTypeForProvider,
  defaultLocalProviderConfig,
  normalizeCustomModelSampling,
  normalizeCustomProviderInput,
  type CustomModelSamplingParams,
  type CustomProviderApi,
  type CustomProviderConfigInput,
  type CustomProviderDiscoveryType,
  type NormalizedCustomProviderConfig,
  type SavedCustomProviderConfig,
  type SavedCustomProviderModel
} from '../../shared/customProviderTypes'
import { isRecord } from '../../shared/guards'
import { getPhiAgentDir } from './runtime-paths'

interface CustomProviderMetaEntry {
  displayName?: string
  defaultSampling?: CustomModelSamplingParams
  modelSampling?: Record<string, CustomModelSamplingParams>
}

export function getModelsConfigPath(agentDir = getPhiAgentDir()): string {
  return join(agentDir, 'models.yml')
}

export function getRemovedLocalProvidersPath(agentDir = getPhiAgentDir()): string {
  return join(agentDir, 'removed-local-providers.json')
}

export function getCustomProviderMetaPath(agentDir = getPhiAgentDir()): string {
  return join(agentDir, 'custom-provider-meta.json')
}

export function listRemovedLocalProviders(agentDir = getPhiAgentDir()): Set<string> {
  const path = getRemovedLocalProvidersPath(agentDir)
  if (!existsSync(path)) return new Set()
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(parsed)) return new Set()
    return new Set(
      parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    )
  } catch {
    return new Set()
  }
}

function writeRemovedLocalProviders(ids: Set<string>, agentDir: string): void {
  const path = getRemovedLocalProvidersPath(agentDir)
  if (ids.size === 0) {
    rmSync(path, { force: true })
    return
  }
  mkdirSync(agentDir, { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify([...ids].sort(), null, 2), {
      encoding: 'utf8',
      mode: 0o600
    })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function readCustomProviderMeta(agentDir: string): Record<string, CustomProviderMetaEntry> {
  const path = getCustomProviderMetaPath(agentDir)
  if (!existsSync(path)) return {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!isRecord(parsed)) return {}
    const result: Record<string, CustomProviderMetaEntry> = {}
    for (const [providerId, raw] of Object.entries(parsed)) {
      if (!isRecord(raw)) continue
      const displayName = nonEmptyString(raw.displayName)
      const defaultSampling = normalizeCustomModelSampling(raw.defaultSampling)
      let modelSampling: Record<string, CustomModelSamplingParams> | undefined
      if (isRecord(raw.modelSampling)) {
        const parsedSampling: Record<string, CustomModelSamplingParams> = {}
        for (const [modelId, rawSampling] of Object.entries(raw.modelSampling)) {
          const normalized = normalizeCustomModelSampling(rawSampling)
          if (modelId.trim() && normalized) parsedSampling[modelId.trim()] = normalized
        }
        if (Object.keys(parsedSampling).length > 0) modelSampling = parsedSampling
      }
      if (displayName || defaultSampling || modelSampling) {
        result[providerId] = {
          ...(displayName ? { displayName } : {}),
          ...(defaultSampling ? { defaultSampling } : {}),
          ...(modelSampling ? { modelSampling } : {})
        }
      }
    }
    return result
  } catch {
    return {}
  }
}

function writeCustomProviderMeta(
  meta: Record<string, CustomProviderMetaEntry>,
  agentDir: string
): void {
  const path = getCustomProviderMetaPath(agentDir)
  if (Object.keys(meta).length === 0) {
    rmSync(path, { force: true })
    return
  }
  mkdirSync(agentDir, { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(meta, null, 2), {
      encoding: 'utf8',
      mode: 0o600
    })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function readModelsYaml(agentDir: string): Record<string, unknown> {
  const path = getModelsConfigPath(agentDir)
  if (!existsSync(path)) return {}
  const raw = readFileSync(path, 'utf8')
  if (!raw.trim()) return {}
  const parsed: unknown = parseYaml(raw)
  return isRecord(parsed) ? parsed : {}
}

function writeModelsYaml(config: Record<string, unknown>, agentDir: string): void {
  mkdirSync(agentDir, { recursive: true })
  const path = getModelsConfigPath(agentDir)
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, stringifyYaml(config), {
      encoding: 'utf8',
      mode: 0o600
    })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function ensureV1BaseUrl(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl)
    const trimmedPath = parsed.pathname.replace(/\/+$/g, '')
    if (trimmedPath.endsWith('/v1')) return `${parsed.protocol}//${parsed.host}${trimmedPath}`
    return `${parsed.protocol}//${parsed.host}${trimmedPath}/v1`
  } catch {
    return baseUrl.endsWith('/v1') ? baseUrl : `${baseUrl}/v1`
  }
}

function resolveEffectiveApiKey(
  normalized: NormalizedCustomProviderConfig,
  input: CustomProviderConfigInput,
  existingEntry: Record<string, unknown> | undefined
): string | undefined {
  if (normalized.apiKey) return normalized.apiKey
  if (!input.keepExistingApiKey) return undefined
  return nonEmptyString(existingEntry?.apiKey)
}

function resolvePersistedBaseUrl(normalized: NormalizedCustomProviderConfig): string {
  if (normalized.models.length === 0) return normalized.baseUrl
  if (normalized.api === 'anthropic-messages') return normalized.baseUrl
  return ensureV1BaseUrl(normalized.baseUrl)
}

function buildModelYamlEntry(model: SavedCustomProviderModel): Record<string, unknown> {
  return {
    id: model.id,
    name: model.name || model.id,
    reasoning: model.reasoning,
    input: model.supportsImage ? ['text', 'image'] : ['text'],
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  }
}

function buildProviderYamlEntry(
  normalized: NormalizedCustomProviderConfig,
  effectiveApiKey: string | undefined
): Record<string, unknown> {
  return {
    baseUrl: resolvePersistedBaseUrl(normalized),
    api: normalized.api,
    ...(effectiveApiKey ? { apiKey: effectiveApiKey, auth: 'apiKey' } : { auth: 'none' }),
    ...(normalized.models.length > 0
      ? { models: normalized.models.map(buildModelYamlEntry) }
      : { discovery: { type: normalized.discoveryType } })
  }
}

export function saveCustomProviderConfig(
  input: CustomProviderConfigInput,
  agentDir = getPhiAgentDir()
): NormalizedCustomProviderConfig {
  const normalized = normalizeCustomProviderInput(input)
  const doc = readModelsYaml(agentDir)
  const providers = isRecord(doc.providers) ? { ...doc.providers } : {}
  const previousId = nonEmptyString(input.previousProviderId) ?? ''
  const existingEntry = isRecord(providers[previousId || normalized.providerId])
    ? (providers[previousId || normalized.providerId] as Record<string, unknown>)
    : undefined
  const effectiveApiKey = resolveEffectiveApiKey(normalized, input, existingEntry)

  if (previousId && previousId !== normalized.providerId) {
    delete providers[previousId]
  }

  providers[normalized.providerId] = buildProviderYamlEntry(normalized, effectiveApiKey)
  writeModelsYaml({ ...doc, providers }, agentDir)

  syncCustomProviderMeta(
    previousId,
    normalized.providerId,
    normalized.displayName,
    normalized.defaultSampling,
    normalized.models,
    agentDir
  )
  updateRemovedLocalProviderTombstones(previousId, normalized.providerId, agentDir)
  return normalized
}

function buildModelSamplingMap(
  models: readonly SavedCustomProviderModel[]
): Record<string, CustomModelSamplingParams> | undefined {
  const map: Record<string, CustomModelSamplingParams> = {}
  for (const model of models) {
    const normalized = normalizeCustomModelSampling(model.sampling)
    if (normalized) map[model.id] = normalized
  }
  return Object.keys(map).length > 0 ? map : undefined
}

function syncCustomProviderMeta(
  previousId: string | undefined,
  nextId: string,
  displayName: string | undefined,
  defaultSampling: CustomModelSamplingParams | undefined,
  models: readonly SavedCustomProviderModel[],
  agentDir: string
): void {
  const meta = readCustomProviderMeta(agentDir)
  let metaChanged = false
  if (previousId && previousId !== nextId && Object.hasOwn(meta, previousId)) {
    delete meta[previousId]
    metaChanged = true
  }
  const normalizedDefault = normalizeCustomModelSampling(defaultSampling)
  const modelSampling = buildModelSamplingMap(models)
  const nextEntry: CustomProviderMetaEntry | undefined =
    displayName || normalizedDefault || modelSampling
      ? {
          ...(displayName ? { displayName } : {}),
          ...(normalizedDefault ? { defaultSampling: normalizedDefault } : {}),
          ...(modelSampling ? { modelSampling } : {})
        }
      : undefined
  if (nextEntry) {
    if (JSON.stringify(meta[nextId]) !== JSON.stringify(nextEntry)) {
      meta[nextId] = nextEntry
      metaChanged = true
    }
  } else if (Object.hasOwn(meta, nextId)) {
    delete meta[nextId]
    metaChanged = true
  }
  if (metaChanged) {
    writeCustomProviderMeta(meta, agentDir)
  }
}

export function resolveCustomModelSampling(
  providerId: string,
  modelId: string,
  agentDir = getPhiAgentDir()
): CustomModelSamplingParams | undefined {
  const entry = readCustomProviderMeta(agentDir)[providerId]
  if (!entry) return undefined
  const providerDefault = entry.defaultSampling
  const modelOverride = entry.modelSampling?.[modelId]
  if (!providerDefault && !modelOverride) return undefined
  return {
    ...providerDefault,
    ...modelOverride
  }
}

function updateRemovedLocalProviderTombstones(
  previousId: string | undefined,
  nextId: string,
  agentDir: string
): void {
  const removed = listRemovedLocalProviders(agentDir)
  let removedChanged = false
  if (previousId && previousId !== nextId && defaultLocalProviderConfig(previousId)) {
    if (!removed.has(previousId)) {
      removed.add(previousId)
      removedChanged = true
    }
  }
  if (removed.delete(nextId)) {
    removedChanged = true
  }
  if (removedChanged) {
    writeRemovedLocalProviders(removed, agentDir)
  }
}

const VALID_APIS = new Set<CustomProviderApi>([
  'openai-completions',
  'openai-responses',
  'anthropic-messages'
])
const VALID_DISCOVERY = new Set<CustomProviderDiscoveryType>([
  'llama.cpp',
  'ollama',
  'lm-studio',
  'openai-models-list'
])

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && value > 0 ? value : fallback
}

function parseProviderApi(value: unknown): CustomProviderApi {
  return typeof value === 'string' && VALID_APIS.has(value as CustomProviderApi)
    ? (value as CustomProviderApi)
    : 'openai-completions'
}

function parseProviderDiscoveryType(
  rawEntry: Record<string, unknown>,
  providerId: string
): CustomProviderDiscoveryType {
  const rawDiscovery = isRecord(rawEntry.discovery) ? rawEntry.discovery.type : undefined
  return typeof rawDiscovery === 'string' &&
    VALID_DISCOVERY.has(rawDiscovery as CustomProviderDiscoveryType)
    ? (rawDiscovery as CustomProviderDiscoveryType)
    : defaultDiscoveryTypeForProvider(providerId)
}

function parseSavedModelEntry(
  rawModel: unknown,
  modelSampling?: Record<string, CustomModelSamplingParams>
): SavedCustomProviderModel | undefined {
  if (!isRecord(rawModel)) return undefined
  const id = nonEmptyString(rawModel.id)
  if (!id) return undefined
  const rawName = nonEmptyString(rawModel.name)
  const contextWindow = positiveNumber(rawModel.contextWindow, DEFAULT_CUSTOM_CONTEXT_WINDOW)
  const maxTokens = Math.min(
    positiveNumber(rawModel.maxTokens, DEFAULT_CUSTOM_MAX_TOKENS),
    contextWindow
  )
  const supportsImage = Array.isArray(rawModel.input) && rawModel.input.includes('image')
  const sampling = normalizeCustomModelSampling(modelSampling?.[id])
  return {
    id,
    ...(rawName && rawName !== id ? { name: rawName } : {}),
    reasoning: rawModel.reasoning === true,
    contextWindow,
    maxTokens,
    supportsImage,
    ...(sampling ? { sampling } : {})
  }
}

function parseSavedProviderEntry(
  providerId: string,
  rawEntry: unknown,
  metaEntry?: CustomProviderMetaEntry
): SavedCustomProviderConfig | undefined {
  if (!isRecord(rawEntry)) return undefined
  const baseUrl = nonEmptyString(rawEntry.baseUrl)
  if (!baseUrl) return undefined
  const models: SavedCustomProviderModel[] = Array.isArray(rawEntry.models)
    ? rawEntry.models
        .map((entry) => parseSavedModelEntry(entry, metaEntry?.modelSampling))
        .filter((entry): entry is SavedCustomProviderModel => Boolean(entry))
    : []
  const firstModel = models[0]
  const displayName = nonEmptyString(metaEntry?.displayName)
  const defaultSampling = normalizeCustomModelSampling(metaEntry?.defaultSampling)
  return {
    providerId,
    ...(displayName && displayName !== providerId ? { displayName } : {}),
    baseUrl,
    api: parseProviderApi(rawEntry.api),
    hasApiKey: Boolean(nonEmptyString(rawEntry.apiKey)),
    models,
    ...(firstModel?.id ? { modelId: firstModel.id } : {}),
    ...(firstModel?.name ? { modelName: firstModel.name } : {}),
    discoveryType: parseProviderDiscoveryType(rawEntry, providerId),
    contextWindow: firstModel?.contextWindow ?? DEFAULT_CUSTOM_CONTEXT_WINDOW,
    maxTokens: firstModel?.maxTokens ?? DEFAULT_CUSTOM_MAX_TOKENS,
    ...(defaultSampling ? { defaultSampling } : {})
  }
}

export function listSavedCustomProviderConfigs(
  agentDir = getPhiAgentDir()
): Map<string, SavedCustomProviderConfig> {
  const doc = readModelsYaml(agentDir)
  const meta = readCustomProviderMeta(agentDir)
  const result = new Map<string, SavedCustomProviderConfig>()
  if (!isRecord(doc.providers)) return result
  for (const [providerId, rawEntry] of Object.entries(doc.providers)) {
    const parsed = parseSavedProviderEntry(providerId, rawEntry, meta[providerId])
    if (parsed) result.set(providerId, parsed)
  }
  return result
}

export function removeCustomProviderConfig(
  providerId: string,
  agentDir = getPhiAgentDir()
): boolean {
  let changed = false
  const path = getModelsConfigPath(agentDir)
  if (existsSync(path)) {
    const doc = readModelsYaml(agentDir)
    if (isRecord(doc.providers) && Object.hasOwn(doc.providers, providerId)) {
      const providers = { ...doc.providers }
      delete providers[providerId]
      writeModelsYaml({ ...doc, providers }, agentDir)
      changed = true
    }
  }
  const meta = readCustomProviderMeta(agentDir)
  if (Object.hasOwn(meta, providerId)) {
    delete meta[providerId]
    writeCustomProviderMeta(meta, agentDir)
    changed = true
  }
  if (defaultLocalProviderConfig(providerId)) {
    const removed = listRemovedLocalProviders(agentDir)
    if (!removed.has(providerId)) {
      removed.add(providerId)
      writeRemovedLocalProviders(removed, agentDir)
      changed = true
    }
  }
  return changed
}
