import type {
  InteractionCancelledPayload,
  KernelEventFrame,
  ProtocolError
} from '../../shared/kernel-protocol'
import { makeProtocolError } from '../protocol/errors'

export type ApprovalDecision = 'approved' | 'denied'

type ApprovalTombstone =
  | {
      readonly state: 'answered'
      readonly decision: ApprovalDecision
      readonly generation: number
      readonly sessionId?: string
    }
  | { readonly state: 'cancelled' }

export interface PendingApproval {
  readonly event: KernelEventFrame
  readonly generation: number
}

interface TrackedApproval extends PendingApproval {
  status: 'pending' | 'delivering'
  deliveryToken?: number
  decision?: ApprovalDecision
  deliveryGeneration?: number
  settled?: Promise<void>
  settleDelivery?: () => void
}

export type BeginApprovalAnswerResult =
  | { readonly kind: 'deliver'; readonly pending: PendingApproval; readonly token: number }
  | { readonly kind: 'idempotent' }
  | { readonly kind: 'wait'; readonly settled: Promise<void> }
  | ProtocolError

export class KernelApprovalTracker {
  private readonly pending = new Map<string, TrackedApproval>()
  private readonly tombstones = new Map<string, ApprovalTombstone>()
  private deliveryCounter = 0

  constructor(private readonly capacity: number) {}

  add(approvalId: string, event: KernelEventFrame, generation: number): void {
    this.pending.set(approvalId, { event, generation, status: 'pending' })
  }

  beginAnswer(
    approvalId: string,
    decision: ApprovalDecision,
    options: {
      readonly sessionId?: string
      readonly generation: number
      readonly allowIdempotentReplay?: boolean
    }
  ): BeginApprovalAnswerResult {
    const tracked = this.pending.get(approvalId)
    if (!tracked) {
      return this.checkTombstone(approvalId, decision, options)
    }
    // A caller that names a session may only answer that session's approval. Leave the
    // pending entry intact so the owning session can still decide it.
    if (options.sessionId !== undefined && tracked.event.sessionId !== options.sessionId) {
      return makeProtocolError('INVALID_PARAMS', 'The approval request belongs to another session.')
    }
    if (tracked.status === 'delivering') {
      if (
        options.allowIdempotentReplay !== false &&
        tracked.decision === decision &&
        tracked.deliveryGeneration !== undefined &&
        options.generation !== tracked.deliveryGeneration &&
        tracked.settled
      ) {
        return { kind: 'wait', settled: tracked.settled }
      }
      return makeProtocolError(
        'DUPLICATE_REQUEST',
        'The approval response is already being delivered.'
      )
    }
    const token = ++this.deliveryCounter
    let settleDelivery!: () => void
    const settled = new Promise<void>((resolve) => {
      settleDelivery = resolve
    })
    tracked.status = 'delivering'
    tracked.deliveryToken = token
    tracked.decision = decision
    tracked.deliveryGeneration = options.generation
    tracked.settled = settled
    tracked.settleDelivery = settleDelivery
    return {
      kind: 'deliver',
      pending: { event: tracked.event, generation: tracked.generation },
      token
    }
  }

  private checkTombstone(
    approvalId: string,
    decision: ApprovalDecision,
    options: {
      readonly sessionId?: string
      readonly generation: number
      readonly allowIdempotentReplay?: boolean
    }
  ): BeginApprovalAnswerResult {
    const tombstone = this.tombstones.get(approvalId)
    if (tombstone?.state === 'cancelled') {
      return makeProtocolError('CANCELLED', 'The approval request was cancelled.')
    }
    if (tombstone?.state === 'answered') {
      if (
        options.sessionId !== undefined &&
        tombstone.sessionId !== undefined &&
        tombstone.sessionId !== options.sessionId
      ) {
        return makeProtocolError(
          'INVALID_PARAMS',
          'The approval request belongs to another session.'
        )
      }
      if (
        options.allowIdempotentReplay !== false &&
        tombstone.decision === decision &&
        options.generation !== tombstone.generation
      ) {
        return { kind: 'idempotent' }
      }
      return makeProtocolError('DUPLICATE_REQUEST', 'The approval request was already answered.')
    }
    return makeProtocolError('INVALID_PARAMS', 'The approval request is unknown.')
  }

  completeAnswer(
    approvalId: string,
    token: number,
    decision: ApprovalDecision,
    generation: number
  ): boolean {
    const tracked = this.pending.get(approvalId)
    if (!tracked || tracked.status !== 'delivering' || tracked.deliveryToken !== token) {
      return false
    }
    const settle = tracked.settleDelivery
    this.pending.delete(approvalId)
    this.remember(approvalId, {
      state: 'answered',
      decision,
      generation,
      ...(tracked.event.sessionId ? { sessionId: tracked.event.sessionId } : {})
    })
    settle?.()
    return true
  }

  rollbackAnswer(approvalId: string, token: number): boolean {
    const tracked = this.pending.get(approvalId)
    if (!tracked || tracked.status !== 'delivering' || tracked.deliveryToken !== token) {
      return false
    }
    const settle = tracked.settleDelivery
    tracked.status = 'pending'
    tracked.deliveryToken = undefined
    tracked.decision = undefined
    tracked.deliveryGeneration = undefined
    tracked.settled = undefined
    tracked.settleDelivery = undefined
    settle?.()
    return true
  }

  cancelRun(sessionId: string, runId: string): Array<[string, PendingApproval]> {
    return this.cancelMatching(
      ({ event }) => event.sessionId === sessionId && event.runId === runId
    )
  }

  cancelAgentRun(sessionId: string, agentRunId: string): Array<[string, PendingApproval]> {
    return this.cancelMatching(({ event }) => {
      if (event.sessionId !== sessionId || event.type !== 'approval.requested') return false
      const payload = event.payload
      return (
        payload !== null &&
        typeof payload === 'object' &&
        !Array.isArray(payload) &&
        payload.agentRunId === agentRunId
      )
    })
  }

  cancelSession(sessionId: string): Array<[string, PendingApproval]> {
    return this.cancelMatching(({ event }) => event.sessionId === sessionId)
  }

  cancelAll(): Array<[string, PendingApproval]> {
    return this.cancelMatching(() => true)
  }

  cancelById(approvalId: string): PendingApproval | undefined {
    const tracked = this.pending.get(approvalId)
    if (!tracked) return undefined
    const settle = tracked.settleDelivery
    this.pending.delete(approvalId)
    this.remember(approvalId, { state: 'cancelled' })
    settle?.()
    return { event: tracked.event, generation: tracked.generation }
  }

  *entries(): IterableIterator<[string, PendingApproval]> {
    for (const [approvalId, tracked] of this.pending) {
      if (tracked.status !== 'pending') continue
      yield [approvalId, { event: tracked.event, generation: tracked.generation }]
    }
  }

  *ids(): IterableIterator<string> {
    for (const [approvalId, tracked] of this.pending) {
      if (tracked.status !== 'pending') continue
      yield approvalId
    }
  }

  pendingIdsForSession(sessionId: string): string[] {
    const ids: string[] = []
    for (const [approvalId, tracked] of this.pending) {
      if (
        (tracked.status === 'pending' || tracked.status === 'delivering') &&
        tracked.event.sessionId === sessionId
      ) {
        ids.push(approvalId)
      }
    }
    return ids
  }

  deliveringIdsForSession(sessionId: string): string[] {
    const ids: string[] = []
    for (const [approvalId, tracked] of this.pending) {
      if (tracked.status === 'delivering' && tracked.event.sessionId === sessionId) {
        ids.push(approvalId)
      }
    }
    return ids
  }

  sessionIdFor(approvalId: string): string | undefined {
    return this.pending.get(approvalId)?.event.sessionId
  }

  get(approvalId: string): PendingApproval | undefined {
    const tracked = this.pending.get(approvalId)
    if (!tracked || tracked.status !== 'pending') return undefined
    return { event: tracked.event, generation: tracked.generation }
  }

  private cancelMatching(
    predicate: (pending: PendingApproval) => boolean
  ): Array<[string, PendingApproval]> {
    const cancelled: Array<[string, PendingApproval]> = []
    for (const [approvalId, tracked] of this.pending) {
      if (!predicate(tracked)) continue
      const settle = tracked.settleDelivery
      this.pending.delete(approvalId)
      this.remember(approvalId, { state: 'cancelled' })
      settle?.()
      cancelled.push([approvalId, { event: tracked.event, generation: tracked.generation }])
    }
    return cancelled
  }

  private remember(approvalId: string, tombstone: ApprovalTombstone): void {
    this.tombstones.delete(approvalId)
    this.tombstones.set(approvalId, tombstone)
    if (this.tombstones.size <= this.capacity) return
    const oldest = this.tombstones.keys().next().value
    if (oldest !== undefined) this.tombstones.delete(oldest)
  }
}

export function approvalCancellationPayload(
  approvalId: string,
  pending: PendingApproval,
  reason: string
): InteractionCancelledPayload | undefined {
  if (!pending.event.sessionId) return undefined
  return {
    kind: 'approval',
    id: approvalId,
    sessionId: pending.event.sessionId,
    ...(pending.event.runId ? { runId: pending.event.runId } : {}),
    reason
  }
}
