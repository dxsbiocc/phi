import {
  streamSimple as ompStreamSimple,
  type Api,
  type AssistantMessageEventStream,
  type Context,
  type FetchImpl,
  type Model,
  type OAuthCredentials,
  type OAuthLoginCallbacks,
  type SimpleStreamOptions,
  type UsageProvider,
  type UsageReport
} from '@oh-my-pi/pi-ai'
import { OAuthError } from '@oh-my-pi/pi-ai/error'
import { writeAppLog } from '../../../app-logger'
import type { SubscriptionModelSpec, SubscriptionProviderAdapter } from '../subscription-types'
import type { WorkBuddyCreditPackage } from './workbuddy-catalog'
import {
  FALLBACK_WORKBUDDY_MODELS_CN,
  FALLBACK_WORKBUDDY_MODELS_GLOBAL,
  WORKBUDDY_CN_CHAT_BASE,
  WORKBUDDY_FALLBACK_SYSTEM_PROMPT,
  WORKBUDDY_GLOBAL_BASE,
  WORKBUDDY_STRUCTURED_KEY_PREFIX,
  WorkBuddyRefreshError,
  applyWorkBuddyNeutralHead,
  buildWorkBuddyChatHeaders,
  classifyWorkBuddyError,
  decodeWorkBuddyApiKey,
  encodeWorkBuddyApiKey,
  ensureWorkBuddyDeviceSalt,
  fetchWorkBuddyCredits,
  fetchWorkBuddyModels,
  formatWorkBuddyUpstreamError,
  normalizeWorkBuddyChatPayload,
  perturbWorkBuddyChannelFingerprints,
  pollWorkBuddyOAuthOnce,
  refreshWorkBuddyToken,
  resolveWorkBuddyChatTargetInput,
  startWorkBuddyOAuth,
  workbuddyChatBase,
  type WorkBuddyRegion
} from './workbuddy-protocol'

export const WORKBUDDY_CN_PROVIDER_ID = 'workbuddy'
export const WORKBUDDY_GLOBAL_PROVIDER_ID = 'workbuddy-global'
export const WORKBUDDY_CN_API_ID = 'workbuddy-cn-completions'
export const WORKBUDDY_GLOBAL_API_ID = 'workbuddy-global-completions'

const DEFAULT_POLL_INTERVAL_MS = 2_000
const GATEWAY_AUTH_RETRY_DELAY_MS = 400
const REFRESH_STILL_VALID_MARGIN_MS = 30_000
const WORKBUDDY_RISK_WARNING =
  'WorkBuddy 接入依赖客户端非官方内部接口，上游风控或协议调整可能导致失效；调用将真实消耗您本人的 WorkBuddy 账号积分/额度。'

export interface WorkBuddyAdapterOptions {
  readonly agentDir?: string
  readonly fetchImpl?: FetchImpl
  readonly pollIntervalMs?: number
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function formatWorkBuddyCreditAmount(value: number): string {
  const rounded = Math.round(value * 100) / 100
  return rounded.toLocaleString('en-US', { maximumFractionDigits: 2 })
}

function summarizeWorkBuddyCreditPackages(packages: readonly WorkBuddyCreditPackage[]): string[] {
  const grouped = new Map<string, { name: string; count: number; remain: number; size: number }>()
  for (const pkg of packages) {
    const name = pkg.packageName.trim() || '积分包'
    const existing = grouped.get(name)
    if (existing) {
      existing.count += 1
      existing.remain += pkg.remain
      existing.size += pkg.size
    } else {
      grouped.set(name, { name, count: 1, remain: pkg.remain, size: pkg.size })
    }
  }
  return [...grouped.values()].map((entry) => {
    const countSuffix = entry.count > 1 ? ` ×${entry.count}` : ''
    return `${entry.name}${countSuffix}: ${formatWorkBuddyCreditAmount(entry.remain)} / ${formatWorkBuddyCreditAmount(entry.size)}`
  })
}

function createWorkBuddyUsageProvider(
  providerId: string,
  defaultDomain: string,
  deviceSalt: string
): UsageProvider {
  return {
    id: providerId,
    onDemandOnly: true,
    minRefreshIntervalMs: 60_000,
    supports: (params) => Boolean(params.credential.accessToken || params.credential.apiKey),
    async fetchUsage(params, ctx): Promise<UsageReport | null> {
      const rawToken = params.credential.accessToken ?? params.credential.apiKey
      if (!rawToken) return null
      const decoded = rawToken.startsWith(WORKBUDDY_STRUCTURED_KEY_PREFIX)
        ? decodeWorkBuddyApiKey(rawToken, defaultDomain)
        : null
      const enterpriseId = decoded?.enterpriseId ?? params.credential.orgId
      const identity = {
        accessToken: decoded?.accessToken ?? rawToken,
        uid: decoded?.uid || params.credential.accountId || '',
        ...(enterpriseId ? { enterpriseId } : {}),
        domain: decoded?.domain || params.credential.enterpriseUrl || defaultDomain
      }
      const credits = await fetchWorkBuddyCredits(identity, ctx.fetch, params.signal, {
        deviceSalt
      })
      const totalSize = credits.packages.reduce((sum, pkg) => sum + pkg.size, 0)
      const used = totalSize > 0 ? Math.max(0, totalSize - credits.total) : undefined
      return {
        provider: providerId,
        fetchedAt: Date.now(),
        limits: [
          {
            id: `${providerId}-credits`,
            label: 'WorkBuddy 积分余额',
            scope: {
              provider: providerId,
              ...(params.credential.accountId ? { accountId: params.credential.accountId } : {}),
              ...(params.credential.orgId ? { orgId: params.credential.orgId } : {})
            },
            ...(credits.nearestExpiryMs
              ? {
                  window: {
                    id: 'credits-expiry',
                    label: '最近到期',
                    resetsAt: credits.nearestExpiryMs
                  }
                }
              : {}),
            amount: {
              remaining: Number(credits.total.toFixed(2)),
              ...(totalSize > 0 ? { limit: Number(totalSize.toFixed(2)) } : {}),
              ...(used !== undefined ? { used: Number(used.toFixed(2)) } : {}),
              unit: 'credits'
            },
            status: credits.total <= 0 ? 'exhausted' : 'ok',
            notes: summarizeWorkBuddyCreditPackages(credits.packages)
          }
        ]
      }
    }
  }
}

export function createWorkBuddyAdapter(
  region: WorkBuddyRegion,
  options: WorkBuddyAdapterOptions = {}
): SubscriptionProviderAdapter {
  const id = region === 'global' ? WORKBUDDY_GLOBAL_PROVIDER_ID : WORKBUDDY_CN_PROVIDER_ID
  const api = region === 'global' ? WORKBUDDY_GLOBAL_API_ID : WORKBUDDY_CN_API_ID
  const displayName = region === 'global' ? 'WorkBuddy (国际版)' : 'WorkBuddy (国内版)'
  const defaultDomain = region === 'global' ? 'www.workbuddy.ai' : 'www.codebuddy.cn'
  const baseUrl =
    region === 'global' ? `${WORKBUDDY_GLOBAL_BASE}/v2` : `${WORKBUDDY_CN_CHAT_BASE}/v2`
  const fallbackModels =
    region === 'global' ? FALLBACK_WORKBUDDY_MODELS_GLOBAL : FALLBACK_WORKBUDDY_MODELS_CN
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const deviceSalt = ensureWorkBuddyDeviceSalt(options.agentDir)

  return {
    id,
    displayName,
    api,
    baseUrl,
    loginMode: 'polling',
    riskWarning: WORKBUDDY_RISK_WARNING,
    fallbackModels,

    async login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
      const fetchImpl = options.fetchImpl ?? callbacks.fetch ?? fetch
      callbacks.onProgress?.(`正在发起 ${displayName} 登录会话…`)
      const session = await startWorkBuddyOAuth(region, fetchImpl, callbacks.signal)
      callbacks.onAuth({
        url: session.authUrl,
        instructions: `请在打开的浏览器中完成 ${displayName} 登录确认，完成后将自动返回。`
      })
      callbacks.onProgress?.('等待浏览器完成登录授权…')

      const deadline = Date.now() + session.expiresInSec * 1000
      while (Date.now() < deadline) {
        callbacks.signal?.throwIfAborted()
        const result = await pollWorkBuddyOAuthOnce(session, fetchImpl, callbacks.signal)
        if (result) {
          return {
            access: result.accessToken,
            refresh: result.refreshToken,
            expires: result.expiresAtMs,
            accountId: result.uid,
            ...(result.enterpriseId ? { orgId: result.enterpriseId } : {}),
            enterpriseUrl: result.domain,
            ...(result.nickname || result.uin ? { email: result.nickname ?? result.uin } : {})
          }
        }
        await sleepAbortable(pollIntervalMs, callbacks.signal)
      }
      throw new Error(`${displayName} 登录超时，请重新发起登录。`)
    },

    async refreshToken(
      credentials: OAuthCredentials,
      signal?: AbortSignal
    ): Promise<OAuthCredentials> {
      const fetchImpl = options.fetchImpl ?? fetch
      let outcome: Awaited<ReturnType<typeof refreshWorkBuddyToken>>
      try {
        outcome = await refreshWorkBuddyToken(
          {
            accessToken: credentials.access,
            refreshToken: credentials.refresh,
            uid: credentials.accountId ?? '',
            ...(credentials.orgId ? { enterpriseId: credentials.orgId } : {}),
            domain: credentials.enterpriseUrl ?? defaultDomain
          },
          fetchImpl,
          signal
        )
      } catch (error) {
        if (error instanceof WorkBuddyRefreshError) {
          if (
            !error.definitive &&
            credentials.expires > Date.now() + REFRESH_STILL_VALID_MARGIN_MS
          ) {
            return credentials
          }
          throw new OAuthError(error.message, {
            kind: 'token-refresh',
            provider: id,
            ...(error.status !== undefined ? { status: error.status } : {}),
            ...(error.code !== undefined ? { code: String(error.code) } : {}),
            definitive: error.definitive,
            cause: error
          })
        }
        throw error
      }
      const now = Date.now()
      return {
        ...credentials,
        access: outcome.accessToken,
        refresh: outcome.refreshToken ?? credentials.refresh,
        expires:
          outcome.expiresInSec !== undefined
            ? now + outcome.expiresInSec * 1000
            : credentials.expires > now
              ? credentials.expires
              : now + 3_600_000,
        ...(outcome.domain ? { enterpriseUrl: outcome.domain } : {})
      }
    },

    getApiKey(credentials: OAuthCredentials): string {
      return encodeWorkBuddyApiKey(credentials)
    },

    async fetchDynamicModels(
      apiKey: string | undefined,
      signal?: AbortSignal
    ): Promise<readonly SubscriptionModelSpec[]> {
      const identity = decodeWorkBuddyApiKey(apiKey, defaultDomain)
      if (!identity) {
        throw new Error('WorkBuddy account is not signed in')
      }
      const fetchImpl = options.fetchImpl ?? fetch
      return fetchWorkBuddyModels(identity, fetchImpl, signal, { deviceSalt })
    },

    streamSimple(
      model: Model<Api>,
      context: Context,
      streamOptions?: SimpleStreamOptions
    ): AssistantMessageEventStream {
      const regionDomain =
        model.provider === WORKBUDDY_GLOBAL_PROVIDER_ID ? 'www.workbuddy.ai' : defaultDomain
      const baseFetch = streamOptions?.fetch ?? options.fetchImpl ?? fetch
      let activeIdentity =
        typeof streamOptions?.apiKey === 'string'
          ? decodeWorkBuddyApiKey(streamOptions.apiKey, regionDomain)
          : undefined

      const wrappedApiKey: SimpleStreamOptions['apiKey'] =
        typeof streamOptions?.apiKey === 'function'
          ? async (ctx) => {
              const resolved = await (
                streamOptions.apiKey as Exclude<typeof streamOptions.apiKey, string | undefined>
              )(ctx)
              if (typeof resolved === 'string') {
                const decoded = decodeWorkBuddyApiKey(resolved, regionDomain)
                if (decoded) {
                  activeIdentity = decoded
                  return decoded.accessToken
                }
                return resolved
              }
              if (
                resolved &&
                typeof resolved === 'object' &&
                'apiKey' in resolved &&
                typeof resolved.apiKey === 'string'
              ) {
                const decoded = decodeWorkBuddyApiKey(resolved.apiKey, regionDomain)
                if (decoded) {
                  activeIdentity = decoded
                  return { ...resolved, apiKey: decoded.accessToken }
                }
              }
              return resolved
            }
          : (activeIdentity?.accessToken ?? streamOptions?.apiKey)

      const wrappedFetch: FetchImpl = async (input, init) => {
        const isRequestInput = typeof Request !== 'undefined' && input instanceof Request
        const initialBodyJson =
          typeof init?.body === 'string'
            ? init.body
            : ArrayBuffer.isView(init?.body)
              ? new TextDecoder().decode(init.body)
              : isRequestInput &&
                  !input.bodyUsed &&
                  input.method !== 'GET' &&
                  input.method !== 'HEAD'
                ? await input
                    .clone()
                    .text()
                    .catch(() => undefined)
                : undefined

        const sendOnce = async (bodyOverride?: string): Promise<Response> => {
          const bodyJson = bodyOverride ?? initialBodyJson
          const incomingHeaders = new Headers(
            init?.headers ?? (isRequestInput ? input.headers : undefined)
          )
          const authHeader = incomingHeaders.get('authorization') ?? ''
          const bearer = authHeader.replace(/^Bearer\s+/i, '').trim()
          let currentIdentity = activeIdentity
          if (bearer.startsWith(WORKBUDDY_STRUCTURED_KEY_PREFIX)) {
            const decoded = decodeWorkBuddyApiKey(bearer, regionDomain)
            if (decoded) {
              currentIdentity = decoded
              activeIdentity = decoded
            }
          }
          // Build a clean header set strictly matching the WorkBuddy client wire
          // contract (no leaked pi-ai / OpenAI SDK headers such as x-stainless-*,
          // x-session-affinity, x-client-request-id, or content-encoding).
          const headers = currentIdentity
            ? new Headers(buildWorkBuddyChatHeaders(currentIdentity, { deviceSalt, bodyJson }))
            : incomingHeaders
          if (!currentIdentity) {
            for (const key of [...headers.keys()]) {
              if (key.toLowerCase().startsWith('x-stainless-')) {
                headers.delete(key)
              }
            }
          }
          if (isRequestInput && bodyOverride !== undefined) {
            const resolvedTarget = currentIdentity
              ? resolveWorkBuddyChatTargetInput(input.url, currentIdentity.domain)
              : input.url
            const targetHref =
              typeof resolvedTarget === 'string'
                ? resolvedTarget
                : resolvedTarget instanceof URL
                  ? resolvedTarget.href
                  : resolvedTarget.url
            return baseFetch(targetHref, {
              method: input.method,
              signal: input.signal,
              ...init,
              body: bodyOverride,
              headers
            })
          }
          const sourceInput = isRequestInput ? input.clone() : input
          const targetInput = currentIdentity
            ? resolveWorkBuddyChatTargetInput(sourceInput, currentIdentity.domain)
            : sourceInput
          return baseFetch(targetInput, {
            ...init,
            ...(bodyOverride !== undefined ? { body: bodyOverride } : {}),
            headers
          })
        }

        const requestSignal = init?.signal ?? (isRequestInput ? input.signal : undefined)
        let response: Response
        try {
          response = await sendOnce()
        } catch (error) {
          writeAppLog({
            level: 'warn',
            event: 'workbuddy_chat_network_error',
            metadata: {
              provider: model.provider,
              model: model.id,
              error: error instanceof Error ? error.message : String(error)
            }
          })
          throw error
        }
        if (response.ok) return response

        let bodyText = await response.text().catch(() => '')
        let kind = classifyWorkBuddyError(response.status, bodyText)
        let retriedGatewayAuth = false
        if (kind === 'gateway_auth' && !requestSignal?.aborted) {
          // Transient APISIX/openresty HTML 401 at the edge is not proof of token
          // revocation (dsh #305/#316). Retry once after a short backoff with fresh
          // per-request IDs before surfacing the failure.
          retriedGatewayAuth = true
          await sleepAbortable(GATEWAY_AUTH_RETRY_DELAY_MS, requestSignal)
          const retryResponse = await sendOnce()
          if (retryResponse.ok) return retryResponse
          response = retryResponse
          bodyText = await retryResponse.text().catch(() => '')
          kind = classifyWorkBuddyError(response.status, bodyText)
        }

        let retriedNeutralHead = false
        let retriedPerturbation = false
        if (
          kind === 'channel_reject' &&
          typeof initialBodyJson === 'string' &&
          !requestSignal?.aborted
        ) {
          let rescueBody = initialBodyJson
          const neutralBody = applyWorkBuddyNeutralHead(rescueBody)
          if (neutralBody) {
            retriedNeutralHead = true
            rescueBody = neutralBody
            const retryResponse = await sendOnce(neutralBody)
            if (retryResponse.ok) return retryResponse
            response = retryResponse
            bodyText = await retryResponse.text().catch(() => '')
            kind = classifyWorkBuddyError(response.status, bodyText)
          }
          if (kind === 'channel_reject' && !requestSignal?.aborted) {
            const perturbedBody = perturbWorkBuddyChannelFingerprints(rescueBody)
            if (perturbedBody) {
              retriedPerturbation = true
              const retryResponse = await sendOnce(perturbedBody)
              if (retryResponse.ok) return retryResponse
              response = retryResponse
              bodyText = await retryResponse.text().catch(() => '')
              kind = classifyWorkBuddyError(response.status, bodyText)
            }
          }
        }

        writeAppLog({
          level: 'warn',
          event: 'workbuddy_chat_error',
          metadata: {
            provider: model.provider,
            model: model.id,
            status: response.status,
            kind,
            retriedGatewayAuth,
            retriedNeutralHead,
            retriedPerturbation,
            hasIdentity: Boolean(activeIdentity),
            bodySnippet: bodyText.slice(0, 400)
          }
        })
        const formatted = formatWorkBuddyUpstreamError(response.status, bodyText)
        return new Response(JSON.stringify({ error: { message: formatted } }), {
          status: response.status,
          statusText: response.statusText,
          headers: { 'content-type': 'application/json' }
        })
      }

      const initialBase = workbuddyChatBase(activeIdentity?.domain ?? regionDomain)
      const openaiModel = {
        ...model,
        api: 'openai-completions',
        baseUrl: `${initialBase}/v2`
      } as unknown as Model<'openai-completions'>
      const hasSystemPrompt =
        Array.isArray(context.systemPrompt) &&
        context.systemPrompt.some((part) => typeof part === 'string' && part.trim().length > 0)
      const normalizedContext: Context = {
        ...context,
        systemPrompt: hasSystemPrompt ? context.systemPrompt : [WORKBUDDY_FALLBACK_SYSTEM_PROMPT]
      }
      const callerOnPayload = streamOptions?.onPayload
      const wrappedOptions: SimpleStreamOptions = {
        ...streamOptions,
        apiKey: wrappedApiKey,
        fetch: wrappedFetch,
        onPayload: async (payload, targetModel) => {
          const normalized = normalizeWorkBuddyChatPayload(payload)
          return callerOnPayload ? callerOnPayload(normalized, targetModel) : normalized
        }
      }
      return ompStreamSimple(openaiModel, normalizedContext, wrappedOptions)
    },

    usage: createWorkBuddyUsageProvider(id, defaultDomain, deviceSalt)
  }
}
