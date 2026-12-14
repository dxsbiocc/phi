import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'

import { projectToolBoundaryDecision } from '../lib/project-boundary'

/** Asks the user about one call that reaches outside the project; null lets it run. */
export type OutsideProjectApproval = (
  event: { toolCallId: string; toolName: string; input: unknown },
  outsidePath: string
) => Promise<unknown>

/** Reports hard boundary denies through the unified `reportToolPolicyDenied` notification path. */
export type ProjectBoundaryHardDenyReporter = (
  event: { toolCallId: string; toolName: string; input: unknown },
  decision: { readonly reason: string; readonly outsidePath: string }
) => void

export interface ProjectToolBoundaryExtensionOptions {
  readonly isOutsidePathGranted?: (toolName: string, outsidePath: string) => boolean
  readonly onHardDeny?: ProjectBoundaryHardDenyReporter
}

export function createProjectToolBoundaryExtension(
  cwd: string,
  approveOutsideProject?: OutsideProjectApproval,
  agentDir?: string,
  extraAllowedWriteRoots?: readonly string[],
  grantOrOptions?:
    ((toolName: string, outsidePath: string) => boolean) | ProjectToolBoundaryExtensionOptions
): ExtensionFactory {
  const isOutsidePathGranted =
    typeof grantOrOptions === 'function' ? grantOrOptions : grantOrOptions?.isOutsidePathGranted
  const onHardDeny = typeof grantOrOptions === 'function' ? undefined : grantOrOptions?.onHardDeny
  return (pi) => {
    pi.on('tool_call', async (event) => {
      const decision = projectToolBoundaryDecision(
        cwd,
        event.toolName,
        event.input,
        agentDir,
        undefined,
        extraAllowedWriteRoots,
        isOutsidePathGranted
      )
      if (decision.allowed) return undefined
      if (!decision.approvable || !approveOutsideProject) {
        try {
          onHardDeny?.(event, { reason: decision.reason, outsidePath: decision.outsidePath })
        } catch {
          // Reporting failures must never bypass a hard boundary denial.
        }
        return { block: true, reason: decision.reason }
      }
      const result = await approveOutsideProject(event, decision.outsidePath)
      if (result === null || result === undefined) return undefined
      const policyDenyReason =
        typeof result === 'object' &&
        result !== null &&
        'policyDenied' in result &&
        (result as { policyDenied?: unknown }).policyDenied === true &&
        'reason' in result &&
        typeof (result as { reason?: unknown }).reason === 'string' &&
        (result as { reason: string }).reason.trim().length > 0
          ? (result as { reason: string }).reason
          : undefined
      return { block: true, reason: policyDenyReason ?? decision.reason }
    })
  }
}
