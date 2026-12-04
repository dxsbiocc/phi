export type CustomProviderApi = 'openai-completions' | 'openai-responses'

export type CustomProviderDiscoveryType =
  'llama.cpp' | 'ollama' | 'lm-studio' | 'openai-models-list'

export interface CustomProviderConfigInput {
  providerId: string
  previousProviderId?: string
  baseUrl: string
  api: CustomProviderApi
  apiKey?: string
  keepExistingApiKey?: boolean
  modelId?: string
  modelName?: string
  discoveryType?: CustomProviderDiscoveryType
  contextWindow?: number
  maxTokens?: number
}

export interface SavedCustomProviderConfig {
  providerId: string
  baseUrl: string
  api: CustomProviderApi
  hasApiKey: boolean
  modelId?: string
  modelName?: string
  discoveryType: CustomProviderDiscoveryType
  contextWindow: number
  maxTokens: number
}

export interface NormalizedCustomProviderConfig {
  providerId: string
  baseUrl: string
  api: CustomProviderApi
  apiKey?: string
  modelId?: string
  modelName?: string
  discoveryType: CustomProviderDiscoveryType
  contextWindow: number
  maxTokens: number
}

const VALID_PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const VALID_APIS = new Set<CustomProviderApi>(['openai-completions', 'openai-responses'])
const VALID_DISCOVERY_TYPES = new Set<CustomProviderDiscoveryType>([
  'llama.cpp',
  'ollama',
  'lm-studio',
  'openai-models-list'
])

export const DEFAULT_CUSTOM_CONTEXT_WINDOW = 32_768
export const DEFAULT_CUSTOM_MAX_TOKENS = 8_192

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
    discoveryType: 'llama.cpp',
    contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
    maxTokens: DEFAULT_CUSTOM_MAX_TOKENS
  },
  ollama: {
    baseUrl: 'http://localhost:11434/v1',
    api: 'openai-completions',
    discoveryType: 'ollama',
    contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
    maxTokens: DEFAULT_CUSTOM_MAX_TOKENS
  },
  'lm-studio': {
    baseUrl: 'http://localhost:1234/v1',
    api: 'openai-completions',
    discoveryType: 'lm-studio',
    contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
    maxTokens: DEFAULT_CUSTOM_MAX_TOKENS
  },
  vllm: {
    baseUrl: 'http://localhost:8000/v1',
    api: 'openai-completions',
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
    ...preset
  }
}

function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function positiveSafeInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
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

export function normalizeCustomProviderInput(
  input: CustomProviderConfigInput
): NormalizedCustomProviderConfig {
  const providerId = trimmedString(input.providerId)
  if (!VALID_PROVIDER_ID.test(providerId)) {
    throw new Error(
      'Invalid provider ID. Use letters, numbers, ".", "_", or "-" (1–64 characters).'
    )
  }

  const baseUrl = parseHttpBaseUrl(input.baseUrl)
  const api: CustomProviderApi = VALID_APIS.has(input.api) ? input.api : 'openai-completions'
  const discoveryType: CustomProviderDiscoveryType =
    input.discoveryType && VALID_DISCOVERY_TYPES.has(input.discoveryType)
      ? input.discoveryType
      : defaultDiscoveryTypeForProvider(providerId)

  const apiKey = trimmedString(input.apiKey)
  const modelId = trimmedString(input.modelId)
  const modelName = trimmedString(input.modelName)
  const contextWindow = positiveSafeInt(input.contextWindow, DEFAULT_CUSTOM_CONTEXT_WINDOW)
  const maxTokens = Math.min(
    positiveSafeInt(input.maxTokens, DEFAULT_CUSTOM_MAX_TOKENS),
    contextWindow
  )

  return {
    providerId,
    baseUrl,
    api,
    ...(apiKey ? { apiKey } : {}),
    ...(modelId ? { modelId } : {}),
    ...(modelName ? { modelName } : {}),
    discoveryType,
    contextWindow,
    maxTokens
  }
}
