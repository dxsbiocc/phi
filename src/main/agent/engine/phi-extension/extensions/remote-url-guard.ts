import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'

import { protectedHomeWriteDecision, sharedReferenceReadRoots } from '../lib/project-boundary'
import { remoteUrlGuardDecision } from '../lib/remote-url'
import type { ProjectBoundaryHardDenyReporter } from './project-boundary'

export interface RemoteUrlGuardOptions {
  readonly cwd?: string
  readonly agentDir?: string
  readonly onHardDeny?: ProjectBoundaryHardDenyReporter
}

/**
 * Mounted for main sessions and specialists alike, with or without a project, so it also
 * carries the protected home check: shell commands and `eval` never touch shell profiles or credentials.
 */
export function createRemoteUrlGuardExtension(options?: RemoteUrlGuardOptions): ExtensionFactory {
  const sharedRoots = options?.agentDir ? sharedReferenceReadRoots(options.agentDir) : undefined
  return (pi) => {
    pi.on('tool_call', async (event) => {
      const home = protectedHomeWriteDecision(
        event.toolName,
        event.input,
        options?.cwd,
        options?.agentDir,
        sharedRoots
      )
      if (!home.allowed) {
        try {
          options?.onHardDeny?.(event, { reason: home.reason, outsidePath: home.outsidePath })
        } catch {
          // Reporting failures must never bypass a protected-home denial.
        }
        return { block: true, reason: home.reason }
      }
      const decision = remoteUrlGuardDecision(event.toolName, event.input)
      return decision.allowed ? undefined : { block: true, reason: decision.reason }
    })
  }
}
