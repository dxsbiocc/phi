import { APPROVAL_RECONCILIATION_PROTOCOL_MINOR } from '../../../shared/kernel-protocol'
import { writeAppLog } from '../app-logger'
import type { PhiAgentEvent } from './event-types'
import type { PhiEngine, PhiHostRequestHandler, PhiSessionCreateParams } from './types'
import type {
  ApprovalDeliveryOutcome,
  RoutedSessionDriver,
  RoutedSessionFactory,
  RoutedSessionReconnectInfo,
  RoutedSessionSink
} from './session-routing-engine'

export class RoutedHostRegistry {
  private readonly handlers = new Map<
    string,
    { handler: PhiHostRequestHandler; legacyRemove?: () => void }
  >()
  private readonly syncedFactories = new WeakMap<
    RoutedSessionFactory,
    Map<string, { handler: PhiHostRequestHandler; remove: () => void }>
  >()

  readonly host: PhiEngine['host'] = {
    register: (method, handler) => this.register(method, handler)
  }

  constructor(
    private readonly legacy: PhiEngine['host'],
    private readonly currentFactory: () => RoutedSessionFactory | undefined
  ) {}

  sync(factory: RoutedSessionFactory): void {
    if (!factory.registerHostHandler) return
    let registrations = this.syncedFactories.get(factory)
    if (!registrations) {
      registrations = new Map()
      this.syncedFactories.set(factory, registrations)
    }
    for (const [method, entry] of this.handlers) {
      const current = registrations.get(method)
      if (current?.handler === entry.handler) continue
      current?.remove()
      registrations.set(method, {
        handler: entry.handler,
        remove: factory.registerHostHandler(method, entry.handler)
      })
    }
  }

  registerRouted(method: string, handler: PhiHostRequestHandler): () => void {
    return this.register(method, handler, false)
  }

  private register(
    method: string,
    handler: PhiHostRequestHandler,
    includeLegacy = true
  ): () => void {
    this.handlers.get(method)?.legacyRemove?.()
    const legacyRemove = includeLegacy ? this.legacy.register(method, handler) : undefined
    this.handlers.set(method, { handler, ...(legacyRemove ? { legacyRemove } : {}) })
    const factory = this.currentFactory()
    if (factory) this.sync(factory)
    return () => {
      const current = this.handlers.get(method)
      if (!current || current.handler !== handler) return
      current.legacyRemove?.()
      this.handlers.delete(method)
      const activeFactory = this.currentFactory()
      const registered = activeFactory
        ? this.syncedFactories.get(activeFactory)?.get(method)
        : undefined
      if (registered?.handler === handler) {
        registered.remove()
        this.syncedFactories.get(activeFactory!)?.delete(method)
      }
    }
  }
}

export function observeRouted<T>(listeners: Set<(value: T) => void> | undefined, value: T): void {
  for (const listener of listeners ?? []) {
    try {
      listener(value)
    } catch {
      // One UI observer cannot change session authority.
    }
  }
}

export interface RoutedApprovalOwnerLookup {
  readonly retired: boolean
  readonly driver?: RoutedSessionDriver
}

interface ApprovalOwnerRecord {
  readonly sessionId: string
  readonly kernelInstanceId?: string
  readonly epoch: number
}

interface PendingApprovalDecision {
  readonly sessionId: string
  readonly result: unknown
  readonly decision: 'approved' | 'denied'
  readonly kernelInstanceId?: string
  cancelled: boolean
  reconciling: boolean
  inFlight: boolean
  pendingReconcileInfo?: RoutedSessionReconnectInfo
}

const APPROVAL_TRACKING_LIMIT = 500

export class RoutedApprovalCoordinator {
  private readonly approvalOwners = new Map<string, ApprovalOwnerRecord>()
  private readonly pendingDecisions = new Map<string, PendingApprovalDecision>()
  private readonly settledApprovals = new Set<string>()
  private readonly cancelledApprovals = new Set<string>()
  private readonly reconnectEpochs = new Map<string, number>()

  constructor(
    private readonly lookupOwner: (sessionId: string) => RoutedApprovalOwnerLookup | undefined,
    private readonly emitSessionEvent: (sessionId: string, event: PhiAgentEvent) => void,
    private readonly unknownApprovalError: () => Error,
    private readonly missingRespondError: () => Error
  ) {}

  onEvent(sessionId: string, event: PhiAgentEvent): void {
    if (event.type !== 'interaction_cancelled') return
    const record = event as Record<string, unknown>
    if (record.kind === 'approval' && typeof record.id === 'string' && record.id.length > 0) {
      this.markCancelled(
        record.id,
        sessionId,
        typeof record.reason === 'string' && record.reason ? record.reason : 'interaction_cancelled'
      )
    }
  }

  onApproval(sessionId: string, requestId: string | undefined): boolean {
    if (!requestId) return true
    if (this.settledApprovals.has(requestId)) {
      writeAppLog({
        event: 'approval_routed_suppressed',
        sessionId,
        metadata: { approvalId: requestId, stage: 'routing', reason: 'already_settled' }
      })
      return false
    }
    if (this.cancelledApprovals.has(requestId)) {
      writeAppLog({
        event: 'approval_routed_suppressed',
        sessionId,
        metadata: { approvalId: requestId, stage: 'routing', reason: 'already_cancelled' }
      })
      return false
    }
    if (this.pendingDecisions.has(requestId)) {
      writeAppLog({
        event: 'approval_routed_suppressed',
        sessionId,
        metadata: { approvalId: requestId, stage: 'routing', reason: 'decision_pending' }
      })
      return false
    }
    const kernelInstanceId = this.lookupOwner(sessionId)?.driver?.kernelInstanceId?.()
    const epoch = this.reconnectEpochs.get(sessionId) ?? 0
    this.rememberApprovalOwner(requestId, {
      sessionId,
      ...(kernelInstanceId ? { kernelInstanceId } : {}),
      epoch
    })
    return true
  }

  beginReconnect(sessionId: string): number {
    const current = this.reconnectEpochs.get(sessionId) ?? 0
    this.reconnectEpochs.set(sessionId, current + 1)
    return current
  }

  cancelSessionPendingDecisions(
    sessionId: string,
    reason: string,
    options?: {
      readonly excludeKernelInstanceId?: string
      readonly cancelOpenOwners?: boolean
    }
  ): void {
    const excludeInstanceId = options?.excludeKernelInstanceId
    for (const [requestId, pending] of [...this.pendingDecisions]) {
      if (pending.sessionId !== sessionId) continue
      if (
        excludeInstanceId &&
        pending.kernelInstanceId &&
        pending.kernelInstanceId === excludeInstanceId
      ) {
        continue
      }
      pending.cancelled = true
      this.pendingDecisions.delete(requestId)
      this.approvalOwners.delete(requestId)
      this.rememberBoundedSet(this.cancelledApprovals, requestId)
      writeAppLog({
        event: 'approval_decision_discarded',
        sessionId,
        metadata: { approvalId: requestId, stage: 'reconcile_cancel', reason }
      })
    }
    if (options?.cancelOpenOwners) {
      for (const [requestId, ownerRecord] of [...this.approvalOwners]) {
        if (ownerRecord.sessionId !== sessionId) continue
        if (
          excludeInstanceId &&
          ownerRecord.kernelInstanceId &&
          ownerRecord.kernelInstanceId === excludeInstanceId
        ) {
          continue
        }
        this.markCancelled(requestId, sessionId, reason)
        this.emitSessionEvent(sessionId, {
          type: 'interaction_cancelled',
          kind: 'approval',
          id: requestId,
          sessionId,
          reason
        } as PhiAgentEvent)
      }
    }
  }

  retireSession(sessionId: string): void {
    this.cancelSessionPendingDecisions(sessionId, 'session_retired', { cancelOpenOwners: true })
    this.reconnectEpochs.delete(sessionId)
    for (const [requestId, ownerRecord] of [...this.approvalOwners]) {
      if (ownerRecord.sessionId === sessionId) this.markSettled(requestId)
    }
  }

  onReconnected(sessionId: string, info: RoutedSessionReconnectInfo): void {
    const owner = this.lookupOwner(sessionId)
    if (!owner || owner.retired) return
    if (!info.sameInstance) {
      const staleOpenIds: string[] = []
      for (const [requestId, ownerRecord] of [...this.approvalOwners]) {
        if (ownerRecord.sessionId !== sessionId) continue
        if (
          ownerRecord.kernelInstanceId &&
          info.kernelInstanceId &&
          ownerRecord.kernelInstanceId === info.kernelInstanceId
        ) {
          continue
        }
        if (!this.pendingDecisions.has(requestId)) {
          staleOpenIds.push(requestId)
        }
        this.markCancelled(requestId, sessionId, 'kernel_instance_changed')
      }
      this.cancelSessionPendingDecisions(sessionId, 'kernel_instance_changed', {
        ...(info.kernelInstanceId ? { excludeKernelInstanceId: info.kernelInstanceId } : {})
      })
      for (const requestId of staleOpenIds) {
        this.emitSessionEvent(sessionId, {
          type: 'interaction_cancelled',
          kind: 'approval',
          id: requestId,
          sessionId,
          reason: 'kernel instance changed'
        } as PhiAgentEvent)
      }
      return
    }
    this.dismissStaleOpenApprovalsFromSnapshot(sessionId, info)
    void this.reconcileSession(sessionId, info)
  }

  private dismissStaleOpenApprovalsFromSnapshot(
    sessionId: string,
    info: RoutedSessionReconnectInfo
  ): void {
    if (
      info.protocolMinor < APPROVAL_RECONCILIATION_PROTOCOL_MINOR ||
      info.pendingApprovalIds === undefined
    ) {
      return
    }
    const cutoffEpoch =
      info.snapshotEpoch !== undefined ? info.snapshotEpoch : this.beginReconnect(sessionId)
    const activeSet = new Set(info.pendingApprovalIds)
    for (const [requestId, ownerRecord] of [...this.approvalOwners]) {
      if (ownerRecord.sessionId !== sessionId) continue
      if (ownerRecord.epoch > cutoffEpoch) continue
      if (activeSet.has(requestId) || this.pendingDecisions.has(requestId)) continue
      this.markCancelled(requestId, sessionId, 'snapshot_missing_pending_approval')
      this.emitSessionEvent(sessionId, {
        type: 'interaction_cancelled',
        kind: 'approval',
        id: requestId,
        sessionId,
        reason: 'approval no longer pending on kernel'
      } as PhiAgentEvent)
    }
  }

  private isDecisionBlocked(result: unknown): boolean {
    return Boolean(
      result && typeof result === 'object' && (result as { block?: unknown }).block === true
    )
  }

  private deferDelivery(input: {
    sessionId: string
    requestId: string
    result: unknown
    decision: 'approved' | 'denied'
    kernelInstanceId?: string
    reason: string
  }): void {
    this.rememberPendingDecision(input.requestId, {
      sessionId: input.sessionId,
      result: input.result,
      decision: input.decision,
      ...(input.kernelInstanceId ? { kernelInstanceId: input.kernelInstanceId } : {}),
      cancelled: false,
      reconciling: false,
      inFlight: false
    })
    writeAppLog({
      level: 'warn',
      event: 'approval_delivery_deferred',
      sessionId: input.sessionId,
      metadata: { approvalId: input.requestId, stage: 'delivery', reason: input.reason }
    })
  }

  private resolveRespondTarget(requestId: string):
    | { readonly kind: 'skip' }
    | {
        readonly kind: 'ready'
        readonly sessionId: string
        readonly owner: RoutedApprovalOwnerLookup
        readonly kernelInstanceId?: string
      } {
    if (this.settledApprovals.has(requestId) || this.cancelledApprovals.has(requestId)) {
      return { kind: 'skip' }
    }
    const existing = this.pendingDecisions.get(requestId)
    if (existing && (existing.inFlight || existing.reconciling)) return { kind: 'skip' }
    const ownerRecord = this.approvalOwners.get(requestId)
    if (!ownerRecord) throw this.unknownApprovalError()
    const owner = this.lookupOwner(ownerRecord.sessionId)
    if (!owner || owner.retired) {
      this.markSettled(requestId)
      return { kind: 'skip' }
    }
    const kernelInstanceId = ownerRecord.kernelInstanceId ?? owner.driver?.kernelInstanceId?.()
    return {
      kind: 'ready',
      sessionId: ownerRecord.sessionId,
      owner,
      ...(kernelInstanceId ? { kernelInstanceId } : {})
    }
  }

  async respond(requestId: string, result: unknown): Promise<void> {
    const target = this.resolveRespondTarget(requestId)
    if (target.kind === 'skip') return
    const { sessionId, owner, kernelInstanceId } = target
    const decision: 'approved' | 'denied' = this.isDecisionBlocked(result) ? 'denied' : 'approved'
    if (!owner.driver || !owner.driver.isLive) {
      this.deferDelivery({
        sessionId,
        requestId,
        result,
        decision,
        kernelInstanceId,
        reason: 'driver_not_live'
      })
      return
    }
    if (!owner.driver.respondToolApproval) throw this.missingRespondError()
    const pending: PendingApprovalDecision = {
      sessionId,
      result,
      decision,
      ...(kernelInstanceId ? { kernelInstanceId } : {}),
      cancelled: false,
      reconciling: false,
      inFlight: true
    }
    this.rememberPendingDecision(requestId, pending)
    try {
      const outcome = await owner.driver.respondToolApproval(requestId, result)
      pending.inFlight = false
      this.applyDeliveryOutcome(sessionId, requestId, pending, owner, outcome)
    } catch (error) {
      pending.inFlight = false
      this.pendingDecisions.delete(requestId)
      throw error
    }
  }

  private applyDeliveryOutcome(
    sessionId: string,
    requestId: string,
    pending: PendingApprovalDecision,
    owner: RoutedApprovalOwnerLookup,
    outcome: void | ApprovalDeliveryOutcome
  ): void {
    if (pending.cancelled || this.cancelledApprovals.has(requestId) || owner.retired) {
      this.pendingDecisions.delete(requestId)
      if (!this.cancelledApprovals.has(requestId)) this.markSettled(requestId)
      return
    }
    if (outcome === undefined || outcome.status === 'confirmed') {
      this.markSettled(requestId)
      writeAppLog({
        event: 'approval_delivered',
        sessionId,
        metadata: { approvalId: requestId, stage: 'delivery', reason: 'confirmed' }
      })
      return
    }
    if (outcome.status === 'terminal') {
      this.markSettled(requestId)
      writeAppLog({
        event: 'approval_delivery_terminal',
        sessionId,
        metadata: { approvalId: requestId, stage: 'delivery', reason: outcome.code }
      })
      return
    }
    writeAppLog({
      level: 'warn',
      event: 'approval_delivery_deferred',
      sessionId,
      metadata: { approvalId: requestId, stage: 'delivery', reason: 'transport_transient' }
    })
    this.flushQueuedReconcile(sessionId, requestId, pending)
  }

  private flushQueuedReconcile(
    sessionId: string,
    requestId: string,
    pending: PendingApprovalDecision
  ): void {
    const queuedInfo = pending.pendingReconcileInfo
    if (!queuedInfo) return
    pending.pendingReconcileInfo = undefined
    const owner = this.lookupOwner(sessionId)
    const respond = owner?.driver?.respondToolApproval
    if (!owner || owner.retired || !owner.driver?.isLive || !respond) return
    void this.reconcilePendingDecision({
      sessionId,
      requestId,
      pending,
      owner,
      respond,
      info: queuedInfo
    })
  }

  private async reconcileSession(
    sessionId: string,
    info: RoutedSessionReconnectInfo
  ): Promise<void> {
    const owner = this.lookupOwner(sessionId)
    if (!owner || owner.retired || !owner.driver || !owner.driver.isLive) return
    const respond = owner.driver.respondToolApproval
    if (!respond) return
    const entries = [...this.pendingDecisions].filter(
      ([, pending]) => pending.sessionId === sessionId
    )
    for (const [requestId, pending] of entries) {
      await this.reconcilePendingDecision({ sessionId, requestId, pending, owner, respond, info })
    }
  }

  private async reconcilePendingDecision(context: {
    sessionId: string
    requestId: string
    pending: PendingApprovalDecision
    owner: RoutedApprovalOwnerLookup
    respond: NonNullable<RoutedSessionDriver['respondToolApproval']>
    info: RoutedSessionReconnectInfo
  }): Promise<void> {
    const { sessionId, requestId, pending, owner, respond, info } = context
    if (
      pending.cancelled ||
      this.cancelledApprovals.has(requestId) ||
      this.settledApprovals.has(requestId)
    ) {
      this.pendingDecisions.delete(requestId)
      return
    }
    if (
      pending.kernelInstanceId &&
      info.kernelInstanceId &&
      pending.kernelInstanceId !== info.kernelInstanceId
    ) {
      this.markCancelled(requestId, sessionId, 'kernel_instance_mismatch')
      return
    }
    if (pending.inFlight || pending.reconciling) {
      pending.pendingReconcileInfo = info
      return
    }
    if (!owner.driver) return
    pending.reconciling = true
    writeAppLog({
      event: 'approval_reconcile_attempt',
      sessionId,
      metadata: {
        approvalId: requestId,
        stage: 'reconcile',
        reason: 'same_instance_reconnect',
        protocolMinor: info.protocolMinor
      }
    })
    try {
      const outcome = await respond.call(owner.driver, requestId, pending.result)
      pending.reconciling = false
      this.applyReconcileOutcome({ sessionId, requestId, pending, owner, info, outcome })
    } catch {
      pending.reconciling = false
      writeAppLog({
        level: 'warn',
        event: 'approval_reconcile_failed',
        sessionId,
        metadata: { approvalId: requestId, stage: 'reconcile', reason: 'unexpected_error' }
      })
    }
  }

  private applyReconcileOutcome(context: {
    sessionId: string
    requestId: string
    pending: PendingApprovalDecision
    owner: RoutedApprovalOwnerLookup
    info: RoutedSessionReconnectInfo
    outcome: void | ApprovalDeliveryOutcome
  }): void {
    const { sessionId, requestId, pending, owner, info, outcome } = context
    if (pending.cancelled || this.cancelledApprovals.has(requestId) || owner.retired) {
      this.pendingDecisions.delete(requestId)
      return
    }
    if (outcome === undefined || outcome.status === 'confirmed') {
      this.markSettled(requestId)
      writeAppLog({
        event: 'approval_reconcile_settled',
        sessionId,
        metadata: { approvalId: requestId, stage: 'reconcile', reason: 'confirmed' }
      })
      return
    }
    if (outcome.status === 'terminal') {
      this.markSettled(requestId)
      const legacyUnconfirmed =
        outcome.code === 'DUPLICATE_REQUEST' &&
        info.protocolMinor < APPROVAL_RECONCILIATION_PROTOCOL_MINOR
      writeAppLog({
        ...(legacyUnconfirmed ? { level: 'warn' as const } : {}),
        event: 'approval_reconcile_settled',
        sessionId,
        metadata: {
          approvalId: requestId,
          stage: 'reconcile',
          reason: legacyUnconfirmed ? 'legacy_duplicate_unconfirmed' : outcome.code
        }
      })
      return
    }
    writeAppLog({
      level: 'warn',
      event: 'approval_reconcile_deferred',
      sessionId,
      metadata: { approvalId: requestId, stage: 'reconcile', reason: 'transport_transient' }
    })
    this.flushQueuedReconcile(sessionId, requestId, pending)
  }

  private markSettled(requestId: string): void {
    this.pendingDecisions.delete(requestId)
    this.approvalOwners.delete(requestId)
    this.rememberBoundedSet(this.settledApprovals, requestId)
  }

  private markCancelled(requestId: string, sessionId: string, reason: string): void {
    const pending = this.pendingDecisions.get(requestId)
    if (pending) {
      pending.cancelled = true
      this.pendingDecisions.delete(requestId)
    }
    this.approvalOwners.delete(requestId)
    this.rememberBoundedSet(this.cancelledApprovals, requestId)
    writeAppLog({
      event: 'approval_cancelled_routed',
      sessionId,
      metadata: { approvalId: requestId, stage: 'cancelled', reason }
    })
  }

  private rememberBoundedSet(target: Set<string>, value: string): void {
    target.delete(value)
    target.add(value)
    if (target.size > APPROVAL_TRACKING_LIMIT) {
      const oldest = target.values().next().value
      if (oldest !== undefined) target.delete(oldest)
    }
  }

  private rememberApprovalOwner(requestId: string, record: ApprovalOwnerRecord): void {
    this.approvalOwners.delete(requestId)
    this.approvalOwners.set(requestId, record)
    if (this.approvalOwners.size > APPROVAL_TRACKING_LIMIT) {
      const oldest = this.approvalOwners.keys().next().value
      if (oldest !== undefined) {
        this.approvalOwners.delete(oldest)
        this.pendingDecisions.delete(oldest)
      }
    }
  }

  private rememberPendingDecision(requestId: string, decision: PendingApprovalDecision): void {
    this.pendingDecisions.delete(requestId)
    this.pendingDecisions.set(requestId, decision)
    if (this.pendingDecisions.size > APPROVAL_TRACKING_LIMIT) {
      const oldest = this.pendingDecisions.keys().next().value
      if (oldest !== undefined) this.pendingDecisions.delete(oldest)
    }
  }
}

export function createRoutedSink(input: {
  params: PhiSessionCreateParams
  live(): boolean
  events: Map<string, Set<(value: import('./event-types').PhiAgentEvent) => void>>
  states: Map<string, Set<(value: unknown) => void>>
  approvals: Map<string, Set<(value: unknown) => void>>
  onEvent?: (event: import('./event-types').PhiAgentEvent) => void
  onApproval?: (requestId: string | undefined, request: unknown) => boolean
  onBeginReconnect?: () => number
  onReconnected?: (info: RoutedSessionReconnectInfo) => void
  onInterrupted?: (error: Error) => void
}): RoutedSessionSink {
  const id = input.params.sessionId
  return {
    event: (event) => {
      if (!input.live()) return
      input.onEvent?.(event)
      observeRouted(input.events.get(id), event)
    },
    state: (state) => {
      if (input.live()) observeRouted(input.states.get(id), state)
    },
    approval: (request) => {
      if (!input.live()) return
      const requestId =
        request && typeof request === 'object' && 'requestId' in request
          ? String((request as { requestId: unknown }).requestId)
          : undefined
      if (input.onApproval && !input.onApproval(requestId, request)) return
      observeRouted(input.approvals.get(id), request)
    },
    beginReconnect: () => (input.live() ? (input.onBeginReconnect?.() ?? 0) : 0),
    reconnected: (info) => {
      if (!input.live()) return
      input.onReconnected?.(info)
    },
    interrupted: (error) => {
      if (!input.live()) return
      input.onInterrupted?.(error)
    }
  }
}
