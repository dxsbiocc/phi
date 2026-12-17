import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import {
  decideToolPolicy,
  extractToolCallTargetPaths,
  isBlockedDirectoryScope,
  isPathCoveredByOutsideDirectoryGrant,
  isReadOnlyOutsideProjectTool,
  isValidOutsideProjectGrant,
  matchesGlobalProtectedPath,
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
import {
  analyzeShellExecutableUses,
  isEnvPathExecutable,
  isShellPathAllowedExecutableUse,
  isSystemExecutablePath
} from './executable-boundary'
import {
  EVAL_PROTECTED_HOME_ENTRIES,
  evaluateEvalPathsBoundary,
  evaluateEvalProtectedHome
} from './eval-boundary'
import { resolveInsideDirectory, resolveInsideProject } from './project-path'
import { assessToolCallRisk } from './risk-classifier'
import { isXdevDevicePath, refusedXdevBoundaryDecision } from './rpc-xdev'
import { extractShellCommandPaths, stripHeredocBodiesQuoteAware } from './shell-command-parse'
import {
  protectedShellWrite,
  shellCommandChangesDirToMatchingPath,
  shellCommandWritesMatchingPath
} from './shell-protected-paths'
import { classifyPathTrustZone, isEphemeralTrustPath } from './trust-zones'

const FILE_TOOLS = new Set([
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'find',
  'ast_edit',
  'ast_grep'
])
const SHELL_TOOLS = new Set(['bash', 'powershell'])
const EVAL_TOOLS = new Set(['eval'])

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
const READ_ONLY_FILE_TOOLS = new Set(['read', 'glob', 'grep', 'find', 'ast_grep'])
const PROTECTED_HOME_WRITE_ENTRIES = EVAL_PROTECTED_HOME_ENTRIES
const PACKAGES_DIRECTORY = 'packages'
const RESOURCE_STORES_FILE = 'resource-stores.json'
const LOCAL_RESOURCE_HOST_ID = 'local'

export {
  assessToolCallRisk,
  classifyPathTrustZone,
  isEnvPathExecutable,
  isEphemeralTrustPath,
  isSystemExecutablePath
}

function expandHome(requested: string): string {
  if (requested === '~' || requested === '$HOME' || requested === '${HOME}') return homedir()
  if (requested.startsWith('~/') || requested.startsWith('~\\')) {
    return join(homedir(), requested.slice(2))
  }
  if (requested.startsWith('$HOME/') || requested.startsWith('$HOME\\')) {
    return join(homedir(), requested.slice(6))
  }
  if (requested.startsWith('${HOME}/') || requested.startsWith('${HOME}\\')) {
    return join(homedir(), requested.slice(8))
  }
  return requested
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

function readLocalResourceStoreConfig(storePath: string): Record<string, unknown> | undefined {
  if (!existsSync(storePath)) return undefined
  try {
    return extractLocalResourceStoreRecord(JSON.parse(readFileSync(storePath, 'utf8')))
  } catch {
    return undefined
  }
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
  const localConfig = readLocalResourceStoreConfig(storePath)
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

function isSymbolicLinkPath(target: string): boolean {
  try {
    return lstatSync(target).isSymbolicLink()
  } catch {
    // Component does not exist on disk; continue walking to nearest existing ancestor.
    return false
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
      if (isSymbolicLinkPath(current)) return undefined
      const parent = dirname(current)
      if (parent === current) return resolved
      tail.push(relative(parent, current))
      current = parent
    }
  }
}

const RAW_GLOB_META_RE = /[*?[{]/

function expandRawHome(cleaned: string, homeDir: string): string | undefined {
  if (cleaned === '~') return homeDir || undefined
  if (cleaned.startsWith('~/') || cleaned.startsWith('~\\')) {
    return homeDir ? join(homeDir, cleaned.slice(2)) : undefined
  }
  return cleaned
}

function splitRawNativeRoot(
  raw: string,
  cwd: string | undefined
): { current: string; rest: string } | undefined {
  if (process.platform === 'win32') {
    const driveMatch = /^([A-Za-z]:)[\\/]?(.*)$/.exec(raw)
    if (driveMatch) return { current: `${driveMatch[1]}\\`, rest: driveMatch[2] }
    return cwd ? { current: cwd, rest: raw } : undefined
  }
  if (raw.startsWith('/')) return { current: '/', rest: raw.slice(1) }
  return cwd ? { current: cwd, rest: raw } : undefined
}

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
  const raw = expandRawHome(cleaned, homeDir)
  if (raw === undefined) return undefined
  const split = splitRawNativeRoot(raw, cwd)
  if (!split) return undefined

  const sepRe = process.platform === 'win32' ? /[\\/]+/ : /\/+/
  let current = split.current
  for (const seg of split.rest.split(sepRe)) {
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

type ResolvedOutsideTargets = Readonly<{
  style: OutsidePathStyle
  isNativePlatformStyle: boolean
  realTarget: string
  realRawTarget?: string
  realAltTarget?: string
  homeDir: string
  realHomeDir: string
}>

function isRelativeOutsideRequest(cleaned: string): boolean {
  return (
    !cleaned.startsWith('/') &&
    !cleaned.startsWith('\\') &&
    !cleaned.startsWith('~') &&
    !/^[A-Za-z]:/.test(cleaned)
  )
}

function resolveAlternateRelativeTarget(params: {
  cleaned: string
  cwd?: string
  homeDir: string
  style: OutsidePathStyle
}): { ok: true; target?: string } | { ok: false } {
  const { cleaned, cwd, homeDir, style } = params
  if (!cwd || !isRelativeOutsideRequest(cleaned)) return { ok: true }
  const realCwd = resolveRealPathNoDanglingSymlink(cwd)
  if (!realCwd) return { ok: false }
  if (realCwd === resolve(cwd)) return { ok: true }
  const altStatic = resolveStaticOutsidePath(cleaned, realCwd, homeDir)
  if (!altStatic || altStatic.style !== style) return { ok: false }
  const realAltTarget = resolveRealPathNoDanglingSymlink(altStatic.normalized)
  return realAltTarget ? { ok: true, target: realAltTarget } : { ok: false }
}

function resolveOutsideGrantTargets(
  toolName: string,
  outsidePath: string,
  options: { readonly cwd?: string; readonly homeDir?: string }
): ResolvedOutsideTargets | undefined {
  const homeDir = options.homeDir ?? ''
  const cleaned = toolName === 'read' ? stripReadSuffix(outsidePath).path : outsidePath.trim()
  if (!cleaned) return undefined

  const resolvedTarget = resolveStaticOutsidePath(cleaned, options.cwd, homeDir)
  if (!resolvedTarget) return undefined

  const isNativePlatformStyle =
    (resolvedTarget.style === 'win32') === (process.platform === 'win32')
  if (!isNativePlatformStyle) {
    return {
      style: resolvedTarget.style,
      isNativePlatformStyle: false,
      realTarget: resolvedTarget.normalized,
      homeDir,
      realHomeDir: homeDir
    }
  }

  const realTarget = resolveRealPathNoDanglingSymlink(resolvedTarget.normalized)
  const realRawTarget = resolveRawNativePathPreservingSymlinkDotDot(cleaned, options.cwd, homeDir)
  if (!realTarget || !realRawTarget) return undefined

  const alt = resolveAlternateRelativeTarget({
    cleaned,
    cwd: options.cwd,
    homeDir,
    style: resolvedTarget.style
  })
  if (!alt.ok) return undefined

  const realHomeDir = homeDir ? (resolveRealPathNoDanglingSymlink(homeDir) ?? homeDir) : homeDir
  return {
    style: resolvedTarget.style,
    isNativePlatformStyle: true,
    realTarget,
    realRawTarget,
    realAltTarget: alt.target,
    homeDir,
    realHomeDir
  }
}

function matchesNativeRealGrant(
  realGrant: string,
  style: OutsidePathStyle,
  targets: ResolvedOutsideTargets
): boolean {
  if (
    isBlockedDirectoryScope(realGrant, style, targets.homeDir) ||
    isBlockedDirectoryScope(realGrant, style, targets.realHomeDir)
  ) {
    return false
  }
  if (!isWithinRealGrant(realGrant, targets.realTarget, style)) return false
  if (targets.realRawTarget && !isWithinRealGrant(realGrant, targets.realRawTarget, style)) {
    return false
  }
  if (targets.realAltTarget && !isWithinRealGrant(realGrant, targets.realAltTarget, style)) {
    return false
  }
  return true
}

function matchesSingleOutsideGrant(params: {
  grant: OutsideProjectGrant
  toolName: string
  outsidePath: string
  options: { readonly cwd?: string; readonly homeDir?: string }
  targets: ResolvedOutsideTargets
}): boolean {
  const { grant, toolName, outsidePath, options, targets } = params
  if (!isValidOutsideProjectGrant(grant)) return false
  if (grant.toolName !== '*' && grant.toolName !== toolName) return false
  if (
    !isPathCoveredByOutsideDirectoryGrant(outsidePath, grant.directory, {
      ...options,
      toolName
    })
  ) {
    return false
  }
  const normalizedGrant = normalizeGrantedDirectory(grant.directory, targets.homeDir)
  if (!normalizedGrant || normalizedGrant.style !== targets.style) return false
  if (!targets.isNativePlatformStyle) return true
  const realGrant = resolveRealPathNoDanglingSymlink(normalizedGrant.normalized)
  if (!realGrant) return false
  return matchesNativeRealGrant(realGrant, normalizedGrant.style, targets)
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
  const targets = resolveOutsideGrantTargets(toolName, outsidePath, options)
  if (!targets) return false
  return grants.some((grant) =>
    matchesSingleOutsideGrant({ grant, toolName, outsidePath, options, targets })
  )
}

function evaluateGlobalProtectedPathRealPath(
  snapshot: ToolPolicySnapshot,
  call: ToolPolicyCall
): ToolPolicyDecision | undefined {
  const protectedPaths = snapshot.globalRules?.protectedPaths
  if (!protectedPaths || protectedPaths.length === 0) return undefined
  const baseCwd = call.cwd ?? snapshot.projectRoot
  const homeDir = call.homeDir ?? homedir()
  const realHomeDir = resolveNearestRealPath(homeDir)
  const resolvedRules = protectedPaths.flatMap((rule) => {
    const trimmed = rule.trim()
    if (!trimmed || trimmed.includes('*') || trimmed.includes('?')) return [trimmed]
    if (!trimmed.includes('/') && !trimmed.includes('\\') && !trimmed.startsWith('~')) {
      return [trimmed]
    }
    const expanded = expandHome(trimmed)
    const resolved = isAbsolute(expanded)
      ? resolveNearestRealPath(expanded)
      : baseCwd
        ? resolveNearestRealPath(resolve(baseCwd, expanded))
        : expanded
    return resolved !== trimmed ? [trimmed, resolved] : [trimmed]
  })

  for (const target of extractToolCallTargetPaths(call, baseCwd)) {
    const targetCwd = target.cwd ?? baseCwd
    const expanded = expandHome(target.path)
    const candidatePath = isAbsolute(expanded)
      ? expanded
      : targetCwd
        ? resolve(targetCwd, expanded)
        : undefined
    if (!candidatePath) continue
    const realTarget = resolveNearestRealPath(candidatePath)
    if (
      matchesGlobalProtectedPath(realTarget, resolvedRules, {
        cwd: targetCwd,
        homeDir: realHomeDir
      })
    ) {
      if (
        !READ_ONLY_FILE_TOOLS.has(call.toolName) &&
        call.toolName !== 'ls' &&
        call.toolName !== 'search'
      ) {
        return { action: 'deny', reason: 'global_protected_path' }
      }
      if (snapshot.permissionMode !== 'full') {
        return { action: 'ask', kind: 'high_risk', reason: 'global_protected_path' }
      }
    }
  }
  return undefined
}

/**
 * Execution-point wrapper around pure `decideToolPolicy` that verifies outside-project
 * directory grants and global protected paths against on-disk realpaths so symlinks
 * cannot escape granted directories or bypass protected path rules.
 */
export function decideToolPolicyWithRealPath(
  snapshot: ToolPolicySnapshot | null | undefined,
  call: ToolPolicyCall
): ToolPolicyDecision {
  const decision = decideToolPolicy(snapshot, call)
  if (decision.action !== 'deny' && snapshot?.globalRules?.protectedPaths.length) {
    const realProtectedDecision = evaluateGlobalProtectedPathRealPath(snapshot, call)
    if (realProtectedDecision) return realProtectedDecision
  }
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

function homePathPairs(candidate: string): readonly (readonly [string, string])[] {
  const home = resolve(homedir())
  const realHome = resolveNearestRealPath(home)
  const resolvedCandidate = resolve(candidate)
  const realCandidate = resolveNearestRealPath(resolvedCandidate)
  return [
    [home, resolvedCandidate],
    [realHome, realCandidate]
  ]
}

function isProtectedHomeEntryPath(candidate: string): boolean {
  for (const [h, c] of homePathPairs(candidate)) {
    for (const entry of PROTECTED_HOME_WRITE_ENTRIES) {
      if (isLexicallyWithin(join(h, entry), c)) return true
    }
  }
  return false
}

function isProtectedHomeWritePath(candidate: string): boolean {
  for (const [h, c] of homePathPairs(candidate)) {
    // Never allow `/`, ancestors of the home directory, or the home directory itself.
    if (isLexicallyWithin(c, h)) return true
  }
  return isProtectedHomeEntryPath(candidate)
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

function installedPackageRoots(agentDir?: string): string[] {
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
    addRoot(join(resolve(effectiveAgentDir), PACKAGES_DIRECTORY))
  }
  if (!agentDir) {
    addRoot(join(homedir(), '.phi', PACKAGES_DIRECTORY))
  }
  return roots
}

/** Whether `requested` resolves inside an existing Phi installed packages directory (`~/.phi/packages`). */
function isInstalledPackagePath(cwd: string, requested: string, agentDir?: string): boolean {
  try {
    const target = resolve(cwd, expandHome(requested))
    for (const root of installedPackageRoots(agentDir)) {
      if (existsSync(root) && resolveInsideDirectory(root, target, 'Package path').ok) {
        return true
      }
    }
  } catch {
    return false
  }
  return false
}

export type ProjectToolBoundaryDecision =
  | { allowed: true }
  /** `approvable` calls only reach outside the project; the user may let them through. */
  | { allowed: false; reason: string; approvable: boolean; outsidePath: string }

/**
 * Shell commands never change shell profiles or credentials in the home directory, and `eval`
 * code never references protected home profiles/credentials/config in any session.
 */
export function protectedHomeWriteDecision(
  toolName: string,
  input: unknown,
  cwd?: string,
  agentDir?: string,
  sharedRoots?: readonly string[]
): ProjectToolBoundaryDecision {
  if (!isRecord(input)) return { allowed: true }
  if (SHELL_TOOLS.has(toolName)) {
    if (typeof input.command !== 'string') return { allowed: true }
    const target = protectedShellWrite(stripHeredocBodiesQuoteAware(input.command))
    if (!target) return { allowed: true }
    return {
      allowed: false,
      reason: `The command would change ${target}. Phi never lets commands change shell profiles, credentials or tool configuration in the home directory; ask the user to make this change themselves.`,
      approvable: false,
      outsidePath: target
    }
  }
  if (EVAL_TOOLS.has(toolName)) {
    const effectiveCwd = cwd ?? process.cwd()
    const effectiveSharedRoots = sharedRoots ?? collectSharedReferenceReadRoots(agentDir)
    const knownRoots = [
      ...(cwd ? [cwd] : []),
      ...(agentDir ? [agentDir] : []),
      ...effectiveSharedRoots
    ]
    const isReadOnlyPhiAsset = (candidate: string): boolean =>
      isManagedRuntimePath(effectiveCwd, candidate, agentDir) ||
      isInstalledPackagePath(effectiveCwd, candidate, agentDir) ||
      isSharedReferencePath(effectiveCwd, candidate, effectiveSharedRoots)
    return evaluateEvalProtectedHome({
      record: input,
      cwd,
      knownRoots,
      isProtectedHomePath: isProtectedHomeEntryPath,
      isAllowedPhiSubpath: isReadOnlyPhiAsset,
      isImmutableReadOnlySubpath: isReadOnlyPhiAsset
    })
  }
  return { allowed: true }
}

function outsideProjectReason(cwd: string, path: string): string | undefined {
  if (
    path === '~' ||
    path.startsWith('~/') ||
    path.startsWith('~\\') ||
    path === '$HOME' ||
    path.startsWith('$HOME/') ||
    path.startsWith('$HOME\\') ||
    path === '${HOME}' ||
    path.startsWith('${HOME}/') ||
    path.startsWith('${HOME}\\')
  ) {
    return `Path ${path} is outside the current project (${cwd}).`
  }
  if (/^[A-Za-z]:[\\/]/.test(path) && process.platform !== 'win32') {
    return `Path ${path} is outside the current project (${cwd}).`
  }
  const normalizedTarget = path.startsWith('..\\') ? path.replace(/\\/g, '/') : path
  try {
    const resolved = resolveInsideProject(cwd, normalizedTarget, 'Tool path')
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

function evaluateShellCwdBoundary(
  cwd: string,
  requestedCwd: string,
  sharedRoots: readonly string[],
  extraWriteRoots: readonly string[]
): ProjectToolBoundaryDecision | undefined {
  if (isSharedReferencePath(cwd, requestedCwd, sharedRoots)) {
    return denySharedReferenceMutation(requestedCwd)
  }
  const cwdReason = outsideProjectReason(cwd, requestedCwd)
  if (cwdReason && !isExtraAllowedWritePath(cwd, requestedCwd, extraWriteRoots)) {
    return denyOutsideProject(cwdReason, requestedCwd, true)
  }
  return undefined
}

function firstDisallowedShellPath(params: {
  cwd: string
  strippedCommand: string
  agentDir: string | undefined
  sharedRoots: readonly string[]
  extraWriteRoots: readonly string[]
}): ProjectToolBoundaryDecision | undefined {
  const { cwd, strippedCommand, agentDir, sharedRoots, extraWriteRoots } = params
  let executableUseReport: ReturnType<typeof analyzeShellExecutableUses> | undefined
  for (const path of extractShellCommandPaths(strippedCommand)) {
    const reason = outsideProjectReason(cwd, path)
    if (!reason) continue
    if (
      isManagedRuntimePath(cwd, path, agentDir) ||
      isInstalledPackagePath(cwd, path, agentDir) ||
      isSharedReferencePath(cwd, path, sharedRoots) ||
      isExtraAllowedWritePath(cwd, path, extraWriteRoots)
    ) {
      continue
    }
    executableUseReport ??= analyzeShellExecutableUses(strippedCommand)
    if (isShellPathAllowedExecutableUse(path, executableUseReport)) continue
    return denyOutsideProject(reason, path, true)
  }
  return undefined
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
    const cwdDecision = evaluateShellCwdBoundary(cwd, input.cwd, sharedRoots, extraWriteRoots)
    if (cwdDecision) return cwdDecision
  }
  if (typeof input.command !== 'string') return { allowed: true }

  const strippedCommand = stripHeredocBodiesQuoteAware(input.command)
  const sharedRefViolation = checkSharedReferenceShellViolation(
    strippedCommand,
    (word) => isSharedReferencePath(cwd, word, sharedRoots),
    sharedRoots.length > 0
  )
  if (sharedRefViolation) return sharedRefViolation

  const isRuntimeOrSystemTarget = (word: string): boolean =>
    isManagedRuntimePath(cwd, word, agentDir) ||
    isInstalledPackagePath(cwd, word, agentDir) ||
    isSystemExecutablePath(word, { allowActivateScript: true }) ||
    isEnvPathExecutable(word, process.env.PATH, { allowActivateScript: true })
  const directViolation =
    shellCommandChangesDirToMatchingPath(strippedCommand, isRuntimeOrSystemTarget) ??
    shellCommandWritesMatchingPath(strippedCommand, isRuntimeOrSystemTarget)
  if (directViolation) {
    const reason = outsideProjectReason(cwd, directViolation)
    if (reason) return denyOutsideProject(reason, directViolation, true)
  }

  return (
    firstDisallowedShellPath({ cwd, strippedCommand, agentDir, sharedRoots, extraWriteRoots }) ?? {
      allowed: true
    }
  )
}

function isAllowedOutsideFileToolPath(params: {
  cwd: string
  toolName: string
  path: string
  agentDir?: string
  sharedRoots: readonly string[]
  extraWriteRoots: readonly string[]
  isOutsidePathGranted?: (toolName: string, outsidePath: string) => boolean
}): boolean {
  const { cwd, toolName, path, agentDir, sharedRoots, extraWriteRoots, isOutsidePathGranted } =
    params
  if (isExtraAllowedWritePath(cwd, path, extraWriteRoots)) return true
  if (!READ_ONLY_FILE_TOOLS.has(toolName)) return false
  return (
    isManagedRuntimePath(cwd, path, agentDir) ||
    isInstalledPackagePath(cwd, path, agentDir) ||
    isSharedReferencePath(cwd, path, sharedRoots) ||
    isOutsidePathGranted?.(toolName, path) === true
  )
}

function evaluateEvalBoundary(
  cwd: string,
  input: unknown,
  agentDir: string | undefined,
  sharedRoots: readonly string[],
  extraWriteRoots: readonly string[]
): ProjectToolBoundaryDecision {
  if (!isRecord(input)) return { allowed: true }
  const knownRoots = [cwd, ...(agentDir ? [agentDir] : []), ...sharedRoots, ...extraWriteRoots]
  return evaluateEvalPathsBoundary({
    record: input,
    knownRoots,
    checkCwd: (requestedCwd) =>
      evaluateShellCwdBoundary(cwd, requestedCwd, sharedRoots, extraWriteRoots),
    isSharedReference: (path) => isSharedReferencePath(cwd, path, sharedRoots),
    denySharedReference: denySharedReferenceMutation,
    outsideReason: (path) => outsideProjectReason(cwd, path),
    isExtraWriteAllowed: (path) => isExtraAllowedWritePath(cwd, path, extraWriteRoots),
    isReadOnlyRuntimeOrSystem: (path) =>
      isManagedRuntimePath(cwd, path, agentDir) || isInstalledPackagePath(cwd, path, agentDir),
    isReadOnlyExecutable: (path) => isSystemExecutablePath(path) || isEnvPathExecutable(path),
    denyOutside: (reason, path) => denyOutsideProject(reason, path, true),
    allow: { allowed: true }
  })
}

/**
 * Reading or searching outside the project needs approval; writing there is never allowed
 * unless explicitly scoped inside `extraAllowedWriteRoots` (e.g. an isolated audit scratch dir).
 * Read-only file tools may read Phi's installed package tree, managed runtime envs/bins,
 * and shared reference store roots without asking.
 * Shell commands (`bash`/`powershell`) and `eval` (Python/JS) may invoke tools inside managed
 * runtime envs/bins and standard system executable directories, read shared reference store roots
 * without asking (provided they do not `cd` into or write/mutate those paths), or read/write/cd
 * inside `extraAllowedWriteRoots`. Any mutation targeting a shared reference root, non-canonical
 * `xd://` device call, or protected home config/credential path is hard-denied.
 *
 * Static lexical boundary: both `bash` and `eval` checks rely on static lexical scanning of
 * commands and string literals; dynamic variable expansion, runtime path construction, or
 * deliberate obfuscation cannot be exhaustively proven by static analysis alone.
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
  const sharedRoots = collectSharedReferenceReadRoots(agentDir, extraAllowedReadOnlyRoots)
  const protectedWrite = protectedHomeWriteDecision(toolName, input, cwd, agentDir, sharedRoots)
  if (!protectedWrite.allowed) return protectedWrite
  const xdevDenied = refusedXdevBoundaryDecision(toolName, input)
  if (xdevDenied) return xdevDenied
  const extraWriteRoots = collectExtraAllowedWriteRoots(extraAllowedWriteRoots)
  if (SHELL_TOOLS.has(toolName)) {
    return evaluateShellBoundary(cwd, input, agentDir, sharedRoots, extraWriteRoots)
  }
  if (EVAL_TOOLS.has(toolName)) {
    return evaluateEvalBoundary(cwd, input, agentDir, sharedRoots, extraWriteRoots)
  }

  for (const path of toolPaths(toolName, input)) {
    if (WRITE_TOOLS.has(toolName) && isSharedReferencePath(cwd, path, sharedRoots)) {
      return denySharedReferenceMutation(path)
    }
    const reason = outsideProjectReason(cwd, path)
    if (!reason) continue
    if (
      isAllowedOutsideFileToolPath({
        cwd,
        toolName,
        path,
        agentDir,
        sharedRoots,
        extraWriteRoots,
        isOutsidePathGranted
      })
    ) {
      continue
    }
    const isEphemeral =
      classifyPathTrustZone(
        path,
        {
          cwd,
          agentDir,
          sharedRoots,
          extraAllowedWriteRoots: extraWriteRoots
        },
        'write'
      ) === 'ephemeral'
    return denyOutsideProject(reason, path, !WRITE_TOOLS.has(toolName) || isEphemeral)
  }
  return { allowed: true }
}
