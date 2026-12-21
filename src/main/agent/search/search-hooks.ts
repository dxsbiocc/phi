export interface SearchSessionHooks {
  onSessionChanged(sessionId: string): void
  onSessionDeleted(sessionId: string): void
}

let activeHooks: SearchSessionHooks | null = null

export function registerSearchSessionHooks(hooks: SearchSessionHooks | null): void {
  activeHooks = hooks
}

export function notifySearchSessionChanged(sessionId: string): void {
  if (!activeHooks || !sessionId) return
  try {
    activeHooks.onSessionChanged(sessionId)
  } catch {
    // Search indexing must never break primary session persistence.
  }
}

export function notifySearchSessionDeleted(sessionId: string): void {
  if (!activeHooks || !sessionId) return
  try {
    activeHooks.onSessionDeleted(sessionId)
  } catch {
    // Search indexing must never break primary session deletion.
  }
}
