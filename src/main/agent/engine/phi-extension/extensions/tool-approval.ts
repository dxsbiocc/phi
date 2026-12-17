import type { ExtensionFactory, ToolCallEventResult } from '@oh-my-pi/pi-coding-agent'

import type {
  PhiExtensionConfig,
  PhiExtensionHost,
  PhiExtensionToolPolicyEvaluation
} from '../host'
import { isRecord } from '../lib/common'

const HARD_DENY_GUIDANCE: Readonly<Record<string, string>> = {
  protected_write:
    'Phi blocks writes to protected paths (credentials, shell profiles, system directories, or ~/.phi internal state); write inside the project or use dedicated Phi tools instead.',
  managed_runtime_mutation:
    'Phi blocks modifying managed runtime environments directly; use env_build or env_request instead.',
  shared_reference_mutation:
    'Shared reference assets are read-only and cannot be modified by agent tools.',
  refused_xdev_call: 'Non-canonical xd:// device calls are not permitted.',
  global_command_denylist:
    "Blocked by the user's Global Command Denylist. Do not retry or work around this rule; ask the user how they want to proceed.",
  global_protected_path:
    "Blocked by the user's Global Protected Paths rule. Do not modify or run commands against this path; ask the user how they want to proceed."
}

export function formatToolPolicyDenyReason(evaluated: PhiExtensionToolPolicyEvaluation): string {
  const code = evaluated.decision.reason
  const guidance = HARD_DENY_GUIDANCE[code]
  if (code === 'global_command_denylist' || code === 'global_protected_path') {
    return guidance ? `Policy denied (${code}): ${guidance}` : code
  }
  const summary = evaluated.call.risk?.summary?.trim()
  if (summary && guidance) {
    return `Policy denied (${code}): ${summary}. ${guidance}`
  }
  if (summary) {
    return `Policy denied (${code}): ${summary}`
  }
  if (guidance) {
    return `Policy denied (${code}): ${guidance}`
  }
  return code
}

function isBrowserTypeText(config: PhiExtensionConfig, toolName: string, input: unknown): boolean {
  return (
    config.useBrowserTextVault &&
    toolName === 'browser' &&
    isRecord(input) &&
    input.action === 'typeText'
  )
}

function finalizeApprovalOutcome(
  host: PhiExtensionHost,
  browserTypeText: boolean,
  toolCallId: string,
  rawInput: unknown,
  result: unknown
): ToolCallEventResult | undefined {
  if (browserTypeText) {
    const input = host.browserApprovalInput(toolCallId, rawInput)
    if (isRecord(result) && result.block === true) {
      host.markBrowserTextDenied(toolCallId)
      return result as ToolCallEventResult
    }
    return { input } as ToolCallEventResult
  }
  return (result === null ? undefined : result) as ToolCallEventResult | undefined
}

export function notifyToolPolicyDenied(input: {
  readonly config: Pick<PhiExtensionConfig, 'sessionId' | 'agentRunId'>
  readonly host: Pick<PhiExtensionHost, 'reportToolPolicyDenied'>
  readonly event: { toolCallId: string; toolName: string; input: unknown }
  readonly policyVersion?: number
  readonly reason: string
  readonly outsideProject?: string
}): void {
  const { config, host, event, policyVersion, reason, outsideProject } = input
  try {
    host.reportToolPolicyDenied?.({
      sessionId: config.sessionId,
      ...(config.agentRunId ? { agentRunId: config.agentRunId } : {}),
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      input: event.input,
      ...(outsideProject ? { outsideProject } : {}),
      ...(policyVersion !== undefined ? { policyVersion } : {}),
      reason
    })
  } catch {
    // Reporting failures must never bypass policy denial or browser vault cleanup.
  }
}

export function createBridgeToolApprovalExtension(
  config: PhiExtensionConfig,
  host: PhiExtensionHost,
  /** Calls the user already approved for reaching outside the project. */
  approvedCalls?: Set<string>
): ExtensionFactory {
  return (pi) => {
    pi.on('tool_call', async (event) => {
      if (approvedCalls?.delete(event.toolCallId)) return undefined
      const browserTypeText = isBrowserTypeText(config, event.toolName, event.input)
      const evaluated = host.evaluateToolPolicy?.({
        sessionId: config.sessionId,
        ...(config.agentRunId ? { agentRunId: config.agentRunId } : {}),
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: event.input
      })
      if (evaluated?.decision.action === 'allow') {
        return finalizeApprovalOutcome(host, browserTypeText, event.toolCallId, event.input, null)
      }
      if (evaluated?.decision.action === 'deny') {
        const denyReason = formatToolPolicyDenyReason(evaluated)
        notifyToolPolicyDenied({
          config,
          host,
          event,
          policyVersion: evaluated.policyVersion,
          reason: denyReason
        })
        const denied = { block: true, reason: denyReason }
        return finalizeApprovalOutcome(host, browserTypeText, event.toolCallId, event.input, denied)
      }
      const result = await host.requestToolApproval({
        sessionId: config.sessionId,
        ...(config.agentRunId ? { agentRunId: config.agentRunId } : {}),
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: event.input,
        ...(evaluated?.policyVersion !== undefined
          ? { policyVersion: evaluated.policyVersion, policyReason: evaluated.decision.reason }
          : {}),
        ...(evaluated ? { policyCall: evaluated.call } : {})
      })
      return finalizeApprovalOutcome(host, browserTypeText, event.toolCallId, event.input, result)
    })
  }
}
