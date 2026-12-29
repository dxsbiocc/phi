import { randomUUID } from 'node:crypto'
import {
  PASTE_CODE_LOGIN_PROVIDERS,
  getOAuthProvider,
  isJudgmentApi,
  setOAuthCallbackRenderer
} from '@oh-my-pi/pi-ai'
import { ModelRegistry, discoverAuthStorage } from '@oh-my-pi/pi-coding-agent'
import {
  fetchSubscriptionProviderUsage,
  getSubscriptionProvider,
  invalidateSubscriptionProviderUsage,
  isPollingSubscriptionProvider,
  isSubscriptionProvider,
  registerSubscriptionProviders
} from '../providers/subscription-registry'
import { readAppUiLanguage } from '../../app-settings'
import { createPhiOAuthCallbackRenderer } from '../../oauth-callback-page'
import { getPhiAgentDir } from '../../runtime-paths'
import {
  authPolicyFor,
  getCatalogProviderEntry,
  parseConfiguredThinkingLevel,
  type ConfiguredThinkingLevel,
  type PhiModel
} from '../omp-internals'
import { cursorModelWithBridge } from '../cursor-model-routing'
import { listRemovedLocalProviders, removeCustomProviderConfig } from '../../custom-providers'
import { probeRunningLocalModelServers } from '../../local-model-probe'
import { createPhiAuth } from './auth'
import { PhiAuth } from '../types'
import { WEB_SEARCH_PROVIDER_DETAILS } from '../../web-search-settings'
import {
  RuntimeContext,
  RuntimeModel,
  RuntimeModelSummary,
  ThinkingLevel,
  UnknownRecord,
  isRecord,
  stringArrayValue,
  stringValue
} from './common'
import { requestHost, sendEvent } from './ipc'
import { RuntimeThinkingLevel, contexts, pendingAuthPrompts } from './state'

export const THINKING_LEVELS: ThinkingLevel[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

const injectedContexts = new WeakMap<ModelRegistry, RuntimeContext>()
let oauthCallbackAgentDir: string | undefined

setOAuthCallbackRenderer(
  createPhiOAuthCallbackRenderer(() => oauthCallbackAgentDir || getPhiAgentDir())
)

async function refreshDiscoverableLocalProviders(
  modelRegistry: ModelRegistry,
  strategy: 'online' | 'online-if-uncached',
  agentDir?: string
): Promise<void> {
  const removed = listRemovedLocalProviders(agentDir || undefined)
  const discoverable = modelRegistry
    .getDiscoverableProviders()
    .filter((providerId) => !removed.has(providerId))
  if (discoverable.length === 0) return
  await modelRegistry.refreshDiscoverableProviders(discoverable, strategy).catch(() => undefined)
}

export function contextForModelAccess(
  agentDirParam: unknown,
  access: Pick<RuntimeContext, 'authStorage' | 'modelRegistry'> & {
    requestFetch?: typeof globalThis.fetch
    cursorBaseUrl?: () => string | undefined
    waitUntilReady?: (signal?: AbortSignal) => Promise<unknown>
    onChange?: (listener: () => void) => () => void
  }
): RuntimeContext {
  const existing = injectedContexts.get(access.modelRegistry)
  if (existing) return existing
  const agentDir = stringValue(agentDirParam, process.env.PI_CODING_AGENT_DIR)
  if (agentDir) oauthCallbackAgentDir = agentDir
  const onModelAccessChange = access.onChange?.bind(access)
  const cursorBaseUrl = access.cursorBaseUrl?.bind(access)
  const waitUntilReady = access.waitUntilReady?.bind(access)
  const context: RuntimeContext = {
    agentDir,
    auth: createPhiAuth(access.authStorage),
    authStorage: access.authStorage,
    modelRegistry: access.modelRegistry,
    ...(access.requestFetch ? { requestFetch: access.requestFetch } : {}),
    ...(cursorBaseUrl ? { cursorBaseUrl } : {}),
    ...(waitUntilReady ? { waitUntilReady } : {}),
    ...(onModelAccessChange ? { onModelAccessChange } : {})
  }
  injectedContexts.set(access.modelRegistry, context)
  return context
}

export async function getContext(agentDirParam?: unknown): Promise<RuntimeContext> {
  const agentDir = stringValue(agentDirParam, process.env.PI_CODING_AGENT_DIR)
  if (agentDir) oauthCallbackAgentDir = agentDir
  const key = agentDir || '__default__'
  const existing = contexts.get(key)
  if (existing) return existing

  const promise = (async (): Promise<RuntimeContext> => {
    if (agentDir) process.env.PI_CODING_AGENT_DIR = agentDir
    const authStorage = await discoverAuthStorage(agentDir || undefined)
    const auth = createPhiAuth(authStorage)
    const discoveredLocal = await probeRunningLocalModelServers({
      agentDir: agentDir || undefined
    }).catch(() => [])
    const modelRegistry = new ModelRegistry(authStorage)
    registerSubscriptionProviders(modelRegistry, { agentDir: agentDir || undefined })
    await modelRegistry.hydrateCredentialScopedModelCaches().catch(() => undefined)
    await modelRegistry.refreshRuntimeProviders('online-if-uncached').catch(() => undefined)
    await refreshDiscoverableLocalProviders(
      modelRegistry,
      discoveredLocal.length > 0 ? 'online' : 'online-if-uncached',
      agentDir
    )
    return { agentDir, auth, authStorage, modelRegistry }
  })().catch((error) => {
    if (contexts.get(key) === promise) contexts.delete(key)
    throw error
  })
  contexts.set(key, promise)
  return promise
}

export function webSearchAuthStatus(auth: PhiAuth): Record<
  string,
  {
    apiKeyConfigured: boolean
    apiKeyStored: boolean
    oauthConfigured: boolean
  }
> {
  return Object.fromEntries(
    Object.entries(WEB_SEARCH_PROVIDER_DETAILS).map(([id, detail]) => {
      const keyId = 'apiKeyAuthId' in detail ? detail.apiKeyAuthId : undefined
      const oauthIds = 'oauthAuthIds' in detail ? detail.oauthAuthIds : []
      const storedKey = keyId
        ? auth.listCredentials(keyId).some((entry) => entry.type === 'api_key')
        : false
      const envNames =
        'apiKeyEnv' in detail
          ? [
              detail.apiKeyEnv,
              ...(id === 'kimi' ? ['MOONSHOT_SEARCH_API_KEY'] : []),
              ...(id === 'anthropic' ? ['ANTHROPIC_SEARCH_API_KEY'] : [])
            ]
          : []
      const envKey = Boolean(
        (keyId && auth.isFromEnvironment(keyId)) ||
        envNames.some((name) => Boolean(process.env[name]?.trim()))
      )
      return [
        id,
        {
          apiKeyConfigured: storedKey || envKey,
          apiKeyStored: storedKey,
          oauthConfigured: oauthIds.some((provider) => auth.hasOAuth(provider))
        }
      ]
    })
  )
}

export function serializeThinkingMap(
  model: PhiModel
): Partial<Record<ThinkingLevel, string | null>> | undefined {
  const thinking = model.thinking as { efforts?: unknown } | undefined
  const efforts = stringArrayValue(thinking?.efforts)
  if (!efforts) return undefined

  return Object.fromEntries(
    THINKING_LEVELS.map((level) => [level, efforts.includes(level) ? level : null])
  ) as Partial<Record<ThinkingLevel, string | null>>
}

function hasCursorRichRoutes(model: PhiModel): boolean {
  const { cursorModelRoutes, cursorModelParameters } = model as PhiModel &
    Partial<Pick<RuntimeModel, 'cursorModelRoutes' | 'cursorModelParameters'>>
  return Object.keys(cursorModelRoutes ?? {}).length > 0 || (cursorModelParameters?.length ?? 0) > 0
}

export function serializeModel(model: PhiModel): RuntimeModelSummary {
  const catalogFlags = model as PhiModel & {
    isProviderDefault?: boolean
    isRecommended?: boolean
  }
  return {
    provider: model.provider,
    id: model.id,
    name: model.name || model.id,
    reasoning: Boolean(model.reasoning),
    supportsImages: model.input.includes('image'),
    ...(catalogFlags.isProviderDefault ? { isProviderDefault: true as const } : {}),
    ...(catalogFlags.isRecommended ? { isRecommended: true as const } : {}),
    ...(hasCursorRichRoutes(model) ? { cursorRichRoutes: true as const } : {}),
    ...(serializeThinkingMap(model) ? { thinkingLevelMap: serializeThinkingMap(model) } : {})
  }
}

export function configuredThinkingLevel(value: unknown): ConfiguredThinkingLevel | undefined {
  return typeof value === 'string' ? parseConfiguredThinkingLevel(value) : undefined
}

export function runtimeThinkingLevel(value: unknown): RuntimeThinkingLevel {
  return configuredThinkingLevel(value) as RuntimeThinkingLevel
}

export function hasOAuth(policy: ReturnType<typeof authPolicyFor>, providerId?: string): boolean {
  const kind = policy?.login?.kind
  if (kind === 'oauth-code' || kind === 'device-code' || kind === 'custom') return true
  if (providerId && (isSubscriptionProvider(providerId) || Boolean(getOAuthProvider(providerId)))) {
    return true
  }
  return false
}

export function hasApiKey(policy: ReturnType<typeof authPolicyFor>, providerId: string): boolean {
  const entry = getCatalogProviderEntry(providerId) as UnknownRecord | undefined
  const envVars = Array.isArray(entry?.envVars) ? entry.envVars : []
  return policy?.login?.kind === 'api-key' || policy?.result === 'api-key' || envVars.length > 0
}

export function providerName(providerId: string): string {
  const subscription = getSubscriptionProvider(providerId)
  if (subscription) return subscription.displayName
  const policy = authPolicyFor(providerId)
  const catalog = getCatalogProviderEntry(providerId) as UnknownRecord | undefined
  const catalogDiscovery = catalog?.catalogDiscovery
  if (policy?.name) return policy.name
  if (isRecord(catalogDiscovery) && typeof catalogDiscovery.label === 'string') {
    return catalogDiscovery.label
  }
  return providerId
}

export async function modelRuntimeSnapshot(params: unknown): Promise<unknown> {
  const record = isRecord(params) ? params : {}
  const ctx = await getContext(record.agentDir)
  if (record.refresh === true) {
    await probeRunningLocalModelServers({
      agentDir: ctx.agentDir || undefined,
      includeRemoved: true
    }).catch(() => [])
    await ctx.modelRegistry.refresh('offline').catch(() => undefined)
    await ctx.modelRegistry.refreshRuntimeProviders('online').catch(() => undefined)
    await refreshDiscoverableLocalProviders(ctx.modelRegistry, 'online', ctx.agentDir || undefined)
  }
  const removedLocal = listRemovedLocalProviders(ctx.agentDir || undefined)
  const rawModels = ctx.modelRegistry.getAll().filter((model) => !removedLocal.has(model.provider))
  const models = rawModels.map(serializeModel)
  const decisionModels = ctx.modelRegistry
    .getAll('judge')
    .filter((model) => isJudgmentApi(model.api) && !removedLocal.has(model.provider))
  const providerIds = [
    ...new Set([
      ...models.map((model) => model.provider),
      ...decisionModels.map((model) => model.provider)
    ])
  ].sort()
  const credentials = ctx.auth.listCredentials()
  const usageEntries = await Promise.all(
    providerIds
      .filter((id) => isSubscriptionProvider(id))
      .map(async (id) => {
        const status = ctx.auth.credentialStatus(id)
        const hasCred =
          status.available || credentials.some((credential) => credential.providerId === id)
        if (!hasCred) return [id, undefined] as const
        const usage = await fetchSubscriptionProviderUsage(id, ctx.authStorage, {
          agentDir: ctx.agentDir || undefined,
          force: record.refresh === true
        })
        return [id, usage] as const
      })
  )
  const usageByProvider = new Map(usageEntries)
  const disabledRows = await ctx.authStorage.credentials
    .listDisabled()
    .catch(() => [] as Array<{ provider: string; cause: string; disabledAtMs?: number }>)
  const disabledCauseByProvider = new Map<string, { cause: string; disabledAtMs: number }>()
  for (const row of disabledRows) {
    const formatted = row.cause
      .replace(/^oauth refresh failed:\s*(?:(?:OAuth)?Error:\s*)?/i, '')
      .trim()
    if (!formatted) continue
    const ts = typeof row.disabledAtMs === 'number' ? row.disabledAtMs : 0
    const existing = disabledCauseByProvider.get(row.provider)
    if (!existing || ts >= existing.disabledAtMs) {
      disabledCauseByProvider.set(row.provider, { cause: formatted, disabledAtMs: ts })
    }
  }

  return {
    providers: providerIds.map((id) => {
      const policy = authPolicyFor(id)
      const status = ctx.auth.credentialStatus(id)
      const usage = usageByProvider.get(id)
      const hasRegistryAuth =
        rawModels.some(
          (model) => model.provider === id && ctx.modelRegistry.hasConfiguredAuth(model)
        ) ||
        decisionModels.some(
          (model) => model.provider === id && ctx.modelRegistry.hasConfiguredAuth(model)
        )
      const configured =
        status.available ||
        hasRegistryAuth ||
        credentials.some((credential) => credential.providerId === id)
      const authError = !configured ? disabledCauseByProvider.get(id)?.cause : undefined

      return {
        id,
        name: providerName(id),
        modelKinds: [
          ...(models.some((model) => model.provider === id) ? ['chat' as const] : []),
          ...(decisionModels.some((model) => model.provider === id) ? ['decision' as const] : [])
        ],
        auth: {
          apiKey: hasApiKey(policy, id),
          oauth: hasOAuth(policy, id),
          ...(isPollingSubscriptionProvider(id)
            ? { oauthTimeoutSeconds: Math.round(MODEL_DEVICE_CODE_TIMEOUT_MS / 1000) }
            : {})
        },
        status: {
          configured,
          source: status.origin,
          label: status.label,
          ...(usage ? { usage } : {}),
          ...(authError ? { authError } : {})
        }
      }
    }),
    models,
    credentials
  }
}

const oauthAttempts = new Map<string, AbortController>()

export function cancelModelLogin(params: unknown): void {
  const attemptId = isRecord(params) ? stringValue(params.attemptId) : ''
  oauthAttempts.get(attemptId)?.abort(new Error('Auth interaction was cancelled'))
}

function createManualCodeInputHandler(
  attemptId: string,
  providerId: string,
  agentDir: string,
  signal: AbortSignal
): ((promptSignal?: AbortSignal) => Promise<string>) | undefined {
  if (isPollingSubscriptionProvider(providerId)) {
    return undefined
  }
  const policy = authPolicyFor(providerId)
  const isPasteCodeProvider = PASTE_CODE_LOGIN_PROVIDERS.has(providerId)
  if (!isPasteCodeProvider && policy && policy.login?.kind !== 'oauth-code') {
    return undefined
  }
  const isZh = readAppUiLanguage(undefined, agentDir || undefined) === 'zh-CN'
  return async (promptSignal) => {
    const combined = promptSignal ? AbortSignal.any([signal, promptSignal]) : signal
    while (true) {
      const raw = await requestAuthPrompt(
        attemptId,
        providerId,
        {
          type: 'manual_code',
          message: isPasteCodeProvider
            ? isZh
              ? `输入授权码或完整回调链接以完成 ${providerId} 登录`
              : `Paste the authorization code or full callback URL for ${providerId}`
            : isZh
              ? '请在打开的浏览器中完成登录；仅当浏览器无法自动跳回 localhost（如受代理影响）时，粘贴浏览器地址栏中完整的回调链接'
              : 'Complete sign-in in your browser. Only if localhost callback fails (e.g. behind a proxy), paste the full callback URL from the address bar',
          ...(isPasteCodeProvider
            ? {}
            : { placeholder: 'http://localhost:1455/auth/callback?code=...' })
        },
        combined
      )
      const trimmed = raw.trim()
      if (isPasteCodeProvider || !policy || /[?&]code=|^code=/.test(trimmed)) {
        return trimmed
      }
    }
  }
}

export const MODEL_OAUTH_TIMEOUT_MS = 2 * 60_000
export const MODEL_DEVICE_CODE_TIMEOUT_MS = 5 * 60_000

function resolveModelLoginTimeoutMs(providerId: string, override: unknown): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return override
  }
  return authPolicyFor(providerId)?.login?.kind === 'device-code' ||
    isPollingSubscriptionProvider(providerId)
    ? MODEL_DEVICE_CODE_TIMEOUT_MS
    : MODEL_OAUTH_TIMEOUT_MS
}

export async function loginModelRuntime(params: unknown): Promise<unknown> {
  const record = isRecord(params) ? params : {}
  const providerId = stringValue(record.providerId)
  const type = stringValue(record.type)
  if (!providerId) throw new Error('Missing providerId')

  if (type === 'api_key') {
    const ctx = await getContext(record.agentDir)
    const key = stringValue(record.key)
    if (!key) throw new Error('Missing API key')
    await ctx.auth.setApiKey(providerId, key)
    await ctx.modelRegistry.refresh('offline').catch(() => undefined)
    return modelRuntimeSnapshot(record)
  }

  if (type !== 'oauth') {
    throw new Error(`Unsupported auth type: ${type}`)
  }

  const attemptId = stringValue(record.attemptId)
  if (!attemptId || oauthAttempts.has(attemptId)) throw new Error('Invalid auth attempt')
  const controller = new AbortController()
  const { signal } = controller
  oauthAttempts.set(attemptId, controller)
  let timedOut = false
  const timeoutMs = resolveModelLoginTimeoutMs(providerId, record.timeoutMs)
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error('Authorization timed out'))
  }, timeoutMs)
  timer.unref?.()
  try {
    const ctx = await getContext(record.agentDir)
    signal.throwIfAborted()
    const notify = (event: UnknownRecord): void => {
      if (!signal.aborted) sendEvent('authNotify', { attemptId, providerId, event })
    }
    const manualCodeInput = createManualCodeInputHandler(
      attemptId,
      providerId,
      ctx.agentDir,
      signal
    )
    await ctx.auth.login(providerId, {
      signal,
      onAuth: (info) =>
        notify({ type: 'auth_url', url: info.url, instructions: info.instructions }),
      onProgress: (message) => notify({ type: 'progress', message }),
      ...(manualCodeInput ? { onManualCodeInput: manualCodeInput } : {}),
      onPrompt: (prompt) =>
        requestAuthPrompt(
          attemptId,
          providerId,
          {
            type: prompt.riskAcknowledgement ? 'confirm' : 'text',
            message: prompt.message,
            ...(prompt.placeholder && !prompt.riskAcknowledgement
              ? { placeholder: prompt.placeholder }
              : {})
          },
          signal
        )
    })
    signal.throwIfAborted()
    await ctx.modelRegistry.refresh('offline').catch(() => undefined)
    if (isSubscriptionProvider(providerId)) {
      invalidateSubscriptionProviderUsage(providerId, ctx.agentDir || undefined)
      await ctx.modelRegistry.refreshRuntimeProviders('online').catch(() => undefined)
    }
    return await modelRuntimeSnapshot(record)
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error ?? '')
    if (
      timedOut ||
      /Authorization timed out|Device flow timed out|TimeoutError/i.test(rawMessage)
    ) {
      throw new Error('Authorization timed out')
    }
    throw error
  } finally {
    clearTimeout(timer)
    oauthAttempts.delete(attemptId)
    controller.abort(new Error('Auth interaction has ended'))
  }
}

export async function logoutModelRuntime(params: unknown): Promise<unknown> {
  const record = isRecord(params) ? params : {}
  const providerId = stringValue(record.providerId)
  const ctx = await getContext(record.agentDir)
  if (!providerId) throw new Error('Missing providerId')
  await ctx.auth.logout(providerId)
  invalidateSubscriptionProviderUsage(providerId, ctx.agentDir || undefined)
  removeCustomProviderConfig(providerId, ctx.agentDir || undefined)
  if (!isSubscriptionProvider(providerId)) {
    try {
      ctx.modelRegistry.unregisterProvider(providerId)
    } catch {
      /* Provider may not have a registered runtime override. */
    }
  }
  await ctx.modelRegistry.refresh('offline').catch(() => undefined)
  return modelRuntimeSnapshot(record)
}

function requestAuthPrompt(
  attemptId: string,
  providerId: string,
  prompt: UnknownRecord,
  signal: AbortSignal
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    signal.throwIfAborted()
    const requestId = randomUUID()
    const cleanup = (): void => {
      pendingAuthPrompts.delete(requestId)
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      cleanup()
      reject(signal.reason)
    }
    pendingAuthPrompts.set(requestId, {
      resolve: (value) => {
        cleanup()
        resolve(value)
      },
      reject: (error) => {
        cleanup()
        reject(error)
      }
    })
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      sendEvent('authPrompt', { attemptId, providerId, prompt }, { requestId })
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}

export async function modelBySelector(
  ctx: RuntimeContext,
  modelLike: unknown
): Promise<RuntimeModel | undefined> {
  if (!isRecord(modelLike)) return undefined
  const provider = stringValue(modelLike.provider)
  const modelId = stringValue(modelLike.id)
  if (!provider || !modelId) return undefined
  const model = ctx.modelRegistry.find(provider, modelId)
  return cursorModelWithBridge(model, async () => {
    const response = await requestHost('cursorBridge.ensure', {})
    if (!isRecord(response) || typeof response.baseUrl !== 'string') {
      throw new Error('Cursor HTTP/2 桥接不可用')
    }
    return response.baseUrl
  })
}
