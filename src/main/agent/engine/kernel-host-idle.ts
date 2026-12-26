import type { JsonValue, KernelEventFrame } from '../../../shared/kernel-protocol'
import type { ToolPolicySnapshot } from '../../../shared/tool-policy'
import type { KernelRequestOptions } from './kernel-client'
import { KernelExecutionHost } from './kernel-execution-host'
import {
  KernelEngineError,
  enqueueEarlySessionEvent,
  record,
  sessionOpenParams,
  stringValue,
  type KernelSessionClient,
  type KernelSessionFactoryOptions,
  type SessionBinding
} from './kernel-session-support'

export const DEFAULT_IDLE_HOST_TTL_MS = 5 * 60 * 1000

export class IdleHostCloser {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly ttlMs: number

  constructor(
    rawTtlMs: number | undefined,
    private readonly isIdle: (hostKey: string) => boolean,
    private readonly onCloseHost: (hostKey: string) => void
  ) {
    this.ttlMs =
      rawTtlMs === undefined
        ? DEFAULT_IDLE_HOST_TTL_MS
        : Number.isFinite(rawTtlMs) && rawTtlMs > 0
          ? Math.floor(rawTtlMs)
          : 0
  }

  cancel(hostKey: string): void {
    const timer = this.timers.get(hostKey)
    if (!timer) return
    clearTimeout(timer)
    this.timers.delete(hostKey)
  }

  schedule(hostKey: string): void {
    if (this.ttlMs <= 0 || this.timers.has(hostKey) || !this.isIdle(hostKey)) return
    const timer = setTimeout(() => {
      this.timers.delete(hostKey)
      if (!this.isIdle(hostKey)) return
      this.onCloseHost(hostKey)
    }, this.ttlMs)
    timer.unref?.()
    this.timers.set(hostKey, timer)
  }

  clearAll(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }
}

export function resolveKernelHistoryOpen(
  path: string,
  findSession: (phiSessionId: string) =>
    | {
        cwd: string
        projectLocation?: { kind?: string }
        kernelRuntimeRef?: unknown
        runtimeRef?: unknown
      }
    | null
    | undefined
): { cwd?: string; sessionFile?: string } | undefined {
  const prefix = 'phi-session:'
  if (!path.startsWith(prefix)) return undefined
  const manifest = findSession(path.slice(prefix.length))
  if (!manifest) return undefined
  if (
    manifest.projectLocation?.kind === 'ssh' &&
    !manifest.kernelRuntimeRef &&
    !manifest.runtimeRef
  ) {
    throw new KernelEngineError('CAPABILITY_UNAVAILABLE', 'Legacy SSH sessions remain read-only.', {
      reason: 'legacy_ssh_read_only',
      action: 'reopen'
    })
  }
  return { cwd: manifest.cwd, sessionFile: path }
}

export function clearHostEarlyEvents<TEntry extends { host: { key: string } }>(
  earlyEvents: Map<string, TEntry[]>,
  hostKey: string
): void {
  for (const [sessionId, entries] of earlyEvents) {
    const remaining = entries.filter((entry) => entry.host.key !== hostKey)
    if (remaining.length === 0) earlyEvents.delete(sessionId)
    else if (remaining.length !== entries.length) earlyEvents.set(sessionId, remaining)
  }
}

export function bufferHostEarlyEvent<TEntry extends { readonly event: KernelEventFrame }>(
  earlyEvents: Map<string, TEntry[]>,
  sessionId: string,
  entry: TEntry,
  maxSessions: number
): void {
  if (!earlyEvents.has(sessionId) && earlyEvents.size >= maxSessions) {
    const oldest = earlyEvents.keys().next().value
    if (oldest !== undefined) earlyEvents.delete(oldest)
  }
  const pending = earlyEvents.get(sessionId) ?? []
  enqueueEarlySessionEvent(pending, entry)
  earlyEvents.set(sessionId, pending)
}

export async function openPersistentKernelSession(
  client: KernelSessionClient,
  sessionId: string,
  resources: JsonValue,
  requestOptions: KernelRequestOptions | undefined,
  policySnapshot?: ToolPolicySnapshot
): Promise<void> {
  const opened = record(
    await client.request(
      'session.open',
      sessionOpenParams(sessionId, resources, policySnapshot),
      {},
      requestOptions
    )
  )
  if (stringValue(opened?.sessionId) !== sessionId) {
    throw new TypeError('Kernel opened a different persistent session.')
  }
}

export function createKernelHostForParams(
  params: { agentDir: string; remoteProject?: { location: { hostProfileId: string } } },
  hosts: Map<string, KernelExecutionHost>,
  cancelIdleClose: (key: string) => void,
  factory: ConstructorParameters<typeof KernelExecutionHost>[1],
  options: KernelSessionFactoryOptions
): KernelExecutionHost {
  const remote = params.remoteProject
  const key = remote ? `ssh:${remote.location.hostProfileId}` : `local:${params.agentDir}`
  cancelIdleClose(key)
  const existing = hosts.get(key)
  if (existing && !existing.isSuperseded) return existing
  if (existing) {
    hosts.delete(key)
    void existing.close().catch(() => undefined)
  }
  const launcher = remote ? options.launchRemote : options.launchLocal
  if (!launcher) {
    throw new Error(`Kernel launcher is unavailable for ${remote ? 'remote' : 'local'}.`)
  }
  const host = new KernelExecutionHost(key, factory, launcher, {
    reconnectMaxAttempts: options.reconnectMaxAttempts,
    reconnectBackoffMs: options.reconnectBackoffMs,
    sleep: options.sleep,
    rpcTimeouts: options.rpcTimeouts,
    earlyCompletionLimit: options.earlyCompletionLimit
  })
  hosts.set(key, host)
  return host
}

export function hasActiveHostSessions(
  bindings: Iterable<SessionBinding>,
  hostKey: string
): boolean {
  for (const binding of bindings) {
    if (
      binding.hostKey === hostKey &&
      !binding.disposed &&
      (binding.activeAgentRuns > 0 ||
        binding.pendingHostRunId !== undefined ||
        (binding.pendingApprovalIds?.size ?? 0) > 0)
    ) {
      return true
    }
  }
  return false
}

export function collectRemoteProjectIds(
  bindings: Iterable<SessionBinding>,
  hostKey: string
): string[] {
  const projectIds = new Set<string>()
  for (const binding of bindings) {
    if (binding.hostKey !== hostKey || binding.disposed) continue
    const projectId = binding.params.remoteProject?.projectId
    if (projectId) projectIds.add(projectId)
  }
  return [...projectIds]
}

export function interruptHostBindings(
  bindings: Iterable<SessionBinding>,
  hostKey: string,
  error: Error
): string[] {
  const projectIds = new Set<string>()
  for (const binding of bindings) {
    if (binding.hostKey !== hostKey || binding.disposed) continue
    const projectId = binding.params.remoteProject?.projectId
    if (projectId) projectIds.add(projectId)
    binding.streamingAccumulator?.reset()
    binding.pendingApprovalIds?.clear()
    if (binding.onInterrupt) binding.onInterrupt(error)
    else binding.sink.interrupted?.(error)
  }
  return [...projectIds]
}

export async function reclaimSupersededKernelHost<TEntry extends { host: { key: string } }>(
  hosts: Map<string, KernelExecutionHost>,
  idleHostCloser: IdleHostCloser,
  earlyEvents: Map<string, TEntry[]>,
  hostKey: string
): Promise<boolean> {
  const host = hosts.get(hostKey)
  if (!host?.isSuperseded) return false
  idleHostCloser.cancel(hostKey)
  hosts.delete(hostKey)
  clearHostEarlyEvents(earlyEvents, hostKey)
  await host.close().catch(() => undefined)
  return true
}
