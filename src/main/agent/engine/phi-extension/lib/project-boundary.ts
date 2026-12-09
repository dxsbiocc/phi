import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'

import {
  decideToolPolicy,
  isBlockedDirectoryScope,
  isPathCoveredByOutsideDirectoryGrant,
  isReadOnlyOutsideProjectTool,
  isValidOutsideProjectGrant,
  normalizeGrantedDirectory,
  resolveStaticOutsidePath,
  stripReadSuffix,
  type OutsidePathStyle,
  type OutsideProjectGrant,
  type ToolPolicyCall,
  type ToolPolicyDecision,
  type ToolPolicySnapshot
} from '../../../../../shared/tool-policy'
import { isRecord } from './common'
import { resolveInsideDirectory, resolveInsideProject } from './project-path'
import { isXdevDevicePath } from './rpc-xdev'
import { stripHeredocBodiesQuoteAware } from './shell-command-parse'
import {
  protectedShellWrite,
  shellCommandChangesDirToMatchingPath,
  shellCommandWritesMatchingPath
} from './shell-protected-paths'

const FILE_TOOLS = new Set(['read', 'write', 'edit', 'glob', 'grep', 'ast_edit', 'ast_grep'])
const SHELL_TOOLS = new Set(['bash', 'powershell'])

// Standard shell devices such as `2>/dev/null` hold no project data.
const SHELL_DEVICE = /^\/dev\/(?:null|zero|u?random|tty|std(?:in|out|err)|fd\/\d+)$/

// Operators such as Python's `//` or `///` are not paths; a lone `/` (cd /) still is.
function looksLikePath(token: string): boolean {
  return !/^\/{2,}$/.test(token) && !SHELL_DEVICE.test(token)
}

function pushShellPathToken(paths: string[], token: string): void {
  if (token.includes(':')) {
    for (const segment of token.split(':')) {
      if (
        (segment.startsWith('/') || segment.startsWith('~/') || segment.startsWith('../')) &&
        looksLikePath(segment)
      ) {
        paths.push(segment)
      }
    }
    return
  }
  if (looksLikePath(token)) paths.push(token)
}

function shellCommandPaths(strippedCommand: string): string[] {
  const paths: string[] = []
  if (/(?:^|[\s'"=<>])\.\.(?=$|[\s'"/])/.test(strippedCommand)) paths.push('..')
  for (const match of strippedCommand.matchAll(
    /(?:^|[\s=<>]|=["'])(?:(?:\$\{?[A-Za-z_]\w*\}?|\.)[^:\s'"<>|;&]*:)*((?:\/|~\/|\.\.\/)[^\s'"<>|;&]*)/g
  )) {
    pushShellPathToken(paths, match[1])
  }
  return paths
}

function toolPaths(toolName: string, input: unknown): string[] {
  if (!isRecord(input)) return []
  const paths: string[] = []
  if (FILE_TOOLS.has(toolName)) {
    for (const key of ['path', 'file_path']) {
      const value = input[key]
      // A canonical xd:// device URL addresses an OMP tool device, not a filesystem location.
      // Whether such a call is admitted is decided by the RPC xdev guards, not by this check.
      if (typeof value === 'string' && !(key === 'path' && isXdevDevicePath(value)))
        paths.push(value)
    }
    if (Array.isArray(input.paths)) {
      paths.push(...input.paths.filter((item): item is string => typeof item === 'string'))
    }
  }
  return paths
}

const WRITE_TOOLS = new Set(['write', 'edit', 'ast_edit'])
const READ_ONLY_FILE_TOOLS = new Set(['read', 'glob', 'grep', 'ast_grep'])
const PROTECTED_HOME_WRITE_ENTRIES = [
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_logout',
  '.profile',
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.zlogin',
  '.cshrc',
  '.tcshrc',
  '.kshrc',
  '.condarc',
  '.mambarc',
  '.netrc',
  '.gitconfig',
  '.npmrc',
  '.Rprofile',
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.config',
  '.phi'
]
const PACKAGES_DIRECTORY = 'packages'
const RESOURCE_STORES_FILE = 'resource-stores.json'
const LOCAL_RESOURCE_HOST_ID = 'local'
const SYSTEM_EXECUTABLE_PREFIXES = [
  '/bin',
  '/usr/bin',
  '/usr/local/bin',
  '/opt/homebrew/bin',
  '/sbin',
  '/usr/sbin'
]

function expandHome(requested: string): string {
  if (requested === '~') return homedir()
  return requested.startsWith('~/') ? join(homedir(), requested.slice(2)) : requested
}

/**
 * Enumerate the managed runtime `envs` and `bin` subdirectories that may be accessed
 * without prompting (never `<agentDir>` root itself, so `auth.json`, `sessions/`, and
 * `packages/` remain protected).
 */
export function managedRuntimeSubdirs(agentDir?: string): string[] {
  const effectiveAgentDir = agentDir || process.env.PI_CODING_AGENT_DIR || ''
  const roots: string[] = []
  const seen = new Set<string>()
  const addRoot = (root: string): void => {
    const normalized = resolve(root)
    if (seen.has(normalized)) return
    seen.add(normalized)
    roots.push(normalized)
  }

  if (effectiveAgentDir) {
    const normalizedAgentDir = resolve(effectiveAgentDir)
    addRoot(join(normalizedAgentDir, 'runtime'))
    if (
      basename(normalizedAgentDir) === 'agent' &&
      basename(dirname(normalizedAgentDir)) === 'kernel-home'
    ) {
      addRoot(dirname(dirname(normalizedAgentDir)))
    }
  }
  if (!agentDir) {
    addRoot(join(homedir(), '.phi', 'runtime'))
  }

  return roots.flatMap((root) => [join(root, 'envs'), join(root, 'bin')])
}

/** Whether `requested` resolves inside an existing Phi managed runtime `envs` or `bin` directory. */
export function isManagedRuntimePath(cwd: string, requested: string, agentDir?: string): boolean {
  try {
    const target = resolve(cwd, expandHome(requested))
    for (const subdir of managedRuntimeSubdirs(agentDir)) {
      if (existsSync(subdir) && resolveInsideDirectory(subdir, target, 'Runtime path').ok) {
        return true
      }
    }
  } catch {
    return false
  }
  return false
}

/** Whether `requested` is a lexical POSIX path under standard system executable directories. */
export function isSystemExecutablePath(requested: string): boolean {
  if (!requested.startsWith('/')) return false
  if (requested.split('/').includes('..')) return false
  const normalized = posix.normalize(requested)
  return SYSTEM_EXECUTABLE_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`)
  )
}

function normalizeReadOnlyRoot(candidate: string): string | undefined {
  const trimmed = candidate.trim()
  if (!trimmed || trimmed.includes('\0')) return undefined
  const resolved = resolve(expandHome(trimmed))
  return resolved === sep ? undefined : resolved
}

function extractLocalResourceStoreRecord(parsed: unknown): Record<string, unknown> | undefined {
  if (!isRecord(parsed)) return undefined
  if (isRecord(parsed.entries) && isRecord(parsed.entries[LOCAL_RESOURCE_HOST_ID])) {
    return parsed.entries[LOCAL_RESOURCE_HOST_ID]
  }
  if (isRecord(parsed.hosts) && isRecord(parsed.hosts[LOCAL_RESOURCE_HOST_ID])) {
    return parsed.hosts[LOCAL_RESOURCE_HOST_ID]
  }
  if (isRecord(parsed.stores) && isRecord(parsed.stores[LOCAL_RESOURCE_HOST_ID])) {
    return parsed.stores[LOCAL_RESOURCE_HOST_ID]
  }
  if (isRecord(parsed[LOCAL_RESOURCE_HOST_ID])) {
    return parsed[LOCAL_RESOURCE_HOST_ID]
  }
  return undefined
}

/**
 * Safely reads `<agentDir>/resource-stores.json` (when present) for the `local` host config
 * and returns its read-only shared reference roots: `<writableRoot>/assets` (when sharing
 * is enabled) plus any configured `readOnlyRoots`. When no explicit `local` config has been
 * saved yet, defaults to `<agentDir>/resources/assets` (mirroring `resolveLocalResourceStoreConfig`).
 * Pure `node:fs` only (safe for RPC/worker).
 */
export function sharedReferenceReadRoots(agentDir?: string): string[] {
  const effectiveAgentDir = agentDir || process.env.PI_CODING_AGENT_DIR || ''
  if (!effectiveAgentDir) return []
  const resolvedAgentDir = resolve(effectiveAgentDir)
  const storePath = join(resolvedAgentDir, RESOURCE_STORES_FILE)
  const defaultAssetsRoot = normalizeReadOnlyRoot(join(resolvedAgentDir, 'resources', 'assets'))
  if (!existsSync(storePath)) {
    return defaultAssetsRoot ? [defaultAssetsRoot] : []
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(storePath, 'utf8'))
  } catch {
    return defaultAssetsRoot ? [defaultAssetsRoot] : []
  }

  const localConfig = extractLocalResourceStoreRecord(parsed)
  if (!localConfig) {
    return defaultAssetsRoot ? [defaultAssetsRoot] : []
  }

  const roots: string[] = []
  const seen = new Set<string>()
  const addRoot = (rawPath: string): void => {
    const normalized = normalizeReadOnlyRoot(rawPath)
    if (!normalized || seen.has(normalized)) return
    seen.add(normalized)
    roots.push(normalized)
  }

  if (
    localConfig.sharingMode !== 'disabled' &&
    typeof localConfig.writableRoot === 'string' &&
    localConfig.writableRoot.trim()
  ) {
    addRoot(join(expandHome(localConfig.writableRoot.trim()), 'assets'))
  }

  if (Array.isArray(localConfig.readOnlyRoots)) {
    for (const entry of localConfig.readOnlyRoots) {
      if (typeof entry === 'string') addRoot(entry)
    }
  }

  return roots
}

function collectSharedReferenceReadRoots(
  agentDir?: string,
  extraAllowedReadOnlyRoots?: readonly string[]
): string[] {
  const roots: string[] = []
  const seen = new Set<string>()
  const addRoot = (rawPath: string): void => {
    const normalized = normalizeReadOnlyRoot(rawPath)
    if (!normalized || seen.has(normalized)) return
    seen.add(normalized)
    roots.push(normalized)
  }

  for (const root of sharedReferenceReadRoots(agentDir)) addRoot(root)
  for (const root of extraAllowedReadOnlyRoots ?? []) addRoot(root)
  return roots
}

function isLexicallyWithin(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

function resolveNearestRealPath(target: string): string {
  const resolved = resolve(target)
  const tail: string[] = []
  let current = resolved
  while (true) {
    try {
      const real = realpathSync(current)
      return tail.length > 0 ? join(real, ...tail.reverse()) : real
    } catch {
      const parent = dirname(current)
      if (parent === current) return resolved
      tail.push(relative(parent, current))
      current = parent
    }
  }
}

function resolveRealPathNoDanglingSymlink(target: string): string | undefined {
  const resolved = resolve(target)
  const tail: string[] = []
  let current = resolved
  while (true) {
    try {
      const real = realpathSync(current)
      return tail.length > 0 ? join(real, ...tail.reverse()) : real
    } catch {
      try {
        if (lstatSync(current).isSymbolicLink()) return undefined
      } catch {
        // Component does not exist on disk; continue walking to nearest existing ancestor.
      }
      const parent = dirname(current)
      if (parent === current) return resolved
      tail.push(relative(parent, current))
      current = parent
    }
  }
}

const RAW_GLOB_META_RE = /[*?[{]/

/**
 * Resolve a native-platform raw path left-to-right before lexical `..` collapse so a
 * symlink followed by `..` (e.g. `<grant>/sub/../passwd` where `sub -> /etc/pam.d`)
 * resolves to the same target the OS kernel opens rather than collapsing `sub/..` away.
 */
function resolveRawNativePathPreservingSymlinkDotDot(
  cleaned: string,
  cwd: string | undefined,
  homeDir: string
): string | undefined {
  let raw = cleaned
  if (raw === '~') {
    if (!homeDir) return undefined
    raw = homeDir
  } else if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    if (!homeDir) return undefined
    raw = join(homeDir, raw.slice(2))
  }

  const sepRe = process.platform === 'win32' ? /[\\/]+/ : /\/+/
  let current: string
  let rest: string

  if (process.platform === 'win32') {
    const driveMatch = /^([A-Za-z]:)[\\/]?(.*)$/.exec(raw)
    if (driveMatch) {
      current = `${driveMatch[1]}\\`
      rest = driveMatch[2]
    } else if (cwd) {
      current = cwd
      rest = raw
    } else {
      return undefined
    }
  } else if (raw.startsWith('/')) {
    current = '/'
    rest = raw.slice(1)
  } else if (cwd) {
    current = cwd
    rest = raw
  } else {
    return undefined
  }

  for (const seg of rest.split(sepRe)) {
    if (!seg || seg === '.') continue
    if (RAW_GLOB_META_RE.test(seg)) break
    if (seg === '..') {
      const resolvedBeforeParent = resolveRealPathNoDanglingSymlink(current)
      if (!resolvedBeforeParent) return undefined
      current = dirname(resolvedBeforeParent)
    } else {
      current = join(current, seg)
    }
  }
  return resolveRealPathNoDanglingSymlink(current)
}

function isWithinRealGrant(
  realGrant: string,
  realTarget: string,
  style: OutsidePathStyle
): boolean {
  if (style === 'win32') {
    const grantLower = realGrant.toLowerCase().replace(/\\+$/, '')
    const targetLower = realTarget.toLowerCase()
    return targetLower === grantLower || targetLower.startsWith(`${grantLower}\\`)
  }
  return isLexicallyWithin(realGrant, realTarget)
}

/**
 * Execution-point outside-project grant matcher that pairs the pure lexical check with
 * realpath verification so symlinks inside a granted directory cannot escape it.
 */
export function matchesOutsideProjectGrantsRealPath(
  grants: readonly OutsideProjectGrant[] | undefined,
  toolName: string,
  outsidePath: string,
  options: { readonly cwd?: string; readonly homeDir?: string } = {}
): boolean {
  if (!Array.isArray(grants) || grants.length === 0 || !isReadOnlyOutsideProjectTool(toolName)) {
    return false
  }
  if (typeof outsidePath !== 'string') return false
  const homeDir = options.homeDir ?? ''
  const cleaned = toolName === 'read' ? stripReadSuffix(outsidePath).path : outsidePath.trim()
  if (!cleaned) return false

  const resolvedTarget = resolveStaticOutsidePath(cleaned, options.cwd, homeDir)
  if (!resolvedTarget) return false

  const isNativePlatformStyle =
    (resolvedTarget.style === 'win32') === (process.platform === 'win32')
  const realTarget = isNativePlatformStyle
    ? resolveRealPathNoDanglingSymlink(resolvedTarget.normalized)
    : resolvedTarget.normalized
  if (!realTarget) return false

  const realRawTarget = isNativePlatformStyle
    ? resolveRawNativePathPreservingSymlinkDotDot(cleaned, options.cwd, homeDir)
    : undefined
  if (isNativePlatformStyle && !realRawTarget) return false

  let realAltTarget: string | undefined
  const isRelativeRequest =
    !cleaned.startsWith('/') &&
    !cleaned.startsWith('\\') &&
    !cleaned.startsWith('~') &&
    !/^[A-Za-z]:/.test(cleaned)
  if (isNativePlatformStyle && isRelativeRequest && options.cwd) {
    const realCwd = resolveRealPathNoDanglingSymlink(options.cwd)
    if (!realCwd) return false
    if (realCwd !== resolve(options.cwd)) {
      const altStatic = resolveStaticOutsidePath(cleaned, realCwd, homeDir)
      if (!altStatic || altStatic.style !== resolvedTarget.style) return false
      realAltTarget = resolveRealPathNoDanglingSymlink(altStatic.normalized)
      if (!realAltTarget) return false
    }
  }

  const realHomeDir =
    isNativePlatformStyle && homeDir
      ? (resolveRealPathNoDanglingSymlink(homeDir) ?? homeDir)
      : homeDir

  for (const grant of grants) {
    if (!isValidOutsideProjectGrant(grant)) continue
    if (grant.toolName !== '*' && grant.toolName !== toolName) continue
    if (
      !isPathCoveredByOutsideDirectoryGrant(outsidePath, grant.directory, {
        ...options,
        toolName
      })
    ) {
      continue
    }
    const normalizedGrant = normalizeGrantedDirectory(grant.directory, homeDir)
    if (!normalizedGrant || normalizedGrant.style !== resolvedTarget.style) continue
    if (!isNativePlatformStyle) return true

    const realGrant = resolveRealPathNoDanglingSymlink(normalizedGrant.normalized)
    if (!realGrant) continue
    if (
      isBlockedDirectoryScope(realGrant, normalizedGrant.style, homeDir) ||
      isBlockedDirectoryScope(realGrant, normalizedGrant.style, realHomeDir)
    ) {
      continue
    }
    if (!isWithinRealGrant(realGrant, realTarget, normalizedGrant.style)) continue
    if (realRawTarget && !isWithinRealGrant(realGrant, realRawTarget, normalizedGrant.style)) {
      continue
    }
    if (realAltTarget && !isWithinRealGrant(realGrant, realAltTarget, normalizedGrant.style)) {
      continue
    }
    return true
  }
  return false
}

/**
 * Execution-point wrapper around pure `decideToolPolicy` that verifies outside-project
 * directory grants against on-disk realpaths so symlinks cannot escape granted directories.
 */
export function decideToolPolicyWithRealPath(
  snapshot: ToolPolicySnapshot | null | undefined,
  call: ToolPolicyCall
): ToolPolicyDecision {
  const decision = decideToolPolicy(snapshot, call)
  if (
    decision.action === 'allow' &&
    decision.reason === 'outside_project_session_grant' &&
    snapshot &&
    typeof call.outsideProject === 'string' &&
    call.outsideProject.length > 0 &&
    !matchesOutsideProjectGrantsRealPath(
      snapshot.outsideProjectGrants,
      call.toolName,
      call.outsideProject,
      {
        cwd: call.cwd ?? snapshot.projectRoot,
        homeDir: call.homeDir
      }
    )
  ) {
    return { action: 'ask', kind: 'outside_project', reason: 'outside_project' }
  }
  return decision
}

function isProtectedHomeWritePath(candidate: string): boolean {
  const home = resolve(homedir())
  const realHome = resolveNearestRealPath(home)
  const resolvedCandidate = resolve(candidate)
  const realCandidate = resolveNearestRealPath(resolvedCandidate)

  for (const [h, c] of [
    [home, resolvedCandidate],
    [realHome, realCandidate]
  ] as const) {
    // Never allow `/`, ancestors of the home directory, or the home directory itself.
    if (isLexicallyWithin(c, h)) return true
    for (const entry of PROTECTED_HOME_WRITE_ENTRIES) {
      if (isLexicallyWithin(join(h, entry), c)) return true
    }
  }
  return false
}

function normalizeAllowedWriteRoot(candidate: string): string | undefined {
  const normalized = normalizeReadOnlyRoot(candidate)
  if (!normalized) return undefined
  if (isProtectedHomeWritePath(normalized)) return undefined
  return normalized
}

function collectExtraAllowedWriteRoots(extraAllowedWriteRoots?: readonly string[]): string[] {
  const roots: string[] = []
  const seen = new Set<string>()
  for (const rawPath of extraAllowedWriteRoots ?? []) {
    const normalized = normalizeAllowedWriteRoot(rawPath)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    roots.push(normalized)
  }
  return roots
}

function isWithinNonExistentRoot(root: string, target: string): boolean {
  try {
    // Reject dangling symlinks at the configured root itself.
    lstatSync(root)
    return false
  } catch {
    // Root truly does not exist on disk; lexical containment after `resolve` is safe.
  }
  return isLexicallyWithin(root, target)
}

function matchesExtraWriteRoot(root: string, target: string): boolean {
  if (existsSync(root)) return resolveInsideDirectory(root, target, 'Writable root path').ok
  return isWithinNonExistentRoot(root, target)
}

function isExtraAllowedWritePath(
  cwd: string,
  requested: string,
  extraWriteRoots: readonly string[]
): boolean {
  if (extraWriteRoots.length === 0) return false
  try {
    const target = resolve(cwd, expandHome(requested))
    if (isProtectedHomeWritePath(target)) return false
    return extraWriteRoots.some((root) => matchesExtraWriteRoot(root, target))
  } catch {
    return false
  }
}

function matchesSharedReferenceRoot(root: string, target: string): boolean {
  if (existsSync(root)) return resolveInsideDirectory(root, target, 'Shared reference path').ok
  return isWithinNonExistentRoot(root, target)
}

function isSharedReferencePath(
  cwd: string,
  requested: string,
  sharedRoots: readonly string[]
): boolean {
  if (sharedRoots.length === 0) return false
  try {
    const target = resolve(cwd, expandHome(requested))
    return sharedRoots.some((root) => matchesSharedReferenceRoot(root, target))
  } catch {
    return false
  }
}

function denySharedReferenceMutation(outsidePath: string): ProjectToolBoundaryDecision {
  return {
    allowed: false,
    reason: `Path ${outsidePath} is inside a read-only shared reference store. Shared reference assets are immutable and cannot be modified by agent tools.`,
    approvable: false,
    outsidePath
  }
}

/** Reads of Phi's installed packages are safe; only file tools, never shell or writes. */
function isInstalledPackageRead(
  cwd: string,
  agentDir: string,
  toolName: string,
  requested: string
): boolean {
  if (!agentDir || !READ_ONLY_FILE_TOOLS.has(toolName)) return false
  try {
    const root = join(agentDir, PACKAGES_DIRECTORY)
    if (!existsSync(root)) return false
    const target = resolve(cwd, expandHome(requested))
    return resolveInsideDirectory(root, target, 'Package path').ok
  } catch {
    return false
  }
}

export type ProjectToolBoundaryDecision =
  | { allowed: true }
  /** `approvable` calls only reach outside the project; the user may let them through. */
  | { allowed: false; reason: string; approvable: boolean; outsidePath: string }

/** Shell commands never change shell profiles or credentials in the home directory, in any session. */
export function protectedHomeWriteDecision(
  toolName: string,
  input: unknown
): ProjectToolBoundaryDecision {
  if (!SHELL_TOOLS.has(toolName) || !isRecord(input) || typeof input.command !== 'string')
    return { allowed: true }
  const target = protectedShellWrite(stripHeredocBodiesQuoteAware(input.command))
  if (!target) return { allowed: true }
  return {
    allowed: false,
    reason: `The command would change ${target}. Phi never lets commands change shell profiles, credentials or tool configuration in the home directory; ask the user to make this change themselves.`,
    approvable: false,
    outsidePath: target
  }
}

function outsideProjectReason(cwd: string, path: string): string | undefined {
  if (path.startsWith('~/')) {
    return `Path ${path} is outside the current project (${cwd}).`
  }
  try {
    const resolved = resolveInsideProject(cwd, path, 'Tool path')
    return resolved.ok ? undefined : resolved.error
  } catch {
    return `Path ${path} is outside the current project (${cwd}).`
  }
}

function denyOutsideProject(
  reason: string,
  outsidePath: string,
  approvable: boolean
): ProjectToolBoundaryDecision {
  return {
    allowed: false,
    reason: approvable
      ? `${reason} The user did not approve access outside the project.`
      : `${reason} Phi writes only inside the project.`,
    approvable,
    outsidePath
  }
}

function checkSharedReferenceShellViolation(
  strippedCommand: string,
  isSharedRefTarget: (word: string) => boolean,
  hasSharedRoots: boolean
): ProjectToolBoundaryDecision | undefined {
  if (!hasSharedRoots) return undefined
  const violation =
    shellCommandWritesMatchingPath(strippedCommand, isSharedRefTarget) ??
    shellCommandChangesDirToMatchingPath(strippedCommand, isSharedRefTarget)
  return violation ? denySharedReferenceMutation(violation) : undefined
}

function evaluateShellBoundary(
  cwd: string,
  input: unknown,
  agentDir: string | undefined,
  sharedRoots: readonly string[],
  extraWriteRoots: readonly string[]
): ProjectToolBoundaryDecision {
  if (!isRecord(input)) return { allowed: true }
  if (typeof input.cwd === 'string') {
    if (isSharedReferencePath(cwd, input.cwd, sharedRoots)) {
      return denySharedReferenceMutation(input.cwd)
    }
    const cwdReason = outsideProjectReason(cwd, input.cwd)
    if (cwdReason && !isExtraAllowedWritePath(cwd, input.cwd, extraWriteRoots)) {
      return denyOutsideProject(cwdReason, input.cwd, true)
    }
  }
  if (typeof input.command !== 'string') return { allowed: true }

  const strippedCommand = stripHeredocBodiesQuoteAware(input.command)
  const isSharedRefTarget = (word: string): boolean => isSharedReferencePath(cwd, word, sharedRoots)
  const sharedRefViolation = checkSharedReferenceShellViolation(
    strippedCommand,
    isSharedRefTarget,
    sharedRoots.length > 0
  )
  if (sharedRefViolation) return sharedRefViolation

  const isRuntimeOrSystemTarget = (word: string): boolean =>
    isManagedRuntimePath(cwd, word, agentDir) || isSystemExecutablePath(word)
  const directViolation =
    shellCommandChangesDirToMatchingPath(strippedCommand, isRuntimeOrSystemTarget) ??
    shellCommandWritesMatchingPath(strippedCommand, isRuntimeOrSystemTarget)
  if (directViolation) {
    const reason = outsideProjectReason(cwd, directViolation)
    if (reason) return denyOutsideProject(reason, directViolation, true)
  }

  const isExtraWriteTarget = (word: string): boolean =>
    isExtraAllowedWritePath(cwd, word, extraWriteRoots)

  for (const path of shellCommandPaths(strippedCommand)) {
    const reason = outsideProjectReason(cwd, path)
    if (!reason) continue
    if (isRuntimeOrSystemTarget(path) || isSharedRefTarget(path) || isExtraWriteTarget(path)) {
      continue
    }
    return denyOutsideProject(reason, path, true)
  }

  return { allowed: true }
}

/**
 * Reading or searching outside the project needs approval; writing there is never allowed
 * unless explicitly scoped inside `extraAllowedWriteRoots` (e.g. an isolated audit scratch dir).
 * Read-only file tools may read Phi's installed package tree, managed runtime envs/bins,
 * and shared reference store roots without asking.
 * Shell commands may invoke tools inside managed runtime envs/bins and standard system executable
 * directories, read shared reference store roots without asking (provided they do not `cd` into
 * or write/mutate those paths), or read/write/cd inside `extraAllowedWriteRoots`.
 * Any mutation targeting a shared reference root or protected home config path is hard-denied.
 */
export function projectToolBoundaryDecision(
  cwd: string,
  toolName: string,
  input: unknown,
  agentDir?: string,
  extraAllowedReadOnlyRoots?: readonly string[],
  extraAllowedWriteRoots?: readonly string[],
  isOutsidePathGranted?: (toolName: string, outsidePath: string) => boolean
): ProjectToolBoundaryDecision {
  const protectedWrite = protectedHomeWriteDecision(toolName, input)
  if (!protectedWrite.allowed) return protectedWrite
  const sharedRoots = collectSharedReferenceReadRoots(agentDir, extraAllowedReadOnlyRoots)
  const extraWriteRoots = collectExtraAllowedWriteRoots(extraAllowedWriteRoots)
  if (SHELL_TOOLS.has(toolName)) {
    return evaluateShellBoundary(cwd, input, agentDir, sharedRoots, extraWriteRoots)
  }

  for (const path of toolPaths(toolName, input)) {
    if (WRITE_TOOLS.has(toolName) && isSharedReferencePath(cwd, path, sharedRoots)) {
      return denySharedReferenceMutation(path)
    }
    const reason = outsideProjectReason(cwd, path)
    if (!reason) continue
    if (isExtraAllowedWritePath(cwd, path, extraWriteRoots)) continue
    if (agentDir && isInstalledPackageRead(cwd, agentDir, toolName, path)) continue
    if (READ_ONLY_FILE_TOOLS.has(toolName) && isManagedRuntimePath(cwd, path, agentDir)) continue
    if (READ_ONLY_FILE_TOOLS.has(toolName) && isSharedReferencePath(cwd, path, sharedRoots))
      continue
    if (READ_ONLY_FILE_TOOLS.has(toolName) && isOutsidePathGranted?.(toolName, path) === true)
      continue
    return denyOutsideProject(reason, path, !WRITE_TOOLS.has(toolName))
  }
  return { allowed: true }
}
