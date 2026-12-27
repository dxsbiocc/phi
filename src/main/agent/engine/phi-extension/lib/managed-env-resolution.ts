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
import { basename, dirname, join, resolve, win32 } from 'node:path'

import {
  normalizeExternalBinding,
  type ProjectExternalBindings
} from '../../../envs/project-environments'

export type ManagedEcosystemId = 'python' | 'r'

export type ManagedEcosystemSource =
  'locked' | 'local_extension' | 'session_default' | 'external' | 'project' | 'managed' | 'host'

export type EcosystemConstraintScope = 'caller' | 'wrapper_internal'

export interface EcosystemLockConstraint {
  readonly sourceLabel: string
  readonly prefix?: string
  readonly envName?: string
  readonly envId?: string
  readonly lockSha256?: string
  readonly scope?: EcosystemConstraintScope
  /** External binding requires validation; if missing/invalid, fail before launch. */
  readonly external?: boolean
}

export interface EcosystemResolutionConflict {
  readonly kind: 'constraint_conflict' | 'lock_digest_drift' | 'locked_external_unavailable'
  readonly message: string
  readonly sources: readonly string[]
  readonly recoveryHint: string
}

export interface ManagedEcosystemOverride {
  readonly envName: string
  readonly prefix: string
  readonly envId?: string
  readonly lockSha256?: string
  readonly preserveLdLibraryPath?: boolean
  readonly rLibs?: string
  readonly source?: 'local_extension' | 'session_default' | 'external' | 'project' | 'managed'
}

export interface ManagedEcosystemResolution {
  readonly ecosystem: ManagedEcosystemId
  readonly baseName: string
  readonly source: ManagedEcosystemSource
  readonly envId?: string
  readonly envName?: string
  readonly prefix?: string
  readonly lockSha256?: string
  readonly locked?: boolean
  readonly lockSources?: readonly string[]
  readonly conflict?: EcosystemResolutionConflict
  readonly unknownReasons?: readonly string[]
  readonly preserveLdLibraryPath?: boolean
  readonly rLibs?: string
  readonly unavailableExternalBinding?: {
    readonly prefix: string
    readonly name: string
  }
  readonly executables: Readonly<Record<string, string>>
}

interface RawEnvIndexEntry {
  readonly id: string
  readonly name: string
  readonly kind: string
  readonly prefix: string
  readonly status: string
  readonly lockSha256?: string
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
    const parentDirName = basename(dirname(normalized))
    if (
      basename(normalized) === 'agent' &&
      (parentDirName === 'kernel-home' || parentDirName === 'kernel-home-dev')
    ) {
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
    const posixCandidates = [join(prefix, 'bin', command), join(prefix, 'venv', 'bin', command)]
    return posixCandidates.find((c) => isExecutableFile(c, platform))
  }
  const fileName = /\.[A-Za-z0-9]+$/u.test(command) ? command : `${command}.exe`
  const candidates = [
    join(prefix, fileName),
    join(prefix, 'Scripts', fileName),
    join(prefix, 'venv', 'Scripts', fileName),
    join(prefix, 'venv', fileName),
    join(prefix, 'Library', 'bin', fileName),
    join(prefix, 'bin', 'x64', fileName),
    join(prefix, 'bin', fileName),
    join(prefix, 'lib', 'R', 'bin', 'x64', fileName),
    join(prefix, 'lib', 'R', 'bin', fileName)
  ]
  return candidates.find((c) => isExecutableFile(c, platform))
}

function parseRawEnvEntry(id: string, value: unknown): RawEnvIndexEntry | undefined {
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
    id,
    name: rec.name,
    kind: rec.kind,
    prefix: rec.prefix,
    status: rec.status,
    ...(typeof rec.lockSha256 === 'string' && rec.lockSha256.trim().length > 0
      ? { lockSha256: rec.lockSha256.trim() }
      : {}),
    referrers: Array.isArray(rec.referrers)
      ? rec.referrers.filter((r): r is string => typeof r === 'string')
      : [],
    updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : undefined
  }
}

const rawEnvIndexCache = new Map<
  string,
  {
    ino: number
    mtimeMs: number
    ctimeMs: number
    size: number
    entries: readonly RawEnvIndexEntry[]
  }
>()

function parseRawEnvIndexFile(indexFile: string): RawEnvIndexEntry[] {
  const entries: RawEnvIndexEntry[] = []
  try {
    const parsed = JSON.parse(readFileSync(indexFile, 'utf8')) as {
      version?: unknown
      environments?: Record<string, unknown>
    }
    if (parsed?.version !== 1 || !parsed.environments || typeof parsed.environments !== 'object') {
      return entries
    }
    for (const [id, rawValue] of Object.entries(parsed.environments)) {
      const entry = parseRawEnvEntry(id, rawValue)
      if (entry) entries.push(entry)
    }
  } catch {
    // Ignore corrupt or partially written index; fail-safe to host fallback.
  }
  return entries
}

function readRawEnvEntriesFromFile(indexFile: string): readonly RawEnvIndexEntry[] {
  let st: ReturnType<typeof statSync>
  try {
    st = statSync(indexFile)
  } catch {
    rawEnvIndexCache.delete(indexFile)
    return []
  }
  const cached = rawEnvIndexCache.get(indexFile)
  if (
    cached &&
    cached.ino === st.ino &&
    cached.mtimeMs === st.mtimeMs &&
    cached.ctimeMs === st.ctimeMs &&
    cached.size === st.size
  ) {
    return cached.entries
  }
  const entries = parseRawEnvIndexFile(indexFile)
  rawEnvIndexCache.set(indexFile, {
    ino: st.ino,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    size: st.size,
    entries
  })
  return entries
}

function readRawEnvEntries(runtimeRoots: readonly string[]): RawEnvIndexEntry[] {
  const entries: RawEnvIndexEntry[] = []
  for (const root of runtimeRoots) {
    entries.push(...readRawEnvEntriesFromFile(join(root, 'state', 'environments.json')))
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

type ParsedProjectEnvConfig = {
  overrides: Record<string, string>
  externalBindings: ProjectExternalBindings
}

const EMPTY_PROJECT_ENV_CONFIG: ParsedProjectEnvConfig = { overrides: {}, externalBindings: {} }
const projectEnvConfigCache = new Map<
  string,
  { ino: number; mtimeMs: number; ctimeMs: number; size: number; config: ParsedProjectEnvConfig }
>()

function readProjectEnvConfig(cwd: string): ParsedProjectEnvConfig {
  const file = join(cwd, '.phi', 'environments.json')
  let st: ReturnType<typeof statSync>
  try {
    st = statSync(file)
  } catch {
    projectEnvConfigCache.delete(file)
    return EMPTY_PROJECT_ENV_CONFIG
  }
  const cached = projectEnvConfigCache.get(file)
  if (
    cached &&
    cached.ino === st.ino &&
    cached.mtimeMs === st.mtimeMs &&
    cached.ctimeMs === st.ctimeMs &&
    cached.size === st.size
  ) {
    return cached.config
  }
  let config: ParsedProjectEnvConfig = EMPTY_PROJECT_ENV_CONFIG
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      version?: unknown
      overrides?: unknown
      externalBindings?: unknown
    }
    if (parsed?.version === 1) {
      config = {
        overrides: parseStringRecord(parsed.overrides),
        externalBindings: parseExternalBindingsTolerant(parsed.externalBindings)
      }
    }
  } catch {
    config = EMPTY_PROJECT_ENV_CONFIG
  }
  projectEnvConfigCache.set(file, {
    ino: st.ino,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    size: st.size,
    config
  })
  return config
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
          envId: match.id,
          envName: match.name,
          prefix: match.prefix,
          ...(match.lockSha256 ? { lockSha256: match.lockSha256 } : {}),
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
          envId: candidate.id,
          envName: candidate.name,
          prefix: candidate.prefix,
          ...(candidate.lockSha256 ? { lockSha256: candidate.lockSha256 } : {}),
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
        envId: candidate.id,
        envName: candidate.name,
        prefix: candidate.prefix,
        ...(candidate.lockSha256 ? { lockSha256: candidate.lockSha256 } : {}),
        executables
      }
    }
  }

  // P3: Host fallback.
  return { ecosystem: spec.ecosystem, baseName: spec.baseName, source: 'host', executables: {} }
}

export interface ResolveManagedEcosystemsOptions {
  readonly cwd: string
  readonly agentDir?: string
  readonly platform?: NodeJS.Platform
  /**
   * Mandatory per-ecosystem constraints (user lock, approved step requirement,
   * tool/Specialist mandatory env). All caller-scoped constraints must agree.
   */
  readonly locks?: Partial<Record<ManagedEcosystemId, readonly EcosystemLockConstraint[]>>
  /** Priority 1: Approved run-local extensions (private to this run). */
  readonly localExtensions?: Partial<Record<ManagedEcosystemId, ManagedEcosystemOverride>>
  /** Priority 2: Specialist default or session explicit default binding. */
  readonly sessionDefaults?: Partial<Record<ManagedEcosystemId, ManagedEcosystemOverride>>
}

function normalizePathForCompare(value: string, platform: NodeJS.Platform): string {
  let canonical: string
  try {
    canonical = realpathSync(value)
  } catch {
    canonical = platform === 'win32' ? win32.resolve(value) : resolve(value)
  }
  return platform === 'win32' ? win32.normalize(canonical).toLowerCase() : canonical
}

function resolveOverrideCandidate(
  spec: EcosystemSpec,
  override: ManagedEcosystemOverride,
  defaultSource: 'local_extension' | 'session_default',
  platform: NodeJS.Platform
): ManagedEcosystemResolution | undefined {
  if (!isDirectory(override.prefix)) return undefined
  const executables = collectExecutables(override.prefix, spec, platform)
  if (Object.keys(executables).length === 0) return undefined
  const source = override.source ?? defaultSource
  return {
    ecosystem: spec.ecosystem,
    baseName: spec.baseName,
    source,
    ...(override.envId && source !== 'external' ? { envId: override.envId } : {}),
    envName: override.envName,
    prefix: override.prefix,
    ...(override.lockSha256 ? { lockSha256: override.lockSha256 } : {}),
    ...(override.preserveLdLibraryPath ? { preserveLdLibraryPath: true } : {}),
    ...(override.rLibs ? { rLibs: override.rLibs } : {}),
    ...(source === 'external' && !override.lockSha256
      ? { unknownReasons: ['external_binding_no_managed_lock'] }
      : {}),
    executables
  }
}

function resolveLockedEcosystem(
  spec: EcosystemSpec,
  constraints: readonly EcosystemLockConstraint[],
  readyEntries: readonly RawEnvIndexEntry[],
  platform: NodeJS.Platform,
  owner?: string
): ManagedEcosystemResolution | undefined {
  const callerLocks = constraints.filter((c) => c.scope !== 'wrapper_internal')
  if (callerLocks.length === 0) return undefined

  const sources = callerLocks.map((c) => c.sourceLabel)

  let targetPrefix: string | undefined
  let targetEnvName: string | undefined
  let targetEnvId: string | undefined
  let targetLockSha: string | undefined
  let hasExternal = false
  let hasManaged = false

  for (const lock of callerLocks) {
    if (lock.external) hasExternal = true
    else hasManaged = true
    if (lock.prefix) {
      if (
        targetPrefix &&
        normalizePathForCompare(targetPrefix, platform) !==
          normalizePathForCompare(lock.prefix, platform)
      ) {
        return {
          ecosystem: spec.ecosystem,
          baseName: spec.baseName,
          source: 'locked',
          locked: true,
          lockSources: sources,
          conflict: {
            kind: 'constraint_conflict',
            message: `Conflicting mandatory ${spec.ecosystem} environment prefixes (${sources.join(' vs ')})`,
            sources,
            recoveryHint:
              'Approve a single target environment or clear the conflicting lock before launch.'
          },
          executables: {}
        }
      }
      targetPrefix = lock.prefix
    }
    if (lock.envName) {
      if (targetEnvName && targetEnvName !== lock.envName) {
        return {
          ecosystem: spec.ecosystem,
          baseName: spec.baseName,
          source: 'locked',
          locked: true,
          lockSources: sources,
          conflict: {
            kind: 'constraint_conflict',
            message: `Conflicting mandatory ${spec.ecosystem} environment names: ${targetEnvName} vs ${lock.envName}`,
            sources,
            recoveryHint:
              'Explicitly approve replacing the locked environment or align the step/tool requirement.'
          },
          executables: {}
        }
      }
      targetEnvName = lock.envName
    }
    if (lock.envId) {
      if (targetEnvId && targetEnvId !== lock.envId) {
        return {
          ecosystem: spec.ecosystem,
          baseName: spec.baseName,
          source: 'locked',
          locked: true,
          lockSources: sources,
          conflict: {
            kind: 'constraint_conflict',
            message: `Conflicting mandatory ${spec.ecosystem} environment IDs: ${targetEnvId} vs ${lock.envId}`,
            sources,
            recoveryHint: 'Resolve the conflicting environment ID lock before launch.'
          },
          executables: {}
        }
      }
      targetEnvId = lock.envId
    }
    if (lock.lockSha256) {
      if (targetLockSha && targetLockSha !== lock.lockSha256) {
        return {
          ecosystem: spec.ecosystem,
          baseName: spec.baseName,
          source: 'locked',
          locked: true,
          lockSources: sources,
          conflict: {
            kind: 'lock_digest_drift',
            message: `Conflicting mandatory ${spec.ecosystem} lock digests (${targetLockSha.slice(0, 12)} vs ${lock.lockSha256.slice(0, 12)})`,
            sources,
            recoveryHint: 'Explicitly approve the new lock digest before executing.'
          },
          executables: {}
        }
      }
      targetLockSha = lock.lockSha256
    }
  }

  const isExternal = hasExternal && !hasManaged
  if (hasExternal && hasManaged) {
    return {
      ecosystem: spec.ecosystem,
      baseName: spec.baseName,
      source: 'locked',
      locked: true,
      lockSources: sources,
      conflict: {
        kind: 'constraint_conflict',
        message: `Conflicting external and managed ${spec.ecosystem} environment locks (${sources.join(' vs ')})`,
        sources,
        recoveryHint:
          'Approve either the external environment or the managed environment, not both.'
      },
      executables: {}
    }
  }

  const hasManagedSelector = Boolean(targetEnvId || targetPrefix || targetEnvName)
  const nameOnlyWithOwner = Boolean(!targetEnvId && !targetPrefix && targetEnvName && owner)
  const normalizedTargetPrefix = targetPrefix
    ? normalizePathForCompare(targetPrefix, platform)
    : undefined
  const matchingEntries =
    !isExternal && hasManagedSelector
      ? readyEntries
          .filter((e) => {
            if (targetEnvId && e.id !== targetEnvId) return false
            if (
              normalizedTargetPrefix &&
              normalizePathForCompare(e.prefix, platform) !== normalizedTargetPrefix
            ) {
              return false
            }
            if (targetEnvName && e.name !== targetEnvName) return false
            if (
              nameOnlyWithOwner &&
              e.kind === 'project' &&
              e.referrers &&
              e.referrers.length > 0 &&
              !e.referrers.includes(owner!)
            ) {
              return false
            }
            return true
          })
          .sort((a, b) => {
            if (targetLockSha) {
              const aMatch = a.lockSha256 === targetLockSha ? 1 : 0
              const bMatch = b.lockSha256 === targetLockSha ? 1 : 0
              if (aMatch !== bMatch) return bMatch - aMatch
            }
            if (nameOnlyWithOwner) {
              const aOwned = a.referrers?.includes(owner!) ? 1 : 0
              const bOwned = b.referrers?.includes(owner!) ? 1 : 0
              if (aOwned !== bOwned) return bOwned - aOwned
            }
            return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')
          })
      : []
  const matchedEntry = matchingEntries[0]

  // Detect cross-field conflict (both single-lock and multi-lock): e.g. envId of env-1
  // combined with prefix or envName of env-2, or an unmatched required envId.
  if (!isExternal && !matchedEntry) {
    const anyPartialMatch = readyEntries.some(
      (e) =>
        (targetEnvId && e.id === targetEnvId) ||
        (targetPrefix &&
          normalizePathForCompare(e.prefix, platform) ===
            normalizePathForCompare(targetPrefix, platform)) ||
        (targetEnvName && e.name === targetEnvName)
    )
    const selectorCount = (targetEnvId ? 1 : 0) + (targetPrefix ? 1 : 0) + (targetEnvName ? 1 : 0)
    if (anyPartialMatch && selectorCount >= 2) {
      return {
        ecosystem: spec.ecosystem,
        baseName: spec.baseName,
        source: 'locked',
        locked: true,
        lockSources: sources,
        conflict: {
          kind: 'constraint_conflict',
          message: `Conflicting mandatory ${spec.ecosystem} constraints across fields (${sources.join(' vs ')})`,
          sources,
          recoveryHint:
            'Approve a single target environment that satisfies all locks or clear the conflicting lock.'
        },
        executables: {}
      }
    }
    if (targetEnvId) {
      return {
        ecosystem: spec.ecosystem,
        baseName: spec.baseName,
        source: 'locked',
        envName: targetEnvName ?? spec.baseName,
        ...(targetPrefix ? { prefix: targetPrefix } : {}),
        ...(targetLockSha ? { lockSha256: targetLockSha } : {}),
        locked: true,
        lockSources: sources,
        conflict: {
          kind: 'locked_external_unavailable',
          message: `Mandatory ${spec.ecosystem} environment ID "${targetEnvId}" is unavailable`,
          sources,
          recoveryHint:
            'Build or restore the locked environment via env_build / env_request, or explicitly approve a new binding.'
        },
        executables: {}
      }
    }
  }

  const effectivePrefix = targetPrefix ?? matchedEntry?.prefix
  const effectiveName =
    targetEnvName ??
    matchedEntry?.name ??
    (effectivePrefix ? basename(effectivePrefix) : spec.baseName)

  if (targetLockSha) {
    const actualLockSha = matchedEntry?.lockSha256
    if (!actualLockSha || actualLockSha !== targetLockSha) {
      return {
        ecosystem: spec.ecosystem,
        baseName: spec.baseName,
        source: 'locked',
        ...(matchedEntry && !isExternal ? { envId: matchedEntry.id } : {}),
        envName: effectiveName,
        ...(effectivePrefix ? { prefix: effectivePrefix } : {}),
        ...(actualLockSha ? { lockSha256: actualLockSha } : {}),
        locked: true,
        lockSources: sources,
        conflict: {
          kind: 'lock_digest_drift',
          message: actualLockSha
            ? `Locked ${spec.ecosystem} digest ${targetLockSha.slice(0, 12)} drifted to ${actualLockSha.slice(0, 12)}`
            : `Locked ${spec.ecosystem} digest ${targetLockSha.slice(0, 12)} could not be verified (missing managed lock digest)`,
          sources,
          recoveryHint: 'Approve the updated lock digest or rebuild the locked environment.'
        },
        executables: {}
      }
    }
  }

  const executables =
    effectivePrefix && isDirectory(effectivePrefix)
      ? collectExecutables(effectivePrefix, spec, platform)
      : {}

  if (Object.keys(executables).length === 0) {
    return {
      ecosystem: spec.ecosystem,
      baseName: spec.baseName,
      source: 'locked',
      ...(matchedEntry && !isExternal ? { envId: matchedEntry.id } : {}),
      envName: effectiveName,
      ...(effectivePrefix ? { prefix: effectivePrefix } : {}),
      ...(targetLockSha ? { lockSha256: targetLockSha } : {}),
      locked: true,
      lockSources: sources,
      conflict: {
        kind: 'locked_external_unavailable',
        message: `Mandatory ${spec.ecosystem} environment "${effectiveName}" is unavailable or missing executables`,
        sources,
        recoveryHint: isExternal
          ? 'Restore the external environment or explicitly approve switching to a managed environment.'
          : 'Build or restore the locked environment via env_build / env_request, or explicitly approve a new binding.'
      },
      executables: {}
    }
  }

  return {
    ecosystem: spec.ecosystem,
    baseName: spec.baseName,
    source: isExternal ? 'external' : 'locked',
    ...(!isExternal && matchedEntry ? { envId: matchedEntry.id } : {}),
    envName: effectiveName,
    prefix: effectivePrefix,
    ...(matchedEntry?.lockSha256 || targetLockSha
      ? { lockSha256: matchedEntry?.lockSha256 ?? targetLockSha }
      : isExternal
        ? { unknownReasons: ['external_binding_no_managed_lock'] }
        : {}),
    locked: true,
    lockSources: sources,
    executables
  }
}

/**
 * Resolves each supported scientific ecosystem independently (§2.1):
 * 0. Mandatory constraints (user lock, approved step requirement, tool/Specialist mandatory env).
 * 1. Approved run-local extension (`localExtensions`, private to this run).
 * 2. Specialist/session explicit default (`sessionDefaults`).
 * 3. Project external binding (`externalBindings`) -> project managed override (`overrides`).
 * 4. Project-owned ready extension (`<base>-x<n>`) -> global ready base (`phi-python`, `phi-r`).
 * 5. Host fallback (no shim emitted for that ecosystem).
 */
export function resolveManagedEcosystems(
  options: ResolveManagedEcosystemsOptions
): ManagedEcosystemResolution[] {
  const platform = options.platform ?? process.platform
  const runtimeRoots = resolveRuntimeRoots(options.agentDir)
  const readyEntries = readRawEnvEntries(runtimeRoots).filter(
    (entry) => entry.status === 'ready' && isDirectory(entry.prefix)
  )
  const { overrides, externalBindings } = readProjectEnvConfig(options.cwd)
  const owner = computeProjectOwner(options.cwd)

  return ECOSYSTEM_SPECS.map((spec): ManagedEcosystemResolution => {
    const lockConstraints = options.locks?.[spec.ecosystem]
    if (lockConstraints && lockConstraints.length > 0) {
      const locked = resolveLockedEcosystem(spec, lockConstraints, readyEntries, platform, owner)
      if (locked) return locked
    }

    const localExt = options.localExtensions?.[spec.ecosystem]
    if (localExt) {
      const resolvedLocal = resolveOverrideCandidate(spec, localExt, 'local_extension', platform)
      if (resolvedLocal) return resolvedLocal
    }

    const sessionDefault = options.sessionDefaults?.[spec.ecosystem]
    if (sessionDefault) {
      const resolvedDefault = resolveOverrideCandidate(
        spec,
        sessionDefault,
        'session_default',
        platform
      )
      if (resolvedDefault) return resolvedDefault
    }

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
          unknownReasons: ['external_binding_no_managed_lock'],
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
