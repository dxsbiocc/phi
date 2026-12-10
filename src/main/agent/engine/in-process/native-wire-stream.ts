import { AsyncLocalStorage } from 'node:async_hooks'
import type { Api, Model } from '@oh-my-pi/pi-ai'
import { projectNativeWireBody } from '../phi-extension/lib/rpc-native-wire'
import { PHI_STREAM_WIRE_COMPACT_V1, PHI_STREAM_WIRE_HEADER } from './pi-native-compact-wire'

export interface NativeWireProjectionOptions {
  readonly compactWire?: boolean
  readonly onCompactWireNegotiated?: (negotiated: boolean) => void
}

const MAX_SKELETON_BLOCKS = 4096
const SKELETON_TOOL_CALL_OPTIONAL_FIELDS = [
  'thoughtSignature',
  'intent',
  'customWireName',
  'providerMetadata'
] as const

const COMPACT_MID_STREAM_TYPES = new Set([
  'text_start',
  'text_delta',
  'text_end',
  'thinking_start',
  'thinking_delta',
  'thinking_end',
  'toolcall_start',
  'toolcall_delta',
  'toolcall_end',
  'image_end'
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isValidSkeletonIndex(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value < MAX_SKELETON_BLOCKS
  )
}

function createSkeletonPartial(model: Model<Api>): Record<string, unknown> {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason: 'stop',
    timestamp: Date.now()
  }
}

function setSkeletonBlock(
  content: Array<Record<string, unknown>>,
  index: number,
  block: Record<string, unknown>
): void {
  for (let i = 0; i < index; i += 1) {
    if (content[i] === undefined) {
      content[i] = { type: 'redactedThinking', data: '' }
    }
  }
  content[index] = block
}

function buildSkeletonToolCall(event: Record<string, unknown>): Record<string, unknown> {
  const source = isPlainRecord(event.toolCall) ? event.toolCall : undefined
  const stub: Record<string, unknown> = {
    type: 'toolCall',
    id: typeof source?.id === 'string' ? source.id : typeof event.id === 'string' ? event.id : '',
    name:
      typeof source?.name === 'string'
        ? source.name
        : typeof event.toolName === 'string'
          ? event.toolName
          : typeof event.name === 'string'
            ? event.name
            : '',
    arguments: {}
  }
  if (source) {
    for (const field of SKELETON_TOOL_CALL_OPTIONAL_FIELDS) {
      if (source[field] !== undefined) stub[field] = source[field]
    }
  }
  return stub
}

function updateSkeletonText(
  content: Array<Record<string, unknown>>,
  index: number,
  type: string,
  event: Record<string, unknown>
): void {
  let block = content[index]
  if (type === 'text_start' || block?.type !== 'text') {
    block = { type: 'text', text: '' }
    setSkeletonBlock(content, index, block)
  }
  if (typeof event.contentSignature === 'string') {
    block.textSignature = event.contentSignature
  }
}

function updateSkeletonThinking(
  content: Array<Record<string, unknown>>,
  index: number,
  type: string,
  event: Record<string, unknown>
): void {
  let block = content[index]
  if (type === 'thinking_start' || block?.type !== 'thinking') {
    block = { type: 'thinking', thinking: '' }
    setSkeletonBlock(content, index, block)
  }
  if (typeof event.contentSignature === 'string') block.thinkingSignature = event.contentSignature
  if (typeof event.itemId === 'string') block.itemId = event.itemId
  if (typeof event.summary === 'boolean') block.summary = event.summary
}

function updateSkeletonToolCall(
  content: Array<Record<string, unknown>>,
  index: number,
  type: string,
  event: Record<string, unknown>
): void {
  if (type === 'toolcall_start' || content[index]?.type !== 'toolCall') {
    setSkeletonBlock(content, index, buildSkeletonToolCall(event))
  }
}

function resolveSkeletonIndex(
  content: Array<Record<string, unknown>>,
  rawIndex: unknown
): number | undefined {
  if (rawIndex === undefined)
    return content.length < MAX_SKELETON_BLOCKS ? content.length : undefined
  return isValidSkeletonIndex(rawIndex) ? rawIndex : undefined
}

function updateSkeletonForCompactEvent(
  event: Record<string, unknown>,
  state: { partial: Record<string, unknown> }
): Record<string, unknown> {
  const type = typeof event.type === 'string' ? event.type : ''
  if (type === 'start') {
    state.partial = isPlainRecord(event.partial)
      ? { ...state.partial, ...event.partial, content: [] }
      : { ...state.partial, content: [] }
    return event.partial === undefined ? { ...event, partial: state.partial } : event
  }
  if (event.partial !== undefined || !COMPACT_MID_STREAM_TYPES.has(type)) {
    return event
  }

  const content = state.partial.content as Array<Record<string, unknown>>
  const index = resolveSkeletonIndex(content, event.contentIndex)
  if (index === undefined) return { ...event, partial: state.partial }

  if (type.startsWith('text_')) {
    updateSkeletonText(content, index, type, event)
  } else if (type.startsWith('thinking_')) {
    updateSkeletonThinking(content, index, type, event)
  } else if (type.startsWith('toolcall_')) {
    updateSkeletonToolCall(content, index, type, event)
  } else if (type === 'image_end') {
    setSkeletonBlock(content, index, { type: 'redactedThinking', data: '' })
    if (!isPlainRecord(event.content) && isPlainRecord(event.image)) {
      return { ...event, content: event.image, partial: state.partial }
    }
  }

  return { ...event, partial: state.partial }
}

function inflateCompactSseBlock(
  block: string,
  state: { partial: Record<string, unknown> }
): string {
  const lines = block.split('\n')
  const nonDataLines: string[] = []
  const dataLines: string[] = []
  for (const line of lines) {
    if (line.startsWith('data:')) {
      const value = line.slice(5)
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value)
    } else if (line.length > 0) {
      nonDataLines.push(line)
    }
  }
  if (dataLines.length === 0) return `${block}\n\n`
  const payload = dataLines.join('\n')
  if (payload.trim() === '[DONE]') return `${block}\n\n`
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return `${block}\n\n`
  }
  if (!isPlainRecord(parsed)) return `${block}\n\n`
  const inflated = updateSkeletonForCompactEvent(parsed, state)
  if (inflated === parsed) return `${block}\n\n`
  const prefix = nonDataLines.length > 0 ? `${nonDataLines.join('\n')}\n` : ''
  return `${prefix}data: ${JSON.stringify(inflated)}\n\n`
}

function popLastChar(parts: string[]): string {
  while (parts.length > 0) {
    const last = parts[parts.length - 1]
    if (last.length > 1) {
      parts[parts.length - 1] = last.slice(0, -1)
      break
    }
    parts.pop()
    if (last.length === 1) break
  }
  const tail = parts[parts.length - 1]
  return tail && tail.length > 0 ? tail[tail.length - 1] : ''
}

function flushPendingSseBlock(
  parts: string[],
  state: { partial: Record<string, unknown> },
  encoder: TextEncoder,
  controller: TransformStreamDefaultController<Uint8Array>
): void {
  if (parts.length === 0) return
  const block = parts.length === 1 ? parts[0] : parts.join('')
  parts.length = 0
  if (block.length > 0) {
    controller.enqueue(encoder.encode(inflateCompactSseBlock(block, state)))
  }
}

/**
 * Inflates a `compact-v1` pi-native SSE byte stream in-process with an O(1)-size
 * metadata-only `partial` skeleton before `streamPiNative` and OMP's
 * `wrapLeakedThinkingStream` parse it. This keeps SSH wire traffic O(n) while
 * preventing `event.partial.content` crashes on non-exempt proxy base URLs.
 *
 * Uses chunked `pendingParts` buffering so even multi-megabyte single SSE frames
 * (e.g. `image_end` or large `done`) stay strictly O(n) without rope flattening.
 */
export function inflateCompactPiNativeSseStream(
  body: ReadableStream<Uint8Array>,
  model: Model<Api>
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder('utf-8')
  const encoder = new TextEncoder()
  const state = { partial: createSkeletonPartial(model) }
  const pendingParts: string[] = []
  let trailingChar = ''

  const pushDecoded = (
    decoded: string,
    controller: TransformStreamDefaultController<Uint8Array>
  ): void => {
    if (decoded.length === 0) return
    let normalized = decoded.replace(/\r\n/g, '\n')
    if (trailingChar === '\r' && normalized.startsWith('\n')) {
      trailingChar = popLastChar(pendingParts)
    }
    if (trailingChar === '\n' && normalized.startsWith('\n')) {
      trailingChar = popLastChar(pendingParts)
      flushPendingSseBlock(pendingParts, state, encoder, controller)
      trailingChar = ''
      normalized = normalized.slice(1)
    }
    let offset = 0
    let boundary = normalized.indexOf('\n\n', offset)
    while (boundary !== -1) {
      const slice = normalized.slice(offset, boundary)
      if (slice.length > 0) pendingParts.push(slice)
      flushPendingSseBlock(pendingParts, state, encoder, controller)
      trailingChar = ''
      offset = boundary + 2
      boundary = normalized.indexOf('\n\n', offset)
    }
    const rest = offset === 0 ? normalized : normalized.slice(offset)
    if (rest.length > 0) {
      pendingParts.push(rest)
      trailingChar = rest[rest.length - 1]
    }
  }

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pushDecoded(decoder.decode(chunk, { stream: true }), controller)
    },
    flush(controller) {
      pushDecoded(decoder.decode(), controller)
      if (pendingParts.length > 0) {
        const block = pendingParts.length === 1 ? pendingParts[0] : pendingParts.join('')
        pendingParts.length = 0
        trailingChar = ''
        if (block.trim().length > 0) {
          controller.enqueue(encoder.encode(inflateCompactSseBlock(block, state)))
        }
      }
    }
  })

  return body.pipeThrough(transform)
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
  if (!compactWire) {
    return (input, init) => {
      const nextInit: RequestInit = {
        ...init,
        body: projectNativeWireBody(init?.body, `${model.provider}/${model.id}`)
      }
      projectedInits.add(nextInit)
      return activeProxyDispatch.run(true, () => requestFetch(input, nextInit))
    }
  }
  return async (input, init) => {
    const nextInit: RequestInit = {
      ...init,
      headers: withCompactWireHeader(input, init?.headers),
      body: projectNativeWireBody(init?.body, `${model.provider}/${model.id}`)
    }
    projectedInits.add(nextInit)
    const response = await activeProxyDispatch.run(true, () => requestFetch(input, nextInit))
    if (
      response.ok &&
      response.body &&
      response.headers.get(PHI_STREAM_WIRE_HEADER)?.trim().toLowerCase() ===
        PHI_STREAM_WIRE_COMPACT_V1
    ) {
      options?.onCompactWireNegotiated?.(true)
      return new Response(inflateCompactPiNativeSseStream(response.body, model), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers
      })
    }
    options?.onCompactWireNegotiated?.(false)
    return response
  }
}
