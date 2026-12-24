import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path'

import type { TrustZone } from '../../../../../shared/tool-policy'
import { EVAL_PROTECTED_HOME_ENTRIES } from './eval-boundary'

export interface TrustZoneContext {
  readonly cwd: string
  readonly agentDir?: string
  readonly sharedRoots?: readonly string[]
  readonly extraAllowedWriteRoots?: readonly string[]
  readonly homeDir?: string
}

const SENSITIVE_READ_HOME_ENTRIES: ReadonlySet<string> = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.docker',
  '.git-credentials'
])

const PROTECTED_WRITE_HOME_ENTRIES: ReadonlySet<string> = new Set([
  ...EVAL_PROTECTED_HOME_ENTRIES,
  '.pypirc',
  '.git-credentials'
])

const PHI_SENSITIVE_FILENAMES: ReadonlySet<string> = new Set([
  'auth.json',
  'projects.json',
  'settings.json',
  'credentials.json'
])

const PHI_SENSITIVE_DIRS: ReadonlySet<string> = new Set(['sessions', 'auth', 'keychain'])

const SYSTEM_PROTECTED_WRITE_ROOTS = [
  '/etc',
  '/private/etc',
  '/System',
  '/Library',
  '/usr',
  '/bin',
  '/sbin',
  '/boot',
  '/var/root'
]

const SYSTEM_SENSITIVE_READ_PATHS = [
  '/etc/shadow',
  '/private/etc/shadow',
  '/etc/sudoers',
  '/private/etc/sudoers',
  '/etc/sudoers.d',
  '/private/etc/sudoers.d',
  '/etc/master.passwd',
  '/private/etc/master.passwd'
]

// Standard benign shell device nodes (`2>/dev/null`, `>/dev/stderr`, etc.).
// Block/raw devices such as `/dev/disk0` or `/dev/sda` are intentionally excluded.
const BENIGN_WRITE_SHELL_DEVICE_RE = /^\/dev\/(?:null|tty|std(?:out|err)|fd\/\d+)$/
const BENIGN_READ_SHELL_DEVICE_RE = /^\/dev\/(?:null|zero|u?random|tty|std(?:in|out|err)|fd\/\d+)$/

export function isBenignShellDevicePath(
  requested: string,
  access: 'read' | 'write' = 'read'
): boolean {
  const trimmed = requested.trim()
  return access === 'write'
    ? BENIGN_WRITE_SHELL_DEVICE_RE.test(trimmed)
    : BENIGN_READ_SHELL_DEVICE_RE.test(trimmed)
}

function expandHomePath(requested: string, home: string): string {
  if (requested === '~') return home
  if (requested.startsWith('~/') || requested.startsWith('~\\')) {
    return join(home, requested.slice(2))
  }
  if (requested === '$HOME' || requested === '${HOME}') return home
  if (requested.startsWith('$HOME/')) return join(home, requested.slice(6))
  if (requested.startsWith('${HOME}/')) return join(home, requested.slice(8))
  return requested
}

function normalizePosixForCompare(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

function isInsideNormalized(root: string, candidate: string): boolean {
  const rel = relative(normalizePosixForCompare(root), normalizePosixForCompare(candidate))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function tryRealpath(p: string): string | undefined {
  try {
    return realpathSync(p)
  } catch {
    return undefined
  }
}

function canonicalizeIfExists(p: string): string {
  return tryRealpath(p) ?? resolve(p)
}

/**
 * Resolves `requested` to its real filesystem path, including dangling symlinks so an attacker
 * cannot create `/tmp/link -> ~/.ssh/new_key` and pretend it lives inside `/tmp`.
 */
export function resolveCanonicalPath(
  cwd: string,
  requested: string,
  home = homedir(),
  depth = 0
): string {
  const expanded = expandHomePath(requested, home)
  const normalized = expanded.startsWith('..\\') ? expanded.replace(/\\/g, '/') : expanded
  const target = resolve(cwd, normalized)
  if (depth > 16) return target
  const directReal = tryRealpath(target)
  if (directReal !== undefined) return directReal

  // Check if the leaf itself is a dangling symlink.
  try {
    const stat = lstatSync(target)
    if (stat.isSymbolicLink()) {
      const linkTarget = readlinkSync(target)
      const resolvedLink = isAbsolute(linkTarget)
        ? linkTarget
        : resolve(dirname(target), linkTarget)
      return resolveCanonicalPath(dirname(target), resolvedLink, home, depth + 1)
    }
  } catch {
    // Leaf does not exist at all; resolve nearest existing ancestor.
  }

  let current = dirname(target)
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) return target
    current = parent
  }
  const realAncestor = tryRealpath(current)
  return realAncestor !== undefined ? join(realAncestor, relative(current, target)) : target
}

/** Collect canonical ephemeral roots (`/tmp`, `/private/tmp`, `os.tmpdir()`, `$TMPDIR`, extra write roots). */
export function collectEphemeralRoots(extraAllowedWriteRoots?: readonly string[]): string[] {
  const candidates: string[] = ['/tmp', '/private/tmp', tmpdir()]
  if (process.env.TMPDIR && process.env.TMPDIR.trim().length > 0) {
    candidates.push(process.env.TMPDIR.trim())
  }
  if (extraAllowedWriteRoots) {
    for (const root of extraAllowedWriteRoots) {
      if (root && root.trim().length > 0) candidates.push(root.trim())
    }
  }
  const seen = new Set<string>()
  const roots: string[] = []
  for (const candidate of candidates) {
    const normalized = resolve(candidate)
    const parsedRoot = parse(normalized).root
    if (parsedRoot.length > 0 && normalized === parsedRoot) continue
    const canonical = canonicalizeIfExists(normalized)
    for (const entry of [normalized, canonical]) {
      const key = normalizePosixForCompare(entry)
      if (!seen.has(key)) {
        seen.add(key)
        roots.push(entry)
      }
    }
  }
  return roots
}

/** Collect managed runtime `envs` and `bin` roots (never the agentDir root itself). */
export function collectManagedRuntimeSubdirs(agentDir?: string, home = homedir()): string[] {
  const effectiveAgentDir = agentDir || process.env.PI_CODING_AGENT_DIR || ''
  const roots: string[] = []
  const seen = new Set<string>()
  const addRoot = (root: string): void => {
    const normalized = resolve(root)
    const key = normalizePosixForCompare(normalized)
    if (seen.has(key)) return
    seen.add(key)
    roots.push(normalized)
  }

  if (effectiveAgentDir) {
    const normalizedAgentDir = resolve(effectiveAgentDir)
    addRoot(join(normalizedAgentDir, 'runtime'))
    const parentDirName = basename(dirname(normalizedAgentDir))
    if (
      basename(normalizedAgentDir) === 'agent' &&
      (parentDirName === 'kernel-home' || parentDirName === 'kernel-home-dev')
    ) {
      addRoot(dirname(dirname(normalizedAgentDir)))
    }
  }
  if (!agentDir) {
    addRoot(join(home, '.phi', 'runtime'))
  }

  return roots.flatMap((root) => [join(root, 'envs'), join(root, 'bin')])
}

function collectExistingRealRoots(paths: readonly string[]): string[] {
  const realRoots: string[] = []
  for (const p of paths) {
    const real = tryRealpath(p)
    if (real !== undefined) realRoots.push(real)
  }
  return realRoots
}

function collectCanonicalPhiRoots(agentDir: string | undefined, home: string): string[] {
  const candidates = [join(home, '.phi')]
  const effectiveAgentDir = agentDir || process.env.PI_CODING_AGENT_DIR
  if (effectiveAgentDir && effectiveAgentDir.trim().length > 0) {
    candidates.push(resolve(effectiveAgentDir))
  }
  return candidates.map((candidate) => canonicalizeIfExists(candidate))
}

function relativeInsideAnyRoot(canonical: string, roots: readonly string[]): string | undefined {
  for (const root of roots) {
    if (isInsideNormalized(root, canonical)) return relative(root, canonical)
  }
  return undefined
}

export function isManagedRuntimeSubpath(
  cwd: string,
  requested: string,
  agentDir?: string,
  home = homedir()
): boolean {
  try {
    const canonical = resolveCanonicalPath(cwd, requested, home)
    const subdirs = collectExistingRealRoots(collectManagedRuntimeSubdirs(agentDir, home))
    return subdirs.some((subdir) => isInsideNormalized(subdir, canonical))
  } catch {
    return false
  }
}

export function isSharedReferenceSubpath(
  cwd: string,
  requested: string,
  sharedRoots?: readonly string[],
  home = homedir()
): boolean {
  if (!sharedRoots || sharedRoots.length === 0) return false
  try {
    const canonical = resolveCanonicalPath(cwd, requested, home)
    const realRoots = collectExistingRealRoots(sharedRoots)
    return realRoots.some((root) => isInsideNormalized(root, canonical))
  } catch {
    return false
  }
}

/**
 * Checks whether `requested` resolves inside an ephemeral temp directory (`/tmp`, `os.tmpdir()`,
 * `$TMPDIR`, or `extraAllowedWriteRoots`) AND does NOT escape via symlink into a non-ephemeral zone.
 */
export function isEphemeralTrustPath(
  cwd: string,
  requested: string,
  extraAllowedWriteRoots?: readonly string[],
  home = homedir()
): boolean {
  try {
    const canonical = resolveCanonicalPath(cwd, requested, home)
    for (const root of collectEphemeralRoots(extraAllowedWriteRoots)) {
      if (isInsideNormalized(root, canonical)) return true
    }
  } catch {
    return false
  }
  return false
}

function isProtectedWriteCanonical(
  canonical: string,
  canonicalHome: string,
  phiRoots: readonly string[]
): boolean {
  if (isInsideNormalized(canonicalHome, canonical)) {
    const first = relative(canonicalHome, canonical).split(/[\\/]/)[0]
    if (first && PROTECTED_WRITE_HOME_ENTRIES.has(first)) return true
  }
  if (relativeInsideAnyRoot(canonical, phiRoots) !== undefined) return true
  if (process.platform !== 'win32') {
    for (const sysRoot of SYSTEM_PROTECTED_WRITE_ROOTS) {
      if (isInsideNormalized(sysRoot, canonical)) return true
    }
  }
  return false
}

function isProtectedReadCanonical(
  canonical: string,
  canonicalHome: string,
  phiRoots: readonly string[]
): boolean {
  if (isInsideNormalized(canonicalHome, canonical)) {
    const first = relative(canonicalHome, canonical).split(/[\\/]/)[0]
    if (first && SENSITIVE_READ_HOME_ENTRIES.has(first)) return true
  }
  const phiRel = relativeInsideAnyRoot(canonical, phiRoots)
  if (phiRel !== undefined && phiRel !== '') {
    const first = phiRel.split(/[\\/]/)[0]
    if (first && (PHI_SENSITIVE_FILENAMES.has(first) || PHI_SENSITIVE_DIRS.has(first))) {
      return true
    }
  }
  if (process.platform !== 'win32') {
    for (const sysPath of SYSTEM_SENSITIVE_READ_PATHS) {
      if (isInsideNormalized(sysPath, canonical)) return true
    }
  }
  return false
}

/** Whether writing/mutating `requested` hits a hard-protected credential/config/system path. */
export function isProtectedWritePath(
  cwd: string,
  requested: string,
  agentDir?: string,
  home = homedir()
): boolean {
  const canonical = resolveCanonicalPath(cwd, requested, home)
  const managedSubdirs = collectExistingRealRoots(collectManagedRuntimeSubdirs(agentDir, home))
  if (managedSubdirs.some((subdir) => isInsideNormalized(subdir, canonical))) return false
  return isProtectedWriteCanonical(
    canonical,
    canonicalizeIfExists(home),
    collectCanonicalPhiRoots(agentDir, home)
  )
}

/** Whether reading `requested` hits a sensitive credential/secret/session path (`protected_read`). */
export function isProtectedReadPath(
  cwd: string,
  requested: string,
  agentDir?: string,
  home = homedir()
): boolean {
  const canonical = resolveCanonicalPath(cwd, requested, home)
  const managedSubdirs = collectExistingRealRoots(collectManagedRuntimeSubdirs(agentDir, home))
  if (managedSubdirs.some((subdir) => isInsideNormalized(subdir, canonical))) return false
  return isProtectedReadCanonical(
    canonical,
    canonicalizeIfExists(home),
    collectCanonicalPhiRoots(agentDir, home)
  )
}

export type PathTrustZoneClassifier = (requested: string, access?: 'read' | 'write') => TrustZone

/**
 * Builds a per-assessment trust-zone classifier that precomputes static canonical roots
 * once and memoizes `(access, requested) -> TrustZone` lookups, eliminating repeated
 * `realpathSync`/`existsSync` syscalls across multi-pass shell risk scans.
 */
export function createTrustZoneClassifier(ctx: TrustZoneContext): PathTrustZoneClassifier {
  const home = ctx.homeDir ?? homedir()
  const canonicalHome = canonicalizeIfExists(home)
  const realCwd = tryRealpath(ctx.cwd)
  const managedSubdirs = collectExistingRealRoots(collectManagedRuntimeSubdirs(ctx.agentDir, home))
  const sharedRoots =
    ctx.sharedRoots && ctx.sharedRoots.length > 0 ? collectExistingRealRoots(ctx.sharedRoots) : []
  const phiRoots = collectCanonicalPhiRoots(ctx.agentDir, home)
  const ephemeralRoots = collectEphemeralRoots(ctx.extraAllowedWriteRoots)
  const canonicalCache = new Map<string, string>()
  const zoneCache = new Map<string, TrustZone>()

  const getCanonical = (requested: string): string => {
    let canonical = canonicalCache.get(requested)
    if (canonical === undefined) {
      canonical = resolveCanonicalPath(ctx.cwd, requested, home)
      canonicalCache.set(requested, canonical)
    }
    return canonical
  }

  return (requested: string, access: 'read' | 'write' = 'read'): TrustZone => {
    const cacheKey = `${access}\0${requested}`
    const cached = zoneCache.get(cacheKey)
    if (cached !== undefined) return cached

    const canonical = getCanonical(requested)
    let zone: TrustZone
    if (managedSubdirs.some((subdir) => isInsideNormalized(subdir, canonical))) {
      zone = 'managed_runtime'
    } else if (sharedRoots.some((root) => isInsideNormalized(root, canonical))) {
      zone = 'shared_reference'
    } else if (
      access === 'write'
        ? isProtectedWriteCanonical(canonical, canonicalHome, phiRoots)
        : isProtectedReadCanonical(canonical, canonicalHome, phiRoots)
    ) {
      zone = 'protected'
    } else if (realCwd !== undefined && isInsideNormalized(realCwd, canonical)) {
      zone = 'project'
    } else if (
      isBenignShellDevicePath(requested, access) ||
      ephemeralRoots.some((root) => isInsideNormalized(root, canonical))
    ) {
      zone = 'ephemeral'
    } else {
      zone = 'external_user'
    }

    zoneCache.set(cacheKey, zone)
    return zone
  }
}

/**
 * Classifies a filesystem path into one of the 6 orthogonal trust zones.
 * Precedence is strict so overlapping directories (e.g. a temp project dir under `/tmp`,
 * or a symlink in `/tmp` pointing to `~/.ssh`) resolve to the safest accurate zone.
 */
export function classifyPathTrustZone(
  requested: string,
  ctx: TrustZoneContext,
  access: 'read' | 'write' = 'read'
): TrustZone {
  return createTrustZoneClassifier(ctx)(requested, access)
}

export interface SensitiveReadPaths {
  readonly dirs: readonly string[]
  readonly files: readonly string[]
}

const SENSITIVE_HOME_FILE_ENTRIES: ReadonlySet<string> = new Set([
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials'
])

/**
 * Exports sensitive read directories and files from the single source of truth
 * in `trust-zones.ts` so OS-level sandboxes stay strictly aligned with static policy.
 */
export function collectSensitiveReadPaths(agentDir?: string, home = homedir()): SensitiveReadPaths {
  const dirs: string[] = []
  const files: string[] = []
  const seenDirs = new Set<string>()
  const seenFiles = new Set<string>()

  const pushDir = (candidate: string): void => {
    const resolved = resolve(candidate)
    const key = normalizePosixForCompare(resolved)
    if (seenDirs.has(key)) return
    seenDirs.add(key)
    dirs.push(resolved)
  }

  const pushFile = (candidate: string): void => {
    const resolved = resolve(candidate)
    const key = normalizePosixForCompare(resolved)
    if (seenFiles.has(key)) return
    seenFiles.add(key)
    files.push(resolved)
  }

  for (const entry of SENSITIVE_READ_HOME_ENTRIES) {
    const full = join(home, entry)
    if (SENSITIVE_HOME_FILE_ENTRIES.has(entry)) {
      pushFile(full)
    } else {
      pushDir(full)
    }
  }

  const phiRoots = [join(home, '.phi')]
  const effectiveAgentDir = agentDir || process.env.PI_CODING_AGENT_DIR
  if (effectiveAgentDir && effectiveAgentDir.trim().length > 0) {
    phiRoots.push(resolve(effectiveAgentDir))
  }
  for (const phiRoot of phiRoots) {
    for (const dirName of PHI_SENSITIVE_DIRS) {
      pushDir(join(phiRoot, dirName))
    }
    for (const fileName of PHI_SENSITIVE_FILENAMES) {
      pushFile(join(phiRoot, fileName))
    }
  }

  for (const sysPath of SYSTEM_SENSITIVE_READ_PATHS) {
    if (sysPath.endsWith('.d')) {
      pushDir(sysPath)
    } else {
      pushFile(sysPath)
    }
  }

  return { dirs, files }
}
