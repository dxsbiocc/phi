/**
 * Child PlanStep tool-result receipt capture extension (§3.3).
 *
 * Extracts structured `ToolExecutionReceipt`s (including `xd://` dispatches,
 * declared skill script tools, and cross-attempt async `wrapper_run` ->
 * `wrapper_wait`/`wrapper_status`/`wrapper_cancel` correlation) and forwards
 * them to the kernel `PlanRunService`.
 */

import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'
import type { PlanMethodIntent } from '../../../../shared/planRunTypes'
import {
  ExecutionEvidenceStore,
  type ExecutionEvidenceRecord,
  type ToolExecutionReceipt
} from '../phi-extension/lib/execution-evidence'
import {
  extractToolResultReceipt,
  findForbiddenIntentViolation,
  unwrapXdevToolArgs
} from '../phi-extension/lib/tool-receipt-extractor'

export interface PlanStepReceiptExtensionOptions {
  readonly planRunId?: string
  readonly stepId?: string
  readonly sessionRunId?: string
  readonly agentRunId?: string
  readonly forbiddenIntents?: readonly PlanMethodIntent[]
  readonly onReceipt: (receipt: ToolExecutionReceipt) => void
  readonly resolveScriptToolSkill?: (toolName: string) => string | undefined
  readonly findExecutionByWrapperRunId?: (
    planRunId: string | undefined,
    wrapperRunId: string
  ) => ExecutionEvidenceRecord | undefined
}

export function createPlanStepReceiptExtension(
  options: PlanStepReceiptExtensionOptions
): ExtensionFactory {
  const localCorrelationStore = new ExecutionEvidenceStore()
  let toolSeq = 0
  return (pi) => {
    if (options.forbiddenIntents && options.forbiddenIntents.length > 0) {
      pi.on('tool_call', (event) => {
        const { effectiveToolName, effectiveArgs } = unwrapXdevToolArgs(event.toolName, event.input)
        const forbidden = findForbiddenIntentViolation({
          effectiveToolName,
          effectiveArgs,
          intents: options.forbiddenIntents!,
          resolveScriptToolSkill: options.resolveScriptToolSkill
        })
        if (!forbidden) return undefined
        return {
          block: true,
          reason: `Child tool invocation blocked by inherited forbidden method constraint "${forbidden.id}" (§3.1).`
        }
      })
    }
    pi.on('tool_result', (event) => {
      toolSeq += 1
      const content = (event as { content?: unknown }).content
      const resultText = Array.isArray(content)
        ? content
            .map((item) =>
              item &&
              typeof item === 'object' &&
              typeof (item as { text?: unknown }).text === 'string'
                ? String((item as { text: string }).text)
                : ''
            )
            .join('\n')
        : ''
      const { effectiveToolName, effectiveArgs } = unwrapXdevToolArgs(event.toolName, event.input)
      const receipt = extractToolResultReceipt({
        rawToolName: event.toolName,
        rawArgs: event.input,
        effectiveToolName,
        effectiveArgs,
        toolCallId: event.toolCallId,
        fallbackSeq: toolSeq,
        resultText,
        details: (event as { details?: unknown }).details,
        isError: event.isError,
        ...(options.planRunId ? { planRunId: options.planRunId } : {}),
        ...(options.stepId ? { stepId: options.stepId } : {}),
        ...(options.agentRunId ? { agentRunId: options.agentRunId } : {}),
        ...(options.resolveScriptToolSkill
          ? { resolveScriptToolSkill: options.resolveScriptToolSkill }
          : {}),
        findByWrapperRunId: (runId) =>
          localCorrelationStore.listExecutions().find((rec) => rec.wrapperRunId === runId) ??
          options.findExecutionByWrapperRunId?.(options.planRunId, runId)
      })
      if (receipt) {
        const tagged =
          !receipt.planRunId && !receipt.sessionRunId && options.sessionRunId
            ? { ...receipt, sessionRunId: options.sessionRunId }
            : receipt
        localCorrelationStore.ingestReceipt(tagged)
        options.onReceipt(tagged)
      }
      return undefined
    })
  }
}
