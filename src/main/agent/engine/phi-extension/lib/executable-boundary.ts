import { lstatSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix } from 'node:path'

import { EVAL_PROTECTED_HOME_ENTRIES } from './eval-boundary'

const CORE_SYSTEM_EXECUTABLE_PREFIXES = ['/bin', '/usr/bin', '/sbin', '/usr/sbin']
const USER_WRITABLE_SYSTEM_PREFIXES = ['/usr/local/bin', '/opt/homebrew/bin']

// Standard system and scientific software bin trees (depth-1 child binary or bin dir itself).
const SYSTEM_SOFTWARE_BIN_PATTERNS: readonly RegExp[] = [
  /^\/(?:opt|usr\/local)\/[A-Za-z0-9._+-]+(?:\/(?:envs\/[A-Za-z0-9._+-]+|opt\/[A-Za-z0-9._@+-]+|[A-Za-z0-9._@+-]+))?\/(?:bin|sbin|condabin)(?:\/[^/]+)?$/,
  /^\/(?:opt\/homebrew|usr\/local)\/(?:Caskroom|Cellar)\/[A-Za-z0-9._@+-]+\/[A-Za-z0-9._+-]+(?:\/envs\/[A-Za-z0-9._+-]+)?\/(?:bin|sbin|condabin)(?:\/[^/]+)?$/,
  /^\/Library\/Frameworks\/R\.framework(?:\/Versions\/[A-Za-z0-9._+-]+)?\/Resources\/bin(?:\/[^/]+)?$/
]

const SAFE_BIN_DIR_NAMES = new Set(['bin', 'sbin', 'condabin'])
const SAFE_SHIMS_PARENT_NAMES = new Set([
  '.pyenv',
  '.asdf',
  '.mise',
  '.rbenv',
  'pyenv',
  'asdf',
  'mise',
  'rbenv'
])
const BLOCKED_TOP_SEGMENTS = new Set(['etc', 'proc', 'sys', 'dev', 'tmp', 'var', 'root'])
const PROTECTED_HOME_ENTRY_SET = new Set<string>(
  EVAL_PROTECTED_HOME_ENTRIES.map((entry) => entry.toLowerCase())
)
const GLOB_METACHAR_RE = /[*?[\]]/

let cachedEnvPathKey: string | undefined
let cachedEnvPathDirs: readonly string[] = Object.freeze([])

export function normalizePosixExecutableCandidate(requested: string): string | undefined {
  if (!requested.startsWith('/') || requested.includes('\0')) return undefined
  if (GLOB_METACHAR_RE.test(requested)) return undefined
  if (requested.split('/').includes('..')) return undefined
  const normalized = posix.normalize(requested).replace(/\/+$/, '')
  return normalized || '/'
}

function isSafeBinDirSegments(segments: readonly string[]): boolean {
  if (segments.length < 2) return false
  const last = segments[segments.length - 1]!
  if (SAFE_BIN_DIR_NAMES.has(last)) return true
  if (last === 'shims' && segments.length >= 3) {
    return SAFE_SHIMS_PARENT_NAMES.has(segments[segments.length - 2]!)
  }
  return false
}

export function isBinDirTail(normalized: string): boolean {
  return (
    CORE_SYSTEM_EXECUTABLE_PREFIXES.includes(normalized) ||
    isSafeBinDirSegments(normalized.split('/').filter(Boolean))
  )
}

export function isActivateScriptName(normalized: string): boolean {
  const base = posix.basename(normalized)
  return base === 'activate' || base === 'activate.sh'
}

function toPosixLikePath(filePath: string): string {
  return filePath.replaceAll('\\', '/')
}

function entersProtectedHomeEntry(
  cleanedLower: string,
  segmentsLower: readonly string[],
  homeDir: string
): boolean {
  const first = segmentsLower[0]
  if ((first === 'home' || first === 'users') && segmentsLower.length >= 3) {
    if (PROTECTED_HOME_ENTRY_SET.has(segmentsLower[2]!)) return true
  }
  const cleanHome = homeDir ? toPosixLikePath(homeDir).replace(/\/+$/, '').toLowerCase() : ''
  if (!cleanHome || !cleanedLower.startsWith(`${cleanHome}/`)) return false
  const firstRelative = cleanedLower.slice(cleanHome.length + 1).split('/')[0]
  return Boolean(firstRelative && PROTECTED_HOME_ENTRY_SET.has(firstRelative))
}

/**
 * Returns true if `normalizedPath` lies in a blocked system/temp root (`/etc`, `/proc`,
 * `/sys`, `/dev`, `/tmp`, `/var`, `/root`, macOS `/private/{etc,tmp,var}`) or enters any
 * protected home directory entry (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.config`,
 * `~/.phi`, shell profiles, etc.). Comparisons are case-insensitive to cover macOS/Windows.
 */
export function isBlockedExecutableLocation(
  normalizedPath: string,
  homeDir: string = homedir()
): boolean {
  const cleanedLower = (toPosixLikePath(normalizedPath).replace(/\/+$/, '') || '/').toLowerCase()
  const segmentsLower = cleanedLower.split('/').filter(Boolean)
  if (segmentsLower.length === 0) return true
  const first = segmentsLower[0]!
  if (BLOCKED_TOP_SEGMENTS.has(first)) return true
  if (
    first === 'private' &&
    segmentsLower.length >= 2 &&
    BLOCKED_TOP_SEGMENTS.has(segmentsLower[1]!)
  ) {
    return true
  }
  return entersProtectedHomeEntry(cleanedLower, segmentsLower, homeDir)
}

function isMissingTargetLstatError(error: unknown, normalized: string): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  const code = (error as { code?: unknown }).code
  if (code === 'ENOENT' || code === 'ENOTDIR') return true
  // macOS `/home` is an autofs mount that returns EPERM for nonexistent `/home/<user>/...` paths.
  if (
    code === 'EPERM' &&
    process.platform === 'darwin' &&
    (normalized === '/home' || normalized.startsWith('/home/'))
  ) {
    return true
  }
  return false
}

function isParentDirRealPathBlocked(normalized: string, homeDir: string): boolean {
  const parent = posix.dirname(normalized)
  if (!parent || parent === normalized) return false
  try {
    return isBlockedExecutableLocation(realpathSync(parent), homeDir)
  } catch (error) {
    return !isMissingTargetLstatError(error, parent)
  }
}

function verifyExistingExecutableTarget(
  normalized: string,
  options: {
    readonly isExactDir: boolean
    readonly allowNonExecutableSourceScript?: boolean
    readonly homeDir?: string
  }
): boolean {
  const homeDir = options.homeDir ?? homedir()
  let linkStats: ReturnType<typeof lstatSync>
  try {
    linkStats = lstatSync(normalized)
  } catch (error) {
    if (!isMissingTargetLstatError(error, normalized)) return false
    return !isParentDirRealPathBlocked(normalized, homeDir)
  }

  let real: string
  let stats: ReturnType<typeof statSync>
  try {
    real = realpathSync(normalized)
    stats = linkStats.isSymbolicLink() ? statSync(real) : linkStats
  } catch {
    return false
  }

  if (isBlockedExecutableLocation(real, homeDir)) return false
  if (options.isExactDir) return stats.isDirectory()
  if (!stats.isFile()) return false
  if (process.platform === 'win32') return true
  return options.allowNonExecutableSourceScript === true || (stats.mode & 0o111) !== 0
}

function matchesPrefixDepthOne(
  normalized: string,
  prefixes: readonly string[]
): string | undefined {
  return prefixes.find((prefix) => normalized === prefix || posix.dirname(normalized) === prefix)
}

/**
 * Whether `requested` is a lexical POSIX path under standard system or scientific software
 * executable directories (`/bin`, `/usr/bin`, `/opt/anaconda3/bin`, `/opt/conda/envs/.../bin`,
 * `/usr/local/cuda/bin`, Homebrew Caskroom/Cellar, CRAN R, etc.).
 */
export function isSystemExecutablePath(
  requested: string,
  options?: { readonly allowActivateScript?: boolean; readonly homeDir?: string }
): boolean {
  const normalized = normalizePosixExecutableCandidate(requested)
  if (!normalized) return false
  if (matchesPrefixDepthOne(normalized, CORE_SYSTEM_EXECUTABLE_PREFIXES)) return true

  const userWritablePrefix = matchesPrefixDepthOne(normalized, USER_WRITABLE_SYSTEM_PREFIXES)
  if (userWritablePrefix) {
    return verifyExistingExecutableTarget(normalized, {
      isExactDir: normalized === userWritablePrefix,
      allowNonExecutableSourceScript:
        options?.allowActivateScript === true && isActivateScriptName(normalized),
      homeDir: options?.homeDir
    })
  }
  if (!SYSTEM_SOFTWARE_BIN_PATTERNS.some((pattern) => pattern.test(normalized))) return false
  return verifyExistingExecutableTarget(normalized, {
    isExactDir: isBinDirTail(normalized),
    allowNonExecutableSourceScript:
      options?.allowActivateScript === true && isActivateScriptName(normalized),
    homeDir: options?.homeDir
  })
}

export function resolveSafeEnvPathBinDirs(
  rawPath: string | undefined,
  homeDir: string = homedir()
): readonly string[] {
  if (!rawPath) return Object.freeze([])
  const cacheKey = `${rawPath}\0${homeDir}`
  if (cacheKey === cachedEnvPathKey) return cachedEnvPathDirs
  const dirs: string[] = []
  const seen = new Set<string>()
  for (const entry of rawPath.split(':')) {
    const normalized = normalizePosixExecutableCandidate(entry.trim())
    if (!normalized) continue
    const segments = normalized.split('/').filter(Boolean)
    if (!isSafeBinDirSegments(segments)) continue
    if (isBlockedExecutableLocation(normalized, homeDir)) continue
    if (seen.has(normalized)) continue
    seen.add(normalized)
    dirs.push(normalized)
  }
  const frozen = Object.freeze(dirs)
  cachedEnvPathKey = cacheKey
  cachedEnvPathDirs = frozen
  return frozen
}

/**
 * Whether `requested` resolves to a safe `bin`/`sbin`/`condabin` (or known manager `shims`)
 * directory configured on the execution host's `$PATH` or a direct executable child inside it.
 * Existing on-disk files are verified for non-escaping `realpath` and executable permission bits.
 */
export function isEnvPathExecutable(
  requested: string,
  envPath: string | undefined = process.env.PATH,
  options?: { readonly allowActivateScript?: boolean; readonly homeDir?: string }
): boolean {
  const normalized = normalizePosixExecutableCandidate(requested)
  if (!normalized) return false
  const homeDir = options?.homeDir ?? homedir()
  const dirs = resolveSafeEnvPathBinDirs(envPath, homeDir)
  const matchedDir = dirs.find((dir) => normalized === dir || posix.dirname(normalized) === dir)
  if (!matchedDir) return false
  return verifyExistingExecutableTarget(normalized, {
    isExactDir: normalized === matchedDir,
    allowNonExecutableSourceScript:
      options?.allowActivateScript === true && isActivateScriptName(normalized),
    homeDir
  })
}

export {
  analyzeShellExecutableUses,
  isShellPathAllowedExecutableUse,
  type ShellExecutableUseReport
} from './shell-executable-uses'
