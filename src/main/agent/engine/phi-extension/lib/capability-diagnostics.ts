/**
 * Lightweight, non-blocking, in-memory structured capability observability
 * (§6.2 of docs/design/first-class-capability-primitives.zh-CN.md).
 *
 * Pure TypeScript module inside `phi-extension/lib`: zero Node/Electron/OMP
 * imports, zero disk I/O, zero network calls, and strict fault isolation so
 * telemetry can never throw or disrupt production execution.
 */

export const DEFAULT_CAPABILITY_DIAGNOSTICS_MAX_EVENTS = 200

export interface PromptRenderDiagnosticEvent {
  readonly kind: 'prompt_render'
  readonly timestampMs: number
  readonly revision: number
  readonly cacheHit: boolean
  readonly renderMs: number
  readonly capabilitiesChars: number
  readonly activeMcpCount: number
  readonly deferredMcpCount: number
  readonly unavailableMcpCount: number
}

export interface CapabilityMutationDiagnosticEvent {
  readonly kind: 'capability_mutation'
  readonly timestampMs: number
  readonly op: 'activate' | 'syncDesktop' | 'syncLeased'
  readonly activatedCount: number
  readonly deferredDueToCapCount: number
  readonly skippedCount: number
  readonly rolledBack: boolean
}

export interface CapabilitySearchDiagnosticEvent {
  readonly kind: 'capability_search'
  readonly timestampMs: number
  readonly queryLen: number
  readonly type: string
  readonly totalMs: number
  readonly localHitCount: number
  readonly catalogHitCount: number
  readonly officialTimedOut: boolean
  readonly usedBm25Index: boolean
}

export interface ScientificAuditBoundaryDiagnosticEvent {
  readonly kind: 'scientific_audit_boundary'
  readonly timestampMs: number
  readonly agentRunId?: string
  readonly writeEditBlockedCount: number
  readonly scratchDir: string
  readonly workspaceDriftDetected: boolean
}

export interface TaskDiscoveryDiagnosticEvent {
  readonly kind: 'task_discovery'
  readonly timestampMs: number
  readonly contextKey: string
  readonly catalogGeneration: string
  readonly mode: 'shadow' | 'inject'
  readonly retrievedCount: number
  readonly deliveredCount: number
  readonly truncatedCount: number
  readonly deliveredIds: readonly string[]
  readonly durationMs: number
}

export interface TaskDecisionDiagnosticEvent {
  readonly kind: 'task_decision'
  readonly timestampMs: number
  readonly role: string
  readonly selectedMethod: string
  readonly candidateIds: readonly string[]
  readonly skippedHighRankedReason?: string
  readonly nextAcceptanceAssertion?: string
  readonly verifiedByRuntime: boolean
}

export type CapabilityDiagnosticEvent =
  | PromptRenderDiagnosticEvent
  | CapabilityMutationDiagnosticEvent
  | CapabilitySearchDiagnosticEvent
  | ScientificAuditBoundaryDiagnosticEvent
  | TaskDiscoveryDiagnosticEvent
  | TaskDecisionDiagnosticEvent

export type CapabilityDiagnosticInput =
  | (Omit<PromptRenderDiagnosticEvent, 'timestampMs'> & { timestampMs?: number })
  | (Omit<CapabilityMutationDiagnosticEvent, 'timestampMs'> & { timestampMs?: number })
  | (Omit<CapabilitySearchDiagnosticEvent, 'timestampMs'> & { timestampMs?: number })
  | (Omit<ScientificAuditBoundaryDiagnosticEvent, 'timestampMs'> & { timestampMs?: number })
  | (Omit<TaskDiscoveryDiagnosticEvent, 'timestampMs'> & { timestampMs?: number })
  | (Omit<TaskDecisionDiagnosticEvent, 'timestampMs'> & { timestampMs?: number })

export interface CapabilityDiagnosticsSummary {
  readonly totalEvents: number
  readonly promptRenders: number
  readonly promptCacheHits: number
  readonly promptCacheHitRate: number
  readonly maxPromptRenderMs: number
  readonly capabilityMutations: number
  readonly mutationRollbacks: number
  readonly totalActivatedMcp: number
  readonly totalDeferredDueToCap: number
  readonly capabilitySearches: number
  readonly avgSearchMs: number
  readonly maxSearchMs: number
  readonly officialTimeouts: number
  readonly bm25IndexedSearches: number
  readonly auditRuns: number
  readonly totalAuditWriteEditBlocked: number
  readonly auditWorkspaceDrifts: number
  readonly taskDiscoveries: number
  readonly avgDiscoveryMs: number
  readonly maxDiscoveryMs: number
  readonly taskDecisions: number
}

export interface CapabilityDiagnosticsCollectorOptions {
  readonly maxEvents?: number
  readonly onEvent?: (event: CapabilityDiagnosticEvent) => void
}

export interface CapabilityDiagnosticsCollector {
  readonly maxEvents: number
  record(event: CapabilityDiagnosticInput): void
  snapshot(): CapabilityDiagnosticEvent[]
  clear(): void
  summary(): CapabilityDiagnosticsSummary
}

const boundPerfNow: () => number = (() => {
  const perf = (globalThis as { performance?: { now?: () => number } }).performance
  return typeof perf?.now === 'function' ? () => perf.now!() : Date.now
})()

const anchorEpochMs = Date.now()
const anchorPerfMs = boundPerfNow()
let cachedFastEpochMs = anchorEpochMs
let fastEpochSampleCounter = 0

/** High-resolution monotonic timestamp in ms, falling back to `Date.now()`. */
export function nowHighResMs(): number {
  return boundPerfNow()
}

function fastEpochTimestampMs(): number {
  if ((fastEpochSampleCounter++ & 63) === 0) {
    cachedFastEpochMs = anchorEpochMs + Math.max(0, Math.floor(boundPerfNow() - anchorPerfMs))
  }
  return cachedFastEpochMs
}

function normalizeCapacity(maxEvents: number | undefined): number {
  if (typeof maxEvents !== 'number' || !Number.isFinite(maxEvents)) {
    return DEFAULT_CAPABILITY_DIAGNOSTICS_MAX_EVENTS
  }
  return Math.max(1, Math.floor(maxEvents))
}

function summarizeDiagnosticEvents(
  forEachEvent: (visitor: (event: CapabilityDiagnosticEvent) => void) => void,
  count: number
): CapabilityDiagnosticsSummary {
  let promptRenders = 0
  let promptCacheHits = 0
  let maxPromptRenderMs = 0
  let capabilityMutations = 0
  let mutationRollbacks = 0
  let totalActivatedMcp = 0
  let totalDeferredDueToCap = 0
  let capabilitySearches = 0
  let totalSearchMs = 0
  let maxSearchMs = 0
  let officialTimeouts = 0
  let bm25IndexedSearches = 0
  let auditRuns = 0
  let totalAuditWriteEditBlocked = 0
  let auditWorkspaceDrifts = 0
  let taskDiscoveries = 0
  let totalDiscoveryMs = 0
  let maxDiscoveryMs = 0
  let taskDecisions = 0

  forEachEvent((event) => {
    switch (event.kind) {
      case 'prompt_render':
        promptRenders += 1
        if (event.cacheHit) promptCacheHits += 1
        if (event.renderMs > maxPromptRenderMs) maxPromptRenderMs = event.renderMs
        break
      case 'capability_mutation':
        capabilityMutations += 1
        if (event.rolledBack) mutationRollbacks += 1
        totalActivatedMcp += event.activatedCount
        totalDeferredDueToCap += event.deferredDueToCapCount
        break
      case 'capability_search':
        capabilitySearches += 1
        totalSearchMs += event.totalMs
        if (event.totalMs > maxSearchMs) maxSearchMs = event.totalMs
        if (event.officialTimedOut) officialTimeouts += 1
        if (event.usedBm25Index) bm25IndexedSearches += 1
        break
      case 'scientific_audit_boundary':
        auditRuns += 1
        totalAuditWriteEditBlocked += event.writeEditBlockedCount
        if (event.workspaceDriftDetected) auditWorkspaceDrifts += 1
        break
      case 'task_discovery':
        taskDiscoveries += 1
        totalDiscoveryMs += event.durationMs
        if (event.durationMs > maxDiscoveryMs) maxDiscoveryMs = event.durationMs
        break
      case 'task_decision':
        taskDecisions += 1
        break
    }
  })

  return {
    totalEvents: count,
    promptRenders,
    promptCacheHits,
    promptCacheHitRate: promptRenders > 0 ? promptCacheHits / promptRenders : 0,
    maxPromptRenderMs,
    capabilityMutations,
    mutationRollbacks,
    totalActivatedMcp,
    totalDeferredDueToCap,
    capabilitySearches,
    avgSearchMs: capabilitySearches > 0 ? totalSearchMs / capabilitySearches : 0,
    maxSearchMs,
    officialTimeouts,
    bm25IndexedSearches,
    auditRuns,
    totalAuditWriteEditBlocked,
    auditWorkspaceDrifts,
    taskDiscoveries,
    avgDiscoveryMs: taskDiscoveries > 0 ? totalDiscoveryMs / taskDiscoveries : 0,
    maxDiscoveryMs,
    taskDecisions
  }
}

export function createCapabilityDiagnosticsCollector(
  options?: CapabilityDiagnosticsCollectorOptions
): CapabilityDiagnosticsCollector {
  const capacity = normalizeCapacity(options?.maxEvents)
  const onEvent = options?.onEvent
  const buffer = new Array<CapabilityDiagnosticEvent | undefined>(capacity)
  let writeIndex = 0
  let count = 0

  function forEachEvent(visitor: (event: CapabilityDiagnosticEvent) => void): void {
    if (count === 0) return
    const start = count < capacity ? 0 : writeIndex
    for (let i = 0; i < count; i += 1) {
      const event = buffer[(start + i) % capacity]
      if (event) visitor(event)
    }
  }

  return {
    maxEvents: capacity,

    record(event: CapabilityDiagnosticInput): void {
      try {
        const stamped = event as CapabilityDiagnosticEvent & { timestampMs: number }
        stamped.timestampMs = fastEpochTimestampMs()
        buffer[writeIndex] = stamped
        const nextIdx = writeIndex + 1
        writeIndex = nextIdx === capacity ? 0 : nextIdx
        if (count < capacity) {
          count += 1
        }
        if (onEvent) {
          try {
            onEvent(stamped)
          } catch {
            // Fault-isolated: observer failures must never impact callers.
          }
        }
      } catch {
        // Fault-isolated: telemetry must never throw.
      }
    },

    snapshot(): CapabilityDiagnosticEvent[] {
      const result: CapabilityDiagnosticEvent[] = []
      forEachEvent((event) => {
        result.push(event)
      })
      return result
    },

    clear(): void {
      buffer.fill(undefined)
      writeIndex = 0
      count = 0
    },

    summary(): CapabilityDiagnosticsSummary {
      return summarizeDiagnosticEvents(forEachEvent, count)
    }
  }
}

const defaultCapabilityDiagnostics = createCapabilityDiagnosticsCollector()

export function getDefaultCapabilityDiagnostics(): CapabilityDiagnosticsCollector {
  return defaultCapabilityDiagnostics
}

export function recordCapabilityDiagnostic(
  event: CapabilityDiagnosticInput,
  collector: CapabilityDiagnosticsCollector = defaultCapabilityDiagnostics
): void {
  try {
    collector.record(event)
  } catch {
    // Fault-isolated: telemetry must never disrupt production execution.
  }
}
