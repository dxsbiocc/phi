import type { ModelRegistry } from '@oh-my-pi/pi-coding-agent'
import type { AuthStorage } from '@oh-my-pi/pi-ai'
import { isRecord } from '../../../../shared/guards'
import type { PhiAuth } from '../types'

export type UnknownRecord = Record<string, unknown>

export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type ProjectResourceName = 'extensions' | 'prompts' | 'skills' | 'themes'

export type RuntimeContext = {
  agentDir: string
  auth: PhiAuth
  authStorage: AuthStorage
  modelRegistry: ModelRegistry
  requestFetch?: typeof globalThis.fetch
  cursorBaseUrl?: () => string | undefined
  waitUntilReady?: (signal?: AbortSignal) => Promise<unknown>
  onModelAccessChange?: (listener: () => void) => () => void
}

export type RuntimeModel = NonNullable<ReturnType<ModelRegistry['find']>>

export type WorkerPromptOptions = {
  images?: Array<{ type: 'image'; data: string; mimeType: string }>
  expandPromptTemplates?: boolean
  synthetic?: boolean
  userInitiated?: boolean
  skipCompactionCheck?: boolean
}

export type IncomingRequest = {
  id: string
  method: string
  params?: unknown
}

export type HostResponse =
  | {
      type: 'hostResponse'
      id: string
      ok: true
      result?: unknown
    }
  | {
      type: 'hostResponse'
      id: string
      ok: false
      error: string
      stack?: string
    }

export type HostRequestContext = {
  originSessionId?: string
  agentRunId?: string
  toolCallId?: string
}

export type RuntimeModelSummary = {
  provider: string
  id: string
  name: string
  reasoning: boolean
  supportsImages: boolean
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>
  cursorRichRoutes?: true
  isProviderDefault?: true
  isRecommended?: true
}

export { isRecord }

export function stringValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

export function stringArrayValue(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const strings = value.filter((item): item is string => typeof item === 'string')
  return strings.length > 0 ? strings : undefined
}

export function booleanValue(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function isJsonPrimitiveFast(value: unknown): boolean {
  if (value === null) return true
  const t = typeof value
  if (t === 'string' || t === 'boolean') return true
  return t === 'number' && Number.isFinite(value as number)
}

function tryFastClonePlainJson(value: unknown, depth: number): unknown {
  if (isJsonPrimitiveFast(value)) return value
  if (typeof value === 'number') return null
  if (typeof value === 'bigint') return value.toString()
  if (depth <= 0 || typeof value !== 'object' || value === null) return undefined
  if (Array.isArray(value)) {
    if (value.length > 32 || 'toJSON' in (value as unknown as Record<string, unknown>)) {
      return undefined
    }
    const copy = new Array<unknown>(value.length)
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i]
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        copy[i] = null
        continue
      }
      const cloned = tryFastClonePlainJson(item, depth - 1)
      if (cloned === undefined) return undefined
      copy[i] = cloned
    }
    return copy
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return undefined
  if ('toJSON' in (value as Record<string, unknown>)) return undefined
  const keys = Object.keys(value)
  if (keys.length > 24) return undefined
  const out: Record<string, unknown> = {}
  const record = value as Record<string, unknown>
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]
    const prop = record[key]
    if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') {
      continue
    }
    const cloned = tryFastClonePlainJson(prop, depth - 1)
    if (cloned === undefined) return undefined
    out[key] = cloned
  }
  return out
}

function jsonSafeReplacer(_key: string, item: unknown): unknown {
  if (typeof item === 'bigint') return item.toString()
  if (typeof item === 'function') return undefined
  return item
}

export function toJsonSafe(value: unknown): unknown {
  const fast = tryFastClonePlainJson(value, 3)
  if (fast !== undefined) return fast
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return JSON.parse(JSON.stringify(value, jsonSafeReplacer))
  }
}

export function sessionHasPendingAsyncWork(
  session:
    | {
        asyncJobManager?: {
          getRunningJobs?: () => readonly unknown[]
          hasPendingDeliveries?: () => boolean
        }
        hasWakeAfterTurn?: () => boolean
      }
    | undefined
): boolean {
  if (!session) return false
  const manager = session.asyncJobManager
  if (
    manager &&
    typeof manager.getRunningJobs === 'function' &&
    manager.getRunningJobs().length > 0
  )
    return true
  if (
    manager &&
    typeof manager.hasPendingDeliveries === 'function' &&
    manager.hasPendingDeliveries()
  )
    return true
  return session.hasWakeAfterTurn?.() === true
}

export function toOmpTodoPhases(
  phases: Array<{
    name: string
    tasks: Array<{
      content: string
      status: 'pending' | 'in_progress' | 'completed' | 'abandoned' | 'blocked'
      blocker?: string
    }>
  }>
): Array<{
  name: string
  tasks: Array<{
    content: string
    status: 'pending' | 'in_progress' | 'completed' | 'abandoned'
    details?: string
  }>
}> {
  return phases.map((phase) => ({
    name: phase.name,
    tasks: phase.tasks.map((task) => ({
      content: task.content,
      status: task.status === 'blocked' ? 'pending' : task.status,
      ...(task.status === 'blocked'
        ? { details: task.blocker ? `Blocked: ${task.blocker}` : 'Blocked' }
        : {})
    }))
  }))
}

export function formatDisabledCredentialCause(cause: string): string {
  return cause
    .replace(/^oauth refresh failed:\s*(?:(?:OAuth)?Error:\s*)?/i, '')
    .trim()
    .slice(0, 512)
}

export function collectLatestDisabledCauses(
  rows: readonly { provider: string; cause: string; disabledAtMs?: number }[],
  providerFilter?: string
): Map<string, string> {
  const latest = new Map<string, { cause: string; disabledAtMs: number }>()
  for (const row of rows) {
    if (providerFilter && row.provider !== providerFilter) continue
    const formatted = formatDisabledCredentialCause(row.cause)
    if (!formatted) continue
    const ts = typeof row.disabledAtMs === 'number' ? row.disabledAtMs : 0
    const existing = latest.get(row.provider)
    if (!existing || ts >= existing.disabledAtMs) {
      latest.set(row.provider, { cause: formatted, disabledAtMs: ts })
    }
  }
  return new Map([...latest.entries()].map(([id, entry]) => [id, entry.cause]))
}
