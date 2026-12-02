import { request } from 'node:http'

export type JupyterEndpoint = {
  url: string
  token?: string
  port?: number
  runtimeId?: string
}

const READY_PROBE_TIMEOUT_MS = 500
const JUPYTER_LOCAL_URL_PATTERN = /https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/[^\s'"]*/gi

export function sanitizeJupyterMessage(text: string): string {
  return text.replace(/([?&]token=)[^\s&'"]+/gi, '$1<redacted>').slice(0, 500)
}

export function defaultServerIdentityProbe(url: string): Promise<boolean> {
  // Jupyter Server always exposes GET /api/status returning a small JSON
  // object (e.g. {"started": "...", "kernels": 0, ...}). Anything else
  // listening on the port won't answer that shape, so this is a cheap way to
  // tell "a Jupyter Server is already here" apart from "something unrelated
  // is squatting on our port."
  return new Promise((resolve) => {
    const target = new URL('/api/status', url)
    const probe = request(
      target,
      { method: 'GET', timeout: READY_PROBE_TIMEOUT_MS },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
            resolve(
              Boolean(
                body &&
                typeof body === 'object' &&
                !Array.isArray(body) &&
                'started' in (body as Record<string, unknown>)
              )
            )
          } catch {
            resolve(false)
          }
        })
        response.on('error', () => resolve(false))
      }
    )
    probe.on('timeout', () => {
      probe.destroy()
      resolve(false)
    })
    probe.on('error', () => resolve(false))
    probe.end()
  })
}

export function extractJupyterEndpoint(
  text: string,
  expectedPort?: number
): JupyterEndpoint | null {
  for (const [candidate] of text.matchAll(JUPYTER_LOCAL_URL_PATTERN)) {
    try {
      const url = new URL(candidate)
      const port = Number(url.port)
      if (expectedPort !== undefined && port !== expectedPort) continue
      const token = url.searchParams.get('token') ?? undefined
      url.searchParams.delete('token')
      // Jupyter is launched with ServerApp.ip=127.0.0.1, so avoid a separate
      // localhost lookup when the banner spells it that way.
      url.hostname = '127.0.0.1'
      return { url: url.toString(), token, port }
    } catch {
      // A malformed log fragment is not a server endpoint.
    }
  }
  return null
}
