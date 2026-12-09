import type { SkillHost } from '../content/skill-host'
import { writeAppLog } from '../app-logger'
import {
  sharedDesktopMcpApprovalGate,
  type DesktopMcpApprovalGate
} from '../engine/kernel-host/desktop-mcp-approval-gate'
import type { ToolApprovalContext, ToolApprovalRequest } from '../tool-approval'
import { createApprovalExtension } from '../tool-approval'
import type { PermissionMode, Project } from '../projects'
import type { InlineExtension } from '../runtime/runtime-adapter'
import { approvalDisplayCwd } from './approval-display-cwd'
import type { SessionSnapshot } from './session-lifecycle'
import { registerSkillToolClassificationsProvider } from './session-policy-snapshot'

export { sharedDesktopMcpApprovalGate }

type ToolClassification = 'exec' | 'read' | 'write' | undefined

export interface ToolClassificationSessionContext {
  readonly sessionKey: string
  readonly sessionId?: string
  readonly phiSessionId?: string
  readonly kernelSessionId?: string
}

interface CreationPromptRun {
  phiSessionId: string
  sessionGeneration: number
  runId: string
}

export interface SessionCreationApprovalContext {
  useRpc: boolean
  signal: AbortSignal
  sessionKey: string
  snapshot: SessionSnapshot
  generation: number
  sessionManifestId?: string
  project?: Project
}

export interface SessionCreationApprovalDependencies {
  policy: {
    classifyLocal(
      toolName: string,
      input: Record<string, unknown>,
      context?: ToolClassificationSessionContext
    ): ToolClassification
    permissionMode(sessionKey: string, snapshot: SessionSnapshot): PermissionMode
  }
  desktopMcpGate?: DesktopMcpApprovalGate
  runs: {
    active(sessionKey: string): CreationPromptRun | undefined
    sessionPath(sessionId: string): string
    backgroundRequested(request: {
      sessionId: string
      agentRunId: string
      approvalId: string
      toolName: string
      summary: string
      cwd: string
    }): void
    backgroundResolved(approvalId: string, decision: 'approved' | 'denied' | 'cancelled'): void
    requested(
      sessionId: string,
      approvalId: string,
      metadata: {
        toolName: string
        summary: string
        runId?: string
      }
    ): void
    approved(sessionId: string, approvalId: string, options?: { runId?: string }): void
    denied(sessionId: string, approvalId: string, options?: { runId?: string }): void
    cancelled(sessionId: string, approvalId: string, options?: { runId?: string }): void
  }
}

export interface SessionCreationApprovalSources {
  classifyLocal?: (
    toolName: string,
    input: Record<string, unknown>,
    context?: ToolClassificationSessionContext
  ) => ToolClassification
  skillHost?: Pick<SkillHost, 'approvalFor' | 'listToolClassifications'>
  permissionMode(sessionKey: string, snapshot: SessionSnapshot): PermissionMode
  desktopMcpGate?: DesktopMcpApprovalGate
  activeRun(sessionKey: string): CreationPromptRun | undefined
  sessionPath(sessionId: string): string
  background: Pick<
    SessionCreationApprovalDependencies['runs'],
    'backgroundRequested' | 'backgroundResolved'
  >
  runner: Pick<
    SessionCreationApprovalDependencies['runs'],
    'requested' | 'approved' | 'denied' | 'cancelled'
  >
}

export function createSessionCreationApprovalDependencies(
  sources: SessionCreationApprovalSources
): SessionCreationApprovalDependencies {
  if (sources.skillHost) {
    const skillHost = sources.skillHost
    registerSkillToolClassificationsProvider(() => skillHost.listToolClassifications())
  }
  const classifyLocal: SessionCreationApprovalDependencies['policy']['classifyLocal'] =
    sources.classifyLocal ?? ((toolName, input) => sources.skillHost?.approvalFor(toolName, input))
  return {
    policy: {
      classifyLocal,
      permissionMode: sources.permissionMode
    },
    ...(sources.desktopMcpGate ? { desktopMcpGate: sources.desktopMcpGate } : {}),
    runs: {
      active: sources.activeRun,
      sessionPath: sources.sessionPath,
      ...sources.background,
      ...sources.runner
    }
  }
}

function approvalLocation(
  context: SessionCreationApprovalContext
): Pick<ToolApprovalContext, 'cwd' | 'scopeNote' | 'writeScopeNote'> {
  return { cwd: approvalDisplayCwd(context.snapshot.cwd, context.project?.location) }
}

function approvalContext(
  context: SessionCreationApprovalContext,
  dependencies: SessionCreationApprovalDependencies,
  event: { approvalId?: string; agentRunId?: string; runId?: string } | undefined
): ToolApprovalContext | null {
  const run = dependencies.runs.active(context.sessionKey)
  const phiSessionId = run?.phiSessionId ?? context.sessionManifestId
  if (!phiSessionId) return null
  return {
    sessionId: phiSessionId,
    sessionPath: dependencies.runs.sessionPath(phiSessionId),
    sessionGeneration: run?.sessionGeneration ?? context.generation,
    runId: event?.agentRunId ?? event?.runId ?? run?.runId ?? 'background-agent',
    ...approvalLocation(context),
    ...(context.project?.name ? { projectName: context.project.name } : {})
  }
}

function validateApprovalRequestRun(
  context: SessionCreationApprovalContext,
  dependencies: SessionCreationApprovalDependencies,
  event: { approvalId?: string; agentRunId?: string; runId?: string }
): { valid: true } | { valid: false; reason: string } {
  if (event.agentRunId || !event.runId) return { valid: true }
  const active = dependencies.runs.active(context.sessionKey)
  if (active && active.runId !== event.runId) {
    writeAppLog({
      level: 'warn',
      event: 'approval_attribution_mismatch',
      sessionId: active.phiSessionId,
      runId: active.runId,
      metadata: {
        ...(event.approvalId ? { approvalId: event.approvalId } : {}),
        stage: 'pre_display',
        reason: 'run_id_mismatch',
        requestRunId: event.runId,
        activeRunId: active.runId
      }
    })
    return { valid: false, reason: 'Approval request belongs to an inactive run.' }
  }
  return { valid: true }
}

function canAttributeMainRunApproval(
  context: SessionCreationApprovalContext,
  dependencies: SessionCreationApprovalDependencies,
  request: ToolApprovalRequest,
  stage: 'requested' | 'approved' | 'denied' | 'cancelled'
): boolean {
  const active = dependencies.runs.active(context.sessionKey)
  if (!active) {
    writeAppLog({
      level: 'warn',
      event: 'approval_attribution_skipped',
      sessionId: request.sessionId,
      ...(request.runId ? { runId: request.runId } : {}),
      metadata: {
        approvalId: request.requestId,
        stage,
        reason: 'no_active_run',
        ...(request.runId ? { requestRunId: request.runId } : {})
      }
    })
    return false
  }
  if (request.runId && request.runId !== active.runId) {
    writeAppLog({
      level: 'warn',
      event: 'approval_attribution_mismatch',
      sessionId: request.sessionId,
      runId: active.runId,
      metadata: {
        approvalId: request.requestId,
        stage,
        reason: 'run_id_mismatch',
        requestRunId: request.runId,
        activeRunId: active.runId
      }
    })
    return false
  }
  return true
}

function recordRequested(
  context: SessionCreationApprovalContext,
  dependencies: SessionCreationApprovalDependencies,
  request: ToolApprovalRequest
): void {
  if (!request.sessionId) return
  if (request.agentRunId && request.cwd) {
    dependencies.runs.backgroundRequested({
      sessionId: request.sessionId,
      agentRunId: request.agentRunId,
      approvalId: request.requestId,
      toolName: request.toolName,
      summary: request.summary,
      cwd: request.cwd
    })
  } else {
    if (!canAttributeMainRunApproval(context, dependencies, request, 'requested')) return
    dependencies.runs.requested(request.sessionId, request.requestId, {
      toolName: request.toolName,
      summary: request.summary,
      ...(request.runId ? { runId: request.runId } : {})
    })
  }
}

function classificationContext(
  context: SessionCreationApprovalContext,
  dependencies: SessionCreationApprovalDependencies,
  kernelSessionId?: string
): ToolClassificationSessionContext {
  const phiSessionId =
    dependencies.runs.active(context.sessionKey)?.phiSessionId ?? context.sessionManifestId
  return {
    sessionKey: context.sessionKey,
    ...(phiSessionId ? { sessionId: phiSessionId, phiSessionId } : {}),
    ...(kernelSessionId ? { kernelSessionId } : {})
  }
}

function issueDesktopMcpApprovalTicket(
  context: SessionCreationApprovalContext,
  dependencies: SessionCreationApprovalDependencies,
  resolution: {
    request: ToolApprovalRequest
    input?: Record<string, unknown>
    kernelSessionId?: string
  }
): void {
  const { request, input, kernelSessionId } = resolution
  if (!dependencies.desktopMcpGate || !request.toolCallId) return
  const phiSessionId =
    request.sessionId ??
    dependencies.runs.active(context.sessionKey)?.phiSessionId ??
    context.sessionManifestId
  dependencies.desktopMcpGate.issueTicket({
    session: {
      ...(kernelSessionId ? { kernelSessionId } : {}),
      sessionKey: context.sessionKey,
      ...(phiSessionId ? { phiSessionId } : {})
    },
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    input: input ?? {}
  })
}

function recordResolved(
  context: SessionCreationApprovalContext,
  dependencies: SessionCreationApprovalDependencies,
  resolution: {
    request: ToolApprovalRequest
    approved: boolean
    input?: Record<string, unknown>
    kernelSessionId?: string
  }
): void {
  const { request, approved, input, kernelSessionId } = resolution
  if (approved) {
    issueDesktopMcpApprovalTicket(context, dependencies, { request, input, kernelSessionId })
  }
  if (!request.sessionId) return
  if (approved) {
    if (request.agentRunId) {
      dependencies.runs.backgroundResolved(request.requestId, 'approved')
    } else {
      if (!canAttributeMainRunApproval(context, dependencies, request, 'approved')) return
      dependencies.runs.approved(
        request.sessionId,
        request.requestId,
        request.runId ? { runId: request.runId } : undefined
      )
    }
  } else {
    if (request.agentRunId) {
      dependencies.runs.backgroundResolved(request.requestId, 'denied')
    } else {
      if (!canAttributeMainRunApproval(context, dependencies, request, 'denied')) return
      dependencies.runs.denied(
        request.sessionId,
        request.requestId,
        request.runId ? { runId: request.runId } : undefined
      )
    }
  }
}

function recordCancelled(
  context: SessionCreationApprovalContext,
  dependencies: SessionCreationApprovalDependencies,
  request: ToolApprovalRequest
): void {
  if (!request.sessionId) return
  if (request.agentRunId) {
    dependencies.runs.backgroundResolved(request.requestId, 'cancelled')
  } else {
    if (!canAttributeMainRunApproval(context, dependencies, request, 'cancelled')) return
    dependencies.runs.cancelled(
      request.sessionId,
      request.requestId,
      request.runId ? { runId: request.runId } : undefined
    )
  }
}

export function createSessionCreationExtensionFactories(
  context: SessionCreationApprovalContext,
  dependencies: SessionCreationApprovalDependencies
): InlineExtension[] {
  if (context.useRpc) return []
  return [
    createApprovalExtension({
      signal: context.signal,
      classifyTool: (toolName, input, meta) => {
        const sessionContext = classificationContext(context, dependencies, meta?.kernelSessionId)
        return (
          dependencies.desktopMcpGate?.classifyTool(sessionContext, toolName, input) ??
          dependencies.policy.classifyLocal(toolName, input, sessionContext)
        )
      },
      shouldGate: () =>
        dependencies.policy.permissionMode(context.sessionKey, context.snapshot) === 'ask',
      validateRequest: (event) => validateApprovalRequestRun(context, dependencies, event),
      getContext: (event) => approvalContext(context, dependencies, event),
      onApprovalRequested: (request) => recordRequested(context, dependencies, request),
      onApprovalResolved: (request, approved, input, meta) =>
        recordResolved(context, dependencies, {
          request,
          approved,
          input,
          kernelSessionId: meta?.kernelSessionId
        }),
      onApprovalCancelled: (request) => recordCancelled(context, dependencies, request)
    })
  ]
}
