import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path'

import type { TrustZone } from '../../../../../shared/tool-policy'
import { EVAL_PROTECTED_HOME_ENTRIES } from './eval-boundary'
import { resolveInsideDirectory, resolveInsideProject } from './project-path'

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
  const target = resolve(cwd, expanded)
  if (depth > 16) return target
  try {
    if (existsSync(target)) return realpathSync(target)
  } catch {
    // Fall through to dangling-symlink / ancestor resolution.
  }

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
  try {
    return join(realpathSync(current), relative(current, target))
  } catch {
    return target
  }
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
    const canonical = (() => {
      try {
        return existsSync(normalized) ? realpathSync(normalized) : normalized
      } catch {
        return normalized
      }
    })()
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

export function isManagedRuntimeSubpath(
  cwd: string,
  requested: string,
  agentDir?: string,
  home = homedir()
): boolean {
  try {
    const canonical = resolveCanonicalPath(cwd, requested, home)
    for (const subdir of collectManagedRuntimeSubdirs(agentDir, home)) {
      if (existsSync(subdir) && resolveInsideDirectory(subdir, canonical, 'Runtime path').ok) {
        return true
      }
    }
  } catch {
    return false
  }
  return false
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
    for (const root of sharedRoots) {
      if (existsSync(root) && resolveInsideDirectory(root, canonical, 'Shared reference path').ok) {
        return true
      }
    }
  } catch {
    return false
  }
  return false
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

function isInsidePhiAgentRoot(
  canonical: string,
  agentDir: string | undefined,
  home: string
): string | undefined {
  const candidates = [join(home, '.phi')]
  const effectiveAgentDir = agentDir || process.env.PI_CODING_AGENT_DIR
  if (effectiveAgentDir && effectiveAgentDir.trim().length > 0) {
    candidates.push(resolve(effectiveAgentDir))
  }
  for (const candidate of candidates) {
    const canonicalRoot = (() => {
      try {
        return existsSync(candidate) ? realpathSync(candidate) : resolve(candidate)
      } catch {
        return resolve(candidate)
      }
    })()
    if (isInsideNormalized(canonicalRoot, canonical)) {
      return relative(canonicalRoot, canonical)
    }
  }
  return undefined
}

/** Whether writing/mutating `requested` hits a hard-protected credential/config/system path. */
export function isProtectedWritePath(
  cwd: string,
  requested: string,
  agentDir?: string,
  home = homedir()
): boolean {
  if (isManagedRuntimeSubpath(cwd, requested, agentDir, home)) return false
  const canonical = resolveCanonicalPath(cwd, requested, home)
  const canonicalHome = (() => {
    try {
      return existsSync(home) ? realpathSync(home) : resolve(home)
    } catch {
      return resolve(home)
    }
  })()

  // 1. Protected home entries (~/.ssh, ~/.zshrc, ~/.aws, etc.)
  if (isInsideNormalized(canonicalHome, canonical)) {
    const rel = relative(canonicalHome, canonical)
    const first = rel.split(/[\\/]/)[0]
    if (first && PROTECTED_WRITE_HOME_ENTRIES.has(first)) return true
  }

  // 2. Phi internal state (~/.phi/* or <agentDir>/* excluding runtime/{envs,bin})
  const phiRel = isInsidePhiAgentRoot(canonical, agentDir, home)
  if (phiRel !== undefined) {
    return true
  }

  // 3. System directories (POSIX)
  if (process.platform !== 'win32') {
    for (const sysRoot of SYSTEM_PROTECTED_WRITE_ROOTS) {
      if (isInsideNormalized(sysRoot, canonical)) return true
    }
  }
  return false
}

/** Whether reading `requested` hits a sensitive credential/secret/session path (`protected_read`). */
export function isProtectedReadPath(
  cwd: string,
  requested: string,
  agentDir?: string,
  home = homedir()
): boolean {
  if (isManagedRuntimeSubpath(cwd, requested, agentDir, home)) return false
  const canonical = resolveCanonicalPath(cwd, requested, home)
  const canonicalHome = (() => {
    try {
      return existsSync(home) ? realpathSync(home) : resolve(home)
    } catch {
      return resolve(home)
    }
  })()

  // 1. Sensitive home credential directories/files
  if (isInsideNormalized(canonicalHome, canonical)) {
    const rel = relative(canonicalHome, canonical)
    const first = rel.split(/[\\/]/)[0]
    if (first && SENSITIVE_READ_HOME_ENTRIES.has(first)) return true
  }

  // 2. Sensitive Phi internal state (~/.phi/auth.json, ~/.phi/sessions/*, etc.)
  const phiRel = isInsidePhiAgentRoot(canonical, agentDir, home)
  if (phiRel !== undefined && phiRel !== '') {
    const first = phiRel.split(/[\\/]/)[0]
    if (first && (PHI_SENSITIVE_FILENAMES.has(first) || PHI_SENSITIVE_DIRS.has(first))) {
      return true
    }
  }

  // 3. Sensitive system credential files
  if (process.platform !== 'win32') {
    for (const sysPath of SYSTEM_SENSITIVE_READ_PATHS) {
      if (isInsideNormalized(sysPath, canonical)) return true
    }
  }
  return false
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
  const home = ctx.homeDir ?? homedir()
  // 1. Managed runtime and shared references take precedence over general `~/.phi` protection.
  if (isManagedRuntimeSubpath(ctx.cwd, requested, ctx.agentDir, home)) {
    return 'managed_runtime'
  }
  if (isSharedReferenceSubpath(ctx.cwd, requested, ctx.sharedRoots, home)) {
    return 'shared_reference'
  }
  // 2. Protected credentials / configs / system paths (checked BEFORE ephemeral to defeat symlinks).
  if (access === 'write' && isProtectedWritePath(ctx.cwd, requested, ctx.agentDir, home)) {
    return 'protected'
  }
  if (access === 'read' && isProtectedReadPath(ctx.cwd, requested, ctx.agentDir, home)) {
    return 'protected'
  }
  // 3. Project directory (checked before ephemeral so projects created inside `/tmp` still count as `project`).
  try {
    const expanded = expandHomePath(requested, home)
    const normalizedTarget = expanded.startsWith('..\\') ? expanded.replace(/\\/g, '/') : expanded
    if (resolveInsideProject(ctx.cwd, normalizedTarget, 'Tool path').ok) {
      return 'project'
    }
  } catch {
    // Fall through.
  }
  // 4. Ephemeral scratch/temp roots (`/tmp`, `os.tmpdir()`, `$TMPDIR`, `phi-audit-runs`)
  //    and benign shell devices (`/dev/null`, `/dev/stderr`, `/dev/stdout`, `/dev/tty`, `/dev/fd/*`).
  if (
    isBenignShellDevicePath(requested, access) ||
    isEphemeralTrustPath(ctx.cwd, requested, ctx.extraAllowedWriteRoots, home)
  ) {
    return 'ephemeral'
  }
  // 5. Everything else is external user space.
  return 'external_user'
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
