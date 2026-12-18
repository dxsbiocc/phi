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
  const key = session.instanceKey
  return typeof key !== 'string' || key.startsWith('main:')
    ? (session as unknown as AgentSession)
    : undefined
}
