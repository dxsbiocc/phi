import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'

import {
  DEFAULT_CUSTOM_CONTEXT_WINDOW,
  DEFAULT_CUSTOM_MAX_TOKENS,
  defaultDiscoveryTypeForProvider,
  defaultLocalProviderConfig,
  normalizeCustomProviderInput,
  type CustomProviderApi,
  type CustomProviderConfigInput,
  type CustomProviderDiscoveryType,
  type NormalizedCustomProviderConfig,
  type SavedCustomProviderConfig
} from '../../shared/customProviderTypes'
import { isRecord } from '../../shared/guards'
import { getPhiAgentDir } from './runtime-paths'

export function getModelsConfigPath(agentDir = getPhiAgentDir()): string {
  return join(agentDir, 'models.yml')
}

export function getRemovedLocalProvidersPath(agentDir = getPhiAgentDir()): string {
  return join(agentDir, 'removed-local-providers.json')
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

function buildProviderYamlEntry(
  normalized: NormalizedCustomProviderConfig,
  effectiveApiKey: string | undefined
): Record<string, unknown> {
  return {
    baseUrl: normalized.modelId ? ensureV1BaseUrl(normalized.baseUrl) : normalized.baseUrl,
    api: normalized.api,
    ...(effectiveApiKey ? { apiKey: effectiveApiKey, auth: 'apiKey' } : { auth: 'none' }),
    ...(normalized.modelId
      ? {
          models: [
            {
              id: normalized.modelId,
              name: normalized.modelName || normalized.modelId,
              reasoning: false,
              input: ['text'],
              contextWindow: normalized.contextWindow,
              maxTokens: normalized.maxTokens,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
            }
          ]
        }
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
  const removed = listRemovedLocalProviders(agentDir)
  if (removed.delete(normalized.providerId)) {
    writeRemovedLocalProviders(removed, agentDir)
  }
  return normalized
}

const VALID_APIS = new Set<CustomProviderApi>(['openai-completions', 'openai-responses'])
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

function parseSavedProviderEntry(
  providerId: string,
  rawEntry: unknown
): SavedCustomProviderConfig | undefined {
  if (!isRecord(rawEntry)) return undefined
  const baseUrl = nonEmptyString(rawEntry.baseUrl)
  if (!baseUrl) return undefined
  const firstModel =
    Array.isArray(rawEntry.models) && isRecord(rawEntry.models[0]) ? rawEntry.models[0] : undefined
  const modelId = nonEmptyString(firstModel?.id)
  const modelName = nonEmptyString(firstModel?.name)
  return {
    providerId,
    baseUrl,
    api: parseProviderApi(rawEntry.api),
    hasApiKey: Boolean(nonEmptyString(rawEntry.apiKey)),
    ...(modelId ? { modelId } : {}),
    ...(modelName ? { modelName } : {}),
    discoveryType: parseProviderDiscoveryType(rawEntry, providerId),
    contextWindow: positiveNumber(firstModel?.contextWindow, DEFAULT_CUSTOM_CONTEXT_WINDOW),
    maxTokens: positiveNumber(firstModel?.maxTokens, DEFAULT_CUSTOM_MAX_TOKENS)
  }
}

export function listSavedCustomProviderConfigs(
  agentDir = getPhiAgentDir()
): Map<string, SavedCustomProviderConfig> {
  const doc = readModelsYaml(agentDir)
  const result = new Map<string, SavedCustomProviderConfig>()
  if (!isRecord(doc.providers)) return result
  for (const [providerId, rawEntry] of Object.entries(doc.providers)) {
    const parsed = parseSavedProviderEntry(providerId, rawEntry)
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
