import { AsyncLocalStorage } from 'node:async_hooks'
import { VERSION } from '@oh-my-pi/pi-coding-agent'
import { StdioUpstream } from '@oh-my-pi/pi-coding-agent/mcp/host/stdio-upstream'
import { PINNED_OMP_VERSION } from '../omp-version'

interface OwnedChild {
  pid: number
  exited: Promise<unknown>
  kill(signal: 'SIGKILL'): unknown
}

type StdioConnectFn = StdioUpstream['connect']

const owners = new AsyncLocalStorage<OwnedStdioTransportScope>()
const scopesBySpawnKey = new Map<string, Set<OwnedStdioTransportScope>>()
// Revalidated against 19.7.1: StdioUpstream connect/close and ManagedChild spawn ownership.
const CLEANUP_TIMEOUT_MS = 10_000
let hooksInstalled = false
let connectHook: StdioConnectFn | undefined

function spawnKey(command: string, args: readonly string[] = []): string {
  return JSON.stringify([command, ...args])
}

function findScopeForSpawnSpec(spec: unknown): OwnedStdioTransportScope | undefined {
  if (!spec || typeof spec !== 'object') return undefined
  const command = Reflect.get(spec, 'application') ?? Reflect.get(spec, 'command')
  const args = Reflect.get(spec, 'args')
  if (typeof command !== 'string') return undefined
  const key = spawnKey(command, Array.isArray(args) ? (args as string[]) : [])
  const matches = scopesBySpawnKey.get(key)
  if (!matches || matches.size === 0) return undefined
  let fallback: OwnedStdioTransportScope | undefined
  for (const candidate of matches) {
    if (!candidate.stopping) fallback = candidate
  }
  return fallback
}

function unsupported(): Error {
  return new Error('Unsupported MCP SDK stdio cleanup API; Phi cannot safely lease this transport')
}

function installHooks(): void {
  if (hooksInstalled) {
    if (StdioUpstream.prototype.connect !== connectHook) throw unsupported()
    return
  }
  if (VERSION !== PINNED_OMP_VERSION)
    throw new Error(
      `Unsupported MCP SDK stdio cleanup API: Phi pins OMP ${PINNED_OMP_VERSION} but the loaded SDK is ${String(VERSION)}`
    )
  const connect = StdioUpstream.prototype.connect
  const close = StdioUpstream.prototype.close
  if (typeof connect !== 'function' || typeof close !== 'function') throw unsupported()
  StdioUpstream.prototype.connect = function (spawn, signal): Promise<void> {
    const alsOwner = owners.getStore()
    if (alsOwner?.stopping) {
      return Promise.reject(new Error('Owned MCP stdio connection is closing'))
    }
    if (!alsOwner && scopesBySpawnKey.size === 0) return connect.call(this, spawn, signal)
    if (typeof spawn !== 'function') {
      return alsOwner ? Promise.reject(unsupported()) : connect.call(this, spawn, signal)
    }
    if (alsOwner) alsOwner.captureTransport(this)
    const pendingRef: { value?: Promise<void> } = {}
    const wrappedSpawn: typeof spawn = (spec) => {
      const owner = alsOwner ?? findScopeForSpawnSpec(spec)
      if (owner) {
        if (owner.stopping) throw new Error('Owned MCP stdio connection is closing')
        owner.captureTransport(this)
        if (!alsOwner && pendingRef.value) owner.captureConnect(pendingRef.value)
      }
      const child = spawn(spec)
      if (owner) owner.captureChild(child)
      return child
    }
    const pending = connect.call(this, wrappedSpawn, signal)
    pendingRef.value = pending
    if (alsOwner) alsOwner.captureConnect(pending)
    return pending
  }
  connectHook = StdioUpstream.prototype.connect
  hooksInstalled = true
}

/**
 * The SDK returns timeout failures before its background close completes. Capture at its
 * public connect seam, before spawn/initialize, so failed handshakes retain ownership too.
 * Async-local ownership leaves unrelated SDK transports and subprocesses unchanged, with a
 * spawn-spec fallback for McpEndpoint restarts that cross native exit callbacks.
 */
export class OwnedStdioTransportScope {
  stopping = false
  private readonly transports = new Set<StdioUpstream>()
  private readonly connecting = new Set<Promise<void>>()
  private readonly children = new Set<OwnedChild>()
  private readonly exited = new WeakSet<OwnedChild>()
  private readonly spawnKeys = new Set<string>()
  private complete?: Promise<void>
  private unsupportedChild = false

  constructor() {
    installHooks()
  }

  registerSpawn(command: string, args?: readonly string[]): void {
    const key = spawnKey(command, args)
    this.spawnKeys.add(key)
    let set = scopesBySpawnKey.get(key)
    if (!set) {
      set = new Set()
      scopesBySpawnKey.set(key, set)
    }
    set.add(this)
  }

  private unregisterSpawns(): void {
    for (const key of this.spawnKeys) {
      const set = scopesBySpawnKey.get(key)
      if (!set) continue
      set.delete(this)
      if (set.size === 0) scopesBySpawnKey.delete(key)
    }
    this.spawnKeys.clear()
  }

  run<T>(operation: () => Promise<T>): Promise<T> {
    installHooks()
    if (this.stopping) return Promise.reject(new Error('Owned MCP stdio connection is closing'))
    return owners.run(this, operation)
  }

  captureTransport(transport: StdioUpstream): void {
    if (this.transports.has(transport)) return
    this.transports.add(transport)
    const close = transport.close.bind(transport)
    let closing: Promise<void> | undefined
    transport.close = () => (closing ??= close())
  }

  captureConnect(pending: Promise<void>): void {
    this.connecting.add(pending)
    void pending.finally(() => this.connecting.delete(pending)).catch(() => undefined)
  }

  captureChild(value: unknown): void {
    if (!value || typeof value !== 'object') {
      this.unsupportedChild = true
      throw unsupported()
    }
    const pid: unknown = Reflect.get(value, 'pid')
    const exited: unknown = Reflect.get(value, 'exited')
    const kill: unknown = Reflect.get(value, 'kill')
    if (
      typeof pid !== 'number' ||
      !Number.isSafeInteger(pid) ||
      pid < 1 ||
      !exited ||
      typeof exited !== 'object' ||
      typeof Reflect.get(exited, 'then') !== 'function' ||
      typeof kill !== 'function'
    ) {
      this.unsupportedChild = true
      throw unsupported()
    }
    const child = value as OwnedChild
    this.children.add(child)
    void child.exited.then(() => this.exited.add(child)).catch(() => undefined)
  }

  private async finish(): Promise<void> {
    // connect() can still be resolving its spawn command when an outer timeout fires.
    // Wait for that stage before closing, so no child can spawn after an empty close.
    await Promise.allSettled([...this.connecting])
    await Promise.allSettled([...this.transports].map((transport) => transport.close()))
    for (const child of this.children) {
      // SDK close is bounded and can return without an exit acknowledgement. Preserve
      // the real handle and require exited, even after its private handle was cleared.
      try {
        if (!this.exited.has(child)) child.kill('SIGKILL')
      } catch {
        /* A completed handle is already safe. */
      }
    }
    await Promise.all([...this.children].map((child) => child.exited))
    if (this.unsupportedChild) throw unsupported()
  }

  /** A rejected drain leaves the caller's lease held; it must never report safe release. */
  async drain(): Promise<void> {
    this.stopping = true
    this.unregisterSpawns()
    this.complete ??= this.finish()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.complete,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(new Error('Owned MCP stdio cleanup timed out; environment remains leased')),
            CLEANUP_TIMEOUT_MS
          )
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
