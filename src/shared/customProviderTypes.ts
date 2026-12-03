export type CustomProviderApi = 'openai-completions' | 'openai-responses'

export type CustomProviderDiscoveryType =
  | 'llama.cpp'
  | 'ollama'
  | 'lm-studio'
  | 'openai-models-list'

export interface CustomProviderConfigInput {
  providerId: string
  baseUrl: string
  api: CustomProviderApi
  apiKey?: string
  modelId?: string
  modelName?: string
  discoveryType?: CustomProviderDiscoveryType
  contextWindow?: number
  maxTokens?: number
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

export function normalizeCustomProviderInput(
  input: CustomProviderConfigInput
): NormalizedCustomProviderConfig {
  const providerId = typeof input.providerId === 'string' ? input.providerId.trim() : ''
  if (!VALID_PROVIDER_ID.test(providerId)) {
    throw new Error(
      'Invalid provider ID. Use letters, numbers, ".", "_", or "-" (1–64 characters).'
    )
  }

  const rawBaseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : ''
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawBaseUrl)
  } catch {
    throw new Error('Invalid Base URL. Provide a full http:// or https:// URL.')
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('Base URL must use http:// or https://.')
  }
  const baseUrl = rawBaseUrl.replace(/\/+$/, '')

  const api: CustomProviderApi = VALID_APIS.has(input.api) ? input.api : 'openai-completions'
  const discoveryType: CustomProviderDiscoveryType =
    input.discoveryType && VALID_DISCOVERY_TYPES.has(input.discoveryType)
      ? input.discoveryType
      : defaultDiscoveryTypeForProvider(providerId)

  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
  const modelId = typeof input.modelId === 'string' ? input.modelId.trim() : ''
  const modelName = typeof input.modelName === 'string' ? input.modelName.trim() : ''

  const contextWindow =
    typeof input.contextWindow === 'number' &&
    Number.isSafeInteger(input.contextWindow) &&
    input.contextWindow > 0
      ? input.contextWindow
      : DEFAULT_CUSTOM_CONTEXT_WINDOW

  const maxTokens =
    typeof input.maxTokens === 'number' &&
    Number.isSafeInteger(input.maxTokens) &&
    input.maxTokens > 0
      ? Math.min(input.maxTokens, contextWindow)
      : Math.min(DEFAULT_CUSTOM_MAX_TOKENS, contextWindow)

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
