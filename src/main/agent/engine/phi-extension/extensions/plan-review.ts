import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'

import type { PhiExtensionHost } from '../host'
import {
  activePlanReadOnlyToolDecision,
  planModeToolDecision,
  sanitizePlanReviewPromptContext,
  suppressPlanExecutePromptContext
} from '../lib/plan-mode'

export function createPlanReviewToolGuardExtension(host: PhiExtensionHost): ExtensionFactory {
  return (pi) => {
    pi.on('context', (event) => {
      if (host.planExecuteModeActive()) {
        const messages = suppressPlanExecutePromptContext(event.messages)
        return messages ? { messages } : undefined
      }
      if (!host.planModeActive()) return undefined
      const messages = sanitizePlanReviewPromptContext(event.messages)
      return messages ? { messages } : undefined
    })
    pi.on('tool_call', async (event) => {
      const structured = host.planExecuteModeActive()
      const isReadOnlyCustomTool = host.isReadOnlyPlanningTool
        ? (name: string, input: unknown) => host.isReadOnlyPlanningTool!(name, input)
        : undefined
      if (host.planModeActive() || structured) {
        const decision = planModeToolDecision(
          true,
          event.toolName,
          event.input,
          structured,
          isReadOnlyCustomTool
        )
        return decision.allowed ? undefined : { block: true, reason: decision.reason }
      }
      if (host.activePlanReadOnly?.() === true) {
        const decision = activePlanReadOnlyToolDecision(
          true,
          event.toolName,
          event.input,
          isReadOnlyCustomTool
        )
        return decision.allowed ? undefined : { block: true, reason: decision.reason }
      }
      return undefined
    })
  }
}
