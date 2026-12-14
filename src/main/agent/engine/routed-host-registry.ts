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
  delivered: boolean
}

interface PendingApprovalDecision {
  readonly sessionId: string
  readonly result: unknown
  readonly decision: 'approved' | 'denied'
  readonly kernelInstanceId?: string
  cancelled: boolean
  reconciling: boolean
  inFlight: boolean
  inFlightPromise?: Promise<void>
  reconcilingPromise?: Promise<void>
  pendingReconcileInfo?: RoutedSessionReconnectInfo
}

const APPROVAL_TRACKING_LIMIT = 500

export class RoutedApprovalCoordinator {
  private readonly approvalOwners = new Map<string, ApprovalOwnerRecord>()
  private readonly pendingDecisions = new Map<string, PendingApprovalDecision>()
  private readonly bufferedApprovals = new Map<string, Map<string, unknown>>()
  private readonly settledApprovals = new Set<string>()
  private readonly cancelledApprovals = new Set<string>()
  private readonly retiredApprovals = new Set<string>()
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

  private approvalSuppressionReason(
    sessionId: string,
    requestId: string,
    existingOwner: ApprovalOwnerRecord | undefined
  ): string | undefined {
    if (this.settledApprovals.has(requestId)) return 'already_settled'
    if (this.cancelledApprovals.has(requestId)) return 'already_cancelled'
    if (this.pendingDecisions.has(requestId)) return 'decision_pending'
    if (existingOwner?.sessionId === sessionId && existingOwner.delivered) {
      return 'already_delivered'
    }
    return undefined
  }

  onApproval(sessionId: string, requestId: string | undefined, delivered = true): boolean {
    if (!requestId) return true
    const existingOwner = this.approvalOwners.get(requestId)
    const suppressedReason = this.approvalSuppressionReason(sessionId, requestId, existingOwner)
    if (suppressedReason) {
      writeAppLog({
        event: 'approval_routed_suppressed',
        sessionId,
        metadata: { approvalId: requestId, stage: 'routing', reason: suppressedReason }
      })
      return false
    }
    if (existingOwner && existingOwner.sessionId !== sessionId) {
      this.removeBufferedApproval(existingOwner.sessionId, requestId)
    }
    const kernelInstanceId = this.lookupOwner(sessionId)?.driver?.kernelInstanceId?.()
    const epoch = this.reconnectEpochs.get(sessionId) ?? 0
    this.retiredApprovals.delete(requestId)
    this.rememberApprovalOwner(requestId, {
      sessionId,
      ...(kernelInstanceId ? { kernelInstanceId } : {}),
      epoch,
      delivered
    })
    return true
  }

  deliverOrBufferApproval(
    sessionId: string,
    requestId: string | undefined,
    request: unknown,
    listeners: Set<(value: unknown) => void> | undefined
  ): void {
    const hasListeners = Boolean(listeners && listeners.size > 0)
    if (!this.onApproval(sessionId, requestId, hasListeners)) return
    if (hasListeners) {
      if (requestId) this.removeBufferedApproval(sessionId, requestId)
      observeRouted(listeners, request)
      return
    }
    if (!requestId) return
    this.bufferApproval(sessionId, requestId, request)
  }

  flushBufferedApprovals(sessionId: string, listener: (request: unknown) => void): void {
    const pending = this.bufferedApprovals.get(sessionId)
    if (!pending || pending.size === 0) return
    const entries = [...pending.entries()]
    this.bufferedApprovals.delete(sessionId)
    for (const [requestId, request] of entries) {
      if (
        this.settledApprovals.has(requestId) ||
        this.cancelledApprovals.has(requestId) ||
        this.pendingDecisions.has(requestId)
      ) {
        continue
      }
      const ownerRecord = this.approvalOwners.get(requestId)
      if (!ownerRecord || ownerRecord.sessionId !== sessionId || ownerRecord.delivered) continue
      ownerRecord.delivered = true
      try {
        listener(request)
      } catch {
        // One UI observer cannot change session authority.
      }
    }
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
      readonly retireInsteadOfCancel?: boolean
    }
  ): void {
    const excludeInstanceId = options?.excludeKernelInstanceId
    const retireLocally = options?.retireInsteadOfCancel === true || reason === 'host_interrupted'
    const targetSet = retireLocally ? this.retiredApprovals : this.cancelledApprovals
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
      this.removeBufferedApproval(sessionId, requestId)
      this.rememberBoundedSet(targetSet, requestId)
      writeAppLog({
        event: 'approval_decision_discarded',
        sessionId,
        metadata: { approvalId: requestId, stage: 'reconcile_cancel', reason }
      })
    }
    if (options?.cancelOpenOwners) {
      this.cancelOpenSessionOwners(sessionId, reason, excludeInstanceId, retireLocally)
    }
  }

  private cancelOpenSessionOwners(
    sessionId: string,
    reason: string,
    excludeInstanceId: string | undefined,
    retireLocally: boolean
  ): void {
    for (const [requestId, ownerRecord] of [...this.approvalOwners]) {
      if (ownerRecord.sessionId !== sessionId) continue
      if (
        excludeInstanceId &&
        ownerRecord.kernelInstanceId &&
        ownerRecord.kernelInstanceId === excludeInstanceId
      ) {
        continue
      }
      if (retireLocally) {
        this.approvalOwners.delete(requestId)
        this.removeBufferedApproval(sessionId, requestId)
        this.rememberBoundedSet(this.retiredApprovals, requestId)
      } else {
        this.markCancelled(requestId, sessionId, reason)
      }
      this.emitSessionEvent(sessionId, {
        type: 'interaction_cancelled',
        kind: 'approval',
        id: requestId,
        sessionId,
        reason
      } as PhiAgentEvent)
    }
  }

  retireSession(sessionId: string): void {
    for (const [requestId, pending] of [...this.pendingDecisions]) {
      if (pending.sessionId !== sessionId) continue
      pending.cancelled = true
      this.pendingDecisions.delete(requestId)
      this.approvalOwners.delete(requestId)
      this.removeBufferedApproval(sessionId, requestId)
      this.rememberBoundedSet(this.retiredApprovals, requestId)
      writeAppLog({
        event: 'approval_decision_discarded',
        sessionId,
        metadata: { approvalId: requestId, stage: 'reconcile_cancel', reason: 'session_retired' }
      })
    }
    for (const [requestId, ownerRecord] of [...this.approvalOwners]) {
      if (ownerRecord.sessionId !== sessionId) continue
      this.approvalOwners.delete(requestId)
      this.removeBufferedApproval(sessionId, requestId)
      this.rememberBoundedSet(this.retiredApprovals, requestId)
      this.emitSessionEvent(sessionId, {
        type: 'interaction_cancelled',
        kind: 'approval',
        id: requestId,
        sessionId,
        reason: 'session_retired'
      } as PhiAgentEvent)
    }
    this.bufferedApprovals.delete(sessionId)
    this.reconnectEpochs.delete(sessionId)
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
    if (!ownerRecord) {
      if (this.retiredApprovals.has(requestId)) return { kind: 'skip' }
      throw this.unknownApprovalError()
    }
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
    let settleInFlight!: () => void
    const inFlightPromise = new Promise<void>((resolve) => {
      settleInFlight = resolve
    })
    const pending: PendingApprovalDecision = {
      sessionId,
      result,
      decision,
      ...(kernelInstanceId ? { kernelInstanceId } : {}),
      cancelled: false,
      reconciling: false,
      inFlight: true,
      inFlightPromise
    }
    this.rememberPendingDecision(requestId, pending)
    try {
      const outcome = await owner.driver.respondToolApproval(requestId, result)
      pending.inFlight = false
      pending.inFlightPromise = undefined
      this.applyDeliveryOutcome(sessionId, requestId, pending, owner, outcome)
    } catch (error) {
      pending.inFlight = false
      pending.inFlightPromise = undefined
      this.pendingDecisions.delete(requestId)
      throw error
    } finally {
      settleInFlight()
    }
  }

  private isKernelSettledOutcome(outcome: void | ApprovalDeliveryOutcome): boolean {
    if (outcome === undefined || outcome.status === 'confirmed') return true
    return outcome.status === 'terminal' && outcome.reason !== 'session_disposed_or_interrupted'
  }

  private finalizeRetiredDelivery(
    sessionId: string,
    requestId: string,
    outcome: void | ApprovalDeliveryOutcome
  ): void {
    this.pendingDecisions.delete(requestId)
    if (this.cancelledApprovals.has(requestId)) return
    if (this.isKernelSettledOutcome(outcome)) {
      this.markSettled(requestId)
      return
    }
    // Transient or local-detach failure did NOT settle the approval on the kernel;
    // record in retiredApprovals (not settledApprovals) so reopening can still surface it.
    if (this.approvalOwners.get(requestId)?.sessionId === sessionId) {
      this.approvalOwners.delete(requestId)
    }
    this.removeBufferedApproval(sessionId, requestId)
    this.rememberBoundedSet(this.retiredApprovals, requestId)
  }

  private applyDeliveryOutcome(
    sessionId: string,
    requestId: string,
    pending: PendingApprovalDecision,
    owner: RoutedApprovalOwnerLookup,
    outcome: void | ApprovalDeliveryOutcome
  ): void {
    if (pending.cancelled || this.cancelledApprovals.has(requestId) || owner.retired) {
      this.finalizeRetiredDelivery(sessionId, requestId, outcome)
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

  private resolveBeforePolicyRespond(
    owner: RoutedApprovalOwnerLookup,
    deliver?: (requestId: string, result: unknown) => Promise<ApprovalDeliveryOutcome>
  ): NonNullable<RoutedSessionDriver['respondToolApproval']> | undefined {
    if (deliver) return deliver
    const driver = owner.driver
    if (!driver || !driver.isLive || !driver.respondToolApproval) return undefined
    return (requestId, result) => driver.respondToolApproval!(requestId, result)
  }

  private isDecisionActiveForReconcile(
    requestId: string,
    pending: PendingApprovalDecision
  ): boolean {
    return (
      !pending.cancelled &&
      !this.cancelledApprovals.has(requestId) &&
      !this.settledApprovals.has(requestId) &&
      this.pendingDecisions.has(requestId)
    )
  }

  private hasUndeliveredDecisions(sessionId: string): boolean {
    for (const pending of this.pendingDecisions.values()) {
      if (pending.sessionId === sessionId && !pending.cancelled) return true
    }
    return false
  }

  private async waitForActiveDelivery(pending: PendingApprovalDecision): Promise<void> {
    while (
      (pending.inFlight && pending.inFlightPromise) ||
      (pending.reconciling && pending.reconcilingPromise)
    ) {
      const wait = pending.inFlight ? pending.inFlightPromise : pending.reconcilingPromise
      if (!wait) break
      await wait.catch(() => undefined)
    }
  }

  async reconcileBeforePolicySync(
    sessionId: string,
    info: RoutedSessionReconnectInfo,
    deliver?: (requestId: string, result: unknown) => Promise<ApprovalDeliveryOutcome>
  ): Promise<boolean> {
    if (!info.sameInstance) return true
    const owner = this.lookupOwner(sessionId)
    if (!owner || owner.retired) return true
    const respond = this.resolveBeforePolicyRespond(owner, deliver)
    if (!respond) return true

    const attempted = new Set<string>()
    for (;;) {
      const entries = [...this.pendingDecisions].filter(
        ([requestId, pending]) => pending.sessionId === sessionId && !attempted.has(requestId)
      )
      if (entries.length === 0) break
      for (const [requestId, pending] of entries) {
        attempted.add(requestId)
        await this.waitForActiveDelivery(pending)
        if (!this.isDecisionActiveForReconcile(requestId, pending)) continue
        await this.reconcilePendingDecision({
          sessionId,
          requestId,
          pending,
          owner,
          respond,
          info,
          useDirectDeliver: Boolean(deliver)
        })
      }
    }

    return !this.hasUndeliveredDecisions(sessionId)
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
    useDirectDeliver?: boolean
  }): Promise<void> {
    const { sessionId, requestId, pending, owner, respond, info, useDirectDeliver } = context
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
    if (!useDirectDeliver && !owner.driver) return
    let settleReconciling!: () => void
    const reconcilingPromise = new Promise<void>((resolve) => {
      settleReconciling = resolve
    })
    pending.reconciling = true
    pending.reconcilingPromise = reconcilingPromise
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
      const outcome = useDirectDeliver
        ? await respond(requestId, pending.result)
        : await respond.call(owner.driver, requestId, pending.result)
      pending.reconciling = false
      pending.reconcilingPromise = undefined
      this.applyReconcileOutcome({ sessionId, requestId, pending, owner, info, outcome })
    } catch {
      pending.reconciling = false
      pending.reconcilingPromise = undefined
      writeAppLog({
        level: 'warn',
        event: 'approval_reconcile_failed',
        sessionId,
        metadata: { approvalId: requestId, stage: 'reconcile', reason: 'unexpected_error' }
      })
    } finally {
      settleReconciling()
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
      this.finalizeRetiredDelivery(sessionId, requestId, outcome)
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
    const sessionId =
      this.approvalOwners.get(requestId)?.sessionId ??
      this.pendingDecisions.get(requestId)?.sessionId
    this.pendingDecisions.delete(requestId)
    this.approvalOwners.delete(requestId)
    if (sessionId) this.removeBufferedApproval(sessionId, requestId)
    this.rememberBoundedSet(this.settledApprovals, requestId)
  }

  private markCancelled(requestId: string, sessionId: string, reason: string): void {
    const pending = this.pendingDecisions.get(requestId)
    if (pending) {
      pending.cancelled = true
      this.pendingDecisions.delete(requestId)
    }
    this.approvalOwners.delete(requestId)
    this.removeBufferedApproval(sessionId, requestId)
    this.rememberBoundedSet(this.cancelledApprovals, requestId)
    writeAppLog({
      event: 'approval_cancelled_routed',
      sessionId,
      metadata: { approvalId: requestId, stage: 'cancelled', reason }
    })
  }

  private bufferApproval(sessionId: string, requestId: string, request: unknown): void {
    let entries = this.bufferedApprovals.get(sessionId)
    if (!entries) {
      entries = new Map()
      this.bufferedApprovals.set(sessionId, entries)
    }
    // Keyed by approvalId so duplicate replays before listener attach collapse to one entry.
    if (entries.has(requestId)) {
      entries.set(requestId, request)
      return
    }
    entries.set(requestId, request)
    if (entries.size > APPROVAL_TRACKING_LIMIT) {
      const oldest = entries.keys().next().value
      if (oldest !== undefined) entries.delete(oldest)
    }
  }

  private removeBufferedApproval(sessionId: string, requestId: string): void {
    const entries = this.bufferedApprovals.get(sessionId)
    if (!entries) return
    entries.delete(requestId)
    if (entries.size === 0) this.bufferedApprovals.delete(sessionId)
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
        const evicted = this.approvalOwners.get(oldest)
        this.approvalOwners.delete(oldest)
        this.pendingDecisions.delete(oldest)
        if (evicted) this.removeBufferedApproval(evicted.sessionId, oldest)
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
  onAgentRunFinished?: (runId: string) => void
  onApproval?: (requestId: string | undefined, request: unknown) => boolean
  deliverApproval?: (
    requestId: string | undefined,
    request: unknown,
    listeners: Set<(value: unknown) => void> | undefined
  ) => void
  onBeginReconnect?: () => number
  onReconcileApprovals?: (
    info: RoutedSessionReconnectInfo,
    deliver?: (requestId: string, result: unknown) => Promise<ApprovalDeliveryOutcome>
  ) => Promise<boolean>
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
    agentRunFinished: (runId) => {
      if (input.live()) input.onAgentRunFinished?.(runId)
    },
    approval: (request) => {
      if (!input.live()) return
      const requestId =
        request && typeof request === 'object' && 'requestId' in request
          ? String((request as { requestId: unknown }).requestId)
          : undefined
      if (input.deliverApproval) {
        input.deliverApproval(requestId, request, input.approvals.get(id))
        return
      }
      if (input.onApproval && !input.onApproval(requestId, request)) return
      observeRouted(input.approvals.get(id), request)
    },
    beginReconnect: () => (input.live() ? (input.onBeginReconnect?.() ?? 0) : 0),
    reconcileApprovals: async (info, deliver) => {
      if (!input.live()) return true
      return (await input.onReconcileApprovals?.(info, deliver)) ?? true
    },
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
