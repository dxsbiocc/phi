/** A fetch boundary for the isolated availability SDK child, not a process sandbox. */
export function createLocalSdkFixtureNetwork(delegate: typeof fetch): {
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
        parsed.protocol !== 'http:' ||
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
        (url.pathname !== '/v1/chat/completions' && url.pathname !== '/v1/systemone')
      ) {
        denied++
        throw new Error('Unexpected SDK fixture network request')
      }
      return delegate(input, { ...init, redirect: 'error' })
    }) as typeof fetch,
    deniedRequests: () => denied
  }
}
