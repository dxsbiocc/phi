/**
 * Shared ToolExecutionReceipt extractor for both main-session Direct/Auto
 * execution harness and child PlanStep sessions (§3.3 / §3.4).
 *
 * Pure TypeScript module inside `phi-extension/lib`.
 */

import { parseMcpToolName } from './capabilities-block'
import type { CanonicalCapabilityRef } from './capability-discovery'
import type {
  ExecutionEvidenceRecord,
  ExecutionInputRef,
  ToolExecutionReceipt
} from './execution-evidence'
import {
  isBackgroundToolInvocation,
  isUserDeniedOrDeferredToolOutcome
} from './execution-harness'
import { classifyXdevCall } from './rpc-xdev'

export function unwrapXdevToolArgs(
  toolName: string,
  args: unknown
): { effectiveToolName: string; effectiveArgs: unknown } {
  const xdev = classifyXdevCall(toolName, args)
  if (xdev?.kind !== 'dispatch') return { effectiveToolName: toolName, effectiveArgs: args }
  let effectiveArgs: unknown = undefined
  if (
    args &&
    typeof args === 'object' &&
    typeof (args as { content?: unknown }).content === 'string'
  ) {
    try {
      const parsed = JSON.parse((args as { content: string }).content)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        effectiveArgs = parsed
      }
    } catch {
      // Leave effectiveArgs undefined when the xdev payload is not valid JSON object.
    }
  }
  return { effectiveToolName: xdev.name, effectiveArgs }
}

export function inferReceiptCapability(
  toolName: string,
  args: unknown,
  resolveScriptToolSkill?: (name: string) => string | undefined
): CanonicalCapabilityRef | undefined {
  const rec = args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined
  const str = (key: string): string | undefined =>
    rec && typeof rec[key] === 'string' && rec[key].trim().length > 0
      ? (rec[key] as string).trim()
      : undefined
  // Only `wrapper_run` directly executes a wrapper; `Wrapper` is a specialist delegation tool.
  if (toolName === 'wrapper_run') {
    const id = str('wrapper') ?? str('wrapperId') ?? str('id') ?? str('name') ?? toolName
    return { kind: 'wrapper', id }
  }
  if (toolName === 'skill_run') {
    const id = str('skill') ?? str('skillId') ?? str('name') ?? toolName
    return { kind: 'skill', id }
  }
  if (toolName === 'inspect_dataset') {
    return { kind: 'inspect', id: 'inspect_dataset' }
  }
  if (toolName.startsWith('mcp__')) {
    const parsed = parseMcpToolName(toolName)
    return {
      kind: 'mcp',
      id: toolName,
      ...(parsed.server ? { server: parsed.server } : {}),
      ...(parsed.tool ? { tool: parsed.tool } : {})
    }
  }
  if (toolName === 'bash' || toolName === 'powershell' || toolName === 'eval') {
    return { kind: 'script', id: toolName }
  }
  const declaredSkill = resolveScriptToolSkill?.(toolName)
  if (declaredSkill) {
    return { kind: 'skill', id: declaredSkill }
  }
  return undefined
}

export function inferActualInputs(args: unknown): ExecutionInputRef[] | undefined {
  if (!args || typeof args !== 'object') return undefined
  const paths: string[] = []
  const pushStr = (value: unknown): void => {
    if (typeof value === 'string' && value.trim().length > 0) paths.push(value.trim())
  }
  const scanRecord = (rec: Record<string, unknown>): void => {
    for (const key of ['input', 'inputPath', 'path', 'file', 'filePath']) {
      pushStr(rec[key])
    }
    for (const key of ['inputs', 'inputPaths', 'files']) {
      const arr = rec[key]
      if (Array.isArray(arr)) {
        for (const item of arr) pushStr(item)
      }
    }
  }
  const root = args as Record<string, unknown>
  scanRecord(root)
  if (root.params && typeof root.params === 'object' && !Array.isArray(root.params)) {
    scanRecord(root.params as Record<string, unknown>)
  }
  if (paths.length === 0) return undefined
  return [...new Set(paths)].map((canonicalPath) => ({
    host: 'local',
    canonicalPath,
    contentDigest: 'unverified'
  }))
}

export interface ExtractToolResultReceiptInput {
  readonly rawToolName: string
  readonly rawArgs: unknown
  readonly effectiveToolName: string
  readonly effectiveArgs: unknown
  readonly toolCallId?: string
  readonly fallbackSeq?: number
  readonly resultText: string
  readonly details?: unknown
  readonly isError: boolean
  readonly planRunId?: string
  readonly stepId?: string
  readonly agentRunId?: string
  /** Optional resolver mapping a declared skill script tool name to its owning skill ID. */
  readonly resolveScriptToolSkill?: (toolName: string) => string | undefined
  /** Lookup existing execution record by wrapperRunId for async wrapper_wait/status/cancel transitions. */
  readonly findByWrapperRunId?: (runId: string) => ExecutionEvidenceRecord | undefined
}

export function extractToolResultReceipt(
  input: ExtractToolResultReceiptInput
): ToolExecutionReceipt | undefined {
  const detailsRec =
    input.details && typeof input.details === 'object'
      ? (input.details as Record<string, unknown>)
      : undefined
  const detailState = typeof detailsRec?.state === 'string' ? detailsRec.state : undefined
  const wrapperRunId =
    typeof detailsRec?.runId === 'string' && detailsRec.runId.trim().length > 0
      ? detailsRec.runId.trim()
      : undefined

  const capability = inferReceiptCapability(
    input.effectiveToolName,
    input.effectiveArgs,
    input.resolveScriptToolSkill
  )
  if (capability) {
    const isBackground = isBackgroundToolInvocation(
      input.effectiveToolName,
      input.effectiveArgs,
      input.resultText
    )
    const isUserDeniedOrDeferred = isUserDeniedOrDeferredToolOutcome({
      isError: input.isError,
      resultText: input.resultText,
      details: input.details
    })
    const rawExecId = input.toolCallId || `${input.effectiveToolName}-${input.fallbackSeq ?? 1}`
    const execId = input.agentRunId ? `${input.agentRunId}:${rawExecId}` : rawExecId
    const actualInputs = inferActualInputs(input.effectiveArgs)
    let kind: ToolExecutionReceipt['kind'] = 'terminal'
    let status: ToolExecutionReceipt['status'] = input.isError ? 'failed' : 'succeeded'
    if (isUserDeniedOrDeferred) {
      kind = 'terminal'
      status = 'cancelled'
    } else if (input.effectiveToolName === 'wrapper_run' || isBackground) {
      if (!input.isError && (detailState === 'completed' || detailState === 'succeeded')) {
        kind = 'terminal'
        status = 'succeeded'
      } else if (detailState === 'failed' || detailState === 'cancelled') {
        kind = 'terminal'
        status = detailState
      } else if (detailState === 'lost') {
        kind = 'terminal'
        status = 'failed'
      } else if (input.isError) {
        kind = 'terminal'
        status = 'failed'
      } else {
        kind = 'submit'
        status = 'submitted_only'
      }
    }
    return {
      eventId: `receipt:${execId}:${kind}`,
      executionId: execId,
      seq: 1,
      kind,
      timestamp: new Date().toISOString(),
      toolCallId: input.toolCallId || rawExecId,
      ...(input.planRunId ? { planRunId: input.planRunId } : {}),
      ...(input.stepId ? { stepId: input.stepId } : {}),
      ...(input.agentRunId ? { agentRunId: input.agentRunId } : {}),
      ...(wrapperRunId ? { wrapperRunId } : {}),
      ...(actualInputs ? { actualInputs } : {}),
      capability,
      status,
      schemaValid: kind === 'terminal' && status === 'succeeded'
    }
  }

  if (
    wrapperRunId &&
    (input.effectiveToolName === 'wrapper_wait' ||
      input.effectiveToolName === 'wrapper_status' ||
      input.effectiveToolName === 'wrapper_cancel')
  ) {
    const existing = input.findByWrapperRunId?.(wrapperRunId)
    if (!existing) return undefined
    let terminalStatus: ToolExecutionReceipt['status'] | undefined
    if (!input.isError && (detailState === 'completed' || detailState === 'succeeded')) {
      terminalStatus = 'succeeded'
    } else if (
      detailState === 'cancelled' ||
      (input.effectiveToolName === 'wrapper_cancel' && !input.isError)
    ) {
      terminalStatus = 'cancelled'
    } else if (detailState === 'failed' || detailState === 'lost') {
      terminalStatus = 'failed'
    }
    if (!terminalStatus) return undefined
    const resolvedAgentRunId =
      input.agentRunId && (!input.stepId || !existing.stepId || existing.stepId === input.stepId)
        ? input.agentRunId
        : existing.agentRunId
    return {
      eventId: `receipt:${existing.executionId}:terminal:${terminalStatus}`,
      executionId: existing.executionId,
      seq: existing.lastSeq + 1,
      kind: 'terminal',
      timestamp: new Date().toISOString(),
      ...(existing.planRunId ? { planRunId: existing.planRunId } : {}),
      ...(existing.stepId ? { stepId: existing.stepId } : {}),
      ...(resolvedAgentRunId ? { agentRunId: resolvedAgentRunId } : {}),
      wrapperRunId,
      ...(existing.capability ? { capability: existing.capability } : {}),
      status: terminalStatus,
      schemaValid: terminalStatus === 'succeeded'
    }
  }

  return undefined
}
