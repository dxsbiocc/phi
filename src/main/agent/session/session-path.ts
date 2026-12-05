const PHI_ONLY_SESSION_PREFIX = 'phi-session:'

export function phiOnlySessionPath(sessionId: string): string {
  return `${PHI_ONLY_SESSION_PREFIX}${sessionId}`
}

export function phiSessionIdFromPath(path: string): string | null {
  if (!path.startsWith(PHI_ONLY_SESSION_PREFIX)) return null
  const sessionId = path.slice(PHI_ONLY_SESSION_PREFIX.length)
  return sessionId.length > 0 ? sessionId : null
}

export function isPhiOnlySessionPath(path: string | undefined | null): boolean {
  return typeof path === 'string' && phiSessionIdFromPath(path) !== null
}
