import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

import { readExternalBindings } from '../../../envs/project-environments'
import {
  buildPosixShimScript,
  buildWindowsShimScript,
  formatManagedRuntimeEnvironmentsBlock
} from './managed-env-shim-templates'

export {
  buildPosixShimScript,
  buildWindowsShimScript,
  formatManagedRuntimeEnvironmentsBlock
} from './managed-env-shim-templates'

export type ManagedEcosystemId = 'python' | 'r'

export interface ManagedEcosystemResolution {
  readonly ecosystem: ManagedEcosystemId
  readonly baseName: string
  readonly source: 'external' | 'project' | 'managed' | 'host'
  readonly envName?: string
  readonly prefix?: string
  readonly preserveLdLibraryPath?: boolean
  readonly unavailableExternalBinding?: {
    readonly prefix: string
    readonly name: string
  }
  readonly executables: Readonly<Record<string, string>>
}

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

interface RawEnvIndexEntry {
  readonly name: string
  readonly kind: string
  readonly prefix: string
  readonly status: string
  readonly referrers?: readonly string[]
  readonly updatedAt?: string
}

interface EcosystemSpec {
  readonly ecosystem: ManagedEcosystemId
  readonly baseName: string
  readonly primaryCommand: string
  readonly commands: readonly string[]
}

const ECOSYSTEM_SPECS: readonly EcosystemSpec[] = [
  {
    ecosystem: 'python',
    baseName: 'phi-python',
    primaryCommand: 'python3',
    commands: ['python', 'python3', 'pytest']
  },
  {
    ecosystem: 'r',
    baseName: 'phi-r',
    primaryCommand: 'Rscript',
    commands: ['R', 'Rscript']
  }
]

function safeSessionDirName(sessionId: string): string {
  const cleaned = sessionId.replace(/[^A-Za-z0-9._-]/g, '_')
  if (cleaned.length > 0 && cleaned.length <= 64) return cleaned
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 24)
}

function resolveRuntimeRoots(agentDir?: string): string[] {
  const effectiveAgentDir = agentDir || process.env.PI_CODING_AGENT_DIR || ''
  const roots: string[] = []
  const seen = new Set<string>()
  const add = (candidate: string): void => {
    const normalized = resolve(candidate)
    if (!seen.has(normalized)) {
      seen.add(normalized)
      roots.push(normalized)
    }
  }
  if (effectiveAgentDir) {
    const normalized = resolve(effectiveAgentDir)
    add(join(normalized, 'runtime'))
    if (basename(normalized) === 'agent' && basename(dirname(normalized)) === 'kernel-home') {
      add(dirname(dirname(normalized)))
    }
  }
  if (!agentDir) {
    add(join(homedir(), '.phi', 'runtime'))
  }
  return roots
}

function computeProjectOwner(cwd: string): string | undefined {
  try {
    const real = realpathSync(cwd)
    return `p${createHash('sha256').update(real).digest('hex').slice(0, 10)}`
  } catch {
    return undefined
  }
}

function prefixExecutablePath(
  prefix: string,
  command: string,
  platform: NodeJS.Platform
): string | undefined {
  if (platform !== 'win32') {
    const candidate = join(prefix, 'bin', command)
    return existsSync(candidate) ? candidate : undefined
  }
  const fileName = /\.[A-Za-z0-9]+$/u.test(command) ? command : `${command}.exe`
  const candidates = [
    join(prefix, fileName),
    join(prefix, 'Scripts', fileName),
    join(prefix, 'Library', 'bin', fileName),
    join(prefix, 'lib', 'R', 'bin', 'x64', fileName),
    join(prefix, 'lib', 'R', 'bin', fileName)
  ]
  return candidates.find((c) => existsSync(c))
}

function parseRawEnvEntry(value: unknown): RawEnvIndexEntry | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const rec = value as Record<string, unknown>
  if (
    typeof rec.name !== 'string' ||
    typeof rec.kind !== 'string' ||
    typeof rec.prefix !== 'string' ||
    typeof rec.status !== 'string'
  ) {
    return undefined
  }
  return {
    name: rec.name,
    kind: rec.kind,
    prefix: rec.prefix,
    status: rec.status,
    referrers: Array.isArray(rec.referrers)
      ? rec.referrers.filter((r): r is string => typeof r === 'string')
      : [],
    updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : undefined
  }
}

function readRawEnvEntries(runtimeRoots: readonly string[]): RawEnvIndexEntry[] {
  const entries: RawEnvIndexEntry[] = []
  for (const root of runtimeRoots) {
    const indexFile = join(root, 'state', 'environments.json')
    if (!existsSync(indexFile)) continue
    try {
      const parsed = JSON.parse(readFileSync(indexFile, 'utf8')) as {
        version?: unknown
        environments?: Record<string, unknown>
      }
      if (
        parsed?.version !== 1 ||
        !parsed.environments ||
        typeof parsed.environments !== 'object'
      ) {
        continue
      }
      for (const entry of Object.values(parsed.environments)
        .map(parseRawEnvEntry)
        .filter((item): item is RawEnvIndexEntry => item !== undefined)) {
        entries.push(entry)
      }
    } catch {
      // Ignore corrupt or partially written index; fail-safe to host fallback.
    }
  }
  return entries
}

function readProjectOverridesMap(cwd: string): Record<string, string> {
  const file = join(cwd, '.phi', 'environments.json')
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      version?: unknown
      overrides?: Record<string, unknown>
    }
    if (parsed?.version !== 1 || !parsed.overrides || typeof parsed.overrides !== 'object') {
      return {}
    }
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed.overrides)) {
      if (typeof v === 'string') out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

function parseProjectOverrideName(ref: string | undefined): string | undefined {
  if (!ref) return undefined
  if (ref.startsWith('project:')) return ref.slice('project:'.length).trim() || undefined
  return undefined
}

function findProjectOverrideName(
  overrides: Readonly<Record<string, string>>,
  spec: EcosystemSpec
): string | undefined {
  const direct = parseProjectOverrideName(overrides[spec.baseName])
  if (direct) return direct
  const phiPattern = new RegExp(`^phi:(?:${spec.ecosystem}|${spec.baseName})@(0|[1-9][0-9]*)$`)
  let bestMajor = -1
  let bestName: string | undefined
  for (const [key, value] of Object.entries(overrides)) {
    const match = phiPattern.exec(key)
    if (!match) continue
    const name = parseProjectOverrideName(value)
    if (!name) continue
    const major = Number(match[1])
    if (major > bestMajor) {
      bestMajor = major
      bestName = name
    }
  }
  return bestName
}

function extractExtensionOrdinal(name: string, baseName: string): number {
  const match = new RegExp(`^${baseName}-x([1-9][0-9]*)$`).exec(name)
  return match ? Number(match[1]) : 0
}

function collectExecutables(
  prefix: string,
  commands: readonly string[],
  platform: NodeJS.Platform
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const cmd of commands) {
    const resolved = prefixExecutablePath(prefix, cmd, platform)
    if (resolved) result[cmd] = resolved
  }
  return result
}

function resolveManagedCandidate(
  spec: EcosystemSpec,
  readyEntries: readonly RawEnvIndexEntry[],
  overrides: Readonly<Record<string, string>>,
  owner: string | undefined,
  platform: NodeJS.Platform
): ManagedEcosystemResolution {
  // P1b: Explicit project override in `<cwd>/.phi/environments.json`.
  const overrideName = findProjectOverrideName(overrides, spec)
  if (overrideName) {
    const match = readyEntries.find(
      (entry) =>
        entry.name === overrideName &&
        (entry.kind === 'project' || !owner || entry.referrers?.includes(owner))
    )
    if (match) {
      const executables = collectExecutables(match.prefix, spec.commands, platform)
      if (Object.keys(executables).length > 0) {
        return {
          ecosystem: spec.ecosystem,
          baseName: spec.baseName,
          source: 'project',
          envName: match.name,
          prefix: match.prefix,
          executables
        }
      }
    }
  }

  // P1c: Project-owned ready environment matching `<baseName>-x<n>` (highest n, then latest updatedAt).
  if (owner) {
    const projectCandidates = readyEntries
      .filter(
        (entry) =>
          entry.kind === 'project' &&
          entry.referrers?.includes(owner) &&
          (entry.name === spec.baseName || entry.name.startsWith(`${spec.baseName}-x`))
      )
      .sort((a, b) => {
        const ordDiff =
          extractExtensionOrdinal(b.name, spec.baseName) -
          extractExtensionOrdinal(a.name, spec.baseName)
        return ordDiff !== 0 ? ordDiff : (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')
      })
    for (const candidate of projectCandidates) {
      const executables = collectExecutables(candidate.prefix, spec.commands, platform)
      if (Object.keys(executables).length > 0) {
        return {
          ecosystem: spec.ecosystem,
          baseName: spec.baseName,
          source: 'project',
          envName: candidate.name,
          prefix: candidate.prefix,
          executables
        }
      }
    }
  }

  // P2: Global ready Phi default managed environment (`phi-python`, `phi-r`).
  const globalCandidates = readyEntries
    .filter((entry) => entry.name === spec.baseName)
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
  for (const candidate of globalCandidates) {
    const executables = collectExecutables(candidate.prefix, spec.commands, platform)
    if (Object.keys(executables).length > 0) {
      return {
        ecosystem: spec.ecosystem,
        baseName: spec.baseName,
        source: 'managed',
        envName: candidate.name,
        prefix: candidate.prefix,
        executables
      }
    }
  }

  // P3: Host fallback.
  return { ecosystem: spec.ecosystem, baseName: spec.baseName, source: 'host', executables: {} }
}

/**
 * Resolves each supported scientific ecosystem independently using P1 > P2 > P3 priority:
 * P1a: Explicit external binding (`<cwd>/.phi/environments.json` -> `externalBindings`, e.g. HPC/CUDA conda env).
 * P1b: Explicit project override (`<cwd>/.phi/environments.json` -> `overrides`).
 * P1c: Project-owned ready env (`<base>-x<n>`).
 * P2: Ready Phi global default managed env (`phi-python`, `phi-r`).
 * P3: Host fallback (no shim emitted for that ecosystem).
 */
export function resolveManagedEcosystems(options: {
  readonly cwd: string
  readonly agentDir?: string
  readonly platform?: NodeJS.Platform
}): ManagedEcosystemResolution[] {
  const platform = options.platform ?? process.platform
  const runtimeRoots = resolveRuntimeRoots(options.agentDir)
  const readyEntries = readRawEnvEntries(runtimeRoots).filter(
    (entry) => entry.status === 'ready' && existsSync(entry.prefix)
  )
  const overrides = readProjectOverridesMap(options.cwd)
  const { externalBindings } = readExternalBindings(options.cwd)
  const owner = computeProjectOwner(options.cwd)

  return ECOSYSTEM_SPECS.map((spec): ManagedEcosystemResolution => {
    const externalBinding = externalBindings[spec.ecosystem]
    let unavailableExternalBinding: ManagedEcosystemResolution['unavailableExternalBinding']

    if (externalBinding) {
      const displayName =
        externalBinding.name || basename(externalBinding.prefix) || externalBinding.prefix
      const executables = existsSync(externalBinding.prefix)
        ? collectExecutables(externalBinding.prefix, spec.commands, platform)
        : {}
      if (Object.keys(executables).length > 0) {
        return {
          ecosystem: spec.ecosystem,
          baseName: spec.baseName,
          source: 'external',
          envName: displayName,
          prefix: externalBinding.prefix,
          ...(externalBinding.preserveLdLibraryPath ? { preserveLdLibraryPath: true } : {}),
          executables
        }
      }
      unavailableExternalBinding = { prefix: externalBinding.prefix, name: displayName }
    }

    const resolved = resolveManagedCandidate(spec, readyEntries, overrides, owner, platform)
    return unavailableExternalBinding ? { ...resolved, unavailableExternalBinding } : resolved
  })
}

function statFingerprint(filePath: string): string {
  try {
    const st = statSync(filePath)
    return `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`
  } catch {
    return 'missing'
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
        if (res.unavailableExternalBinding) {
          parts.push(`ext:${statFingerprint(res.unavailableExternalBinding.prefix)}`)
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
          preserveLdLibraryPath: res.preserveLdLibraryPath
        }
        const content =
          this.platform === 'win32'
            ? buildWindowsShimScript(scriptParams)
            : buildPosixShimScript(scriptParams)
        writeFileSync(filePath, content, 'utf8')
        if (this.platform !== 'win32') {
          chmodSync(filePath, 0o755)
        }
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
