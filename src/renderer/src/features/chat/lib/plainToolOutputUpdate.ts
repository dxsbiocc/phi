import { isRecord } from '../../../../../shared/guards'
import { isAgentToolName } from '../../../../../shared/agentDisplayName'
import { isNotebookToolName, isTodoToolName, isWrapperToolName } from '../../../lib/chatItems'
import type { AgentEventSummary } from '../../../types'

/** Agent step/name updates share this event type but change transcript structure. */
export function isPlainToolOutputUpdate(
  event: AgentEventSummary
): event is AgentEventSummary & { type: 'tool_execution_update'; toolCallId: string } {
  if (event.type !== 'tool_execution_update' || typeof event.toolCallId !== 'string') return false
  const details = isRecord(event.partialResult) ? event.partialResult.details : undefined
  return !isRecord(details) || (details.kind !== 'agent_step' && details.kind !== 'agent_named')
}

/** Delegation completion is structurally distinct even when delivered as a
 * tool_execution_end event. UI blocks and specialized tool results are checked
 * by the reducer using their existing decoders. */
export function isPlainToolExecutionEnd(
  event: AgentEventSummary
): event is AgentEventSummary & { type: 'tool_execution_end'; toolCallId: string } {
  if (event.type !== 'tool_execution_end' || typeof event.toolCallId !== 'string') return false
  if (typeof event.toolName === 'string' && !isOrdinaryToolName(event.toolName)) return false
  const details = isRecord(event.result) ? event.result.details : undefined
  return !isRecord(details) || details.kind !== 'agent_result'
}

export function isOrdinaryToolName(name: string): boolean {
  return (
    !isAgentToolName(name) &&
    !isWrapperToolName(name) &&
    !isTodoToolName(name) &&
    !isNotebookToolName(name)
  )
}

export type TailToolOperation =
  { kind: 'start'; id: string; name: string } | { kind: 'update' | 'end'; id: string }

export function tailToolOperation(event: AgentEventSummary): TailToolOperation | null {
  if (event.type === 'tool_execution_start' && typeof event.toolCallId === 'string') {
    const name = typeof event.toolName === 'string' ? event.toolName : 'tool'
    return isOrdinaryToolName(name) ? { kind: 'start', id: event.toolCallId, name } : null
  }
  if (isPlainToolOutputUpdate(event)) return { kind: 'update', id: event.toolCallId }
  if (isPlainToolExecutionEnd(event)) return { kind: 'end', id: event.toolCallId }
  return null
}
