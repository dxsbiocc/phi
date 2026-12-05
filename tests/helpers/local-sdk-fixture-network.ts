const localPaths = new Set([
  '/v1/chat/completions',
  '/session/v1/chat/completions',
  '/v1/systemone'
])
const gatewayPaths = new Set(
  ['key', 'none', 'oauth', 'rotate', 'command', 'scope', 'scope-a', 'scope-b'].map(
    (name) => `/${name}/v1/chat/completions`
  )
)

/** A fetch boundary for isolated real SDK fixtures, not a process sandbox. */
export function createLocalSdkFixtureNetwork(
  delegate: typeof fetch,
  gateway = false
): {
  allowLoopbackOrigin(origin: string): void
  fetch: typeof fetch
  deniedRequests(): number
} {
  let origin: string | undefined
  let denied = 0
  return {
    allowLoopbackOrigin(candidate) {
      const parsed = new URL(candidate)
      if (
        origin ||
        (parsed.protocol !== 'http:' && !(gateway && parsed.protocol === 'https:')) ||
        parsed.hostname !== '127.0.0.1' ||
        !parsed.port ||
        candidate !== parsed.origin
      ) {
        throw new Error('Expected a single private fixture origin')
      }
      origin = parsed.origin
    },
    fetch: (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input)
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
      const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : 'follow')
      // Bun permits a per-request proxy. Disallow it rather than letting a supposedly
      // loopback request travel via a proxy or accepting an unexpected redirected request.
      const proxy = (init as (RequestInit & { proxy?: unknown }) | undefined)?.proxy
      if (
        !origin ||
        url.origin !== origin ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        method !== 'POST' ||
        proxy ||
        !(gateway ? gatewayPaths : localPaths).has(url.pathname) ||
        (gateway && redirect !== 'manual')
      ) {
        denied++
        throw new Error('Unexpected SDK fixture network request')
      }
      // The gateway itself owns manual redirect handling. Do not mask a
      // production regression by changing its request or response semantics.
      return gateway ? delegate(input, init) : delegate(input, { ...init, redirect: 'error' })
    }) as typeof fetch,
    deniedRequests: () => denied
  }
}
