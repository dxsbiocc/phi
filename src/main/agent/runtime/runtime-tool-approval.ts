import { errorMessage } from '../../../shared/errorCodes'
import { writeAppLog } from '../app-logger'
import { KernelEngineError } from '../engine/kernel-session-support'
import { RemoteSessionCapabilityError } from '../engine/session-routing-engine'
import type { PhiEngine, ToolApprovalRequest } from '../engine/types'
import { RuntimeReferenceError } from '../session/runtime-reference'

export interface ToolCallApprovalEvent {
  type?: 'tool_call'
  toolCallId?: string
  toolName: string
  input: Record<string, unknown>
  agentRunId?: string
  outsideProject?: string
}

export interface ToolCallApprovalContext {
  signal?: AbortSignal
}

export type ToolCallApprovalHandler = (
  event: ToolCallApprovalEvent,
  context: ToolCallApprovalContext
) => Promise<unknown> | unknown

function isExpectedStaleApprovalError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true
  if (error instanceof RemoteSessionCapabilityError) return true
  if (error instanceof RuntimeReferenceError) return true
  if (error instanceof KernelEngineError) {
    return error.code === 'CANCELLED' || /Kernel transport closed/i.test(error.message)
  }
  return false
}

export async function resolveRuntimeToolApproval(params: {
  engine: PhiEngine
  sessionId: string
  request: ToolApprovalRequest
  handlers: readonly ToolCallApprovalHandler[]
  signal: AbortSignal
}): Promise<void> {
  const { engine, sessionId, request, handlers, signal } = params
  const event: ToolCallApprovalEvent = {
    type: 'tool_call',
    toolCallId: request.toolCallId ?? request.requestId,
    toolName: request.toolName ?? '',
    input: request.input ?? {},
    ...(request.agentRunId ? { agentRunId: request.agentRunId } : {}),
    ...(request.outsideProject ? { outsideProject: request.outsideProject } : {})
  }
  const context: ToolCallApprovalContext = { signal }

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

  try {
    await engine.events.respondToolApproval(request.requestId, result)
  } catch (error) {
    if (!isExpectedStaleApprovalError(error, signal)) {
      writeAppLog({
        level: 'warn',
        event: 'tool_approval_response_failed',
        sessionId,
        metadata: { requestId: request.requestId, error: errorMessage(error) }
      })
    }
  }
}
