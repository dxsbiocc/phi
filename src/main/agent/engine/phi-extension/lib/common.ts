/**
 * Deliberately local, not imported from src/shared/guards.
 *
 * Everything under phi-extension/ is bundled and uploaded to the remote host, and
 * validatePhiExtensionBundle rejects any dependency that lives outside the bundle:
 * importing the shared guard fails with "Missing extension dependency in
 * lib/common.ts: ../../../../../shared/guards". Keeping this copy is the bundle
 * contract, not leftover duplication.
 */
import type { AgentSession } from '@oh-my-pi/pi-coding-agent'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Narrow a same-thread AgentSessionHandle from AgentRegistry to its live AgentSession. */
export function asLocalAgentSession(session: unknown): AgentSession | undefined {
  if (!isRecord(session)) return undefined
  // RemoteAgentSession and PeerAgentSession carry `home: ThreadId` for cross-thread proxies;
  // concrete AgentSession instances on either main or worker threads never define `home`.
  if (typeof session.home === 'string') return undefined
  return session as unknown as AgentSession
}

export function sessionHasPendingAsyncWork(
  session:
    | {
        asyncJobManager?: {
          getRunningJobs?: () => readonly unknown[]
          hasPendingDeliveries?: () => boolean
        }
        hasWakeAfterTurn?: () => boolean
      }
    | undefined
): boolean {
  if (!session) return false
  const manager = session.asyncJobManager
  if (
    manager &&
    typeof manager.getRunningJobs === 'function' &&
    manager.getRunningJobs().length > 0
  )
    return true
  if (
    manager &&
    typeof manager.hasPendingDeliveries === 'function' &&
    manager.hasPendingDeliveries()
  )
    return true
  return session.hasWakeAfterTurn?.() === true
}
