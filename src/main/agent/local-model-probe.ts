import type { CustomProviderDiscoveryType } from '../../shared/customProviderTypes'
import {
  listRemovedLocalProviders,
  listSavedCustomProviderConfigs,
  saveCustomProviderConfig
} from './custom-providers'
import { getPhiAgentDir } from './runtime-paths'

export interface LocalModelProbeTarget {
  readonly providerId: 'llama.cpp' | 'ollama' | 'lm-studio' | 'vllm'
  readonly baseUrl: string
  readonly probeUrls: readonly string[]
  readonly discoveryType: CustomProviderDiscoveryType
}

export const DEFAULT_LOCAL_MODEL_PROBE_TARGETS: readonly LocalModelProbeTarget[] = [
  {
    providerId: 'llama.cpp',
    baseUrl: 'http://127.0.0.1:8080/v1',
    probeUrls: [
      'http://127.0.0.1:8080/v1/models',
      'http://localhost:8080/v1/models',
      'http://127.0.0.1:8080/models'
    ],
    discoveryType: 'llama.cpp'
  },
  {
    providerId: 'ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    probeUrls: [
      'http://127.0.0.1:11434/v1/models',
      'http://localhost:11434/v1/models',
      'http://127.0.0.1:11434/api/tags'
    ],
    discoveryType: 'ollama'
  },
  {
    providerId: 'lm-studio',
    baseUrl: 'http://127.0.0.1:1234/v1',
    probeUrls: ['http://127.0.0.1:1234/v1/models', 'http://localhost:1234/v1/models'],
    discoveryType: 'lm-studio'
  },
  {
    providerId: 'vllm',
    baseUrl: 'http://127.0.0.1:8000/v1',
    probeUrls: ['http://127.0.0.1:8000/v1/models', 'http://localhost:8000/v1/models'],
    discoveryType: 'openai-models-list'
  }
]

const DEFAULT_PROBE_TIMEOUT_MS = 800

function hasDiscoveredModelsPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false
  const record = payload as Record<string, unknown>
  if (Array.isArray(record.data)) {
    return record.data.some(
      (entry) =>
        Boolean(entry) &&
        typeof entry === 'object' &&
        typeof (entry as Record<string, unknown>).id === 'string' &&
        ((entry as Record<string, unknown>).id as string).trim().length > 0
    )
  }
  if (Array.isArray(record.models)) {
    return record.models.length > 0
  }
  return false
}

async function probeUrlOnce(
  url: string,
  fetchImpl: typeof globalThis.fetch,
  timeoutMs: number
): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'omit',
      signal: controller.signal
    })
    if (!response.ok) return false
    const payload: unknown = await response.json()
    return hasDiscoveredModelsPayload(payload)
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

async function probeTarget(
  target: LocalModelProbeTarget,
  fetchImpl: typeof globalThis.fetch,
  timeoutMs: number
): Promise<string | undefined> {
  for (const probeUrl of target.probeUrls) {
    if (await probeUrlOnce(probeUrl, fetchImpl, timeoutMs)) {
      try {
        const parsed = new URL(probeUrl)
        return `${parsed.protocol}//${parsed.host}/v1`
      } catch {
        return target.baseUrl
      }
    }
  }
  return undefined
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

function loopbackOriginKey(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    const hostname = parsed.hostname.toLowerCase()
    if (!LOOPBACK_HOSTS.has(hostname)) return undefined
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
    return `${parsed.protocol}//loopback:${port}`
  } catch {
    return undefined
  }
}

function shouldProbeTarget(
  target: LocalModelProbeTarget,
  saved: ReadonlyMap<string, unknown>,
  removed: ReadonlySet<string>,
  coveredLoopbackOrigins: ReadonlySet<string>
): boolean {
  if (saved.has(target.providerId) || removed.has(target.providerId)) return false
  const targetOrigin = loopbackOriginKey(target.baseUrl)
  if (targetOrigin && coveredLoopbackOrigins.has(targetOrigin)) return false
  return true
}

function collectCoveredLoopbackOrigins(
  saved: ReadonlyMap<string, { baseUrl: string }>
): Set<string> {
  const covered = new Set<string>()
  for (const config of saved.values()) {
    const origin = loopbackOriginKey(config.baseUrl)
    if (origin) covered.add(origin)
  }
  return covered
}

export async function probeRunningLocalModelServers(options?: {
  agentDir?: string
  fetch?: typeof globalThis.fetch
  timeoutMs?: number
  targets?: readonly LocalModelProbeTarget[]
  /** When true (explicit user Refresh), re-probes previously removed local providers too. */
  includeRemoved?: boolean
}): Promise<string[]> {
  if (!options?.fetch && process.env.NODE_TEST_CONTEXT) return []
  const agentDir = options?.agentDir || getPhiAgentDir()
  const fetchImpl = options?.fetch ?? globalThis.fetch
  const timeoutMs = options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const targets = options?.targets ?? DEFAULT_LOCAL_MODEL_PROBE_TARGETS
  const saved = listSavedCustomProviderConfigs(agentDir)
  const coveredLoopbackOrigins = collectCoveredLoopbackOrigins(saved)
  const removed = options?.includeRemoved ? new Set<string>() : listRemovedLocalProviders(agentDir)
  const candidates = targets.filter((target) =>
    shouldProbeTarget(target, saved, removed, coveredLoopbackOrigins)
  )
  if (candidates.length === 0) return []

  const results = await Promise.all(
    candidates.map(async (target) => ({
      target,
      detectedBaseUrl: await probeTarget(target, fetchImpl, timeoutMs)
    }))
  )
  return results.flatMap(({ target, detectedBaseUrl }) => {
    if (!detectedBaseUrl) return []
    saveCustomProviderConfig(
      {
        providerId: target.providerId,
        baseUrl: detectedBaseUrl,
        api: 'openai-completions',
        discoveryType: target.discoveryType
      },
      agentDir
    )
    return [target.providerId]
  })
}
