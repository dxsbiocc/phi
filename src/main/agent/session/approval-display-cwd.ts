import type { ProjectLocation } from '../../../shared/projectLocation'

/** A remote session runs from a local anchor directory; approvals show the project's path on the server. */
export function approvalDisplayCwd(sessionCwd: string, location?: ProjectLocation): string {
  return location?.kind === 'ssh' ? location.remoteRoot : sessionCwd
}

export function pickApprovalEventMetadata(request: {
  toolName: string
  summary: string
  runId?: string
  toolCallId?: string
  capabilityInstall?: unknown
}): Record<string, unknown> {
  return {
    toolName: request.toolName,
    summary: request.summary,
    ...(request.runId ? { runId: request.runId } : {}),
    ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
    ...(request.capabilityInstall ? { capabilityInstall: request.capabilityInstall } : {})
  }
}
