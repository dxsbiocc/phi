export type CustomProviderApi = 'openai-completions' | 'openai-responses' | 'anthropic-messages'

export type CustomProviderDiscoveryType =
  'llama.cpp' | 'ollama' | 'lm-studio' | 'openai-models-list'

export interface CustomModelSamplingParams {
  temperature?: number
  topP?: number
  presencePenalty?: number
  repetitionPenalty?: number
}

export interface CustomProviderModelInput {
  id: string
  name?: string
  reasoning?: boolean
  contextWindow?: number
  maxTokens?: number
  supportsImage?: boolean
  sampling?: CustomModelSamplingParams
}

export interface SavedCustomProviderModel {
  id: string
  name?: string
  reasoning: boolean
  contextWindow: number
  maxTokens: number
  supportsImage: boolean
  sampling?: CustomModelSamplingParams
}

export interface CustomProviderConfigInput {
  providerId: string
  displayName?: string
  previousProviderId?: string
  baseUrl: string
  api: CustomProviderApi
  apiKey?: string
  keepExistingApiKey?: boolean
  models?: CustomProviderModelInput[]
  modelId?: string
  modelName?: string
  reasoning?: boolean
  supportsImage?: boolean
  discoveryType?: CustomProviderDiscoveryType
  contextWindow?: number
  maxTokens?: number
  defaultSampling?: CustomModelSamplingParams
}

export interface SavedCustomProviderConfig {
  providerId: string
  displayName?: string
  baseUrl: string
  api: CustomProviderApi
  hasApiKey: boolean
  models: SavedCustomProviderModel[]
  modelId?: string
  modelName?: string
  discoveryType: CustomProviderDiscoveryType
  contextWindow: number
  maxTokens: number
  defaultSampling?: CustomModelSamplingParams
}

export interface NormalizedCustomProviderConfig {
  providerId: string
  displayName?: string
  baseUrl: string
  api: CustomProviderApi
  apiKey?: string
  models: SavedCustomProviderModel[]
  modelId?: string
  modelName?: string
  discoveryType: CustomProviderDiscoveryType
  contextWindow: number
  maxTokens: number
  defaultSampling?: CustomModelSamplingParams
}

const VALID_PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const VALID_APIS = new Set<CustomProviderApi>([
  'openai-completions',
  'openai-responses',
  'anthropic-messages'
])
const VALID_DISCOVERY_TYPES = new Set<CustomProviderDiscoveryType>([
  'llama.cpp',
  'ollama',
  'lm-studio',
  'openai-models-list'
])

export const DEFAULT_CUSTOM_CONTEXT_WINDOW = 131_072
export const DEFAULT_CUSTOM_MAX_TOKENS = 16_384

export function defaultDiscoveryTypeForProvider(providerId: string): CustomProviderDiscoveryType {
  const normalized = providerId.trim().toLowerCase()
  if (normalized === 'llama.cpp' || normalized === 'llama-cpp' || normalized === 'llamacpp') {
    return 'llama.cpp'
  }
  if (normalized === 'ollama') return 'ollama'
  if (normalized === 'lm-studio' || normalized === 'lmstudio') return 'lm-studio'
  return 'openai-models-list'
}

const BUILTIN_LOCAL_PROVIDER_DEFAULTS: Readonly<
  Record<string, Omit<SavedCustomProviderConfig, 'providerId' | 'hasApiKey'>>
> = {
  'llama.cpp': {
    baseUrl: 'http://localhost:8080/v1',
    api: 'openai-completions',
    models: [],
    discoveryType: 'llama.cpp',
    contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
    maxTokens: DEFAULT_CUSTOM_MAX_TOKENS
  },
  ollama: {
    baseUrl: 'http://localhost:11434/v1',
    api: 'openai-completions',
    models: [],
    discoveryType: 'ollama',
    contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
    maxTokens: DEFAULT_CUSTOM_MAX_TOKENS
  },
  'lm-studio': {
    baseUrl: 'http://localhost:1234/v1',
    api: 'openai-completions',
    models: [],
    discoveryType: 'lm-studio',
    contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
    maxTokens: DEFAULT_CUSTOM_MAX_TOKENS
  },
  vllm: {
    baseUrl: 'http://localhost:8000/v1',
    api: 'openai-completions',
    models: [],
    discoveryType: 'openai-models-list',
    contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
    maxTokens: DEFAULT_CUSTOM_MAX_TOKENS
  }
}

export function defaultLocalProviderConfig(
  providerId: string,
  hasApiKey = false
): SavedCustomProviderConfig | undefined {
  const normalized = providerId.trim().toLowerCase()
  const preset = BUILTIN_LOCAL_PROVIDER_DEFAULTS[normalized]
  if (!preset) return undefined
  return {
    providerId: providerId.trim(),
    hasApiKey,
    ...preset,
    models: []
  }
}

function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function positiveSafeInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function boundedFiniteNumber(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? value
    : undefined
}

export function normalizeCustomModelSampling(raw: unknown): CustomModelSamplingParams | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  const temperature = boundedFiniteNumber(record.temperature, 0, 2)
  const rawTopP = boundedFiniteNumber(record.topP, 0, 1)
  const topP = rawTopP !== undefined && rawTopP > 0 ? rawTopP : undefined
  const presencePenalty = boundedFiniteNumber(record.presencePenalty, -2, 2)
  const rawRepetition = boundedFiniteNumber(record.repetitionPenalty, 0, 100)
  const repetitionPenalty =
    rawRepetition !== undefined && rawRepetition > 0 ? rawRepetition : undefined
  const normalized: CustomModelSamplingParams = {
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { topP } : {}),
    ...(presencePenalty !== undefined ? { presencePenalty } : {}),
    ...(repetitionPenalty !== undefined ? { repetitionPenalty } : {})
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined
}

/**
 * Merges saved custom sampling defaults into stream options without allowing
 * explicit `undefined` properties in `options` to clobber saved defaults.
 * Any defined caller option always wins.
 */
export function mergeCustomModelSamplingOptions<T extends Record<string, unknown>>(
  savedSampling: CustomModelSamplingParams | undefined,
  options: T | undefined
): T | undefined {
  if (!savedSampling) return options
  const merged: Record<string, unknown> = options ? { ...options } : {}
  for (const key of ['temperature', 'topP', 'presencePenalty', 'repetitionPenalty'] as const) {
    if (merged[key] === undefined && savedSampling[key] !== undefined) {
      merged[key] = savedSampling[key]
    }
  }
  return merged as T
}

function parseHttpBaseUrl(raw: unknown): string {
  const rawBaseUrl = trimmedString(raw)
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawBaseUrl)
  } catch {
    throw new Error('Invalid Base URL. Provide a full http:// or https:// URL.')
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('Base URL must use http:// or https://.')
  }
  return rawBaseUrl.replace(/\/+$/, '')
}

function normalizeModelEntry(
  raw: CustomProviderModelInput,
  fallbackContextWindow: number,
  fallbackMaxTokens: number
): SavedCustomProviderModel | undefined {
  const id = trimmedString(raw.id)
  if (!id) return undefined
  const name = trimmedString(raw.name)
  const contextWindow = positiveSafeInt(raw.contextWindow, fallbackContextWindow)
  const maxTokens = Math.min(positiveSafeInt(raw.maxTokens, fallbackMaxTokens), contextWindow)
  const sampling = normalizeCustomModelSampling(raw.sampling)
  return {
    id,
    ...(name && name !== id ? { name } : {}),
    reasoning: Boolean(raw.reasoning),
    contextWindow,
    maxTokens,
    supportsImage: Boolean(raw.supportsImage),
    ...(sampling ? { sampling } : {})
  }
}

function normalizeModelsInput(
  input: CustomProviderConfigInput,
  fallbackContextWindow: number,
  fallbackMaxTokens: number
): SavedCustomProviderModel[] {
  const seen = new Set<string>()
  const normalized: SavedCustomProviderModel[] = []

  if (Array.isArray(input.models)) {
    for (const rawModel of input.models) {
      const entry = normalizeModelEntry(rawModel, fallbackContextWindow, fallbackMaxTokens)
      if (!entry || seen.has(entry.id)) continue
      seen.add(entry.id)
      normalized.push(entry)
    }
    return normalized
  }

  const singleModelId = trimmedString(input.modelId)
  if (!singleModelId) return []
  const single = normalizeModelEntry(
    {
      id: singleModelId,
      name: input.modelName,
      reasoning: input.reasoning,
      contextWindow: fallbackContextWindow,
      maxTokens: fallbackMaxTokens,
      supportsImage: input.supportsImage
    },
    fallbackContextWindow,
    fallbackMaxTokens
  )
  return single ? [single] : []
}

export function normalizeCustomProviderInput(
  input: CustomProviderConfigInput
): NormalizedCustomProviderConfig {
  const providerId = trimmedString(input.providerId)
  if (!VALID_PROVIDER_ID.test(providerId)) {
    throw new Error(
      'Invalid provider ID. Use letters, numbers, ".", "_", or "-" (1–64 characters).'
    )
  }

  const displayName = trimmedString(input.displayName)
  const baseUrl = parseHttpBaseUrl(input.baseUrl)
  const api: CustomProviderApi = VALID_APIS.has(input.api) ? input.api : 'openai-completions'
  const discoveryType: CustomProviderDiscoveryType =
    input.discoveryType && VALID_DISCOVERY_TYPES.has(input.discoveryType)
      ? input.discoveryType
      : defaultDiscoveryTypeForProvider(providerId)

  const apiKey = trimmedString(input.apiKey)
  const fallbackContextWindow = positiveSafeInt(input.contextWindow, DEFAULT_CUSTOM_CONTEXT_WINDOW)
  const fallbackMaxTokens = Math.min(
    positiveSafeInt(input.maxTokens, DEFAULT_CUSTOM_MAX_TOKENS),
    fallbackContextWindow
  )
  const models = normalizeModelsInput(input, fallbackContextWindow, fallbackMaxTokens)
  const firstModel = models[0]
  const contextWindow = firstModel?.contextWindow ?? fallbackContextWindow
  const maxTokens = firstModel?.maxTokens ?? fallbackMaxTokens
  const defaultSampling = normalizeCustomModelSampling(input.defaultSampling)

  return {
    providerId,
    ...(displayName && displayName !== providerId ? { displayName } : {}),
    baseUrl,
    api,
    ...(apiKey ? { apiKey } : {}),
    models,
    ...(firstModel?.id ? { modelId: firstModel.id } : {}),
    ...(firstModel?.name ? { modelName: firstModel.name } : {}),
    discoveryType,
    contextWindow,
    maxTokens,
    ...(defaultSampling ? { defaultSampling } : {})
  }
}
