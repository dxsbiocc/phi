import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  type Stats
} from 'node:fs'
import { lstat, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'
import {
  getDefaultCapabilityDiagnostics,
  recordCapabilityDiagnostic,
  type CapabilityDiagnosticsCollector
} from '../phi-extension/lib/capability-diagnostics'
import { isRecord } from './common'

const AUDIT_SCRATCH_ROOT = join(tmpdir(), 'phi-audit-runs')

export const DEFAULT_AUDIT_SCRATCH_TTL_MS = 24 * 60 * 60 * 1000
export const DEFAULT_AUDIT_SCRATCH_MAX_DIRS = 50

const DEFAULT_DRIFT_MAX_ENTRIES = 5000
const DEFAULT_DRIFT_MAX_DEPTH = 5
const DRIFT_IGNORED_DIRS = new Set(['.git', 'node_modules'])

function sanitizeRunSegment(agentRunId: string | undefined): string {
  const cleaned = (agentRunId ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return cleaned || `audit-${randomUUID().slice(0, 12)}`
}

export interface PruneAuditScratchDirsOptions {
  rootDir?: string
  nowMs?: number
  maxAgeMs?: number
  maxEntries?: number
  excludeDir?: string
}

function normalizeComparablePath(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  } catch {
    return resolve(targetPath)
  }
}

async function normalizeComparablePathAsync(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath)
  } catch {
    return resolve(targetPath)
  }
}

/**
 * Best-effort cleanup of expired or excess audit scratch directories under
 * `rootDir`. Deletes directories older than `maxAgeMs` first, then removes
 * the oldest remaining directories until count <= `maxEntries`, never
 * deleting `excludeDir`.
 */
export function pruneStaleAuditScratchDirs(options?: PruneAuditScratchDirsOptions): number {
  const rootDir = normalizeComparablePath(options?.rootDir ?? AUDIT_SCRATCH_ROOT)
  const nowMs = options?.nowMs ?? Date.now()
  const maxAgeMs = Math.max(0, options?.maxAgeMs ?? DEFAULT_AUDIT_SCRATCH_TTL_MS)
  const maxEntries = Math.max(0, options?.maxEntries ?? DEFAULT_AUDIT_SCRATCH_MAX_DIRS)
  const excludedPath = options?.excludeDir ? normalizeComparablePath(options.excludeDir) : undefined

  let dirents
  try {
    dirents = readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return 0
  }

  const dirs: Array<{ path: string; mtimeMs: number; excluded: boolean }> = []
  for (const dirent of dirents) {
    const entryPath = join(rootDir, dirent.name)
    try {
      const stat = lstatSync(entryPath)
      if (!stat.isDirectory()) continue
      const comparable = normalizeComparablePath(entryPath)
      dirs.push({
        path: entryPath,
        mtimeMs: stat.mtimeMs,
        excluded: excludedPath !== undefined && comparable === excludedPath
      })
    } catch {
      // Entry may have disappeared concurrently or be inaccessible.
    }
  }

  let deleted = 0
  const remaining: typeof dirs = []

  for (const entry of dirs) {
    if (!entry.excluded && nowMs - entry.mtimeMs > maxAgeMs) {
      try {
        rmSync(entry.path, { recursive: true, force: true })
        deleted += 1
        continue
      } catch {
        // Best-effort per entry: keep going if this entry is busy or protected.
      }
    }
    remaining.push(entry)
  }

  if (remaining.length > maxEntries) {
    const candidates = remaining
      .filter((entry) => !entry.excluded)
      .sort((a, b) => a.mtimeMs - b.mtimeMs || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    let currentCount = remaining.length
    for (const entry of candidates) {
      if (currentCount <= maxEntries) break
      try {
        rmSync(entry.path, { recursive: true, force: true })
        deleted += 1
        currentCount -= 1
      } catch {
        // Best-effort per entry: skip busy/unremovable directory and continue.
      }
    }
  }

  return deleted
}

/**
 * Non-blocking counterpart to `pruneStaleAuditScratchDirs` using `node:fs/promises`
 * so removing large omics scratch outputs never stalls the event loop on startup.
 */
export async function pruneStaleAuditScratchDirsAsync(
  options?: PruneAuditScratchDirsOptions
): Promise<number> {
  const rootDir = await normalizeComparablePathAsync(options?.rootDir ?? AUDIT_SCRATCH_ROOT)
  const nowMs = options?.nowMs ?? Date.now()
  const maxAgeMs = Math.max(0, options?.maxAgeMs ?? DEFAULT_AUDIT_SCRATCH_TTL_MS)
  const maxEntries = Math.max(0, options?.maxEntries ?? DEFAULT_AUDIT_SCRATCH_MAX_DIRS)
  const excludedPath = options?.excludeDir
    ? await normalizeComparablePathAsync(options.excludeDir)
    : undefined

  let dirents
  try {
    dirents = await readdir(rootDir, { withFileTypes: true })
  } catch {
    return 0
  }

  const dirs: Array<{ path: string; mtimeMs: number; excluded: boolean }> = []
  for (const dirent of dirents) {
    const entryPath = join(rootDir, dirent.name)
    try {
      const stat = await lstat(entryPath)
      if (!stat.isDirectory()) continue
      const comparable = await normalizeComparablePathAsync(entryPath)
      dirs.push({
        path: entryPath,
        mtimeMs: stat.mtimeMs,
        excluded: excludedPath !== undefined && comparable === excludedPath
      })
    } catch {
      // Entry may have disappeared concurrently or be inaccessible.
    }
  }

  let deleted = 0
  const remaining: typeof dirs = []

  for (const entry of dirs) {
    if (!entry.excluded && nowMs - entry.mtimeMs > maxAgeMs) {
      try {
        await rm(entry.path, { recursive: true, force: true })
        deleted += 1
        continue
      } catch {
        // Best-effort per entry: keep going if this entry is busy or protected.
      }
    }
    remaining.push(entry)
  }

  if (remaining.length > maxEntries) {
    const candidates = remaining
      .filter((entry) => !entry.excluded)
      .sort((a, b) => a.mtimeMs - b.mtimeMs || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    let currentCount = remaining.length
    for (const entry of candidates) {
      if (currentCount <= maxEntries) break
      try {
        await rm(entry.path, { recursive: true, force: true })
        deleted += 1
        currentCount -= 1
      } catch {
        // Best-effort per entry: skip busy/unremovable directory and continue.
      }
    }
  }

  return deleted
}

/**
 * Environment variables that redirect temporary files and Python bytecode away
 * from the read-only project workspace into the isolated audit scratch dir.
 */
export function buildAuditScratchEnv(scratchDir: string): Record<string, string> {
  return {
    PHI_AUDIT_SCRATCH_DIR: scratchDir,
    TMPDIR: scratchDir,
    TEMP: scratchDir,
    TMP: scratchDir,
    PYTHONDONTWRITEBYTECODE: '1'
  }
}

/**
 * Creates an isolated scratch directory outside the user's project repository
 * for ScientificAudit verification scripts and recomputed outputs.
 */
export function createAuditScratchDir(agentRunId?: string): string {
  const dir = join(AUDIT_SCRATCH_ROOT, sanitizeRunSegment(agentRunId))
  mkdirSync(dir, { recursive: true })
  const realDir = realpathSync(dir)
  void pruneStaleAuditScratchDirsAsync({ excludeDir: realDir }).catch(() => undefined)
  return realDir
}

export interface WorkspaceDriftSnapshot {
  readonly cwd: string
  readonly capturedAtMs: number
  readonly entries: ReadonlyMap<string, string>
  readonly truncated: boolean
  readonly maxEntries: number
  readonly maxDepth: number
}

export interface WorkspaceDriftReport {
  readonly drifted: boolean
  readonly added: string[]
  readonly modified: string[]
  readonly removed: string[]
  readonly truncated: boolean
}

function entryFingerprint(entryPath: string, stat: Stats, descendedDir: boolean): string {
  if (stat.isSymbolicLink()) {
    let target = ''
    try {
      target = readlinkSync(entryPath)
    } catch {
      target = ''
    }
    return `symlink:${stat.size}:${stat.mtimeMs}:${target}`
  }
  if (stat.isDirectory()) {
    return descendedDir ? 'dir' : `dir:${stat.size}:${stat.mtimeMs}`
  }
  if (stat.isFile()) {
    return `file:${stat.size}:${stat.mtimeMs}`
  }
  return `other:${stat.size}:${stat.mtimeMs}`
}

/**
 * Captures a lightweight, bounded, deterministic filesystem snapshot of `cwd`
 * without spawning child processes. Skips `.git` and `node_modules`.
 */
export function captureWorkspaceDriftSnapshot(
  cwd: string,
  options?: { maxEntries?: number; maxDepth?: number }
): WorkspaceDriftSnapshot {
  const resolvedCwd = resolve(cwd)
  const maxEntries = Math.max(0, options?.maxEntries ?? DEFAULT_DRIFT_MAX_ENTRIES)
  const maxDepth = Math.max(0, options?.maxDepth ?? DEFAULT_DRIFT_MAX_DEPTH)
  const entries = new Map<string, string>()
  let truncated = false

  const walk = (dirPath: string, relPrefix: string, depth: number): void => {
    let dirents
    try {
      dirents = readdirSync(dirPath, { withFileTypes: true })
    } catch {
      return
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

    for (const dirent of dirents) {
      if (dirent.isDirectory() && DRIFT_IGNORED_DIRS.has(dirent.name)) continue
      if (entries.size >= maxEntries) {
        truncated = true
        return
      }
      const entryPath = join(dirPath, dirent.name)
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name
      let stat
      try {
        stat = lstatSync(entryPath)
      } catch {
        continue
      }
      const isDir = stat.isDirectory()
      const canDescend = isDir && depth < maxDepth
      entries.set(relPath, entryFingerprint(entryPath, stat, canDescend))
      if (isDir) {
        if (canDescend) {
          walk(entryPath, relPath, depth + 1)
          if (truncated && entries.size >= maxEntries) return
        } else {
          truncated = true
        }
      }
    }
  }

  walk(resolvedCwd, '', 0)

  return {
    cwd: resolvedCwd,
    capturedAtMs: Date.now(),
    entries,
    truncated,
    maxEntries,
    maxDepth
  }
}

/**
 * Compares the current workspace state against a pre-audit snapshot and
 * reports sorted relative paths of added, modified, and removed entries.
 */
export function detectWorkspaceDrift(
  before: WorkspaceDriftSnapshot,
  cwd: string,
  options?: { maxEntries?: number; maxDepth?: number }
): WorkspaceDriftReport {
  const after = captureWorkspaceDriftSnapshot(cwd, {
    maxEntries: options?.maxEntries ?? before.maxEntries,
    maxDepth: options?.maxDepth ?? before.maxDepth
  })

  const added: string[] = []
  const modified: string[] = []
  const removed: string[] = []

  for (const [relPath, afterFp] of after.entries) {
    const beforeFp = before.entries.get(relPath)
    if (beforeFp === undefined) {
      added.push(relPath)
    } else if (beforeFp !== afterFp) {
      modified.push(relPath)
    }
  }
  for (const relPath of before.entries.keys()) {
    if (!after.entries.has(relPath)) {
      removed.push(relPath)
    }
  }

  added.sort()
  modified.sort()
  removed.sort()

  return {
    drifted: added.length > 0 || modified.length > 0 || removed.length > 0,
    added,
    modified,
    removed,
    truncated: before.truncated || after.truncated
  }
}

/**
 * Resolves `targetPath` safely against symlinks by realpath-resolving the deepest
 * existing ancestor and re-appending remaining non-existent path segments.
 */
function resolveRealPathWithMissingTail(targetPath: string, cwd: string): string {
  const absolute = isAbsolute(targetPath) ? resolve(targetPath) : resolve(cwd, targetPath)
  const tail: string[] = []
  let current = absolute
  while (true) {
    try {
      const real = realpathSync(current)
      return tail.length > 0 ? join(real, ...tail.reverse()) : real
    } catch {
      const parent = dirname(current)
      if (parent === current) return absolute
      tail.push(relative(parent, current))
      current = parent
    }
  }
}

export function isPathInsideAuditScratch(
  targetPath: string,
  scratchDir: string,
  cwd: string
): boolean {
  const realRoot = resolveRealPathWithMissingTail(scratchDir, cwd)
  const realTarget = resolveRealPathWithMissingTail(targetPath, cwd)
  const rel = relative(realRoot, realTarget)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function extractTargetPath(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined
  for (const key of ['path', 'file_path', 'filePath']) {
    const value = input[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

/**
 * Deterministic write/edit fence for ScientificAudit: keeps the project workspace
 * strictly read-only while allowing verification scripts inside `scratchDir`.
 */
export function auditScratchBlockReason(
  toolName: string,
  input: unknown,
  options: { scratchDir: string; cwd: string }
): string | undefined {
  if (toolName !== 'write' && toolName !== 'edit') return undefined
  const target = extractTargetPath(input)
  if (!target) {
    return `ScientificAudit ${toolName} requires an explicit path inside its isolated audit scratch directory (${options.scratchDir}).`
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
    return `ScientificAudit cannot ${toolName} to internal URL "${target}". Write verification scripts only inside ${options.scratchDir}.`
  }
  if (!isPathInsideAuditScratch(target, options.scratchDir, options.cwd)) {
    return `ScientificAudit keeps the project workspace strictly read-only and cannot ${toolName} "${target}". Write verification scripts and temporary outputs inside the isolated audit scratch directory: ${options.scratchDir}`
  }
  return undefined
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function prependAuditScratchEnvToBash(
  event: { toolName: string; input: unknown },
  scratchDir: string
): Record<string, unknown> | undefined {
  if (
    event.toolName === 'bash' &&
    isRecord(event.input) &&
    typeof event.input.command === 'string' &&
    !event.input.command.startsWith('export PHI_AUDIT_SCRATCH_DIR=')
  ) {
    const envExports = Object.entries(buildAuditScratchEnv(scratchDir))
      .map(([key, value]) => `export ${key}=${shellQuote(value)}`)
      .join('\n')
    const rewrittenCommand = `${envExports}\n${event.input.command}`
    event.input.command = rewrittenCommand
    return { ...event.input, command: rewrittenCommand }
  }
  return undefined
}

/**
 * Post-approval bash env injection for ScientificAudit when no managed environment
 * binding is active. Runs after project-boundary and tool-approval so approval
 * prompts show the clean original command and paths with spaces in `os.tmpdir()`
 * cannot trigger spurious outside-project shell boundary checks.
 */
export function createAuditScratchEnvInjectionExtension(scratchDir: string): ExtensionFactory {
  return (pi) => {
    pi.on('tool_call', (event) => {
      const input = prependAuditScratchEnvToBash(event, scratchDir)
      return input ? { input } : undefined
    })
  }
}

export function recordAuditBoundaryDiagnostic(params: {
  agentRunId?: string
  writeEditBlockedCount: number
  scratchDir: string
  workspaceDriftDetected: boolean
  diagnostics?: CapabilityDiagnosticsCollector
}): void {
  const diagnostics = params.diagnostics ?? getDefaultCapabilityDiagnostics()
  recordCapabilityDiagnostic(
    {
      kind: 'scientific_audit_boundary',
      ...(params.agentRunId !== undefined ? { agentRunId: params.agentRunId } : {}),
      writeEditBlockedCount: params.writeEditBlockedCount,
      scratchDir: params.scratchDir,
      workspaceDriftDetected: params.workspaceDriftDetected
    },
    diagnostics
  )
}

export function createAuditScratchGuardExtension(options: {
  scratchDir: string
  cwd: string
  injectBashEnv?: boolean
  agentRunId?: string
  diagnostics?: CapabilityDiagnosticsCollector
  onBlocked?: (count: number) => void
}): ExtensionFactory {
  let blockedCount = 0
  return (pi) => {
    pi.on('tool_call', (event) => {
      const reason = auditScratchBlockReason(event.toolName, event.input, options)
      if (reason) {
        blockedCount += 1
        try {
          options.onBlocked?.(blockedCount)
        } catch {
          // Fault-isolated: observer callback must never disrupt write/edit fencing.
        }
        return { block: true, reason }
      }
      if (options.injectBashEnv !== false) {
        prependAuditScratchEnvToBash(event, options.scratchDir)
      }
      return undefined
    })
  }
}
