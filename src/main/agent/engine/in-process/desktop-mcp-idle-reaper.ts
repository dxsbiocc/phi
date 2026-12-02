export const DEFAULT_DESKTOP_MCP_SCOPE_IDLE_TIMEOUT_MS = 30 * 60 * 1000

export type DesktopMcpIdleTimerHandle = ReturnType<typeof setTimeout>

export interface DesktopMcpIdleTimerAdapter {
  setTimeout: (callback: () => void, delayMs: number) => DesktopMcpIdleTimerHandle
  clearTimeout: (handle: DesktopMcpIdleTimerHandle) => void
}

export interface DesktopMcpIdleReaperOptions {
  idleTimeoutMs?: number
  timer?: DesktopMcpIdleTimerAdapter
  now?: () => number
}

interface DesktopMcpIdleEntry {
  readonly scopeId: string
  ready: boolean
  lastActivityAt: number
  timer?: DesktopMcpIdleTimerHandle
  readonly hasActiveCalls: () => boolean
  readonly isOpen: () => boolean
  readonly onIdle: () => void
}

const DEFAULT_IDLE_TIMER: DesktopMcpIdleTimerAdapter = {
  setTimeout(callback, delayMs) {
    const handle = setTimeout(callback, delayMs)
    handle.unref?.()
    return handle
  },
  clearTimeout(handle) {
    clearTimeout(handle)
  }
}

function normalizeIdleTimeoutMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_DESKTOP_MCP_SCOPE_IDLE_TIMEOUT_MS
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

export class DesktopMcpScopeIdleReaper {
  private idleTimeoutMs: number
  private timer: DesktopMcpIdleTimerAdapter
  private now: () => number
  private readonly entries = new Map<string, DesktopMcpIdleEntry>()

  constructor(options: DesktopMcpIdleReaperOptions = {}) {
    this.idleTimeoutMs = normalizeIdleTimeoutMs(options.idleTimeoutMs)
    this.timer = options.timer ?? DEFAULT_IDLE_TIMER
    this.now = options.now ?? (() => Date.now())
  }

  configure(options: DesktopMcpIdleReaperOptions = {}): void {
    const previousTimer = this.timer
    for (const entry of this.entries.values()) {
      if (entry.timer !== undefined) {
        previousTimer.clearTimeout(entry.timer)
        entry.timer = undefined
      }
    }
    this.idleTimeoutMs = normalizeIdleTimeoutMs(options.idleTimeoutMs)
    this.timer = options.timer ?? DEFAULT_IDLE_TIMER
    this.now = options.now ?? (() => Date.now())
    for (const entry of this.entries.values()) this.schedule(entry)
  }

  register(
    scopeId: string,
    hooks: {
      hasActiveCalls: () => boolean
      isOpen: () => boolean
      onIdle: () => void
    }
  ): void {
    this.clear(scopeId)
    this.entries.set(scopeId, {
      scopeId,
      ready: false,
      lastActivityAt: this.now(),
      hasActiveCalls: hooks.hasActiveCalls,
      isOpen: hooks.isOpen,
      onIdle: hooks.onIdle
    })
  }

  markReady(scopeId: string): void {
    const entry = this.entries.get(scopeId)
    if (!entry) return
    entry.ready = true
    entry.lastActivityAt = this.now()
    this.schedule(entry)
  }

  touch(scopeId: string): void {
    const entry = this.entries.get(scopeId)
    if (!entry) return
    entry.lastActivityAt = this.now()
    this.schedule(entry)
  }

  pause(scopeId: string): void {
    const entry = this.entries.get(scopeId)
    if (!entry) return
    entry.lastActivityAt = this.now()
    this.cancelTimer(entry)
  }

  onCallFinished(scopeId: string): void {
    const entry = this.entries.get(scopeId)
    if (!entry) return
    entry.lastActivityAt = this.now()
    this.schedule(entry)
  }

  clear(scopeId: string): void {
    const entry = this.entries.get(scopeId)
    if (!entry) return
    this.cancelTimer(entry)
    this.entries.delete(scopeId)
  }

  clearAll(): void {
    for (const entry of this.entries.values()) this.cancelTimer(entry)
    this.entries.clear()
  }

  lastActivityAt(scopeId: string): number | undefined {
    return this.entries.get(scopeId)?.lastActivityAt
  }

  stats(): { trackedScopes: number; armedTimers: number; idleTimeoutMs: number } {
    let armedTimers = 0
    for (const entry of this.entries.values()) {
      if (entry.timer !== undefined) armedTimers += 1
    }
    return {
      trackedScopes: this.entries.size,
      armedTimers,
      idleTimeoutMs: this.idleTimeoutMs
    }
  }

  private schedule(entry: DesktopMcpIdleEntry): void {
    this.cancelTimer(entry)
    if (this.idleTimeoutMs <= 0 || !entry.ready || !entry.isOpen() || entry.hasActiveCalls()) {
      return
    }
    const handle = this.timer.setTimeout(() => this.handleTimeout(entry), this.idleTimeoutMs)
    handle.unref?.()
    entry.timer = handle
  }

  private handleTimeout(entry: DesktopMcpIdleEntry): void {
    entry.timer = undefined
    if (this.entries.get(entry.scopeId) !== entry) return
    if (this.idleTimeoutMs <= 0 || !entry.ready || !entry.isOpen() || entry.hasActiveCalls()) {
      return
    }
    this.entries.delete(entry.scopeId)
    entry.onIdle()
  }

  private cancelTimer(entry: DesktopMcpIdleEntry): void {
    if (entry.timer === undefined) return
    this.timer.clearTimeout(entry.timer)
    entry.timer = undefined
  }
}
