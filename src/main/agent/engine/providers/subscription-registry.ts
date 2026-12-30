import type { ModelRegistry } from '@oh-my-pi/pi-coding-agent'
import type { AuthStorage, FetchImpl, UsageFetchParams, UsageReport } from '@oh-my-pi/pi-ai'
import type { RuntimeProviderUsage } from '../types'
import type { SubscriptionModelSpec, SubscriptionProviderAdapter } from './subscription-types'
import { createWorkBuddyAdapter } from './adapters/workbuddy'

const DYNAMIC_MODELS_TIMEOUT_MS = 15_000
const DEFAULT_USAGE_TIMEOUT_MS = 5_000
const DEFAULT_USAGE_TTL_MS = 60_000
const ACCEPTED_RISK_ANSWERS = new Set(['yes', 'y', '确认', '继续', 'ok'])

const registeredAdapters = new Map<string, SubscriptionProviderAdapter>()
const usageCache = new Map<
  string,
  { value: RuntimeProviderUsage; expiresAt: number; credentialSig: string }
>()

export interface RegisterSubscriptionProvidersOptions {
  readonly agentDir?: string
  readonly fetchImpl?: FetchImpl
  readonly adapters?: readonly SubscriptionProviderAdapter[]
}

export function createBuiltinSubscriptionAdapters(
  options: Pick<RegisterSubscriptionProvidersOptions, 'agentDir' | 'fetchImpl'> = {}
): SubscriptionProviderAdapter[] {
  return [createWorkBuddyAdapter('cn', options), createWorkBuddyAdapter('global', options)]
}

function toProviderModelConfigs(models: readonly SubscriptionModelSpec[]): Array<{
  id: string
  name: string
  reasoning?: boolean
  thinking?: SubscriptionModelSpec['thinking']
  input: ('text' | 'image' | 'audio')[]
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number }
  contextWindow: number
  maxTokens: number
}> {
  return models.map((model) => ({
    id: model.id,
    name: model.name,
    ...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
    ...(model.thinking !== undefined ? { thinking: model.thinking } : {}),
    input: [...model.input],
    cost: { ...model.cost },
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens
  }))
}

export function registerSubscriptionProviders(
  modelRegistry: ModelRegistry,
  options: RegisterSubscriptionProvidersOptions = {}
): readonly SubscriptionProviderAdapter[] {
  const adapters = options.adapters ?? createBuiltinSubscriptionAdapters(options)
  for (const adapter of adapters) {
    registeredAdapters.set(adapter.id, adapter)
    modelRegistry.registerProvider(
      adapter.id,
      {
        baseUrl: adapter.baseUrl,
        api: adapter.api,
        streamSimple: (model, context, streamOptions) =>
          adapter.streamSimple(model, context, streamOptions),
        models: toProviderModelConfigs(adapter.fallbackModels),
        fetchDynamicModels: async (apiKey) => {
          const models = await adapter.fetchDynamicModels(
            apiKey,
            AbortSignal.timeout(DYNAMIC_MODELS_TIMEOUT_MS)
          )
          if (models.length === 0) {
            throw new Error(`No dynamic models returned for ${adapter.id}`)
          }
          return toProviderModelConfigs(models)
        },
        ...(adapter.usage ? { usage: adapter.usage } : {}),
        oauth: {
          name: adapter.displayName,
          login: async (callbacks) => {
            if (adapter.riskWarning) {
              const answer = await callbacks.onPrompt({
                message: `⚠ ${adapter.displayName} 风险提示\n\n${adapter.riskWarning}`,
                placeholder: 'yes',
                riskAcknowledgement: true
              })
              if (!ACCEPTED_RISK_ANSWERS.has(answer.trim().toLowerCase())) {
                throw new Error('已取消登录')
              }
            }
            return adapter.login(callbacks)
          },
          refreshToken: (credentials) => adapter.refreshToken(credentials),
          getApiKey: (credentials) => adapter.getApiKey(credentials)
        }
      }
      // Intentionally omit `sourceId`: built-in host subscription providers are not
      // user extensions, and `createAgentSession()` calls `syncExtensionSources()`
      // which wipes any registered `sourceId` not present in loaded extension paths.
    )
  }
  return adapters
}

export function getSubscriptionProvider(
  providerId: string
): SubscriptionProviderAdapter | undefined {
  return registeredAdapters.get(providerId)
}

export function isSubscriptionProvider(providerId: string): boolean {
  return registeredAdapters.has(providerId)
}

export function isPollingSubscriptionProvider(providerId: string): boolean {
  return registeredAdapters.get(providerId)?.loginMode === 'polling'
}

export function listSubscriptionProviderIds(): string[] {
  return [...registeredAdapters.keys()]
}

function usageCacheKey(providerId: string, agentDir?: string): string {
  return `${agentDir || 'default'}\0${providerId}`
}

function storedCredentialIdentitySig(authStorage: AuthStorage, providerId: string): string {
  const entries = authStorage.credentials.list(providerId)
  if (entries.length === 0) return ''
  const oauthEntry = entries.find((entry) => entry.credential.type === 'oauth')
  if (oauthEntry?.credential.type === 'oauth') {
    const cred = oauthEntry.credential
    return `oauth:${cred.accountId ?? ''}:${cred.orgId ?? ''}:${cred.enterpriseUrl ?? ''}:${cred.access.slice(-16)}`
  }
  const first = entries[0]?.credential
  if (first?.type === 'api_key') {
    return `key:${first.key.slice(-16)}`
  }
  return `entries:${entries.length}`
}

export function invalidateSubscriptionProviderUsage(providerId: string, agentDir?: string): void {
  if (agentDir) {
    usageCache.delete(usageCacheKey(providerId, agentDir))
    usageCache.delete(usageCacheKey(providerId, undefined))
    return
  }
  const suffix = `\0${providerId}`
  for (const key of [...usageCache.keys()]) {
    if (key.endsWith(suffix)) usageCache.delete(key)
  }
}

function normalizeUsageStatus(status: unknown): RuntimeProviderUsage['status'] {
  if (status === 'ok' || status === 'warning' || status === 'exhausted') return status
  return 'unknown'
}

function mapUsageReport(
  report: UsageReport | null,
  accountLabel?: string
): RuntimeProviderUsage | undefined {
  const primary = report?.limits[0]
  if (!report || !primary) return undefined
  const notes = primary.notes?.filter((note) => typeof note === 'string' && note.trim().length > 0)
  return {
    fetchedAt: report.fetchedAt,
    status: normalizeUsageStatus(primary.status),
    ...(typeof primary.amount?.remaining === 'number'
      ? { remaining: primary.amount.remaining }
      : {}),
    ...(typeof primary.amount?.limit === 'number' ? { limit: primary.amount.limit } : {}),
    ...(typeof primary.amount?.used === 'number' ? { used: primary.amount.used } : {}),
    unit: primary.amount?.unit ?? 'credits',
    ...(typeof primary.window?.resetsAt === 'number' ? { resetsAt: primary.window.resetsAt } : {}),
    ...(accountLabel ? { accountLabel } : {}),
    ...(notes && notes.length > 0 ? { notes } : {})
  }
}

export interface FetchSubscriptionUsageOptions {
  readonly agentDir?: string
  readonly force?: boolean
  readonly timeoutMs?: number
  readonly fetchImpl?: FetchImpl
}

export async function fetchSubscriptionProviderUsage(
  providerId: string,
  authStorage: AuthStorage,
  options: FetchSubscriptionUsageOptions = {}
): Promise<RuntimeProviderUsage | undefined> {
  const adapter = registeredAdapters.get(providerId)
  const usageProvider = adapter?.usage
  if (!usageProvider) return undefined

  const key = usageCacheKey(providerId, options.agentDir)
  const cached = usageCache.get(key)
  const listOAuthEntry = (): ReturnType<AuthStorage['credentials']['list']>[number] | undefined =>
    authStorage.credentials.list(providerId).find((entry) => entry.credential.type === 'oauth')
  const initialSig = storedCredentialIdentitySig(authStorage, providerId)

  if (
    !options.force &&
    cached &&
    cached.expiresAt > Date.now() &&
    initialSig.length > 0 &&
    cached.credentialSig === initialSig
  ) {
    return cached.value
  }

  let activeSig = initialSig
  try {
    let oauthEntry = listOAuthEntry()
    if (
      oauthEntry?.credential.type === 'oauth' &&
      oauthEntry.credential.expires <= Date.now() + 60_000
    ) {
      await authStorage.getApiKey(providerId).catch(() => undefined)
      oauthEntry = listOAuthEntry()
    }

    let credential: UsageFetchParams['credential'] | undefined
    let accountLabel: string | undefined
    activeSig = storedCredentialIdentitySig(authStorage, providerId)
    if (oauthEntry?.credential.type === 'oauth') {
      const cred = oauthEntry.credential
      accountLabel = cred.email ?? cred.accountId
      credential = {
        type: 'oauth',
        accessToken: cred.access,
        refreshToken: cred.refresh,
        expiresAt: cred.expires,
        ...(cred.accountId ? { accountId: cred.accountId } : {}),
        ...(cred.orgId ? { orgId: cred.orgId } : {}),
        ...(cred.enterpriseUrl ? { enterpriseUrl: cred.enterpriseUrl } : {}),
        ...(cred.email ? { email: cred.email } : {})
      }
    } else {
      const apiKey = await authStorage.getApiKey(providerId).catch(() => undefined)
      if (apiKey) {
        credential = { type: 'api_key', apiKey }
        if (!activeSig) activeSig = `key:${apiKey.slice(-16)}`
      }
    }
    if (!credential) {
      usageCache.delete(key)
      return undefined
    }

    if (
      !options.force &&
      cached &&
      cached.expiresAt > Date.now() &&
      activeSig.length > 0 &&
      cached.credentialSig === activeSig
    ) {
      return cached.value
    }

    const fallbackCached = cached && cached.credentialSig === activeSig ? cached.value : undefined
    const params: UsageFetchParams = {
      provider: providerId,
      credential,
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS)
    }
    if (usageProvider.supports && !usageProvider.supports(params)) return undefined

    const report = await usageProvider.fetchUsage(params, {
      fetch: options.fetchImpl ?? fetch
    })
    const mapped = mapUsageReport(report, accountLabel)
    if (!mapped) return options.force ? undefined : fallbackCached

    const ttlMs = usageProvider.minRefreshIntervalMs ?? DEFAULT_USAGE_TTL_MS
    usageCache.set(key, {
      value: mapped,
      expiresAt: Date.now() + ttlMs,
      credentialSig: activeSig
    })
    return mapped
  } catch {
    const fallbackSig = activeSig || storedCredentialIdentitySig(authStorage, providerId)
    return !options.force &&
      cached &&
      fallbackSig.length > 0 &&
      cached.credentialSig === fallbackSig
      ? cached.value
      : undefined
  }
}
