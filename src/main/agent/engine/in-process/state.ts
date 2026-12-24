import { type CreateAgentSessionResult } from '@oh-my-pi/pi-coding-agent'
import type { discoverCustomMcpOAuthEndpoints } from '../mcp/featured-mcp-auth'
import type { MCPManager } from '../mcp/omp-mcp'
import type { OwnedStdioTransportScope } from '../mcp/owned-stdio-transports'
import { type EnvironmentLease } from '../../envs/leases'
import { type RemoteMcpGuardState, type RemoteMcpProfilePolicy } from '../../mcp/remote-mcp-policy'
import type { readCustomRemoteMcpConnector } from '../../mcp-connectors'
import type { BrowserTextVault } from '../../browser/browser-text-vault'
import type { AgentRunFn, AgentRunRegistry } from '../../agents/registry'
import type { PlanStepsToolResult } from '../../plan/plan-review-mode'
import type { RuntimeContext } from './common'
import type { DefaultResourceLoader } from './session-factory'
import type { SessionResourceSnapshot } from './session-resource-input'
import type { PhiAgentDefinition } from '../../agents/definition'
import type { KernelPlanRuntime } from './kernel-services'
import type { CapabilityActivationController } from './capability-activation'

export type RemoteMcpAccess = {
  localProjectAnchor: string
  projectPolicy?: RemoteMcpProfilePolicy
  state?: RemoteMcpGuardState
}

export type SessionEntry = {
  result: CreateAgentSessionResult
  agentDir: string
  context?: RuntimeContext
  /** The runs of this session's specialist agents; stopped with the session. */
  agentRuns?: AgentRunRegistry
  /** Every configured specialist, including host-only orchestration agents. */
  agentRunners?: ReadonlyMap<string, AgentRunFn>
  /** Names of custom tools declared with read-only approval, retained in plan mode. */
  readOnlyToolNames?: ReadonlySet<string>
  /** Present only while structured plan review is active. */
  planStepsProposal?: (input: unknown) => Promise<PlanStepsToolResult>
  /** Stops telling the main process about those runs (used when the session goes away). */
  stopAgentRunNotices?: () => void
  /** Stops projecting OMP-native task children into durable read-only cards. */
  stopNativeTaskRunNotices?: () => void
  /** Disposes session-scoped model proxy routes and tunnel route listeners. */
  stopModelAccessSync?: () => void
  /** Disposes session-scoped managed-first bash/powershell shim directory. */
  disposeManagedShims?: () => void
  /** Kernel fact publisher; the legacy desktop worker does not install it. */
  stopKernelAgentRunNotices?: () => void
  /** Kernel-owned plan service used after the host supplies only the review decision. */
  kernelPlanRuntime?: KernelPlanRuntime
  browserTextVault?: BrowserTextVault
  /** Cancellation scope of the prompt currently running in this ordinary session. */
  activePromptAbort?: AbortController
  activeHostRunId?: string
  mcpLeases?: Map<string, EnvironmentLease>
  ownedMcpManager?: MCPManager
  ownedStdioTransports?: Map<string, OwnedStdioTransportScope>
  closeDesktopMcp?: () => Promise<void>
  capabilityController?: CapabilityActivationController
  resourceLoader?: DefaultResourceLoader
  resourceSnapshot?: SessionResourceSnapshot
  applyResourceReload?: (params: unknown) => void
  reloadScriptTools?: () => Promise<void>
  reloadAgents?: (
    definitions: PhiAgentDefinition[]
  ) => Promise<
    | { applied: true; added: string[]; updated?: string[]; removed?: string[] }
    | { applied: false; reason: 'requires_session_refresh'; changed: string[] }
  >
  remoteMcpAccess?: RemoteMcpAccess
  executionHost?: 'local' | 'ssh'
  mcpEgressAuthorized?: boolean
  remoteTargetHostId?: string
  /** In-flight detached process/container cleanups started by session aborts; awaited on dispose. */
  pendingProcessCleanups?: Set<Promise<unknown>>
  disposing?: boolean
}

export const MAX_CACHED_CONTEXTS = 16
export const MAX_MCP_USAGE_CACHE_ENTRIES = 64

export class BoundedLruMap<K, V> extends Map<K, V> {
  constructor(readonly maxEntries: number) {
    super()
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new Error('BoundedLruMap maxEntries must be a positive integer')
    }
  }

  override get(key: K): V | undefined {
    if (!super.has(key)) return undefined
    const value = super.get(key)
    super.delete(key)
    super.set(key, value as V)
    return value
  }

  override set(key: K, value: V): this {
    if (super.has(key)) super.delete(key)
    super.set(key, value)
    while (this.size > this.maxEntries) {
      const oldest = this.keys().next()
      if (oldest.done) break
      super.delete(oldest.value)
    }
    return this
  }
}

export class BoundedWeakLruCache<K extends object, V> {
  private readonly values = new WeakMap<K, V>()
  private readonly refs = new WeakMap<K, WeakRef<K>>()
  private readonly order = new Set<WeakRef<K>>()

  constructor(readonly maxEntries: number) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new Error('BoundedWeakLruCache maxEntries must be a positive integer')
    }
  }

  get(key: K): V | undefined {
    if (!this.values.has(key)) return undefined
    const value = this.values.get(key)
    this.touch(key)
    return value
  }

  has(key: K): boolean {
    return this.values.has(key)
  }

  set(key: K, value: V): this {
    this.values.set(key, value)
    this.touch(key)
    this.pruneAndEvict()
    return this
  }

  delete(key: K): boolean {
    const ref = this.refs.get(key)
    if (ref) {
      this.order.delete(ref)
      this.refs.delete(key)
    }
    return this.values.delete(key)
  }

  clear(): void {
    for (const ref of this.order) {
      const key = ref.deref()
      if (key) {
        this.values.delete(key)
        this.refs.delete(key)
      }
    }
    this.order.clear()
  }

  get size(): number {
    this.pruneDeadRefs()
    return this.order.size
  }

  private touch(key: K): void {
    let ref = this.refs.get(key)
    if (ref) {
      this.order.delete(ref)
    } else {
      ref = new WeakRef(key)
      this.refs.set(key, ref)
    }
    this.order.add(ref)
  }

  private pruneDeadRefs(): void {
    for (const ref of this.order) {
      if (ref.deref() === undefined) this.order.delete(ref)
    }
  }

  private pruneAndEvict(): void {
    if (this.order.size <= this.maxEntries) return
    this.pruneDeadRefs()
    for (const ref of this.order) {
      if (this.order.size <= this.maxEntries) break
      this.order.delete(ref)
      const key = ref.deref()
      if (key) {
        this.values.delete(key)
        this.refs.delete(key)
      }
    }
  }
}

export const contexts = new BoundedLruMap<string, Promise<RuntimeContext>>(MAX_CACHED_CONTEXTS)

export const sessions = new Map<string, SessionEntry>()

export type WorkerAgentSession = CreateAgentSessionResult['session']

export type RuntimeThinkingLevel = Parameters<WorkerAgentSession['setThinkingLevel']>[0]

export type ToolSchema = WorkerAgentSession['agent']['state']['tools'][number]

export type McpUsageCacheEntry = {
  tokenizer: WorkerAgentSession['agent']['tokenizer']
  directTools: ToolSchema[]
  deferredTools: ToolSchema[]
  directTokens: number
  deferredTokens: number
}

export const mcpUsageCache = new BoundedWeakLruCache<WorkerAgentSession, McpUsageCacheEntry>(
  MAX_MCP_USAGE_CACHE_ENTRIES
)

export const pendingHostRequests = new Map<
  string,
  {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
  }
>()

export type PendingToolApprovalScope = {
  sessionId: string
  agentRunId?: string
}

export const pendingToolApprovals = new Map<string, (result: unknown) => void>()

export const pendingToolApprovalScopes = new Map<string, PendingToolApprovalScope>()

export const pendingAuthPrompts = new Map<
  string,
  {
    resolve: (value: string) => void
    reject: (error: Error) => void
  }
>()

export const featuredAuthAbort = new Map<string, AbortController>()

export const pendingCustomMcpAuth = new Map<
  string,
  {
    attemptId: string
    connector: ReturnType<typeof readCustomRemoteMcpConnector>
    cancel: AbortController
    endpoints?: Awaited<ReturnType<typeof discoverCustomMcpOAuthEndpoints>>
  }
>()
