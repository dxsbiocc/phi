import { AsyncLocalStorage } from 'node:async_hooks'
import type { Api, Model } from '@oh-my-pi/pi-ai'
import { projectNativeWireBody } from '../phi-extension/lib/rpc-native-wire'
import { PHI_STREAM_WIRE_COMPACT_V1, PHI_STREAM_WIRE_HEADER } from './pi-native-compact-wire'

export interface NativeWireProjectionOptions {
  readonly compactWire?: boolean
}

function withCompactWireHeader(
  input: RequestInfo | URL,
  headers: HeadersInit | undefined
): Headers {
  const base =
    headers ??
    (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined)
  const merged = new Headers(base)
  merged.set(PHI_STREAM_WIRE_HEADER, PHI_STREAM_WIRE_COMPACT_V1)
  return merged
}

const activeProxyDispatch = new AsyncLocalStorage<boolean>()
const projectedInits = new WeakSet<RequestInit>()

type RegisteredProxyRoute = {
  readonly endpoints: Set<string>
  readonly requestFetch: typeof globalThis.fetch
}

const proxyRoutes = new Set<RegisteredProxyRoute>()
let baseFetch: typeof globalThis.fetch | undefined
let installedRouter: typeof globalThis.fetch | undefined

function requestUrl(input: RequestInfo | URL): string | undefined {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  if (typeof Request !== 'undefined' && input instanceof Request) return input.url
  return undefined
}

function findProxyRoute(url: string | undefined): RegisteredProxyRoute | undefined {
  if (!url) return undefined
  for (const route of proxyRoutes) {
    if (route.endpoints.has(url)) return route
  }
  return undefined
}

function modelIdFromWireBody(body: unknown): string {
  if (typeof body !== 'string') return ''
  try {
    const parsed = JSON.parse(body) as { modelId?: unknown }
    return typeof parsed?.modelId === 'string' ? parsed.modelId : ''
  } catch {
    return ''
  }
}

function ensureGlobalProxyRouterInstalled(): void {
  if (installedRouter && globalThis.fetch === installedRouter) return
  const previousFetch = globalThis.fetch
  baseFetch = previousFetch
  const router = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (activeProxyDispatch.getStore() === true) {
      return previousFetch(input, init)
    }
    const route = findProxyRoute(requestUrl(input))
    if (!route) return previousFetch(input, init)
    const nextInit =
      init && projectedInits.has(init)
        ? init
        : {
            ...init,
            body: projectNativeWireBody(init?.body, modelIdFromWireBody(init?.body))
          }
    projectedInits.add(nextInit)
    return activeProxyDispatch.run(true, () => route.requestFetch(input, nextInit))
  }) as typeof globalThis.fetch
  installedRouter = router
  globalThis.fetch = router
}

function maybeUninstallGlobalProxyRouter(): void {
  if (proxyRoutes.size > 0) return
  if (installedRouter && globalThis.fetch === installedRouter && baseFetch) {
    globalThis.fetch = baseFetch
  }
  installedRouter = undefined
  baseFetch = undefined
}

/**
 * Side-stream SDK paths (speculative compaction, handoff, manual compact, and
 * auto-compaction `completeSimple`) invoke `streamPiNative` without `options.fetch`,
 * falling back to `globalThis.fetch(endpoint)`. Registering owned `/v1/pi/stream`
 * proxy endpoints ensures those calls still project their wire payload and route
 * through the model-access reconnect controller.
 */
export function registerNativeProxyFetchRoute(requestFetch: typeof globalThis.fetch): {
  addEndpoint(endpoint: string): void
  dispose(): void
} {
  const entry: RegisteredProxyRoute = {
    endpoints: new Set<string>(),
    requestFetch
  }
  proxyRoutes.add(entry)
  ensureGlobalProxyRouterInstalled()
  return {
    addEndpoint(endpoint: string): void {
      if (!endpoint) return
      entry.endpoints.add(endpoint)
      ensureGlobalProxyRouterInstalled()
    },
    dispose(): void {
      proxyRoutes.delete(entry)
      entry.endpoints.clear()
      maybeUninstallGlobalProxyRouter()
    }
  }
}

/**
 * OMP's native client serializes the live context, so wrapped tools would carry their whole
 * session and runner state to the gateway. Keep the request to the public wire contract.
 */
export function withNativeWireProjection(
  requestFetch: typeof globalThis.fetch,
  model: Model<Api>,
  options?: NativeWireProjectionOptions
): typeof globalThis.fetch {
  if (model.transport !== 'pi-native') return requestFetch
  const compactWire = options?.compactWire === true
  return (input, init) => {
    const nextInit: RequestInit = {
      ...init,
      ...(compactWire ? { headers: withCompactWireHeader(input, init?.headers) } : {}),
      body: projectNativeWireBody(init?.body, `${model.provider}/${model.id}`)
    }
    projectedInits.add(nextInit)
    return activeProxyDispatch.run(true, () => requestFetch(input, nextInit))
  }
}
