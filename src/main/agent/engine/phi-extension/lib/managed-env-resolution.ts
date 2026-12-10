import { createHash } from 'node:crypto'
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readFileSync,
  realpathSync,
  statSync
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

import {
  normalizeExternalBinding,
  type ProjectExternalBindings
} from '../../../envs/project-environments'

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
  readonly coreCommands: readonly string[]
  readonly commands: readonly string[]
}

const ECOSYSTEM_SPECS: readonly EcosystemSpec[] = [
  {
    ecosystem: 'python',
    baseName: 'phi-python',
    primaryCommand: 'python3',
    coreCommands: ['python3', 'python'],
    commands: ['python', 'python3', 'pytest']
  },
  {
    ecosystem: 'r',
    baseName: 'phi-r',
    primaryCommand: 'Rscript',
    coreCommands: ['Rscript', 'R'],
    commands: ['R', 'Rscript']
  }
]

export function resolveRuntimeRoots(agentDir?: string): string[] {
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

export function isPurePythonVenv(prefix: string): boolean {
  return existsSync(join(prefix, 'pyvenv.cfg')) && !existsSync(join(prefix, 'conda-meta'))
}

function computeProjectOwner(cwd: string): string | undefined {
  try {
    const real = realpathSync(cwd)
    return `p${createHash('sha256').update(real).digest('hex').slice(0, 10)}`
  } catch {
    return undefined
  }
}

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(candidate).isFile()) return false
    if (platform !== 'win32') {
      accessSync(candidate, fsConstants.X_OK)
    }
    return true
  } catch {
    return false
  }
}

function isDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

function prefixExecutablePath(
  prefix: string,
  command: string,
  platform: NodeJS.Platform
): string | undefined {
  if (platform !== 'win32') {
    const candidate = join(prefix, 'bin', command)
    return isExecutableFile(candidate, platform) ? candidate : undefined
  }
  const fileName = /\.[A-Za-z0-9]+$/u.test(command) ? command : `${command}.exe`
  const candidates = [
    join(prefix, fileName),
    join(prefix, 'Scripts', fileName),
    join(prefix, 'Library', 'bin', fileName),
    join(prefix, 'lib', 'R', 'bin', 'x64', fileName),
    join(prefix, 'lib', 'R', 'bin', fileName)
  ]
  return candidates.find((c) => isExecutableFile(c, platform))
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

function parseStringRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v
  }
  return out
}

function parseExternalBindingsTolerant(raw: unknown): ProjectExternalBindings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const bindings: ProjectExternalBindings = {}
  for (const [eco, value] of Object.entries(raw as Record<string, unknown>)) {
    if (eco !== 'python' && eco !== 'r') continue
    try {
      bindings[eco] = normalizeExternalBinding(value)
    } catch {
      // Ignore malformed entry for one ecosystem without discarding other valid bindings.
    }
  }
  return bindings
}

function readProjectEnvConfig(cwd: string): {
  overrides: Record<string, string>
  externalBindings: ProjectExternalBindings
} {
  const file = join(cwd, '.phi', 'environments.json')
  if (!existsSync(file)) return { overrides: {}, externalBindings: {} }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      version?: unknown
      overrides?: unknown
      externalBindings?: unknown
    }
    if (parsed?.version !== 1) return { overrides: {}, externalBindings: {} }
    return {
      overrides: parseStringRecord(parsed.overrides),
      externalBindings: parseExternalBindingsTolerant(parsed.externalBindings)
    }
  } catch {
    return { overrides: {}, externalBindings: {} }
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
  return bestName ?? parseProjectOverrideName(overrides[spec.baseName])
}

function extractExtensionOrdinal(name: string, baseName: string): number {
  const match = new RegExp(`^${baseName}-x([1-9][0-9]*)$`).exec(name)
  return match ? Number(match[1]) : 0
}

function collectExecutables(
  prefix: string,
  spec: EcosystemSpec,
  platform: NodeJS.Platform
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const cmd of spec.commands) {
    const resolved = prefixExecutablePath(prefix, cmd, platform)
    if (resolved) result[cmd] = resolved
  }
  if (!spec.coreCommands.some((cmd) => Boolean(result[cmd]))) {
    return {}
  }
  if (spec.ecosystem === 'python') {
    if (!result.python3 && result.python) result.python3 = result.python
    if (!result.python && result.python3) result.python = result.python3
  }
  return result
}

function matchOverrideEntry(
  readyEntries: readonly RawEnvIndexEntry[],
  overrideName: string,
  owner: string | undefined
): RawEnvIndexEntry | undefined {
  const byName = readyEntries
    .filter((entry) => entry.name === overrideName)
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
  if (byName.length === 0) return undefined
  if (!owner) return byName[0]
  const owned = byName.find((entry) => entry.referrers?.includes(owner))
  if (owned) return owned
  // Allow legacy/unowned entries with empty referrers, but never hijack another project's env.
  return byName.find((entry) => !entry.referrers || entry.referrers.length === 0)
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
    const match = matchOverrideEntry(readyEntries, overrideName, owner)
    if (match) {
      const executables = collectExecutables(match.prefix, spec, platform)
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
      const executables = collectExecutables(candidate.prefix, spec, platform)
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
    const executables = collectExecutables(candidate.prefix, spec, platform)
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
    (entry) => entry.status === 'ready' && isDirectory(entry.prefix)
  )
  const { overrides, externalBindings } = readProjectEnvConfig(options.cwd)
  const owner = computeProjectOwner(options.cwd)

  return ECOSYSTEM_SPECS.map((spec): ManagedEcosystemResolution => {
    const externalBinding = externalBindings[spec.ecosystem]
    let unavailableExternalBinding: ManagedEcosystemResolution['unavailableExternalBinding']

    if (externalBinding) {
      const displayName =
        externalBinding.name || basename(externalBinding.prefix) || externalBinding.prefix
      const executables = isDirectory(externalBinding.prefix)
        ? collectExecutables(externalBinding.prefix, spec, platform)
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
