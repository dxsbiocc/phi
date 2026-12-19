import { AsyncLocalStorage } from 'node:async_hooks'
import { VERSION } from '@oh-my-pi/pi-coding-agent'
import { McpEndpoint } from '@oh-my-pi/pi-coding-agent/mcp/host/endpoint'
import { StdioUpstream } from '@oh-my-pi/pi-coding-agent/mcp/host/stdio-upstream'
import { PINNED_OMP_VERSION } from '../omp-version'

interface OwnedChild {
  pid: number
  exited: Promise<unknown>
  kill(signal: 'SIGKILL'): unknown
}

type StdioConnectFn = StdioUpstream['connect']
type EndpointAttachFn = McpEndpoint['attach']
type SpawnFn = Parameters<StdioConnectFn>[0]

const owners = new AsyncLocalStorage<OwnedStdioTransportScope>()
const ownerBySpawnFn = new WeakMap<SpawnFn, OwnedStdioTransportScope | 'shared'>()
// Revalidated against 19.7.1: StdioUpstream connect/close, McpEndpoint attach, and ManagedChild spawn ownership.
const CLEANUP_TIMEOUT_MS = 10_000
let hooksInstalled = false
let connectHook: StdioConnectFn | undefined
let attachHook: EndpointAttachFn | undefined

function unsupported(): Error {
  return new Error('Unsupported MCP SDK stdio cleanup API; Phi cannot safely lease this transport')
}

function recordSpawnOwner(spawn: SpawnFn, owner: OwnedStdioTransportScope): void {
  const existing = ownerBySpawnFn.get(spawn)
  if (!existing) {
    ownerBySpawnFn.set(spawn, owner)
  } else if (existing !== owner) {
    ownerBySpawnFn.set(spawn, 'shared')
  }
}

function resolveSpawnOwner(spawn: SpawnFn): OwnedStdioTransportScope | undefined {
  const recorded = ownerBySpawnFn.get(spawn)
  return recorded && recorded !== 'shared' ? recorded : undefined
}

function installHooks(): void {
  if (hooksInstalled) {
    if (
      StdioUpstream.prototype.connect !== connectHook ||
      McpEndpoint.prototype.attach !== attachHook
    ) {
      throw unsupported()
    }
    return
  }
  if (VERSION !== PINNED_OMP_VERSION)
    throw new Error(
      `Unsupported MCP SDK stdio cleanup API: Phi pins OMP ${PINNED_OMP_VERSION} but the loaded SDK is ${String(VERSION)}`
    )
  const connect = StdioUpstream.prototype.connect
  const close = StdioUpstream.prototype.close
  const attach = McpEndpoint.prototype.attach
  if (
    typeof connect !== 'function' ||
    typeof close !== 'function' ||
    typeof attach !== 'function'
  ) {
    throw unsupported()
  }

  // Propagate the attaching session's OwnedStdioTransportScope across its McpEndpoint
  // tunnel callbacks so lazy first starts and explicit restarts keep exact per-session ownership.
  McpEndpoint.prototype.attach = function (tunnel): void {
    const alsOwner = owners.getStore()
    if (!alsOwner || !tunnel || typeof tunnel.start !== 'function') {
      return attach.call(this, tunnel)
    }
    const originalStart = tunnel.start
    const hadOwnStart = Object.hasOwn(tunnel, 'start')
    tunnel.start = function (onData, onClose) {
      return originalStart.call(
        this,
        (chunk) => owners.run(alsOwner, () => onData(chunk)),
        typeof onClose === 'function' ? () => owners.run(alsOwner, () => onClose()) : onClose
      )
    }
    try {
      return attach.call(this, tunnel)
    } finally {
      if (hadOwnStart) tunnel.start = originalStart
      else delete (tunnel as { start?: unknown }).start
    }
  }

  StdioUpstream.prototype.connect = function (spawn, signal): Promise<void> {
    const alsOwner = owners.getStore()
    if (alsOwner && typeof spawn === 'function') {
      recordSpawnOwner(spawn, alsOwner)
    }
    const owner = alsOwner ?? (typeof spawn === 'function' ? resolveSpawnOwner(spawn) : undefined)
    if (!owner) return connect.call(this, spawn, signal)
    if (owner.stopping) {
      return Promise.reject(new Error('Owned MCP stdio connection is closing'))
    }
    if (typeof spawn !== 'function') {
      return Promise.reject(unsupported())
    }
    owner.captureTransport(this)
    const wrappedSpawn: typeof spawn = (spec) => {
      if (owner.stopping) throw new Error('Owned MCP stdio connection is closing')
      const child = spawn(spec)
      owner.captureChild(child)
      return child
    }
    const pending = connect.call(this, wrappedSpawn, signal)
    owner.captureConnect(pending)
    return pending
  }

  connectHook = StdioUpstream.prototype.connect
  attachHook = McpEndpoint.prototype.attach
  hooksInstalled = true
}

/**
 * The SDK returns timeout failures before its background close completes. Capture at its
 * public connect seam, before spawn/initialize, so failed handshakes retain ownership too.
 * Async-local ownership is propagated across each attached McpEndpoint tunnel and keyed by
 * per-endpoint spawn closure identity, leaving unrelated SDK transports and concurrent
 * sessions using the same command+args completely isolated.
 */
export class OwnedStdioTransportScope {
  stopping = false
  private readonly transports = new Set<StdioUpstream>()
  private readonly connecting = new Set<Promise<void>>()
  private readonly children = new Set<OwnedChild>()
  private readonly exited = new WeakSet<OwnedChild>()
  private complete?: Promise<void>
  private unsupportedChild = false

  constructor() {
    installHooks()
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
