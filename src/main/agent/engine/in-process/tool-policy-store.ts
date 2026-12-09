import { randomUUID } from 'node:crypto'

import {
  isValidToolPolicySnapshot,
  type ToolClassification,
  type ToolPolicyCall,
  type ToolPolicyDecision,
  type ToolPolicySnapshot
} from '../../../../shared/tool-policy'
import type { BrowserTextVault } from '../../browser/browser-text-vault'
import { isPureReadOnlyScriptToolSchema } from '../../content/script-tools'
import { decideToolPolicyWithRealPath } from '../phi-extension/lib/project-boundary'
import { type UnknownRecord, isRecord, stringValue } from './common'
import { sendEvent } from './ipc'
import { pendingToolApprovalScopes, pendingToolApprovals } from './state'

export interface PendingApprovalPolicyEntry {
  readonly sessionId: string
  readonly agentRunId?: string
  readonly toolCallId?: string
  readonly call: ToolPolicyCall
}

export interface ToolPolicyDeniedEventInput {
  readonly sessionId: string
  readonly toolCallId?: string
  readonly toolName: string
  readonly reason: string
  readonly approvalId?: string
  readonly policyVersion?: number
  readonly agentRunId?: string
  readonly outsideProject?: string
  readonly fromPendingApproval?: boolean
}

export interface SetSessionPolicyResult {
  readonly accepted: boolean
  readonly version: number
  readonly resolvedApprovalIds: string[]
  readonly deniedApprovalIds?: string[]
}

export function emitToolPolicyDenied(input: ToolPolicyDeniedEventInput): void {
  if (!input.sessionId) return
  const payload: UnknownRecord = {
    type: 'tool_policy_denied',
    ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
    toolName: input.toolName,
    reason: input.reason,
    ...(input.approvalId ? { approvalId: input.approvalId } : {}),
    ...(input.policyVersion !== undefined &&
    Number.isInteger(input.policyVersion) &&
    input.policyVersion >= 1
      ? { policyVersion: input.policyVersion }
      : {}),
    ...(input.agentRunId ? { agentRunId: input.agentRunId } : {}),
    ...(input.outsideProject ? { outsideProject: input.outsideProject } : {}),
    ...(input.fromPendingApproval ? { fromPendingApproval: true } : {})
  }
  try {
    sendEvent('sessionEvent', payload, { sessionId: input.sessionId })
  } catch {
    // Best-effort timeline/failure notification must never block tool denial or wedge pending approvals.
  }
}

const sessionPolicySnapshots = new Map<string, ToolPolicySnapshot>()
const inheritedPolicyBaseline = new Set<string>()
const sessionDeclaredToolClassifications = new Map<string, Map<string, ToolClassification>>()
const pendingApprovalPolicyCalls = new Map<string, PendingApprovalPolicyEntry>()

function isValidClassification(value: unknown): value is ToolClassification {
  return value === 'read' || value === 'write' || value === 'exec'
}

function isValidPolicySnapshot(value: unknown): value is ToolPolicySnapshot {
  return isValidToolPolicySnapshot(value)
}

export function getSessionPolicySnapshot(sessionId: string): ToolPolicySnapshot | undefined {
  return sessionPolicySnapshots.get(sessionId)
}

export function installInheritedPolicySnapshot(
  sessionId: string,
  incoming: ToolPolicySnapshot | unknown
): boolean {
  if (!sessionId || !isValidPolicySnapshot(incoming)) return false
  sessionPolicySnapshots.set(sessionId, structuredClone(incoming))
  inheritedPolicyBaseline.add(sessionId)
  return true
}

function emitDeniedPendingApproval(
  sessionId: string,
  requestId: string,
  entry: PendingApprovalPolicyEntry,
  reason: string,
  policyVersion: number
): void {
  emitToolPolicyDenied({
    sessionId,
    approvalId: requestId,
    ...(entry.toolCallId ? { toolCallId: entry.toolCallId } : {}),
    toolName: entry.call.toolName,
    reason,
    policyVersion,
    ...(entry.agentRunId ? { agentRunId: entry.agentRunId } : {}),
    ...(entry.call.outsideProject ? { outsideProject: entry.call.outsideProject } : {}),
    fromPendingApproval: true
  })
}

function settlePendingApprovalsForPolicy(
  sessionId: string,
  snapshot: ToolPolicySnapshot,
  skipIds: ReadonlySet<string> | undefined,
  shouldSkipApprovalId: ((approvalId: string) => boolean) | undefined,
  evaluateDecision: (
    snapshot: ToolPolicySnapshot,
    call: ToolPolicyCall
  ) => ToolPolicyDecision = decideToolPolicyWithRealPath
): { resolvedApprovalIds: string[]; deniedApprovalIds: string[] } {
  const resolvedApprovalIds: string[] = []
  const deniedApprovalIds: string[] = []
  for (const [requestId, entry] of [...pendingApprovalPolicyCalls.entries()]) {
    if (entry.sessionId !== sessionId) continue
    if (skipIds?.has(requestId) || shouldSkipApprovalId?.(requestId) === true) continue
    const decision = evaluateDecision(snapshot, entry.call)
    if (decision.action !== 'allow' && decision.action !== 'deny') continue
    pendingApprovalPolicyCalls.delete(requestId)
    pendingToolApprovalScopes.delete(requestId)
    const resolve = pendingToolApprovals.get(requestId)
    pendingToolApprovals.delete(requestId)
    if (!resolve) continue
    resolvedApprovalIds.push(requestId)
    if (decision.action === 'deny') {
      deniedApprovalIds.push(requestId)
      emitDeniedPendingApproval(sessionId, requestId, entry, decision.reason, snapshot.version)
    }
    resolve(decision.action === 'allow' ? null : { block: true, reason: decision.reason })
  }
  return { resolvedApprovalIds, deniedApprovalIds }
}

export function setSessionPolicySnapshot(
  sessionId: string,
  incoming: ToolPolicySnapshot | unknown,
  options?: {
    readonly skipApprovalIds?: ReadonlySet<string>
    readonly shouldSkipApprovalId?: (approvalId: string) => boolean
    readonly evaluateDecision?: (
      snapshot: ToolPolicySnapshot,
      call: ToolPolicyCall
    ) => ToolPolicyDecision
  }
): SetSessionPolicyResult {
  const current = sessionPolicySnapshots.get(sessionId)
  if (!sessionId || !isValidPolicySnapshot(incoming)) {
    return { accepted: false, version: current?.version ?? 0, resolvedApprovalIds: [] }
  }
  const supersedesInherited = inheritedPolicyBaseline.has(sessionId)
  if (current && !supersedesInherited && incoming.version <= current.version) {
    return { accepted: false, version: current.version, resolvedApprovalIds: [] }
  }

  const stored = structuredClone(incoming)
  sessionPolicySnapshots.set(sessionId, stored)
  inheritedPolicyBaseline.delete(sessionId)

  const { resolvedApprovalIds, deniedApprovalIds } = settlePendingApprovalsForPolicy(
    sessionId,
    stored,
    options?.skipApprovalIds,
    options?.shouldSkipApprovalId,
    options?.evaluateDecision
  )
  return {
    accepted: true,
    version: stored.version,
    resolvedApprovalIds,
    ...(deniedApprovalIds.length > 0 ? { deniedApprovalIds } : {})
  }
}

export function clearSessionPolicySnapshot(sessionId: string): void {
  sessionPolicySnapshots.delete(sessionId)
  inheritedPolicyBaseline.delete(sessionId)
  sessionDeclaredToolClassifications.delete(sessionId)
  for (const [requestId, entry] of [...pendingApprovalPolicyCalls.entries()]) {
    if (entry.sessionId === sessionId) {
      pendingApprovalPolicyCalls.delete(requestId)
    }
  }
}

export function recordSessionDeclaredToolClassifications(
  sessionId: string,
  tools: ReadonlyArray<{
    readonly name: string
    readonly approval?: ToolClassification
    readonly parameters?: unknown
  }>
): void {
  if (!sessionId || tools.length === 0) return
  let map = sessionDeclaredToolClassifications.get(sessionId)
  for (const tool of tools) {
    if (!tool.name) continue
    if (!isValidClassification(tool.approval)) {
      map?.delete(tool.name)
      continue
    }
    if (!map) {
      map = new Map()
      sessionDeclaredToolClassifications.set(sessionId, map)
    }
    const effective: ToolClassification =
      tool.approval === 'read' &&
      tool.parameters !== undefined &&
      !isPureReadOnlyScriptToolSchema(tool.parameters)
        ? 'write'
        : tool.approval
    map.set(tool.name, effective)
  }
  if (map && map.size === 0) {
    sessionDeclaredToolClassifications.delete(sessionId)
  }
}

export function clearSessionDeclaredToolClassifications(
  sessionId: string,
  toolNames: Iterable<string>
): void {
  if (!sessionId) return
  const map = sessionDeclaredToolClassifications.get(sessionId)
  if (!map) return
  for (const toolName of toolNames) {
    if (toolName) map.delete(toolName)
  }
  if (map.size === 0) {
    sessionDeclaredToolClassifications.delete(sessionId)
  }
}

export function getDeclaredToolClassification(
  sessionId: string,
  toolName: string
): ToolClassification | undefined {
  return sessionDeclaredToolClassifications.get(sessionId)?.get(toolName)
}

export function registerPendingApprovalPolicyCall(
  requestId: string,
  entry: PendingApprovalPolicyEntry
): void {
  pendingApprovalPolicyCalls.set(requestId, entry)
}

export function clearPendingApprovalPolicyCall(requestId: string): void {
  pendingApprovalPolicyCalls.delete(requestId)
}

export function setSessionPolicyFromParams(params: unknown): SetSessionPolicyResult {
  const record = isRecord(params) ? params : {}
  const sessionId = stringValue(record.sessionId)
  const skipApprovalIds = Array.isArray(record.skipApprovalIds)
    ? new Set(
        record.skipApprovalIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
      )
    : undefined
  const shouldSkipApprovalId =
    typeof record.shouldSkipApprovalId === 'function'
      ? (record.shouldSkipApprovalId as (approvalId: string) => boolean)
      : undefined
  return setSessionPolicySnapshot(
    sessionId,
    record.snapshot,
    (skipApprovalIds && skipApprovalIds.size > 0) || shouldSkipApprovalId
      ? {
          ...(skipApprovalIds && skipApprovalIds.size > 0 ? { skipApprovalIds } : {}),
          ...(shouldSkipApprovalId ? { shouldSkipApprovalId } : {})
        }
      : undefined
  )
}

export function requestToolApproval(
  sessionId: string,
  event: UnknownRecord,
  agentRunId?: string,
  browserTextVault?: BrowserTextVault,
  policyMeta?: {
    readonly policyVersion?: number
    readonly policyReason?: string
    readonly policyCall?: ToolPolicyCall
  }
): Promise<unknown> {
  const requestId = randomUUID()
  const toolCallId = stringValue(event.toolCallId, requestId)
  sendEvent(
    'toolApproval',
    {
      requestId,
      toolCallId,
      toolName: stringValue(event.toolName),
      input:
        browserTextVault && stringValue(event.toolName) === 'browser'
          ? browserTextVault.approvalInput(stringValue(event.toolCallId), event.input)
          : isRecord(event.input)
            ? event.input
            : {},
      ...(agentRunId ? { agentRunId } : {}),
      ...(stringValue(event.outsideProject)
        ? { outsideProject: stringValue(event.outsideProject) }
        : {}),
      ...(policyMeta?.policyVersion !== undefined
        ? { policyVersion: policyMeta.policyVersion }
        : {}),
      ...(policyMeta?.policyReason ? { policyReason: policyMeta.policyReason } : {})
    },
    { sessionId }
  )
  return new Promise<unknown>((resolve) => {
    pendingToolApprovalScopes.set(requestId, {
      sessionId,
      ...(agentRunId ? { agentRunId } : {})
    })
    if (policyMeta?.policyCall) {
      registerPendingApprovalPolicyCall(requestId, {
        sessionId,
        ...(agentRunId ? { agentRunId } : {}),
        toolCallId,
        call: policyMeta.policyCall
      })
    }
    pendingToolApprovals.set(requestId, (result) => {
      pendingToolApprovalScopes.delete(requestId)
      clearPendingApprovalPolicyCall(requestId)
      resolve(result)
    })
  })
}

export function cancelPendingToolApprovals(scope: {
  sessionId: string
  agentRunId?: string
  reason: string
}): number {
  let cancelled = 0
  for (const [requestId, entry] of [...pendingToolApprovalScopes.entries()]) {
    if (entry.sessionId !== scope.sessionId) continue
    if (scope.agentRunId !== undefined && entry.agentRunId !== scope.agentRunId) continue
    pendingToolApprovalScopes.delete(requestId)
    clearPendingApprovalPolicyCall(requestId)
    const resolve = pendingToolApprovals.get(requestId)
    pendingToolApprovals.delete(requestId)
    if (!resolve) continue
    cancelled += 1
    resolve({ block: true, reason: scope.reason })
  }
  return cancelled
}
