import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'

import {
  DEFAULT_JUPYTER_IDLE_TIMEOUT_MS,
  JupyterIdleReaper,
  type JupyterIdleTimerAdapter
} from './jupyter-idle-reaper'
import {
  defaultServerIdentityProbe,
  extractJupyterEndpoint,
  sanitizeJupyterMessage,
  type JupyterEndpoint
} from './jupyter-server-probe'
import { resolveManagedJupyterLaunch, type ManagedJupyterOptions } from './managed-jupyter-server'

import { errorMessage } from '../../../shared/errorCodes'
export {
  DEFAULT_JUPYTER_IDLE_TIMEOUT_MS,
  type JupyterIdleTimerAdapter
} from './jupyter-idle-reaper'
export { extractJupyterEndpoint } from './jupyter-server-probe'
export type JupyterServerState = 'stopped' | 'starting' | 'ready' | 'error' | 'exited'

export type JupyterServerMessageCode =
  'starting' | 'stopped' | 'ready' | 'exited' | 'port_in_use' | 'abnormal_exit'

export interface JupyterServerMessageParams {
  port?: number
  exitCode?: number
  signal?: string
}

export interface JupyterServerPublicStatus {
  projectCwd: string
  state: JupyterServerState
  startedAt?: string
  exitedAt?: string
  pid?: number
  port?: number
  hasEndpoint: boolean
  message?: string
  messageCode?: JupyterServerMessageCode
  messageParams?: JupyterServerMessageParams
}

export type JupyterServerConnection = {
  url: string
  token?: string
  authorizationHeader?: () => string | undefined
  /** Non-sensitive identity that changes whenever the backing Jupyter process changes. */
  runtimeId?: string
}

export type JupyterServerLaunch = {
  port: number
  /** Absolute `jupyter` of `phi:jupyter@1` once resolved. */
  command?: string
  args?: string[]
  env?: Record<string, string>
}

export type JupyterLaunchContext = {
  runtimeSessionId?: string
  signal?: AbortSignal
}

/** Turns `{ port }` into a full launch, or throws (for example: environment not ready). */
export type JupyterLaunchResolver = (
  projectCwd: string,
  launch: JupyterServerLaunch,
  context?: JupyterLaunchContext
) => Promise<JupyterServerLaunch>

type StreamLike = {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
}

export interface ManagedJupyterProcess {
  pid?: number
  stdout?: StreamLike | null
  stderr?: StreamLike | null
  killed?: boolean
  kill(signal?: NodeJS.Signals): boolean
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  unref?: () => void
}

export type JupyterProcessFactory = (
  cwd: string,
  launch: JupyterServerLaunch
) => ManagedJupyterProcess
export type JupyterServerReadyProbe = (url: string) => Promise<boolean>
export type JupyterServerIdentityProbe = (url: string) => Promise<boolean>

type JupyterServerRecord = {
  projectCwd: string
  state: JupyterServerState
  process?: ManagedJupyterProcess
  startedAt?: string
  exitedAt?: string
  pid?: number
  port: number
  endpoint?: JupyterEndpoint
  /** Startup URL metadata; it is never a ready endpoint until the HTTP probe succeeds. */
  candidateEndpoint?: JupyterEndpoint
  /** False once stop/error/exit/ready makes further readiness probing invalid. */
  probeEligible: boolean
  /** True only while one bounded probe round is actually running. */
  readyProbeActive: boolean
  /** A valid banner asked for confirmation; coalesces repeated banners. */
  bannerProbeRequested: boolean
  /** The one post-exhaustion banner round has been used. */
  bannerProbeRoundUsed: boolean
  message?: string
  messageCode?: JupyterServerMessageCode
  messageParams?: JupyterServerMessageParams
  logs: string[]
  pendingOutput: string
  runtimeId: string
}

const MAX_LOG_LINES = 20
const MAX_PENDING_OUTPUT_LENGTH = 4000
export const PHI_JUPYTER_PORT = 28888
const READY_PROBE_ATTEMPTS = 40
const READY_PROBE_INTERVAL_MS = 250

export function jupyterPortForProject(projectCwd: string): number {
  void projectCwd
  // A single app-level port makes abnormal leftovers visible on the next start.
  return PHI_JUPYTER_PORT
}

export function jupyterServerArgs(launch: JupyterServerLaunch): string[] {
  return [
    'server',
    '--no-browser',
    '--ServerApp.ip=127.0.0.1',
    `--ServerApp.port=${launch.port}`,
    '--ServerApp.port_retries=0',
    '--ServerApp.open_browser=False',
    '--ServerApp.token=',
    '--ServerApp.password=',
    '--ServerApp.allow_remote_access=False'
  ]
}

function defaultProcessFactory(cwd: string, launch: JupyterServerLaunch): ManagedJupyterProcess {
  // Never an unresolved PATH lookup: only a managed or explicitly selected absolute launch.
  if (!launch.command || !launch.env) {
    throw new Error('Jupyter Server launch is not resolved')
  }
  return spawn(launch.command, launch.args ?? jupyterServerArgs(launch), {
    cwd,
    env: launch.env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  })
}

export function managedLaunchResolver(options: ManagedJupyterOptions = {}): JupyterLaunchResolver {
  return (_projectCwd, launch, context) =>
    resolveManagedJupyterLaunch(
      { ...launch, args: jupyterServerArgs(launch) },
      {
        ...options,
        ...(context?.runtimeSessionId ? { runtimeSessionId: context.runtimeSessionId } : {}),
        ...(context?.signal ? { signal: context.signal } : {})
      }
    )
}

function resolveProjectCwd(workingDirectory: string): string {
  const projectCwd = realpathSync(workingDirectory)
  if (!statSync(projectCwd).isDirectory()) {
    throw new Error('Project path is not a directory')
  }
  return projectCwd
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timeout = setTimeout(resolve, ms)
    timeout.unref?.()
  })
}

function publicStatus(record: JupyterServerRecord): JupyterServerPublicStatus {
  return {
    projectCwd: record.projectCwd,
    state: record.state,
    startedAt: record.startedAt,
    exitedAt: record.exitedAt,
    pid: record.pid,
    port: record.endpoint?.port ?? record.port,
    hasEndpoint: Boolean(record.endpoint),
    message: record.message,
    ...(record.messageCode ? { messageCode: record.messageCode } : {}),
    ...(record.messageParams ? { messageParams: record.messageParams } : {})
  }
}

function setRecordMessage(
  record: JupyterServerRecord,
  message: string,
  code?: JupyterServerMessageCode,
  params?: JupyterServerMessageParams
): void {
  record.message = message
  if (code) record.messageCode = code
  else delete record.messageCode
  if (params) record.messageParams = params
  else delete record.messageParams
}

export class JupyterServerRegistry {
  private readonly records = new Map<string, JupyterServerRecord>()
  private readonly createProcess: JupyterProcessFactory
  private readonly resolveLaunch?: JupyterLaunchResolver
  private readonly port?: number
  private readonly readyProbe: JupyterServerReadyProbe
  private readonly identityProbe: JupyterServerIdentityProbe
  private readonly readyProbeAttempts: number
  private readonly readyProbeIntervalMs: number
  private readonly now: () => Date
  private readonly idleReaper: JupyterIdleReaper

  constructor(
    options: {
      createProcess?: JupyterProcessFactory
      /**
       * Defaults to the managed `phi:jupyter@1` resolver unless `createProcess` is injected
       * without a resolver (tests that fake the process).
       */
      resolveLaunch?: JupyterLaunchResolver
      /** Options for the default managed resolver (runtime root, builds, build prompt). */
      managed?: ManagedJupyterOptions
      /** Overrides the fixed app port (integration tests). */
      port?: number
      readyProbe?: JupyterServerReadyProbe
      identityProbe?: JupyterServerIdentityProbe
      readyProbeAttempts?: number
      readyProbeIntervalMs?: number
      now?: () => Date
      idleTimeoutMs?: number
      idleTimer?: JupyterIdleTimerAdapter
    } = {}
  ) {
    this.createProcess = options.createProcess ?? defaultProcessFactory
    const resolveLaunch =
      options.resolveLaunch ??
      (options.createProcess ? undefined : managedLaunchResolver(options.managed))
    if (resolveLaunch) this.resolveLaunch = resolveLaunch
    if (options.port !== undefined) this.port = options.port
    this.readyProbe = options.readyProbe ?? defaultServerIdentityProbe
    this.identityProbe = options.identityProbe ?? defaultServerIdentityProbe
    this.readyProbeAttempts = options.readyProbeAttempts ?? READY_PROBE_ATTEMPTS
    this.readyProbeIntervalMs = options.readyProbeIntervalMs ?? READY_PROBE_INTERVAL_MS
    this.now = options.now ?? (() => new Date())
    this.idleReaper = new JupyterIdleReaper({
      idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_JUPYTER_IDLE_TIMEOUT_MS,
      timer: options.idleTimer,
      now: this.now
    })
  }

  status(workingDirectory: string): JupyterServerPublicStatus {
    const projectCwd = resolveProjectCwd(workingDirectory)
    return publicStatus(
      this.records.get(projectCwd) ?? {
        projectCwd,
        port: this.port ?? jupyterPortForProject(projectCwd),
        state: 'stopped',
        probeEligible: false,
        readyProbeActive: false,
        bannerProbeRequested: false,
        bannerProbeRoundUsed: false,
        logs: [],
        pendingOutput: '',
        runtimeId: ''
      }
    )
  }

  activeStatuses(): JupyterServerPublicStatus[] {
    return [...this.records.values()]
      .filter((record) => record.state !== 'stopped' && record.state !== 'exited')
      .map(publicStatus)
  }

  connection(workingDirectory: string): JupyterServerConnection | null {
    const projectCwd = resolveProjectCwd(workingDirectory)
    const record = this.records.get(projectCwd)
    if (!record?.endpoint || record.state !== 'ready') return null
    return { ...record.endpoint }
  }

  beginActivity(workingDirectory: string): void {
    this.idleReaper.beginActivity(this.projectKey(workingDirectory))
  }

  endActivity(workingDirectory: string): void {
    this.idleReaper.endActivity(this.projectKey(workingDirectory))
  }

  touchActivity(workingDirectory: string): void {
    this.idleReaper.touchActivity(this.projectKey(workingDirectory))
  }

  private isPortOwnedByAnotherActiveProject(projectCwd: string, port: number): boolean {
    for (const [otherCwd, other] of this.records) {
      if (otherCwd === projectCwd) continue
      if ((other.state === 'starting' || other.state === 'ready') && other.port === port) {
        return true
      }
    }
    return false
  }

  private allocateProjectPort(projectCwd: string): number {
    if (this.port !== undefined) return this.port
    let candidate = jupyterPortForProject(projectCwd)
    let attempts = 0
    while (this.isPortOwnedByAnotherActiveProject(projectCwd, candidate) && attempts < 64) {
      candidate += 1
      attempts += 1
    }
    return candidate
  }

  start(workingDirectory: string, context: JupyterLaunchContext = {}): JupyterServerPublicStatus {
    const projectCwd = resolveProjectCwd(workingDirectory)
    const existing = this.records.get(projectCwd)
    if (existing && (existing.state === 'starting' || existing.state === 'ready')) {
      if (existing.state === 'ready') this.idleReaper.touchActivity(projectCwd)
      return publicStatus(existing)
    }

    const record: JupyterServerRecord = {
      projectCwd,
      port: this.allocateProjectPort(projectCwd),
      state: 'starting',
      startedAt: this.now().toISOString(),
      message: 'Starting Jupyter Server',
      messageCode: 'starting',
      probeEligible: true,
      readyProbeActive: false,
      bannerProbeRequested: false,
      bannerProbeRoundUsed: false,
      logs: [],
      pendingOutput: '',
      runtimeId: randomUUID()
    }
    this.records.set(projectCwd, record)
    this.idleReaper.register({
      projectCwd,
      runtimeId: record.runtimeId,
      isReady: () => this.records.get(projectCwd) === record && record.state === 'ready',
      onIdle: () => this.reapIdleRecord(record)
    })

    const launch: JupyterServerLaunch = { port: record.port }
    if (this.resolveLaunch) {
      void this.resolveAndSpawn(record, this.resolveLaunch, launch, context)
    } else {
      this.spawnInto(record, launch)
    }

    return publicStatus(record)
  }

  stop(workingDirectory: string): JupyterServerPublicStatus {
    const projectCwd = resolveProjectCwd(workingDirectory)
    const record = this.records.get(projectCwd)
    if (!record) return this.status(projectCwd)
    this.stopRecord(record)
    return publicStatus(record)
  }

  disposeAll(): void {
    for (const record of this.records.values()) this.stopRecord(record)
    this.idleReaper.clearAll()
  }

  private projectKey(workingDirectory: string): string {
    try {
      return resolveProjectCwd(workingDirectory)
    } catch {
      return workingDirectory
    }
  }

  private stopRecord(record: JupyterServerRecord, message = 'Jupyter Server stopped'): void {
    this.idleReaper.clear(record.projectCwd, record.runtimeId)
    this.disableProbes(record)
    record.state = 'stopped'
    delete record.endpoint
    record.exitedAt = this.now().toISOString()
    setRecordMessage(record, message, 'stopped')
    if (record.process && !record.process.killed) {
      record.process.kill('SIGTERM')
    }
  }

  private reapIdleRecord(record: JupyterServerRecord): void {
    if (this.records.get(record.projectCwd) !== record || record.state !== 'ready') return
    this.stopRecord(record, 'Jupyter Server stopped after idle timeout')
  }

  private async resolveAndSpawn(
    record: JupyterServerRecord,
    resolve: JupyterLaunchResolver,
    launch: JupyterServerLaunch,
    context: JupyterLaunchContext
  ): Promise<void> {
    let resolved: JupyterServerLaunch
    try {
      resolved = await resolve(record.projectCwd, launch, context)
    } catch (error) {
      if (this.records.get(record.projectCwd) === record && record.state === 'starting') {
        this.markError(record, error)
      }
      return
    }
    if (this.records.get(record.projectCwd) !== record || record.state !== 'starting') return
    this.spawnInto(record, resolved)
  }

  private spawnInto(record: JupyterServerRecord, launch: JupyterServerLaunch): void {
    try {
      const process = this.createProcess(record.projectCwd, launch)
      record.process = process
      record.pid = process.pid
      process.unref?.()
      process.stdout?.on('data', (chunk) => this.consumeOutput(record, chunk))
      process.stderr?.on('data', (chunk) => this.consumeOutput(record, chunk))
      process.on('error', (error) => this.markError(record, error))
      process.on('exit', (code, signal) => this.markExited(record, code, signal))
      this.scheduleReadyProbe(record)
    } catch (error) {
      this.markError(record, error)
    }
  }

  private consumeOutput(record: JupyterServerRecord, chunk: Buffer | string): void {
    // A process pipe can split a port number or token across chunks. Consume
    // complete lines before interpreting a startup URL.
    const combined = record.pendingOutput + chunk.toString()

    const lastNewlineIndex = combined.lastIndexOf('\n')
    const completeText = lastNewlineIndex >= 0 ? combined.slice(0, lastNewlineIndex) : ''
    const remainder = lastNewlineIndex >= 0 ? combined.slice(lastNewlineIndex + 1) : combined
    record.pendingOutput = remainder.slice(-MAX_PENDING_OUTPUT_LENGTH)

    const lines = completeText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map(sanitizeJupyterMessage)
    if (lines.length > 0) {
      record.logs.push(...lines)
      record.logs.splice(0, Math.max(0, record.logs.length - MAX_LOG_LINES))
      const latest = lines.at(-1)
      if (latest) setRecordMessage(record, latest)
    }

    // A startup URL is only a candidate endpoint until the HTTP health probe
    // confirms that the server is actually listening on the expected port.
    if (record.state !== 'starting' || !record.probeEligible) return
    const endpoint = extractJupyterEndpoint(completeText, record.port)
    if (endpoint) {
      const candidate = this.validatedCandidateEndpoint(record, endpoint)
      if (candidate) {
        record.candidateEndpoint = candidate
        this.requestReadyProbe(record)
      }
    }
  }

  private validatedCandidateEndpoint(
    record: JupyterServerRecord,
    endpoint: JupyterEndpoint
  ): JupyterEndpoint | null {
    if (endpoint.port !== record.port) return null
    try {
      const url = new URL(endpoint.url)
      // extractJupyterEndpoint normalizes localhost to 127.0.0.1; reject any
      // other host so banner metadata can never redirect the connection.
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
      if (url.hostname !== '127.0.0.1') return null
      return {
        url: url.toString(),
        port: record.port,
        ...(endpoint.token ? { token: endpoint.token } : {})
      }
    } catch {
      return null
    }
  }

  private markReady(record: JupyterServerRecord, endpoint: JupyterEndpoint): void {
    this.disableProbes(record)
    record.endpoint = {
      ...endpoint,
      runtimeId: record.runtimeId
    }
    record.port = endpoint.port ?? record.port
    record.state = 'ready'
    setRecordMessage(record, 'Jupyter Server is ready', 'ready')
    this.idleReaper.markReady(record.projectCwd, record.runtimeId)
  }

  private disableProbes(record: JupyterServerRecord): void {
    record.probeEligible = false
    record.readyProbeActive = false
    record.bannerProbeRequested = false
  }

  private canStartProbe(record: JupyterServerRecord): boolean {
    return (
      this.records.get(record.projectCwd) === record &&
      record.state === 'starting' &&
      record.probeEligible &&
      !record.process?.killed
    )
  }

  private canCompleteReadyProbe(record: JupyterServerRecord): boolean {
    return this.canStartProbe(record) && record.readyProbeActive
  }

  private scheduleReadyProbe(record: JupyterServerRecord): void {
    this.startProbeRound(record)
  }

  private startProbeRound(record: JupyterServerRecord): void {
    if (!this.canStartProbe(record) || record.readyProbeActive) return
    record.readyProbeActive = true
    void this.probeUntilReady(record)
  }

  private requestReadyProbe(record: JupyterServerRecord): void {
    if (!this.canStartProbe(record)) return
    record.bannerProbeRequested = true
    if (record.readyProbeActive) return
    this.startBannerProbeRound(record)
  }

  private startBannerProbeRound(record: JupyterServerRecord): void {
    if (!record.bannerProbeRequested || record.bannerProbeRoundUsed) return
    if (!this.canStartProbe(record) || record.readyProbeActive) return
    record.bannerProbeRoundUsed = true
    this.startProbeRound(record)
  }

  private async probeUntilReady(record: JupyterServerRecord): Promise<void> {
    try {
      for (let attempt = 0; attempt < this.readyProbeAttempts; attempt += 1) {
        await delay(this.readyProbeIntervalMs)
        if (!this.canCompleteReadyProbe(record)) return

        const url = `http://127.0.0.1:${record.port}/`
        const ready = await this.readyProbe(url)
        if (!ready) continue
        if (!this.canCompleteReadyProbe(record)) return
        const candidate =
          record.candidateEndpoint?.port === record.port ? record.candidateEndpoint : undefined
        this.markReady(
          record,
          candidate ?? {
            url,
            port: record.port
          }
        )
        return
      }
    } finally {
      record.readyProbeActive = false
      // A banner that arrived during the final pending probe still gets one
      // bounded follow-up round; repeated banners coalesce via the request flag.
      this.startBannerProbeRound(record)
    }
  }

  private markError(record: JupyterServerRecord, error: unknown): void {
    this.idleReaper.clear(record.projectCwd, record.runtimeId)
    this.disableProbes(record)
    delete record.endpoint
    record.state = 'error'
    setRecordMessage(record, sanitizeJupyterMessage(errorMessage(error)))
    record.exitedAt = this.now().toISOString()
  }

  private markExited(
    record: JupyterServerRecord,
    code: number | null,
    signal: NodeJS.Signals | null
  ): void {
    if (record.state === 'stopped' || record.state === 'error' || record.state === 'exited') return
    this.disableProbes(record)
    if (code !== 0 && record.state === 'starting') {
      // The process we just spawned can die immediately because our fixed
      // port is already held by a Jupyter Server left running from a prior
      // Phi session (spawned processes are intentionally unref()'d, so they
      // outlive an app restart or crash). Adopt that server instead of
      // surfacing a spurious "Jupyter Server won't start" failure -- the
      // user just wants a working kernel, not to know an old process leaked.
      void this.tryAdoptRunningServer(record, code, signal)
      return
    }
    this.idleReaper.clear(record.projectCwd, record.runtimeId)
    delete record.endpoint
    record.state = 'exited'
    record.exitedAt = this.now().toISOString()
    setRecordMessage(record, 'Jupyter Server exited', 'exited')
  }

  private async tryAdoptRunningServer(
    record: JupyterServerRecord,
    code: number | null,
    signal: NodeJS.Signals | null
  ): Promise<void> {
    const url = `http://127.0.0.1:${record.port}/`
    const isJupyterServer = await this.identityProbe(url)
    // Stop/error/replacement may win while the identity probe is in flight.
    if (
      this.records.get(record.projectCwd) !== record ||
      record.state !== 'starting' ||
      record.probeEligible ||
      record.readyProbeActive ||
      record.process?.killed
    ) {
      return
    }
    if (
      isJupyterServer &&
      !this.isPortOwnedByAnotherActiveProject(record.projectCwd, record.port)
    ) {
      this.markReady(record, { url, port: record.port })
      return
    }
    this.idleReaper.clear(record.projectCwd, record.runtimeId)
    delete record.endpoint
    record.state = 'error'
    record.exitedAt = this.now().toISOString()
    const portConflict = record.logs.some((line) =>
      /port .*(already in use|not available)/i.test(line)
    )
    if (portConflict) {
      setRecordMessage(
        record,
        `Port ${record.port} is occupied by another process that is not a usable Jupyter Server`,
        'port_in_use',
        { port: record.port }
      )
      return
    }
    setRecordMessage(
      record,
      `Jupyter Server exited abnormally${code === null ? '' : ` (${code})`}${signal ? ` ${signal}` : ''}`,
      'abnormal_exit',
      {
        ...(code === null ? {} : { exitCode: code }),
        ...(signal ? { signal } : {})
      }
    )
  }
}
