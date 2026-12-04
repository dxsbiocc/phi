import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'
import { classifyXdevCall } from '../phi-extension/lib/rpc-xdev'
import type { PlanCapabilityBlock } from '../../agents/plan-host-block'

/** Keep transport/extension calls behind the same positive toolbox as direct calls. */
export function planStepCapabilityBlockReason(
  allowedTools: ReadonlySet<string>,
  toolName: string,
  input: unknown
): string | undefined {
  if (!allowedTools.has(toolName)) {
    return 'Tool is unavailable under the approved plan step capabilities.'
  }
  const device = classifyXdevCall(toolName, input)
  if (
    device?.kind === 'refused' ||
    (device?.kind === 'dispatch' && !allowedTools.has(device.name))
  ) {
    return 'Device call is unavailable under the approved plan step capabilities.'
  }
  return undefined
}

export function createPlanStepCapabilityGuardExtension(
  allowedTools: ReadonlySet<string>,
  onBlock?: (block: PlanCapabilityBlock) => void
): ExtensionFactory {
  return (pi) => {
    pi.on('tool_call', (event) => {
      const reason = planStepCapabilityBlockReason(allowedTools, event.toolName, event.input)
      if (!reason) return undefined
      onBlock?.({
        reason: allowedTools.has(event.toolName) ? 'device_unavailable' : 'tool_unavailable',
        toolCallId: event.toolCallId
      })
      return { block: true, reason }
    })
  }
}
