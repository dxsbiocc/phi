import { homedir } from 'node:os'

import type { ToolPolicyCall } from '../../../../shared/tool-policy'
import type { PhiAgentDefinition } from '../../agents/definition'
import type { AgentRunRegistry } from '../../agents/registry'
import type { BrowserTextVault } from '../../browser/browser-text-vault'
import {
  assessToolCallRisk,
  decideToolPolicyWithRealPath,
  type PhiExtensionAgentConfig,
  type PhiExtensionEnvironmentBinding,
  type PhiExtensionHost,
  type PhiExtensionToolApprovalRequest
} from '../phi-extension'
import type { PlanStepsToolResult } from '../../plan/plan-review-mode'
import { isRecord } from './common'
import {
  emitToolPolicyDenied,
  getDeclaredToolClassification,
  getSessionPolicySnapshot,
  requestToolApproval
} from './tool-policy-store'

export interface InProcessExtensionHostOptions {
  cwd: string
  agentDir?: string
  extraAllowedWriteRoots?: readonly string[]
  nextActionSuggestionsEnabled?: () => Promise<boolean>
  planModeActive?: () => boolean
  planExecuteModeActive?: () => boolean
  activePlanReadOnly?: () => boolean
  isReadOnlyPlanningTool?: (toolName: string, input: unknown) => boolean
  proposePlanSteps?: (input: unknown) => Promise<PlanStepsToolResult>
  retryPlanStep?: (input: {
    runId: string
    stepId: string
    guidance: string
  }) => Promise<PlanStepsToolResult>
  enterAutoPlanMode?: (input: { execute: boolean; reason: string }) => Promise<void>
  browserTextVault?: BrowserTextVault
  agentRuns?: AgentRunRegistry
  environmentBinding?: () => PhiExtensionEnvironmentBinding | undefined
  hostEnvironment?: () => Readonly<Record<string, string | undefined>>
  osSandboxActive?: () => boolean
  onToolApprovalGranted?: (request: PhiExtensionToolApprovalRequest) => void
}

/** Adapts worker-owned live state to the uploadable extension package contract. */
export function createInProcessExtensionHost(
  options: InProcessExtensionHostOptions
): PhiExtensionHost {
  return {
    nextActionSuggestionsEnabled: options.nextActionSuggestionsEnabled ?? (async () => false),
    planModeActive: options.planModeActive ?? (() => false),
    planExecuteModeActive: options.planExecuteModeActive ?? (() => false),
    ...(options.activePlanReadOnly ? { activePlanReadOnly: options.activePlanReadOnly } : {}),
    ...(options.isReadOnlyPlanningTool
      ? { isReadOnlyPlanningTool: options.isReadOnlyPlanningTool }
      : {}),
    proposePlanSteps:
      options.proposePlanSteps ??
      (async () => {
        throw new Error('Plan execution mode is not active')
      }),
    ...(options.retryPlanStep ? { retryPlanStep: options.retryPlanStep } : {}),
    ...(options.enterAutoPlanMode ? { enterAutoPlanMode: options.enterAutoPlanMode } : {}),
    evaluateToolPolicy: (request) => {
      const snapshot = getSessionPolicySnapshot(request.sessionId)
      const declaredClassification = getDeclaredToolClassification(
        request.sessionId,
        request.toolName
      )
      const input = isRecord(request.input) ? request.input : {}
      const homeDir = homedir()
      const risk = assessToolCallRisk(request.toolName, input, {
        cwd: options.cwd,
        ...(options.agentDir ? { agentDir: options.agentDir } : {}),
        ...(options.extraAllowedWriteRoots
          ? { extraAllowedWriteRoots: options.extraAllowedWriteRoots }
          : {}),
        ...(request.outsideProject ? { outsideProject: request.outsideProject } : {}),
        ...(options.osSandboxActive ? { osSandboxActive: options.osSandboxActive() } : {}),
        homeDir
      })
      const call: ToolPolicyCall = {
        toolName: request.toolName,
        input,
        ...(request.outsideProject ? { outsideProject: request.outsideProject } : {}),
        risk,
        cwd: options.cwd,
        planModeActive: options.planModeActive?.() === true,
        ...(declaredClassification ? { declaredClassification } : {}),
        ...(request.agentRunId ? { agentRunId: request.agentRunId } : {}),
        homeDir
      }
      const decision = decideToolPolicyWithRealPath(snapshot, call)
      return {
        decision,
        ...(snapshot && Number.isInteger(snapshot.version) && snapshot.version >= 1
          ? { policyVersion: snapshot.version }
          : {}),
        call
      }
    },
    reportToolPolicyDenied: (request) => {
      const policyVersion =
        request.policyVersion ?? getSessionPolicySnapshot(request.sessionId)?.version
      emitToolPolicyDenied({
        sessionId: request.sessionId,
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        reason: request.reason,
        ...(policyVersion !== undefined ? { policyVersion } : {}),
        ...(request.agentRunId ? { agentRunId: request.agentRunId } : {}),
        ...(request.outsideProject ? { outsideProject: request.outsideProject } : {})
      })
    },
    requestToolApproval: async (request) => {
      const result = await requestToolApproval(
        request.sessionId,
        {
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          input: request.input,
          ...(request.outsideProject ? { outsideProject: request.outsideProject } : {})
        },
        request.agentRunId,
        options.browserTextVault,
        request.policyVersion !== undefined || request.policyReason || request.policyCall
          ? {
              ...(request.policyVersion !== undefined
                ? { policyVersion: request.policyVersion }
                : {}),
              ...(request.policyReason ? { policyReason: request.policyReason } : {}),
              ...(request.policyCall ? { policyCall: request.policyCall } : {})
            }
          : undefined
      )
      if (!(isRecord(result) && result.block === true)) {
        try {
          options.onToolApprovalGranted?.(request)
        } catch {
          // Best-effort one-shot sandbox override must never turn an approved call into a failure.
        }
      }
      return result
    },
    browserApprovalInput: (toolCallId, input) =>
      options.browserTextVault?.approvalInput(toolCallId, input) ?? input,
    markBrowserTextDenied: (toolCallId) => {
      options.browserTextVault?.markDenied(toolCallId)
    },
    fallbackReadiness: (agent, afterFailures) => {
      if (!options.agentRuns) {
        return { allowed: false, failures: 0, reason: `${agent} must be delegated first.` }
      }
      return options.agentRuns.fallbackReadiness(agent, afterFailures)
    },
    environmentBinding: options.environmentBinding ?? (() => undefined),
    hostEnvironment: options.hostEnvironment ?? (() => process.env)
  }
}

export function phiExtensionAgents(
  definitions: readonly PhiAgentDefinition[]
): PhiExtensionAgentConfig[] {
  return definitions.map((agent) => ({
    name: agent.name,
    ...(agent.delegationMode ? { delegationMode: agent.delegationMode } : {}),
    ...(agent.fallback
      ? {
          fallback: {
            afterFailures: agent.fallback.afterFailures,
            tools: [...agent.fallback.tools],
            match: [...agent.fallback.match]
          }
        }
      : {})
  }))
}
