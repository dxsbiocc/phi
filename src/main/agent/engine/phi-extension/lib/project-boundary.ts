import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, posix, resolve } from 'node:path'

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
const PACKAGES_DIRECTORY = 'packages'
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
  const resolved = resolveInsideProject(cwd, path, 'Tool path')
  return resolved.ok ? undefined : resolved.error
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

function evaluateShellBoundary(
  cwd: string,
  input: unknown,
  agentDir?: string
): ProjectToolBoundaryDecision {
  if (!isRecord(input)) return { allowed: true }
  if (typeof input.cwd === 'string') {
    const cwdReason = outsideProjectReason(cwd, input.cwd)
    if (cwdReason) return denyOutsideProject(cwdReason, input.cwd, true)
  }
  if (typeof input.command !== 'string') return { allowed: true }

  const strippedCommand = stripHeredocBodiesQuoteAware(input.command)
  const isAutoAllowedTarget = (word: string): boolean =>
    isManagedRuntimePath(cwd, word, agentDir) || isSystemExecutablePath(word)
  const directViolation =
    shellCommandChangesDirToMatchingPath(strippedCommand, isAutoAllowedTarget) ??
    shellCommandWritesMatchingPath(strippedCommand, isAutoAllowedTarget)
  if (directViolation) {
    const reason = outsideProjectReason(cwd, directViolation)
    if (reason) return denyOutsideProject(reason, directViolation, true)
  }

  for (const path of shellCommandPaths(strippedCommand)) {
    const reason = outsideProjectReason(cwd, path)
    if (!reason) continue
    if (isAutoAllowedTarget(path)) continue
    return denyOutsideProject(reason, path, true)
  }

  return { allowed: true }
}

/**
 * Reading or searching outside the project needs approval; writing there is never allowed.
 * Read-only file tools may read Phi's installed package tree and managed runtime envs/bins without asking.
 * Shell commands may invoke tools inside managed runtime envs/bins and standard system executable
 * directories without asking, provided they do not `cd` into or write/mutate those paths.
 */
export function projectToolBoundaryDecision(
  cwd: string,
  toolName: string,
  input: unknown,
  agentDir?: string
): ProjectToolBoundaryDecision {
  const protectedWrite = protectedHomeWriteDecision(toolName, input)
  if (!protectedWrite.allowed) return protectedWrite
  if (SHELL_TOOLS.has(toolName)) return evaluateShellBoundary(cwd, input, agentDir)

  for (const path of toolPaths(toolName, input)) {
    const reason = outsideProjectReason(cwd, path)
    if (!reason) continue
    if (agentDir && isInstalledPackageRead(cwd, agentDir, toolName, path)) continue
    if (READ_ONLY_FILE_TOOLS.has(toolName) && isManagedRuntimePath(cwd, path, agentDir)) continue
    return denyOutsideProject(reason, path, !WRITE_TOOLS.has(toolName))
  }
  return { allowed: true }
}
