import { errorMessage } from '../../../shared/errorCodes'
import { writeAppLog } from '../app-logger'
import { KernelEngineError } from '../engine/kernel-session-support'
import { RemoteSessionCapabilityError } from '../engine/session-routing-engine'
import type { PhiEngine, ToolApprovalRequest } from '../engine/types'
import { RuntimeReferenceError } from '../session/runtime-reference'

export interface ToolCallApprovalEvent {
  type?: 'tool_call'
  approvalId?: string
  toolCallId?: string
  kernelSessionId?: string
  runId?: string
  toolName: string
  input: Record<string, unknown>
  agentRunId?: string
  outsideProject?: string
  policyVersion?: number
  policyReason?: string
  policyEnforcedByKernel?: boolean
}

export interface ToolCallApprovalContext {
  signal?: AbortSignal
  markCancelled?: () => void
}

export type ToolCallApprovalHandler = (
  event: ToolCallApprovalEvent,
  context: ToolCallApprovalContext
) => Promise<unknown> | unknown

const CANCELLED_ID_LIMIT = 500

function isExpectedStaleApprovalError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true
  if (error instanceof RemoteSessionCapabilityError) return true
  if (error instanceof RuntimeReferenceError) return true
  if (error instanceof KernelEngineError) {
    return (
      error.code === 'CANCELLED' ||
      /\b(?:kernel\s+(?:stdio\s+)?)?(?:transport|client)\s+(?:is\s+)?closed\b|transport closed|connection closed|not connected/i.test(
        error.message
      )
    )
  }
  return false
}

function buildApprovalEvent(request: ToolApprovalRequest & { runId?: string }): {
  event: ToolCallApprovalEvent
  requestRunId?: string
} {
  const requestRunId =
    typeof request.runId === 'string' && request.runId ? request.runId : undefined
  const kernelSessionId =
    typeof request.kernelSessionId === 'string' && request.kernelSessionId
      ? request.kernelSessionId
      : undefined
  return {
    requestRunId,
    event: {
      type: 'tool_call',
      approvalId: request.requestId,
      toolCallId: request.toolCallId ?? request.requestId,
      ...(kernelSessionId ? { kernelSessionId } : {}),
      ...(requestRunId ? { runId: requestRunId } : {}),
      toolName: request.toolName ?? '',
      input: request.input ?? {},
      ...(request.agentRunId ? { agentRunId: request.agentRunId } : {}),
      ...(request.outsideProject ? { outsideProject: request.outsideProject } : {}),
      ...(request.policyVersion !== undefined ? { policyVersion: request.policyVersion } : {}),
      ...(request.policyReason ? { policyReason: request.policyReason } : {}),
      ...(request.policyEnforcedByKernel === true ? { policyEnforcedByKernel: true } : {})
    }
  }
}

export async function resolveRuntimeToolApproval(params: {
  engine: PhiEngine
  sessionId: string
  request: ToolApprovalRequest & { runId?: string }
  handlers: readonly ToolCallApprovalHandler[]
  signal: AbortSignal
  skipResponse?: () => boolean
}): Promise<void> {
  const { engine, sessionId, request, handlers, signal, skipResponse } = params
  const { event, requestRunId } = buildApprovalEvent(request)
  let locallyCancelled = false
  const context: ToolCallApprovalContext = {
    signal,
    markCancelled: () => {
      locallyCancelled = true
    }
  }

  let result: unknown
  try {
    for (const handler of handlers) {
      const next = await handler(event, context)
      if (next !== undefined) {
        result = next
      }
    }
  } catch (error) {
    result = {
      block: true,
      reason: errorMessage(error)
    }
  }

  if (skipResponse?.() || locallyCancelled) {
    writeAppLog({
      event: 'approval_response_skipped',
      sessionId,
      ...(requestRunId ? { runId: requestRunId } : {}),
      metadata: {
        approvalId: request.requestId,
        stage: 'runtime_cancel',
        reason: skipResponse?.() ? 'cancelled_by_kernel' : 'cancelled_locally'
      }
    })
    return
  }

  try {
    await engine.events.respondToolApproval(request.requestId, result)
  } catch (error) {
    if (!isExpectedStaleApprovalError(error, signal)) {
      writeAppLog({
        level: 'warn',
        event: 'tool_approval_response_failed',
        sessionId,
        ...(requestRunId ? { runId: requestRunId } : {}),
        metadata: {
          approvalId: request.requestId,
          requestId: request.requestId,
          stage: 'runtime_delivery',
          reason: errorMessage(error)
        }
      })
    }
  }
}

interface InFlightRuntimeApproval {
  promise: Promise<void>
  readonly controller: AbortController
  cancelledByKernel: boolean
}

export class RuntimeToolApprovalCoordinator {
  private readonly inFlight = new Map<string, InFlightRuntimeApproval>()
  private readonly cancelledIds = new Set<string>()

  constructor(
    private readonly engine: PhiEngine,
    private readonly sessionId: string,
    private readonly handlers: readonly ToolCallApprovalHandler[],
    private readonly signal: AbortSignal
  ) {}

  resolve(request: ToolApprovalRequest & { runId?: string }): Promise<void> {
    const requestId = request.requestId
    if (this.cancelledIds.has(requestId)) {
      writeAppLog({
        event: 'approval_runtime_suppressed',
        sessionId: this.sessionId,
        ...(request.runId ? { runId: request.runId } : {}),
        metadata: {
          approvalId: requestId,
          stage: 'runtime',
          reason: 'already_cancelled'
        }
      })
      return Promise.resolve()
    }
    const existing = this.inFlight.get(requestId)
    if (existing) {
      writeAppLog({
        event: 'approval_runtime_suppressed',
        sessionId: this.sessionId,
        ...(request.runId ? { runId: request.runId } : {}),
        metadata: {
          approvalId: requestId,
          stage: 'runtime',
          reason: 'duplicate_in_flight'
        }
      })
      return existing.promise
    }

    const controller = new AbortController()
    const onSessionAbort = (): void => controller.abort(this.signal.reason)
    if (this.signal.aborted) {
      controller.abort(this.signal.reason)
    } else {
      this.signal.addEventListener('abort', onSessionAbort, { once: true })
    }

    const entry: InFlightRuntimeApproval = {
      promise: Promise.resolve(),
      controller,
      cancelledByKernel: false
    }
    this.inFlight.set(requestId, entry)

    const promise = resolveRuntimeToolApproval({
      engine: this.engine,
      sessionId: this.sessionId,
      request,
      handlers: this.handlers,
      signal: controller.signal,
      skipResponse: () => entry.cancelledByKernel
    }).finally(() => {
      this.signal.removeEventListener('abort', onSessionAbort)
      if (this.inFlight.get(requestId) === entry) {
        this.inFlight.delete(requestId)
      }
    })
    entry.promise = promise
    return promise
  }

  handleSessionEvent(event: unknown): void {
    if (!event || typeof event !== 'object') return
    const record = event as Record<string, unknown>
    if (
      record.type === 'interaction_cancelled' &&
      record.kind === 'approval' &&
      typeof record.id === 'string' &&
      record.id.length > 0
    ) {
      this.cancel(
        record.id,
        typeof record.reason === 'string' && record.reason ? record.reason : undefined
      )
    }
  }

  cancel(approvalId: string, reason?: string): boolean {
    this.cancelledIds.delete(approvalId)
    this.cancelledIds.add(approvalId)
    if (this.cancelledIds.size > CANCELLED_ID_LIMIT) {
      const oldest = this.cancelledIds.values().next().value
      if (oldest !== undefined) this.cancelledIds.delete(oldest)
    }
    const entry = this.inFlight.get(approvalId)
    if (!entry) return false
    entry.cancelledByKernel = true
    entry.controller.abort(new Error(reason ?? 'Approval cancelled'))
    writeAppLog({
      event: 'approval_runtime_cancelled',
      sessionId: this.sessionId,
      metadata: {
        approvalId,
        stage: 'runtime_cancel',
        reason: reason ?? 'interaction_cancelled'
      }
    })
    return true
  }

  cancelInFlight(reason = 'Session aborted'): void {
    for (const entry of [...this.inFlight.values()]) {
      entry.controller.abort(new Error(reason))
    }
  }

  dispose(): void {
    for (const entry of this.inFlight.values()) {
      entry.controller.abort(new Error('Runtime session disposed'))
    }
    this.inFlight.clear()
  }
}
