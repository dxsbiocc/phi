import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'

import type { PlanMethodIntent } from '../../../../shared/planRunTypes'
import type { ScriptToolDescriptor } from '../../content/skill-tool-types'
import {
  type ExecutionEvidenceRecord,
  type PhiExtensionEnvironmentBinding,
  type ToolExecutionReceipt
} from '../phi-extension'
import { createPlanStepReceiptExtension } from './plan-step-receipts'

export interface SubagentDirectRunContext {
  readonly sessionRunId: string
  readonly intents: readonly PlanMethodIntent[]
  readonly onReceipt: (receipt: ToolExecutionReceipt) => void
  readonly findExecutionByWrapperRunId?: (
    wrapperRunId: string
  ) => ExecutionEvidenceRecord | undefined
}

export interface SubagentReceiptExtensionInput {
  planStep?: true
  planRunId?: string
  stepId?: string
  agentRunId?: string
  planForbiddenIntents?: readonly PlanMethodIntent[]
  onPlanStepToolReceipt?: (receipt: ToolExecutionReceipt) => void
  directRunContext?: () => SubagentDirectRunContext | undefined
  skillTools?: ScriptToolDescriptor[]
  getSkillTools?: () => ScriptToolDescriptor[] | undefined
  findExecutionByWrapperRunId?: (
    planRunId: string | undefined,
    wrapperRunId: string
  ) => ExecutionEvidenceRecord | undefined
}

export function buildSubagentPlanStepReceiptExtension(
  deps: SubagentReceiptExtensionInput
): ExtensionFactory | undefined {
  const resolveScriptToolSkill = (toolName: string): string | undefined =>
    (deps.getSkillTools?.() ?? deps.skillTools)?.find((tool) => tool.name === toolName)?.skill
  if (deps.planStep === true && deps.planRunId && deps.stepId && deps.onPlanStepToolReceipt) {
    return createPlanStepReceiptExtension({
      planRunId: deps.planRunId,
      stepId: deps.stepId,
      ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {}),
      ...(deps.planForbiddenIntents?.length ? { forbiddenIntents: deps.planForbiddenIntents } : {}),
      onReceipt: deps.onPlanStepToolReceipt,
      resolveScriptToolSkill,
      ...(deps.findExecutionByWrapperRunId
        ? { findExecutionByWrapperRunId: deps.findExecutionByWrapperRunId }
        : {})
    })
  }
  const activeDirectRun = deps.planStep !== true ? deps.directRunContext?.() : undefined
  if (!activeDirectRun) return undefined
  return createPlanStepReceiptExtension({
    sessionRunId: activeDirectRun.sessionRunId,
    ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {}),
    forbiddenIntents: activeDirectRun.intents.filter((i) => i.mode === 'forbidden'),
    onReceipt: activeDirectRun.onReceipt,
    resolveScriptToolSkill,
    ...(activeDirectRun.findExecutionByWrapperRunId
      ? {
          findExecutionByWrapperRunId: (_planRunId, wrapperRunId) =>
            activeDirectRun.findExecutionByWrapperRunId?.(wrapperRunId)
        }
      : {})
  })
}

export type SubagentEnvironmentBinding = PhiExtensionEnvironmentBinding
