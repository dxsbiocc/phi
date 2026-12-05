import type { SupervisorRequest, SupervisorTerminationResult } from './terminal-protocol'

const USER_TERMINATION_DEADLINE_MS = 4_800
const QUIT_TERMINATION_DEADLINE_MS = 1_300

type TerminationMode = 'user' | 'quit'
type TerminationOptions = { group: true; gracefulMs: number; timeoutMs: number }

/** A retained native process handle, not an independently looked-up PID. */
export interface ManagedProcessHandle {
  readonly pid: number
  status(): string
  children(): ManagedProcessHandle[]
  terminate(options: TerminationOptions): Promise<unknown>
}

interface ManagedProcess {
  root: ManagedProcessHandle
  descendants: Map<number, ManagedProcessHandle>
}

interface NativeTermination {
  observers: Set<() => void>
}

export interface TerminalSupervisorProcessOptions {
  fromPid: (pid: number) => ManagedProcessHandle | null | undefined
  isRunning: (processRef: ManagedProcessHandle) => boolean
  diagnostic: (message: string) => void
  now?: () => number
  /** Dependency-injected by deterministic tests only; the process entry uses the fixed budgets. */
  terminationBudgetMs?: Record<TerminationMode, number>
}

/** Owns only registered roots and their native descendant handles. A lost native
 * acknowledgement cannot strand the protocol request or accumulate repeated native work. */
export class TerminalSupervisorProcesses {
  private readonly managed = new Map<string, ManagedProcess>()
  private readonly nativeTerminations = new WeakMap<ManagedProcessHandle, NativeTermination>()
  private readonly now: () => number
  private readonly terminationBudgetMs: Record<TerminationMode, number>

  constructor(private readonly options: TerminalSupervisorProcessOptions) {
    this.now = options.now ?? Date.now
    this.terminationBudgetMs = options.terminationBudgetMs ?? {
      user: USER_TERMINATION_DEADLINE_MS,
      quit: QUIT_TERMINATION_DEADLINE_MS
    }
  }

  refresh(): void {
    for (const entry of this.managed.values()) this.refreshDescendants(entry)
  }

  async terminateAll(mode: TerminationMode): Promise<SupervisorTerminationResult> {
    const entries = [...this.managed.values()]
    const deadline = this.now() + this.terminationBudgetMs[mode]
    await Promise.all(entries.map((entry) => this.terminateEntry(entry, mode, deadline)))
    return this.terminationResult(entries)
  }

  async handleRequest(request: SupervisorRequest): Promise<unknown> {
    switch (request.type) {
      case 'register': {
        if (this.managed.has(request.terminalId)) {
          throw new Error(`Terminal ${request.terminalId} is already registered`)
        }
        const root = this.options.fromPid(request.pid)
        if (!root) throw new Error(`Process ${request.pid} could not be registered`)
        this.managed.set(request.terminalId, { root, descendants: new Map() })
        return { registered: true }
      }
      case 'terminate': {
        const entry = this.managed.get(request.terminalId)
        if (!entry) throw new Error(`Terminal ${request.terminalId} is not registered`)
        return await this.terminateEntry(entry, request.mode)
      }
      case 'terminateAll':
        return await this.terminateAll(request.mode)
      case 'forget': {
        const entry = this.managed.get(request.terminalId)
        if (!entry) return { forgotten: false }
        this.refreshDescendants(entry)
        // A prior response may be stale by the time forget arrives. Only release
        // registered ownership when the retained handles still attest termination.
        if (!this.terminationResult([entry]).allExited) {
          throw new Error('Registered terminal process termination could not be confirmed')
        }
        this.managed.delete(request.terminalId)
        return { forgotten: true }
      }
      case 'ping':
        return { pong: true }
    }
  }

  private isRunning(processRef: ManagedProcessHandle): boolean {
    try {
      return this.options.isRunning(processRef)
    } catch {
      return true
    }
  }

  private refreshDescendants(entry: ManagedProcess): void {
    for (const [pid, processRef] of entry.descendants) {
      if (!this.isRunning(processRef)) entry.descendants.delete(pid)
    }
    if (!this.isRunning(entry.root)) return

    const visited = new Set<number>([entry.root.pid])
    const visit = (parent: ManagedProcessHandle): void => {
      let children: ManagedProcessHandle[]
      try {
        children = parent.children()
      } catch {
        return
      }
      for (const child of children) {
        if (visited.has(child.pid)) continue
        visited.add(child.pid)
        const retained = entry.descendants.get(child.pid)
        // Native Process objects are stable references, but children() may wrap
        // the same live process anew each time. Keep the already-owned handle
        // unless it no longer reports running; an unknown status stays owned.
        if (!retained || !this.isRunning(retained)) {
          if (retained) entry.descendants.delete(child.pid)
          if (this.isRunning(child)) entry.descendants.set(child.pid, child)
        }
        visit(child)
      }
    }
    visit(entry.root)
  }

  private entryReferences(entry: ManagedProcess): ManagedProcessHandle[] {
    return [entry.root, ...entry.descendants.values()]
  }

  private terminationResult(entries: ManagedProcess[]): SupervisorTerminationResult {
    const survivors = new Set<number>()
    for (const entry of entries) {
      for (const processRef of this.entryReferences(entry)) {
        if (this.isRunning(processRef)) survivors.add(processRef.pid)
      }
    }
    return { allExited: survivors.size === 0, survivors: [...survivors].sort((a, b) => a - b) }
  }

  private startNativeTermination(
    processRef: ManagedProcessHandle,
    options: TerminationOptions
  ): NativeTermination {
    const existing = this.nativeTerminations.get(processRef)
    if (existing) return existing
    const attempt: NativeTermination = { observers: new Set() }
    this.nativeTerminations.set(processRef, attempt)
    const settle = (): void => {
      this.nativeTerminations.delete(processRef)
      for (const observer of attempt.observers) observer()
    }
    void Promise.resolve()
      .then(() => processRef.terminate(options))
      .then(settle, () => {
        settle()
        this.reportUnacknowledged('a registered process did not acknowledge termination')
      })
    return attempt
  }

  private async terminateRef(
    processRef: ManagedProcessHandle,
    options: TerminationOptions,
    deadline: number
  ): Promise<void> {
    if (!this.isRunning(processRef)) return
    const attempt = this.startNativeTermination(processRef, options)
    // Do not Promise.race repeatedly against a potentially never-settling native
    // promise: that retains every losing observer. Remove it at the local deadline.
    const waitMs = Math.max(
      0,
      Math.min(deadline - this.now(), options.gracefulMs + options.timeoutMs)
    )
    if (waitMs === 0) return
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer)
        attempt.observers.delete(finish)
        resolve()
      }
      const timer = setTimeout(() => {
        finish()
        this.reportUnacknowledged(
          'a registered process did not acknowledge termination before the deadline'
        )
      }, waitMs)
      timer.unref?.()
      attempt.observers.add(finish)
    })
  }

  private reportUnacknowledged(message: string): void {
    try {
      this.options.diagnostic(message)
    } catch {
      // A lost diagnostics sink must not strand ownership or an observer.
    }
  }

  private async terminateEntry(
    entry: ManagedProcess,
    mode: TerminationMode,
    deadline = this.now() + this.terminationBudgetMs[mode]
  ): Promise<SupervisorTerminationResult> {
    this.refreshDescendants(entry)
    if (mode === 'quit') {
      const remaining = Math.max(1, deadline - this.now())
      const gracefulMs = Math.min(900, Math.max(0, remaining - 1))
      const options = {
        group: true,
        gracefulMs,
        timeoutMs: Math.max(1, Math.min(400, remaining - gracefulMs))
      } as const
      await Promise.all(
        this.entryReferences(entry).map((processRef) =>
          this.terminateRef(processRef, options, deadline)
        )
      )
      return this.terminationResult([entry])
    }

    const rootRemaining = Math.max(1, deadline - this.now())
    const rootGracefulMs = Math.min(2_000, Math.max(0, rootRemaining - 1))
    await this.terminateRef(
      entry.root,
      {
        group: true,
        gracefulMs: rootGracefulMs,
        timeoutMs: Math.max(1, rootRemaining - rootGracefulMs)
      },
      deadline
    )
    const remainingDescendants = [...entry.descendants.values()].filter((ref) =>
      this.isRunning(ref)
    )
    const descendantTimeoutMs = Math.max(1, deadline - this.now())
    await Promise.all(
      remainingDescendants.map((processRef) =>
        this.terminateRef(
          processRef,
          {
            group: true,
            gracefulMs: 0,
            timeoutMs: descendantTimeoutMs
          },
          deadline
        )
      )
    )
    // The native promise's fulfillment (or timeout) is never proof of exit.
    return this.terminationResult([entry])
  }
}
