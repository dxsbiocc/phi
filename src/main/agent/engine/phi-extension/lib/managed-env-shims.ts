import { createHash, randomBytes } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import {
  isPurePythonVenv,
  resolveManagedEcosystems,
  resolveRuntimeRoots,
  type EcosystemLockConstraint,
  type ManagedEcosystemId,
  type ManagedEcosystemOverride,
  type ManagedEcosystemResolution
} from './managed-env-resolution'
import {
  buildPosixShimScript,
  buildWindowsShimScript,
  formatManagedRuntimeEnvironmentsBlock
} from './managed-env-shim-templates'

export {
  resolveManagedEcosystems,
  type EcosystemConstraintScope,
  type EcosystemLockConstraint,
  type EcosystemResolutionConflict,
  type ManagedEcosystemId,
  type ManagedEcosystemOverride,
  type ManagedEcosystemResolution,
  type ManagedEcosystemSource,
  type ResolveManagedEcosystemsOptions
} from './managed-env-resolution'
export {
  buildPosixShimScript,
  buildWindowsShimScript,
  formatManagedRuntimeEnvironmentsBlock
} from './managed-env-shim-templates'

export interface ManagedEnvShimSnapshot {
  readonly shimDir: string | undefined
  readonly resolutions: readonly ManagedEcosystemResolution[]
  readonly fingerprint: string
}

export interface ManagedEnvShimLease {
  readonly shimDir: string | undefined
  readonly fingerprint: string
  release(): void
}

export interface ManagedEnvShimOptions {
  readonly sessionId: string
  readonly cwd: string
  readonly agentDir?: string
  readonly platform?: NodeJS.Platform
  readonly shimRootDir?: string
  readonly locks?: Partial<Record<ManagedEcosystemId, readonly EcosystemLockConstraint[]>>
  readonly localExtensions?: Partial<Record<ManagedEcosystemId, ManagedEcosystemOverride>>
  readonly sessionDefaults?: Partial<Record<ManagedEcosystemId, ManagedEcosystemOverride>>
  /** When false, `PHI_BYPASS_MANAGED_SHIMS=1` is ignored inside generated shims (§2.2). */
  readonly allowHostBypass?: boolean
}

const shimDirRefCounts = new Map<string, number>()

function acquireShimDirRef(dirPath: string): void {
  shimDirRefCounts.set(dirPath, (shimDirRefCounts.get(dirPath) ?? 0) + 1)
}

function releaseShimDirRef(dirPath: string): void {
  const current = shimDirRefCounts.get(dirPath) ?? 0
  if (current <= 1) {
    shimDirRefCounts.delete(dirPath)
    try {
      if (existsSync(dirPath)) {
        rmSync(dirPath, { recursive: true, force: true })
      }
    } catch {
      // Ignore cleanup failures on teardown.
    }
  } else {
    shimDirRefCounts.set(dirPath, current - 1)
  }
}

export function activeShimDirRefCount(dirPath: string): number {
  return shimDirRefCounts.get(dirPath) ?? 0
}

function safeSessionDirName(sessionId: string): string {
  const cleaned = sessionId.replace(/[^A-Za-z0-9._-]/g, '_')
  if (cleaned.length > 0 && cleaned.length <= 64) return cleaned
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 24)
}

function statFingerprint(filePath: string): string {
  try {
    const st = statSync(filePath)
    return `${st.ino}:${st.mode}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`
  } catch {
    return 'missing'
  }
}

function prefixProbePaths(
  prefix: string,
  ecosystem: ManagedEcosystemId,
  platform: NodeJS.Platform
): string[] {
  if (platform !== 'win32') {
    const binDir = join(prefix, 'bin')
    const cmds = ecosystem === 'python' ? ['python3', 'python', 'pytest'] : ['Rscript', 'R']
    return [prefix, binDir, ...cmds.map((cmd) => join(binDir, cmd))]
  }
  if (ecosystem === 'python') {
    return [
      prefix,
      join(prefix, 'Scripts'),
      join(prefix, 'Library', 'bin'),
      join(prefix, 'python.exe'),
      join(prefix, 'python3.exe'),
      join(prefix, 'Scripts', 'python.exe'),
      join(prefix, 'Scripts', 'pytest.exe'),
      join(prefix, 'Library', 'bin', 'python.exe')
    ]
  }
  return [
    prefix,
    join(prefix, 'Library', 'bin'),
    join(prefix, 'bin', 'x64'),
    join(prefix, 'bin', 'x64', 'Rscript.exe'),
    join(prefix, 'bin', 'Rscript.exe'),
    join(prefix, 'lib', 'R', 'bin', 'x64'),
    join(prefix, 'lib', 'R', 'bin', 'x64', 'Rscript.exe'),
    join(prefix, 'lib', 'R', 'bin', 'Rscript.exe')
  ]
}

function prefixFingerprint(
  prefix: string,
  ecosystem: ManagedEcosystemId,
  platform: NodeJS.Platform
): string {
  const rootFp = statFingerprint(prefix)
  if (rootFp === 'missing') return 'missing'
  const probes = prefixProbePaths(prefix, ecosystem, platform)
  // probes[0] is always `prefix` itself; reuse rootFp instead of stat'ing it twice.
  const parts = [rootFp]
  for (let i = 1; i < probes.length; i++) {
    parts.push(statFingerprint(probes[i]))
  }
  return parts.join(':')
}

function isShimUpToDate(filePath: string, content: string, platform: NodeJS.Platform): boolean {
  try {
    if (!existsSync(filePath) || readFileSync(filePath, 'utf8') !== content) return false
    if (platform !== 'win32') {
      accessSync(filePath, fsConstants.X_OK)
    }
    return true
  } catch {
    return false
  }
}

function atomicWriteShim(filePath: string, content: string, platform: NodeJS.Platform): void {
  if (isShimUpToDate(filePath, content, platform)) {
    return
  }
  const tmpPath = join(
    dirname(filePath),
    `.${basename(filePath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  )
  try {
    writeFileSync(tmpPath, content, 'utf8')
    if (platform !== 'win32') {
      chmodSync(tmpPath, 0o755)
    }
    renameSync(tmpPath, filePath)
  } catch (error) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup errors for temporary file.
    }
    throw error
  }
}

export class ManagedEnvShimController {
  private readonly sessionId: string
  private readonly cwd: string
  private readonly agentDir?: string
  private readonly platform: NodeJS.Platform
  private readonly rootDir: string
  private readonly sessionDirPrefix: string
  private readonly allowHostBypass: boolean
  private readonly locks?: Partial<Record<ManagedEcosystemId, readonly EcosystemLockConstraint[]>>
  private readonly localExtensions: Partial<Record<ManagedEcosystemId, ManagedEcosystemOverride>>
  private readonly sessionDefaults?: Partial<Record<ManagedEcosystemId, ManagedEcosystemOverride>>
  private currentShimDir?: string
  private lastSourceFingerprint?: string
  private lastSnapshot?: ManagedEnvShimSnapshot
  private stateRevision = 0
  private disposed = false

  constructor(options: ManagedEnvShimOptions) {
    this.sessionId = options.sessionId
    this.cwd = options.cwd
    this.agentDir = options.agentDir
    this.platform = options.platform ?? process.platform
    this.rootDir = options.shimRootDir ?? join(tmpdir(), 'phi-shims')
    this.sessionDirPrefix = safeSessionDirName(this.sessionId)
    this.allowHostBypass = options.allowHostBypass ?? true
    this.locks = options.locks
    this.localExtensions = options.localExtensions ? { ...options.localExtensions } : {}
    this.sessionDefaults = options.sessionDefaults ? { ...options.sessionDefaults } : undefined
  }

  /**
   * Updates a run-local extension for a single unlocked ecosystem without
   * affecting the other ecosystem. Refuses to override a locked ecosystem.
   */
  setLocalExtension(
    ecosystem: ManagedEcosystemId,
    override: ManagedEcosystemOverride | undefined
  ): void {
    const existingLocks = this.locks?.[ecosystem]?.filter((c) => c.scope !== 'wrapper_internal')
    if (existingLocks && existingLocks.length > 0) {
      throw new Error(
        `Cannot replace locked ${ecosystem} environment without explicit approval (${existingLocks.map((l) => l.sourceLabel).join(', ')})`
      )
    }
    if (override) {
      this.localExtensions[ecosystem] = override
    } else {
      delete this.localExtensions[ecosystem]
    }
    this.stateRevision += 1
    this.lastSourceFingerprint = undefined
  }

  getLocalExtensions(): Partial<Record<ManagedEcosystemId, ManagedEcosystemOverride>> {
    return { ...this.localExtensions }
  }

  /**
   * Acquires an immutable ref-counted lease on the current shim directory so
   * child runs, background jobs, or kernels keep their exact shim snapshot even
   * if the parent session switches environments or disposes (§2.2).
   */
  acquireLease(): ManagedEnvShimLease {
    const snapshot = this.sync()
    const pinnedDir = snapshot.shimDir
    if (pinnedDir) acquireShimDirRef(pinnedDir)
    let released = false
    return {
      shimDir: pinnedDir,
      fingerprint: snapshot.fingerprint,
      release: (): void => {
        if (released) return
        released = true
        if (pinnedDir) releaseShimDirRef(pinnedDir)
      }
    }
  }

  private computeSourceFingerprint(resolutions?: readonly ManagedEcosystemResolution[]): string {
    const runtimeRoots = resolveRuntimeRoots(this.agentDir)
    const parts = [
      `rev:${this.stateRevision}`,
      `bypass:${this.allowHostBypass ? '1' : '0'}`,
      ...runtimeRoots.map((root) => statFingerprint(join(root, 'state', 'environments.json')))
    ]
    parts.push(statFingerprint(join(this.cwd, '.phi', 'environments.json')))
    const prefixFpCache = new Map<string, string>()
    const cachedPrefixFp = (prefix: string, ecosystem: ManagedEcosystemId): string => {
      const key = `${ecosystem}\0${prefix}`
      let fp = prefixFpCache.get(key)
      if (fp === undefined) {
        fp = prefixFingerprint(prefix, ecosystem, this.platform)
        prefixFpCache.set(key, fp)
      }
      return fp
    }
    const activeResolutions = resolutions ?? this.lastSnapshot?.resolutions
    if (activeResolutions) {
      for (const res of activeResolutions) {
        if (
          res.prefix &&
          (res.source === 'external' ||
            res.source === 'locked' ||
            res.source === 'local_extension' ||
            res.source === 'session_default' ||
            Boolean(res.conflict))
        ) {
          parts.push(`prefix:${res.source}:${cachedPrefixFp(res.prefix, res.ecosystem)}`)
        } else if (res.unavailableExternalBinding) {
          parts.push(
            `ext-unavail:${cachedPrefixFp(res.unavailableExternalBinding.prefix, res.ecosystem)}`
          )
        }
      }
    }
    for (const [eco, ext] of Object.entries(this.localExtensions)) {
      if (ext?.prefix) {
        parts.push(`cfg-local:${eco}:${cachedPrefixFp(ext.prefix, eco as ManagedEcosystemId)}`)
      }
    }
    for (const [eco, def] of Object.entries(this.sessionDefaults ?? {})) {
      if (def?.prefix) {
        parts.push(`cfg-default:${eco}:${cachedPrefixFp(def.prefix, eco as ManagedEcosystemId)}`)
      }
    }
    for (const [eco, list] of Object.entries(this.locks ?? {})) {
      for (const lock of list ?? []) {
        if (lock.prefix) {
          parts.push(`cfg-lock:${eco}:${cachedPrefixFp(lock.prefix, eco as ManagedEcosystemId)}`)
        }
      }
    }
    return parts.join('|')
  }

  /**
   * Synchronizes the session's immutable shim directory with the latest ready managed
   * environments. Fast-paths when index/override mtimes have not changed; creates a new
   * content-addressed immutable directory on change and releases the old reference.
   */
  sync(): ManagedEnvShimSnapshot {
    if (this.disposed) {
      return { shimDir: undefined, resolutions: [], fingerprint: 'disposed' }
    }
    if (this.lastSourceFingerprint !== undefined && this.lastSnapshot) {
      const sourceFp = this.computeSourceFingerprint()
      if (
        this.lastSourceFingerprint === sourceFp &&
        (!this.lastSnapshot.shimDir || existsSync(this.lastSnapshot.shimDir))
      ) {
        return this.lastSnapshot
      }
    }

    const resolutions = resolveManagedEcosystems({
      cwd: this.cwd,
      agentDir: this.agentDir,
      platform: this.platform,
      ...(this.locks ? { locks: this.locks } : {}),
      ...(Object.keys(this.localExtensions).length > 0
        ? { localExtensions: this.localExtensions }
        : {}),
      ...(this.sessionDefaults ? { sessionDefaults: this.sessionDefaults } : {})
    })
    const activeEntries = resolutions.filter(
      (r): r is ManagedEcosystemResolution & { envName: string; prefix: string } =>
        r.source !== 'host' &&
        !r.conflict &&
        Boolean(r.envName && r.prefix) &&
        Object.keys(r.executables).length > 0
    )

    const nextSourceFp = this.computeSourceFingerprint(resolutions)

    if (activeEntries.length === 0) {
      this.swapCurrentShimDir(undefined)
      this.lastSourceFingerprint = nextSourceFp
      this.lastSnapshot = { shimDir: undefined, resolutions, fingerprint: 'host-only' }
      return this.lastSnapshot
    }

    const resolutionFp = activeEntries
      .map((r) => {
        const execSig = Object.entries(r.executables)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${k}=${v}`)
          .join(',')
        return `${r.ecosystem}:${r.source}:${r.envName}:${r.prefix}:${r.rLibs ?? ''}:${r.lockSha256 ?? ''}:${r.preserveLdLibraryPath ? 'ld1' : 'ld0'}:[${execSig}]`
      })
      .join(';')
    const dirHash = createHash('sha256')
      .update(`${this.platform}|${this.allowHostBypass ? '1' : '0'}|${resolutionFp}`)
      .digest('hex')
      .slice(0, 12)
    const targetDir = join(this.rootDir, `${this.sessionDirPrefix}-${dirHash}`)

    mkdirSync(targetDir, { recursive: true })
    const desiredFiles = this.writeShimFiles(targetDir, activeEntries)
    this.removeStaleShimFiles(targetDir, desiredFiles)
    this.swapCurrentShimDir(targetDir)

    this.lastSourceFingerprint = nextSourceFp
    this.lastSnapshot = {
      shimDir: targetDir,
      resolutions,
      fingerprint: resolutionFp
    }
    return this.lastSnapshot
  }

  private swapCurrentShimDir(nextDir: string | undefined): void {
    if (this.currentShimDir === nextDir) return
    if (nextDir) acquireShimDirRef(nextDir)
    const prev = this.currentShimDir
    this.currentShimDir = nextDir
    if (prev) releaseShimDirRef(prev)
  }

  private writeShimFiles(
    targetDir: string,
    activeEntries: readonly (ManagedEcosystemResolution & { envName: string; prefix: string })[]
  ): Set<string> {
    const desiredFiles = new Set<string>()
    for (const res of activeEntries) {
      const isVenv = res.ecosystem === 'python' && isPurePythonVenv(res.prefix)
      for (const [command, executablePath] of Object.entries(res.executables)) {
        const fileName = this.platform === 'win32' ? `${command}.cmd` : command
        desiredFiles.add(fileName)
        const filePath = join(targetDir, fileName)
        const scriptParams = {
          shimDir: targetDir,
          command,
          ecosystem: res.ecosystem,
          envName: res.envName,
          prefix: res.prefix,
          executablePath,
          preserveLdLibraryPath: res.preserveLdLibraryPath,
          ...(res.rLibs ? { rLibs: res.rLibs } : {}),
          isVenv,
          allowHostBypass: this.allowHostBypass
        }
        const content =
          this.platform === 'win32'
            ? buildWindowsShimScript(scriptParams)
            : buildPosixShimScript(scriptParams)
        atomicWriteShim(filePath, content, this.platform)
      }
    }
    return desiredFiles
  }

  private removeStaleShimFiles(targetDir: string, desiredFiles: ReadonlySet<string>): void {
    try {
      for (const existing of readdirSync(targetDir)) {
        if (!desiredFiles.has(existing)) {
          unlinkSync(join(targetDir, existing))
        }
      }
    } catch {
      // Best-effort cleanup of stale shim files.
    }
  }

  formatPromptBlock(): string {
    const snapshot = this.sync()
    return formatManagedRuntimeEnvironmentsBlock(snapshot.resolutions)
  }

  dispose(): void {
    this.disposed = true
    this.lastSourceFingerprint = undefined
    this.lastSnapshot = undefined
    this.swapCurrentShimDir(undefined)
  }
}
