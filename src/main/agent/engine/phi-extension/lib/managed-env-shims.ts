import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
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
  type ManagedEcosystemResolution
} from './managed-env-resolution'
import {
  buildPosixShimScript,
  buildWindowsShimScript,
  formatManagedRuntimeEnvironmentsBlock
} from './managed-env-shim-templates'

export {
  resolveManagedEcosystems,
  type ManagedEcosystemId,
  type ManagedEcosystemResolution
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

export interface ManagedEnvShimOptions {
  readonly sessionId: string
  readonly cwd: string
  readonly agentDir?: string
  readonly platform?: NodeJS.Platform
  readonly shimRootDir?: string
}

function safeSessionDirName(sessionId: string): string {
  const cleaned = sessionId.replace(/[^A-Za-z0-9._-]/g, '_')
  if (cleaned.length > 0 && cleaned.length <= 64) return cleaned
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 24)
}

function statFingerprint(filePath: string): string {
  try {
    const st = statSync(filePath)
    return `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`
  } catch {
    return 'missing'
  }
}

function prefixFingerprint(prefix: string, platform: NodeJS.Platform): string {
  const binDir = platform === 'win32' ? join(prefix, 'Scripts') : join(prefix, 'bin')
  return `${statFingerprint(prefix)}:${statFingerprint(binDir)}`
}

function atomicWriteShim(filePath: string, content: string, platform: NodeJS.Platform): void {
  try {
    if (existsSync(filePath) && readFileSync(filePath, 'utf8') === content) {
      return
    }
  } catch {
    // Proceed with atomic rewrite if existing file cannot be read.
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
  private readonly shimDirPath: string
  private lastSourceFingerprint?: string
  private lastSnapshot?: ManagedEnvShimSnapshot
  private disposed = false

  constructor(options: ManagedEnvShimOptions) {
    this.sessionId = options.sessionId
    this.cwd = options.cwd
    this.agentDir = options.agentDir
    this.platform = options.platform ?? process.platform
    const rootDir = options.shimRootDir ?? join(tmpdir(), 'phi-shims')
    this.shimDirPath = join(rootDir, safeSessionDirName(this.sessionId))
  }

  private computeSourceFingerprint(resolutions?: readonly ManagedEcosystemResolution[]): string {
    const runtimeRoots = resolveRuntimeRoots(this.agentDir)
    const parts = runtimeRoots.map((root) =>
      statFingerprint(join(root, 'state', 'environments.json'))
    )
    parts.push(statFingerprint(join(this.cwd, '.phi', 'environments.json')))
    const activeResolutions = resolutions ?? this.lastSnapshot?.resolutions
    if (activeResolutions) {
      for (const res of activeResolutions) {
        if (res.source === 'external' && res.prefix) {
          parts.push(`ext-active:${prefixFingerprint(res.prefix, this.platform)}`)
        } else if (res.unavailableExternalBinding) {
          parts.push(
            `ext-unavail:${prefixFingerprint(res.unavailableExternalBinding.prefix, this.platform)}`
          )
        }
      }
    }
    return parts.join('|')
  }

  /**
   * Synchronizes the session's shim directory with the latest ready managed environments.
   * Fast-paths when index/override mtimes have not changed; hot-updates shims immediately
   * after `env_build` or `env_request` completes.
   */
  sync(): ManagedEnvShimSnapshot {
    if (this.disposed) {
      return { shimDir: undefined, resolutions: [], fingerprint: 'disposed' }
    }
    const sourceFp = this.computeSourceFingerprint()
    if (
      this.lastSourceFingerprint === sourceFp &&
      this.lastSnapshot &&
      (!this.lastSnapshot.shimDir || existsSync(this.lastSnapshot.shimDir))
    ) {
      return this.lastSnapshot
    }

    const resolutions = resolveManagedEcosystems({
      cwd: this.cwd,
      agentDir: this.agentDir,
      platform: this.platform
    })
    const activeEntries = resolutions.filter(
      (r): r is ManagedEcosystemResolution & { envName: string; prefix: string } =>
        r.source !== 'host' &&
        Boolean(r.envName && r.prefix) &&
        Object.keys(r.executables).length > 0
    )

    const nextSourceFp = this.computeSourceFingerprint(resolutions)

    if (activeEntries.length === 0) {
      this.removeShimDirSafely()
      this.lastSourceFingerprint = nextSourceFp
      this.lastSnapshot = { shimDir: undefined, resolutions, fingerprint: 'host-only' }
      return this.lastSnapshot
    }

    mkdirSync(this.shimDirPath, { recursive: true })
    const desiredFiles = this.writeShimFiles(activeEntries)
    this.removeStaleShimFiles(desiredFiles)

    const resolutionFp = activeEntries
      .map(
        (r) =>
          `${r.ecosystem}:${r.source}:${r.envName}:${r.prefix}:${r.preserveLdLibraryPath ? 'ld1' : 'ld0'}`
      )
      .join(';')
    this.lastSourceFingerprint = nextSourceFp
    this.lastSnapshot = {
      shimDir: this.shimDirPath,
      resolutions,
      fingerprint: resolutionFp
    }
    return this.lastSnapshot
  }

  private writeShimFiles(
    activeEntries: readonly (ManagedEcosystemResolution & { envName: string; prefix: string })[]
  ): Set<string> {
    const desiredFiles = new Set<string>()
    for (const res of activeEntries) {
      const isVenv = res.ecosystem === 'python' && isPurePythonVenv(res.prefix)
      for (const [command, executablePath] of Object.entries(res.executables)) {
        const fileName = this.platform === 'win32' ? `${command}.cmd` : command
        desiredFiles.add(fileName)
        const filePath = join(this.shimDirPath, fileName)
        const scriptParams = {
          shimDir: this.shimDirPath,
          command,
          ecosystem: res.ecosystem,
          envName: res.envName,
          prefix: res.prefix,
          executablePath,
          preserveLdLibraryPath: res.preserveLdLibraryPath,
          isVenv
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

  private removeStaleShimFiles(desiredFiles: ReadonlySet<string>): void {
    try {
      for (const existing of readdirSync(this.shimDirPath)) {
        if (!desiredFiles.has(existing)) {
          unlinkSync(join(this.shimDirPath, existing))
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
    this.removeShimDirSafely()
  }

  private removeShimDirSafely(): void {
    try {
      if (existsSync(this.shimDirPath)) {
        rmSync(this.shimDirPath, { recursive: true, force: true })
      }
    } catch {
      // Ignore cleanup failures on session teardown.
    }
  }
}
