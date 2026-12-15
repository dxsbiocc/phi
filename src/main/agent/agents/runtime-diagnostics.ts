import { errorMessage } from '../../../shared/errorCodes'

export function runtimeDiagnosticCandidate(error: unknown): string | undefined {
  const parts: string[] = []
  const primary = errorMessage(error).trim()
  if (primary) parts.push(primary)
  if (error instanceof Error && error.cause !== undefined) {
    const causeMsg = errorMessage(error.cause).trim()
    if (causeMsg && !primary.includes(causeMsg)) parts.push(causeMsg)
  }
  const code =
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code.trim()
      : ''
  if (code && !parts.some((part) => part.includes(code))) parts.push(code)
  return parts.length > 0 ? parts.join(': ') : undefined
}

export function agentRunDisplayName(run: { agent: string; displayName?: string }): string {
  return run.displayName ?? run.agent
}
