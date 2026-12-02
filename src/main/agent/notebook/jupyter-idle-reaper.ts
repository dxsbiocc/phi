export const DEFAULT_JUPYTER_IDLE_TIMEOUT_MS = 30 * 60 * 1000

export type JupyterIdleTimerHandle = ReturnType<typeof setTimeout>

export interface JupyterIdleTimerAdapter {
  setTimeout: (callback: () => void, delayMs: number) => JupyterIdleTimerHandle
  clearTimeout: (handle: JupyterIdleTimerHandle) => void
}

export interface JupyterIdleReaperOptions {
  idleTimeoutMs?: number
  timer?: JupyterIdleTimerAdapter
  now?: () => Date
}

interface IdleReaperEntry {
  readonly projectCwd: string
  readonly runtimeId: string
  ready: boolean
  activeOperations: number
  lastActivityAt: number
  timer?: JupyterIdleTimerHandle
  readonly isReady: () => boolean
  readonly onIdle: () => void
}

interface RuntimeActivityHooks {
  readonly begin: () => () => void
  readonly touch: () => void
}

const DEFAULT_IDLE_TIMER: JupyterIdleTimerAdapter = {
  setTimeout(callback, delayMs) {
    const handle = setTimeout(callback, delayMs)
    handle.unref?.()
    return handle
  },
  clearTimeout(handle) {
    clearTimeout(handle)
  }
}

const activeRuntimeHooks = new Map<string, RuntimeActivityHooks>()

function normalizeIdleTimeoutMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_JUPYTER_IDLE_TIMEOUT_MS
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

/**
 * Brackets an active operation against the managed local Jupyter server owning `connection`.
 * Returns an idempotent completion callback that decrements active operations once.
 */
export function beginJupyterConnectionActivity(
  connection: { runtimeId?: string } | null | undefined
): () => void {
  const runtimeId = connection?.runtimeId
  if (!runtimeId) return () => undefined
  return activeRuntimeHooks.get(runtimeId)?.begin() ?? (() => undefined)
}

/** Refreshes last-activity timestamp for the managed local Jupyter server owning `connection`. */
export function touchJupyterConnectionActivity(
  connection: { runtimeId?: string } | null | undefined
): void {
  const runtimeId = connection?.runtimeId
  if (!runtimeId) return
  activeRuntimeHooks.get(runtimeId)?.touch()
}

export class JupyterIdleReaper {
  readonly idleTimeoutMs: number
  private readonly timer: JupyterIdleTimerAdapter
  private readonly now: () => Date
  private readonly entries = new Map<string, IdleReaperEntry>()

  constructor(options: JupyterIdleReaperOptions = {}) {
    this.idleTimeoutMs = normalizeIdleTimeoutMs(options.idleTimeoutMs)
    this.timer = options.timer ?? DEFAULT_IDLE_TIMER
    this.now = options.now ?? (() => new Date())
  }

  register(input: {
    projectCwd: string
    runtimeId: string
    isReady: () => boolean
    onIdle: () => void
  }): void {
    this.clear(input.projectCwd)
    const entry: IdleReaperEntry = {
      projectCwd: input.projectCwd,
      runtimeId: input.runtimeId,
      ready: false,
      activeOperations: 0,
      lastActivityAt: this.now().getTime(),
      isReady: input.isReady,
      onIdle: input.onIdle
    }
    this.entries.set(input.projectCwd, entry)
    activeRuntimeHooks.set(input.runtimeId, {
      begin: () => this.beginForEntry(entry),
      touch: () => this.touchForEntry(entry)
    })
  }

  markReady(projectCwd: string, runtimeId: string): void {
    const entry = this.entries.get(projectCwd)
    if (!entry || entry.runtimeId !== runtimeId) return
    entry.ready = true
    entry.lastActivityAt = this.now().getTime()
    this.schedule(entry)
  }

  beginActivity(projectCwd: string): void {
    const entry = this.entries.get(projectCwd)
    if (!entry) return
    entry.activeOperations += 1
    entry.lastActivityAt = this.now().getTime()
    this.cancelTimer(entry)
  }

  endActivity(projectCwd: string): void {
    const entry = this.entries.get(projectCwd)
    if (!entry) return
    entry.activeOperations = Math.max(0, entry.activeOperations - 1)
    entry.lastActivityAt = this.now().getTime()
    this.schedule(entry)
  }

  touchActivity(projectCwd: string): void {
    const entry = this.entries.get(projectCwd)
    if (!entry) return
    this.touchForEntry(entry)
  }

  clear(projectCwd: string, runtimeId?: string): void {
    const entry = this.entries.get(projectCwd)
    if (!entry) return
    if (runtimeId !== undefined && entry.runtimeId !== runtimeId) return
    this.cancelTimer(entry)
    this.entries.delete(projectCwd)
    activeRuntimeHooks.delete(entry.runtimeId)
  }

  clearAll(): void {
    for (const entry of this.entries.values()) {
      this.cancelTimer(entry)
      activeRuntimeHooks.delete(entry.runtimeId)
    }
    this.entries.clear()
  }

  activeOperationCount(projectCwd: string): number {
    return this.entries.get(projectCwd)?.activeOperations ?? 0
  }

  lastActivityAt(projectCwd: string): number | undefined {
    return this.entries.get(projectCwd)?.lastActivityAt
  }

  armedTimerCount(): number {
    let count = 0
    for (const entry of this.entries.values()) {
      if (entry.timer !== undefined) count += 1
    }
    return count
  }

  private beginForEntry(entry: IdleReaperEntry): () => void {
    if (this.entries.get(entry.projectCwd) !== entry) return () => undefined
    entry.activeOperations += 1
    entry.lastActivityAt = this.now().getTime()
    this.cancelTimer(entry)
    let ended = false
    return () => {
      if (ended) return
      ended = true
      if (this.entries.get(entry.projectCwd) !== entry) return
      entry.activeOperations = Math.max(0, entry.activeOperations - 1)
      entry.lastActivityAt = this.now().getTime()
      this.schedule(entry)
    }
  }

  private touchForEntry(entry: IdleReaperEntry): void {
    if (this.entries.get(entry.projectCwd) !== entry) return
    entry.lastActivityAt = this.now().getTime()
    this.schedule(entry)
  }

  private schedule(entry: IdleReaperEntry): void {
    this.cancelTimer(entry)
    if (this.idleTimeoutMs <= 0 || !entry.ready || !entry.isReady() || entry.activeOperations > 0) {
      return
    }
    const handle = this.timer.setTimeout(() => this.handleTimeout(entry), this.idleTimeoutMs)
    handle.unref?.()
    entry.timer = handle
  }

  private handleTimeout(entry: IdleReaperEntry): void {
    entry.timer = undefined
    if (this.entries.get(entry.projectCwd) !== entry) return
    if (this.idleTimeoutMs <= 0 || !entry.ready || !entry.isReady() || entry.activeOperations > 0) {
      return
    }
    this.clear(entry.projectCwd, entry.runtimeId)
    entry.onIdle()
  }

  private cancelTimer(entry: IdleReaperEntry): void {
    if (entry.timer === undefined) return
    this.timer.clearTimeout(entry.timer)
    entry.timer = undefined
  }
}
