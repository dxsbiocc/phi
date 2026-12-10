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

export type ManagedEcosystemId = 'python' | 'r'

export interface ManagedEcosystemResolution {
  readonly ecosystem: ManagedEcosystemId
  readonly baseName: string
  readonly source: 'project' | 'managed' | 'host'
  readonly envName?: string
  readonly prefix?: string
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

function posixQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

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
    if (
      basename(normalized) === 'agent' &&
      basename(dirname(normalized)) === 'kernel-home'
    ) {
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
      if (parsed?.version !== 1 || !parsed.environments || typeof parsed.environments !== 'object') {
        continue
      }
      for (const value of Object.values(parsed.environments)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue
        const rec = value as Record<string, unknown>
        if (
          typeof rec.name === 'string' &&
          typeof rec.kind === 'string' &&
          typeof rec.prefix === 'string' &&
          typeof rec.status === 'string'
        ) {
          entries.push({
            name: rec.name,
            kind: rec.kind,
            prefix: rec.prefix,
            status: rec.status,
            referrers: Array.isArray(rec.referrers)
              ? rec.referrers.filter((r): r is string => typeof r === 'string')
              : [],
            updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : undefined
          })
        }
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

/**
 * Resolves each supported scientific ecosystem independently using P1 > P2 > P3 priority:
 * P1: Project override (`<cwd>/.phi/environments.json`) or project-owned ready env (`<base>-x<n>`).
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
  const owner = computeProjectOwner(options.cwd)

  return ECOSYSTEM_SPECS.map((spec): ManagedEcosystemResolution => {
    // P1a: Explicit project override in `<cwd>/.phi/environments.json`.
    const overrideName = parseProjectOverrideName(overrides[spec.baseName])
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

    // P1b: Project-owned ready environment matching `<baseName>-x<n>` (highest n, then latest updatedAt).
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
          if (ordDiff !== 0) return ordDiff
          return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')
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
    return {
      ecosystem: spec.ecosystem,
      baseName: spec.baseName,
      source: 'host',
      executables: {}
    }
  })
}

export function buildPosixShimScript(params: {
  readonly shimDir: string
  readonly command: string
  readonly ecosystem: ManagedEcosystemId
  readonly envName: string
  readonly prefix: string
  readonly executablePath: string
}): string {
  const { shimDir, command, ecosystem, envName, prefix, executablePath } = params
  const prefixBin = join(prefix, 'bin')
  return [
    '#!/bin/sh',
    `# phi-managed-shim: ${ecosystem}:${envName}`,
    'if [ -z "${_PHI_SHIM_BASE_PATH+x}" ]; then',
    '  _phi_base=""',
    '  _phi_old_ifs="$IFS"',
    '  set -f',
    '  IFS=":"',
    '  for _phi_p in $PATH; do',
    `    [ "$_phi_p" = ${posixQuote(shimDir)} ] && continue`,
    '    if [ -z "$_phi_base" ]; then _phi_base="$_phi_p"; else _phi_base="$_phi_base:$_phi_p"; fi',
    '  done',
    '  IFS="$_phi_old_ifs"',
    '  set +f',
    '  export _PHI_SHIM_BASE_PATH="$_phi_base"',
    'fi',
    'if [ "${PHI_BYPASS_MANAGED_SHIMS:-0}" = "1" ]; then',
    '  export PATH="$_PHI_SHIM_BASE_PATH"',
    `  exec ${posixQuote(command)} "$@"`,
    'fi',
    'unset PYTHONHOME PYTHONPATH PYTHONSTARTUP PYTHONUSERBASE VIRTUAL_ENV',
    'unset CONDA_PREFIX CONDA_DEFAULT_ENV CONDA_SHLVL MAMBA_ROOT_PREFIX',
    'unset R_HOME R_LIBS R_LIBS_USER R_LIBS_SITE R_PROFILE_USER R_ENVIRON_USER',
    'unset LD_LIBRARY_PATH DYLD_LIBRARY_PATH',
    `export CONDA_PREFIX=${posixQuote(prefix)}`,
    'export PYTHONNOUSERSITE=1',
    `export PATH=${posixQuote(`${shimDir}:${prefixBin}`)}` + '"${_PHI_SHIM_BASE_PATH:+:$_PHI_SHIM_BASE_PATH}"',
    `exec ${posixQuote(executablePath)} "$@"`
  ].join('\n') + '\n'
}

export function buildWindowsShimScript(params: {
  readonly shimDir: string
  readonly command: string
  readonly ecosystem: ManagedEcosystemId
  readonly envName: string
  readonly prefix: string
  readonly executablePath: string
}): string {
  const { shimDir, command, ecosystem, envName, prefix, executablePath } = params
  const prefixPaths = [
    prefix,
    join(prefix, 'Scripts'),
    join(prefix, 'Library', 'bin'),
    join(prefix, 'lib', 'R', 'bin', 'x64')
  ].join(';')
  return [
    '@echo off',
    `rem phi-managed-shim: ${ecosystem}:${envName}`,
    'setlocal',
    'if not defined _PHI_SHIM_BASE_PATH (',
    `  set "_PHI_SHIM_BASE_PATH=%PATH:${shimDir};=%"`,
    ')',
    'if "%PHI_BYPASS_MANAGED_SHIMS%"=="1" (',
    '  set "PATH=%_PHI_SHIM_BASE_PATH%"',
    `  "${command}" %*`,
    '  exit /b %ERRORLEVEL%',
    ')',
    'set "PYTHONHOME="',
    'set "PYTHONPATH="',
    'set "PYTHONSTARTUP="',
    'set "PYTHONUSERBASE="',
    'set "VIRTUAL_ENV="',
    'set "CONDA_PREFIX="',
    'set "CONDA_DEFAULT_ENV="',
    'set "CONDA_SHLVL="',
    'set "MAMBA_ROOT_PREFIX="',
    'set "R_HOME="',
    'set "R_LIBS="',
    'set "R_LIBS_USER="',
    'set "R_LIBS_SITE="',
    'set "R_PROFILE_USER="',
    'set "R_ENVIRON_USER="',
    `set "CONDA_PREFIX=${prefix}"`,
    'set "PYTHONNOUSERSITE=1"',
    `set "PATH=${shimDir};${prefixPaths};%_PHI_SHIM_BASE_PATH%"`,
    `"${executablePath}" %*`,
    'exit /b %ERRORLEVEL%'
  ].join('\r\n') + '\r\n'
}

function statFingerprint(filePath: string): string {
  try {
    const st = statSync(filePath)
    return `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`
  } catch {
    return 'missing'
  }
}

export function formatManagedRuntimeEnvironmentsBlock(
  resolutions: readonly ManagedEcosystemResolution[]
): string {
  const lines = resolutions.map((res) => {
    const primary = ECOSYSTEM_SPECS.find((s) => s.ecosystem === res.ecosystem)?.primaryCommand ?? res.ecosystem
    if (res.source === 'project' && res.envName) {
      return `- ${primary} -> project managed (${res.envName})`
    }
    if (res.source === 'managed' && res.envName) {
      return `- ${primary} -> managed (${res.envName})`
    }
    return `- ${primary} -> host (managed ${res.baseName} not installed)`
  })
  return [
    '<phi_runtime_environments>',
    'Managed-first command routing is active for main-session bash:',
    ...lines,
    'Invoke `python3` and `Rscript` directly (never hardcode `/usr/bin/python3` or `/usr/local/bin/Rscript`) so Phi automatically routes each ecosystem to its isolated managed environment without cross-ecosystem library conflicts. When packages are missing, use `env_request` / `env_build` instead of host `pip`/`conda`/`install.packages`.',
    '</phi_runtime_environments>'
  ].join('\n')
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

  private computeSourceFingerprint(): string {
    const runtimeRoots = resolveRuntimeRoots(this.agentDir)
    const parts = runtimeRoots.map((root) => statFingerprint(join(root, 'state', 'environments.json')))
    parts.push(statFingerprint(join(this.cwd, '.phi', 'environments.json')))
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
        r.source !== 'host' && Boolean(r.envName && r.prefix) && Object.keys(r.executables).length > 0
    )

    if (activeEntries.length === 0) {
      this.removeShimDirSafely()
      this.lastSourceFingerprint = sourceFp
      this.lastSnapshot = { shimDir: undefined, resolutions, fingerprint: 'host-only' }
      return this.lastSnapshot
    }

    mkdirSync(this.shimDirPath, { recursive: true })
    const desiredFiles = new Set<string>()
    for (const res of activeEntries) {
      for (const [command, executablePath] of Object.entries(res.executables)) {
        const fileName = this.platform === 'win32' ? `${command}.cmd` : command
        desiredFiles.add(fileName)
        const filePath = join(this.shimDirPath, fileName)
        const content =
          this.platform === 'win32'
            ? buildWindowsShimScript({
                shimDir: this.shimDirPath,
                command,
                ecosystem: res.ecosystem,
                envName: res.envName,
                prefix: res.prefix,
                executablePath
              })
            : buildPosixShimScript({
                shimDir: this.shimDirPath,
                command,
                ecosystem: res.ecosystem,
                envName: res.envName,
                prefix: res.prefix,
                executablePath
              })
        writeFileSync(filePath, content, 'utf8')
        if (this.platform !== 'win32') {
          chmodSync(filePath, 0o755)
        }
      }
    }

    // Remove stale shims from previously active ecosystems/commands.
    try {
      for (const existing of readdirSync(this.shimDirPath)) {
        if (!desiredFiles.has(existing)) {
          unlinkSync(join(this.shimDirPath, existing))
        }
      }
    } catch {
      // Best-effort cleanup of stale shim files.
    }

    const resolutionFp = activeEntries
      .map((r) => `${r.ecosystem}:${r.source}:${r.envName}:${r.prefix}`)
      .join(';')
    this.lastSourceFingerprint = sourceFp
    this.lastSnapshot = {
      shimDir: this.shimDirPath,
      resolutions,
      fingerprint: resolutionFp
    }
    return this.lastSnapshot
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
