import { existsSync } from 'node:fs'

import {
  AtomicCommitConflictError,
  CanonicalPathLockManager,
  ResourceLockTimeoutError,
  captureFileVersion,
  isResourceSerializationEnabled,
  normalizeCanonicalPathKey,
  resolveCanonicalFilePath,
  sharedFileCommitLocks,
  versionsMatch,
  type AtomicCommitConflictDetails,
  type FileVersionStamp
} from '../lib/atomic-file-commit'
import { isRecord } from '../lib/common'

export interface AtomicWriteToolSession {
  getToolByName: (name: string) => unknown
}

export interface AtomicWriteConflictEvent extends AtomicCommitConflictDetails {
  readonly toolName: string
  readonly sessionId?: string
  readonly reason: string
}

export interface AtomicWriteToolWrapperOptions {
  readonly cwd: string
  readonly sessionId?: string
  readonly runId?: string
  readonly timeoutMs?: number
  readonly lockManager?: CanonicalPathLockManager
  readonly versionStore?: FileVersionStore
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly onConflict?: (event: AtomicWriteConflictEvent) => void
}

type GuardedToolName = 'read' | 'write' | 'edit' | 'multi_edit' | 'ast_edit'

const GUARDED_TOOL_NAMES: readonly GuardedToolName[] = [
  'read',
  'write',
  'edit',
  'multi_edit',
  'ast_edit'
]
const MUTATING_TOOL_NAMES: ReadonlySet<GuardedToolName> = new Set([
  'write',
  'edit',
  'multi_edit',
  'ast_edit'
])
const PATH_KEYS = ['path', 'file_path', 'filePath', 'rename', 'move', 'target'] as const
const LINE_RANGE_CHUNK = String.raw`L?\d+(?:(?:\.\.|[-+])L?\d*)?`
const RANGE_LIST = `${LINE_RANGE_CHUNK}(?:,${LINE_RANGE_CHUNK})*`
const READ_SELECTOR_SUFFIX_RE = new RegExp(`:(?:${RANGE_LIST}|-\\d+|raw|conflicts|img)$`, 'i')
const MAX_VERSION_STORE_ENTRIES = 512

type ExecutionAwareTool = {
  name?: string
  execute: (
    toolCallId: string,
    args: unknown,
    signal?: AbortSignal,
    onUpdate?: unknown,
    context?: unknown
  ) => unknown
}

/**
 * Per-session / per-run bounded read-basis cache mapping canonical local file
 * paths to their last observed `(mtimeMs, size, sha256)` version stamps.
 */
export class FileVersionStore {
  private readonly entries = new Map<string, FileVersionStamp>()

  constructor(private readonly maxEntries = MAX_VERSION_STORE_ENTRIES) {}

  get size(): number {
    return this.entries.size
  }

  record(canonicalPath: string, version: FileVersionStamp): void {
    const key = normalizeCanonicalPathKey(canonicalPath)
    this.entries.delete(key)
    this.entries.set(key, version)
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
  }

  get(canonicalPath: string): FileVersionStamp | undefined {
    return this.entries.get(normalizeCanonicalPathKey(canonicalPath))
  }

  forget(canonicalPath: string): void {
    this.entries.delete(normalizeCanonicalPathKey(canonicalPath))
  }

  clear(): void {
    this.entries.clear()
  }
}

interface InstalledAtomicWriteState {
  options: AtomicWriteToolWrapperOptions
  versionStore: FileVersionStore
}

const installedAtomicWriteTools = new WeakMap<ExecutionAwareTool, InstalledAtomicWriteState>()
const sessionVersionStores = new WeakMap<object, FileVersionStore>()

function resolveExecutionTarget(tool: unknown): ExecutionAwareTool | undefined {
  let current: unknown = tool
  for (let depth = 0; depth < 4; depth += 1) {
    if (!isRecord(current)) return undefined
    const inner = (current as { tool?: unknown }).tool
    if (isRecord(inner) && typeof inner.execute === 'function') {
      current = inner
      continue
    }
    break
  }
  return isRecord(current) && typeof current.execute === 'function'
    ? (current as unknown as ExecutionAwareTool)
    : undefined
}

function isErrorToolResult(result: unknown): boolean {
  return isRecord(result) && result.isError === true
}

function isWindowsDriveColon(candidate: string, colonIndex: number): boolean {
  return process.platform === 'win32' && colonIndex === 1 && /^[a-zA-Z]$/.test(candidate[0] ?? '')
}

function stripReadSelector(rawPath: string, cwd: string): string {
  let candidate = rawPath.trim()
  if (!candidate || candidate.includes('://')) return ''
  for (let step = 0; step < 2; step += 1) {
    if (existsSync(resolveCanonicalFilePath(candidate, cwd))) return candidate
    const match = READ_SELECTOR_SUFFIX_RE.exec(candidate)
    if (!match || match.index === 0 || isWindowsDriveColon(candidate, match.index)) break
    candidate = candidate.slice(0, match.index)
  }
  return candidate
}

function collectRecordPaths(record: Record<string, unknown>, out: string[]): void {
  for (const key of PATH_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) out.push(value.trim())
  }
}

function collectNestedArrayPaths(items: unknown, out: string[]): void {
  if (!Array.isArray(items)) return
  for (const item of items) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim())
    } else if (isRecord(item)) {
      collectRecordPaths(item, out)
    }
  }
}

export function extractLocalMutatingCanonicalPaths(args: unknown, cwd: string): string[] {
  if (!isRecord(args)) return []
  const rawPaths: string[] = []
  collectRecordPaths(args, rawPaths)
  collectNestedArrayPaths(args.edits, rawPaths)
  collectNestedArrayPaths(args.files, rawPaths)
  collectNestedArrayPaths(args.paths, rawPaths)
  const uniqueByKey = new Map<string, string>()
  for (const raw of rawPaths) {
    if (!raw || raw.includes('://')) continue
    const canonical = resolveCanonicalFilePath(raw, cwd)
    const key = normalizeCanonicalPathKey(canonical)
    if (!uniqueByKey.has(key)) uniqueByKey.set(key, canonical)
  }
  return [...uniqueByKey.values()]
}

function extractReadCanonicalPaths(args: unknown, cwd: string): string[] {
  if (!isRecord(args)) return []
  const rawPaths: string[] = []
  for (const key of ['path', 'file_path', 'filePath'] as const) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) rawPaths.push(value)
  }
  if (Array.isArray(args.paths)) {
    for (const item of args.paths) {
      if (typeof item === 'string' && item.trim()) rawPaths.push(item)
    }
  }
  const uniqueByKey = new Map<string, string>()
  for (const raw of rawPaths) {
    const stripped = stripReadSelector(raw, cwd)
    if (!stripped || stripped.includes('://')) continue
    const canonical = resolveCanonicalFilePath(stripped, cwd)
    const key = normalizeCanonicalPathKey(canonical)
    if (!uniqueByKey.has(key)) uniqueByKey.set(key, canonical)
  }
  return [...uniqueByKey.values()]
}

function formatConflictToolResult(error: AtomicCommitConflictError): {
  content: Array<{ type: 'text'; text: string }>
  isError: true
  details: AtomicCommitConflictDetails
} {
  return {
    content: [{ type: 'text', text: error.message }],
    isError: true,
    details: error.details
  }
}

function formatTimeoutToolResult(error: ResourceLockTimeoutError): {
  content: Array<{ type: 'text'; text: string }>
  isError: true
  details: ResourceLockTimeoutError['details']
} {
  return {
    content: [{ type: 'text', text: error.message }],
    isError: true,
    details: error.details
  }
}

async function safeCaptureFileVersion(
  canonicalPath: string
): Promise<FileVersionStamp | undefined> {
  try {
    return await captureFileVersion(canonicalPath)
  } catch {
    return undefined
  }
}

function resolveOwnerId(options: AtomicWriteToolWrapperOptions): string | undefined {
  return options.runId ?? options.sessionId
}

async function checkRecordedVersions(
  canonicalPaths: readonly string[],
  toolName: GuardedToolName,
  toolCallId: string,
  state: InstalledAtomicWriteState,
  locks: CanonicalPathLockManager
): Promise<AtomicCommitConflictError | undefined> {
  const ownerId = resolveOwnerId(state.options)
  for (const canonicalPath of canonicalPaths) {
    const expectedVersion = state.versionStore.get(canonicalPath)
    if (!expectedVersion) continue
    const actualVersion = await safeCaptureFileVersion(canonicalPath)
    if (!actualVersion) {
      state.versionStore.forget(canonicalPath)
      continue
    }
    if (versionsMatch(expectedVersion, actualVersion)) continue
    // Retain the stale expectedVersion in versionStore so repeated blind
    // retries without an intervening `read` remain blocked until refreshed.
    const holderRunId = locks.getLastWriter(canonicalPath)
    const details: AtomicCommitConflictDetails = {
      code: 'FILE_VERSION_CONFLICT',
      canonicalPath,
      expectedVersion,
      actualVersion,
      ...(holderRunId ? { holderRunId } : {}),
      ...(ownerId ? { runId: ownerId } : {}),
      toolCallId
    }
    const conflict = new AtomicCommitConflictError(details)
    try {
      state.options.onConflict?.({
        ...details,
        toolName,
        ...(state.options.sessionId ? { sessionId: state.options.sessionId } : {}),
        reason: conflict.message
      })
    } catch {
      // Diagnostic hooks must never mask a structured FILE_VERSION_CONFLICT result.
    }
    return conflict
  }
  return undefined
}

async function refreshVersionsAfterMutation(
  canonicalPaths: readonly string[],
  state: InstalledAtomicWriteState,
  locks: CanonicalPathLockManager
): Promise<void> {
  const writerId = state.options.runId ?? state.options.sessionId
  for (const canonicalPath of canonicalPaths) {
    const latest = await safeCaptureFileVersion(canonicalPath)
    if (latest?.exists) {
      state.versionStore.record(canonicalPath, latest)
    } else {
      state.versionStore.forget(canonicalPath)
    }
    locks.recordLastWriter(canonicalPath, writerId)
  }
}

interface GuardedToolInvocation {
  readonly toolName: GuardedToolName
  readonly originalExecute: ExecutionAwareTool['execute']
  readonly state: InstalledAtomicWriteState
  readonly toolCallId: string
  readonly args: unknown
  readonly signal?: AbortSignal
  readonly onUpdate?: unknown
  readonly context?: unknown
}

async function executeGuardedRead(call: GuardedToolInvocation): Promise<unknown> {
  const { originalExecute, state, toolCallId, args, signal, onUpdate, context } = call
  const enabled = isResourceSerializationEnabled(state.options.env)
  const canonicalPaths = enabled ? extractReadCanonicalPaths(args, state.options.cwd) : []
  const preVersions = await Promise.all(
    canonicalPaths.map(async (canonicalPath) => ({
      canonicalPath,
      preVersion: await safeCaptureFileVersion(canonicalPath)
    }))
  )
  const result = await originalExecute(toolCallId, args, signal, onUpdate, context)
  if (!enabled || preVersions.length === 0) return result
  if (isErrorToolResult(result)) {
    // If the agent just observed via `read` that the file does not exist on
    // disk (`!preVersion.exists`), record `MISSING_VERSION` so recreating an
    // absent file is allowed while a concurrent creation by another run still
    // triggers `FILE_VERSION_CONFLICT` instead of silent overwrite.
    for (const { canonicalPath, preVersion } of preVersions) {
      if (preVersion && !preVersion.exists) state.versionStore.record(canonicalPath, preVersion)
    }
    return result
  }
  // Record the pre-read snapshot conservatively: if another writer mutated the
  // file during `read`, keeping `preVersion` ensures a subsequent edit detects
  // the conflict instead of silently overwriting the concurrent change.
  for (const { canonicalPath, preVersion } of preVersions) {
    const recorded = preVersion?.exists ? preVersion : await safeCaptureFileVersion(canonicalPath)
    if (recorded?.exists) state.versionStore.record(canonicalPath, recorded)
  }
  return result
}

async function executeGuardedMutation(call: GuardedToolInvocation): Promise<unknown> {
  const { toolName, originalExecute, state, toolCallId, args, signal, onUpdate, context } = call
  if (!isResourceSerializationEnabled(state.options.env)) {
    return originalExecute(toolCallId, args, signal, onUpdate, context)
  }
  const canonicalPaths = extractLocalMutatingCanonicalPaths(args, state.options.cwd)
  if (canonicalPaths.length === 0) {
    return originalExecute(toolCallId, args, signal, onUpdate, context)
  }
  const locks = state.options.lockManager ?? sharedFileCommitLocks
  const ownerId = resolveOwnerId(state.options)
  let release: () => void
  try {
    release = await locks.acquireMany(canonicalPaths, {
      ...(ownerId ? { runId: ownerId } : {}),
      toolCallId,
      ...(state.options.timeoutMs !== undefined ? { timeoutMs: state.options.timeoutMs } : {}),
      ...(signal ? { signal } : {})
    })
  } catch (error) {
    if (error instanceof ResourceLockTimeoutError) return formatTimeoutToolResult(error)
    throw error
  }
  try {
    const conflict = await checkRecordedVersions(canonicalPaths, toolName, toolCallId, state, locks)
    if (conflict) return formatConflictToolResult(conflict)
    const result = await originalExecute(toolCallId, args, signal, onUpdate, context)
    if (!isErrorToolResult(result)) {
      await refreshVersionsAfterMutation(canonicalPaths, state, locks)
    }
    return result
  } finally {
    release()
  }
}

/**
 * Idempotently wraps registered `read`, `write`, `edit`, `multi_edit`, and
 * `ast_edit` tools at the execution boundary to provide per-canonical-path
 * commit serialization and stale-snapshot CAS protection without mutating
 * tool arguments seen by history, approvals, or logs.
 *
 * Disabled completely when `PHI_RESOURCE_SERIALIZATION=0`.
 */
export function installAtomicWriteToolWrapper(
  session: AtomicWriteToolSession,
  options: AtomicWriteToolWrapperOptions
): GuardedToolName[] {
  const versionStore =
    options.versionStore ??
    sessionVersionStores.get(session) ??
    (() => {
      const created = new FileVersionStore()
      sessionVersionStores.set(session, created)
      return created
    })()
  const wrappedNames: GuardedToolName[] = []
  for (const toolName of GUARDED_TOOL_NAMES) {
    const registered = session.getToolByName(toolName)
    const target = resolveExecutionTarget(registered)
    if (!target) continue
    wrappedNames.push(toolName)
    const existing = installedAtomicWriteTools.get(target)
    if (existing) {
      existing.options = options
      existing.versionStore = versionStore
      continue
    }
    const state: InstalledAtomicWriteState = { options, versionStore }
    const originalExecute = target.execute.bind(target)
    target.execute = (toolCallId, args, signal, onUpdate, context) => {
      const invocation: GuardedToolInvocation = {
        toolName,
        originalExecute,
        state,
        toolCallId,
        args,
        signal,
        onUpdate,
        context
      }
      if (toolName === 'read') return executeGuardedRead(invocation)
      if (MUTATING_TOOL_NAMES.has(toolName)) return executeGuardedMutation(invocation)
      return originalExecute(toolCallId, args, signal, onUpdate, context)
    }
    installedAtomicWriteTools.set(target, state)
  }
  return wrappedNames
}
