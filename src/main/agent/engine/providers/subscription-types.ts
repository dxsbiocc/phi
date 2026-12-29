import type {
  Api,
  AssistantMessageEventStream,
  Context,
  Model,
  OAuthCredentials,
  OAuthLoginCallbacks,
  SimpleStreamOptions,
  UsageProvider
} from '@oh-my-pi/pi-ai'

export type SubscriptionLoginMode = 'polling' | 'oauth-code' | 'custom'

export interface SubscriptionModelSpec {
  readonly id: string
  readonly name: string
  readonly reasoning?: boolean
  readonly thinking?: Model<Api>['thinking']
  readonly input: readonly ('text' | 'image' | 'audio')[]
  readonly cost: {
    readonly input: number
    readonly output: number
    readonly cacheRead: number
    readonly cacheWrite: number
  }
  readonly contextWindow: number
  readonly maxTokens: number
}

export interface SubscriptionProviderAdapter {
  readonly id: string
  readonly displayName: string
  readonly api: string
  readonly baseUrl: string
  readonly loginMode: SubscriptionLoginMode
  readonly riskWarning?: string
  readonly fallbackModels: readonly SubscriptionModelSpec[]
  login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials>
  refreshToken(credentials: OAuthCredentials, signal?: AbortSignal): Promise<OAuthCredentials>
  getApiKey(credentials: OAuthCredentials): string
  fetchDynamicModels(
    apiKey: string | undefined,
    signal?: AbortSignal
  ): Promise<readonly SubscriptionModelSpec[]>
  streamSimple(
    model: Model<Api>,
    context: Context,
    options?: SimpleStreamOptions
  ): AssistantMessageEventStream
  readonly usage?: UsageProvider
}
