import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { SearchIndexStatus } from '../../../shared/searchTypes'
import { getPhiAgentDir } from '../runtime-paths'
import { listSessionDirIds, readManifestFileEntry } from '../session/manifest-file'
import { phiOnlySessionPath } from '../session/session-path'
import type { PhiSessionManifest, StoredSessionEvent } from '../session/session-store'
import { extractSearchMessageFromEvent, type ExtractedSearchMessage } from './event-text-extractor'
import { SearchDatabase, type IndexedSessionRow } from './search-db'

export interface ProjectLookupEntry {
  id: string
  name: string
  workingDirectory: string
}

export interface SearchIndexerOptions {
  db: SearchDatabase
  getAgentDir?: () => string
  listProjects: () => readonly ProjectLookupEntry[]
  debounceMs?: number
  batchSize?: number
}

const DEFAULT_DEBOUNCE_MS = 400
const DEFAULT_BATCH_SIZE = 20
const READ_CHUNK_BYTES = 256 * 1024

const B_USER_MSG = Buffer.from('user_message')
const B_ASST_FINAL = Buffer.from('assistant_message_finalized')
const B_TOOL_STARTED = Buffer.from('tool_call_started')
const B_TOOL_COMPLETED = Buffer.from('tool_call_completed')
const B_AGENT_STARTED = Buffer.from('agent_execution_started')
const B_AGENT_COMPLETED = Buffer.from('agent_execution_completed')
const B_FILES_PRESENTED = Buffer.from('files_presented')
const B_WS_CHANGES = Buffer.from('workspace_changes')
const B_LEGACY_TOOL_CALL = Buffer.from('tool_call')
const B_LEGACY_TOOL_RESULT = Buffer.from('tool_result')
const B_KEY_TYPE = Buffer.from('type')
const B_KEY_IS_ERROR = Buffer.from('isError')
const B_KEY_ERROR = Buffer.from('error')
const B_KEY_ARGS = Buffer.from('args')
const B_KEY_FILES = Buffer.from('files')

const SHORT_JSON_STRING_JS_SCAN = 72

function skipJsonWs(buf: Buffer, pos: number, end: number): number {
  while (pos < end) {
    const b = buf[pos]!
    if (b !== 0x20 && b !== 0x09 && b !== 0x0d && b !== 0x0a) break
    pos += 1
  }
  return pos
}

function findJsonStringEnd(
  buf: Buffer,
  afterOpenQuote: number,
  end: number,
  preferSimd = false
): number {
  let p = afterOpenQuote
  if (!preferSimd) {
    const fastLimit = Math.min(end, afterOpenQuote + SHORT_JSON_STRING_JS_SCAN)
    while (p < fastLimit) {
      const b = buf[p]!
      if (b === 0x22) return p
      p += b === 0x5c ? 2 : 1
    }
  }
  if (p < end) {
    const q = buf.indexOf(0x22, p)
    if (q === -1 || q >= end) return -1
    let backslashes = 0
    let k = q - 1
    while (k >= afterOpenQuote && buf[k] === 0x5c) {
      backslashes += 1
      k -= 1
    }
    if ((backslashes & 1) === 0) return q
    // String contains escaped quotes `\"`: switch to forward 2-step JIT byte loop
    // to avoid O(escapedQuotes) JS->C++ N-API crossings on quoted JSON/TSV stdout.
    p = q + 1
  }
  while (p < end) {
    const b = buf[p]!
    if (b === 0x22) return p
    p += b === 0x5c ? 2 : 1
  }
  return -1
}

function skipCompoundJsonValue(buf: Buffer, start: number, end: number): number {
  let depth = 1
  let pos = start + 1
  while (pos < end && depth > 0) {
    const b = buf[pos]!
    if (b === 0x22) {
      const strEnd = findJsonStringEnd(buf, pos + 1, end)
      if (strEnd === -1) return -1
      pos = strEnd + 1
    } else {
      if (b === 0x7b || b === 0x5b) depth += 1
      else if (b === 0x7d || b === 0x5d) depth -= 1
      pos += 1
    }
  }
  return depth === 0 ? pos : -1
}

function isJsonPrimitiveTerminator(b: number): boolean {
  return b === 0x2c || b === 0x7d || b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a
}

function skipJsonValue(buf: Buffer, start: number, end: number, preferSimdString = false): number {
  if (start >= end) return -1
  const first = buf[start]!
  if (first === 0x22) {
    const strEnd = findJsonStringEnd(buf, start + 1, end, preferSimdString)
    return strEnd === -1 ? -1 : strEnd + 1
  }
  if (first === 0x7b || first === 0x5b) {
    return skipCompoundJsonValue(buf, start, end)
  }
  let pos = start
  while (pos < end && !isJsonPrimitiveTerminator(buf[pos]!)) {
    pos += 1
  }
  return pos
}

function asciiBytesEqual(buf: Buffer, start: number, end: number, target: Buffer): boolean {
  const len = target.length
  if (end - start !== len) return false
  for (let i = 0; i < len; i += 1) {
    if (buf[start + i] !== target[i]) return false
  }
  return true
}

const UNCONDITIONAL_EVENT_TYPES: readonly Buffer[] = [
  B_USER_MSG,
  B_ASST_FINAL,
  B_TOOL_STARTED,
  B_AGENT_STARTED,
  B_AGENT_COMPLETED,
  B_FILES_PRESENTED,
  B_WS_CHANGES,
  B_LEGACY_TOOL_CALL,
  B_LEGACY_TOOL_RESULT
]

function classifyTopLevelEventType(
  buf: Buffer,
  start: number,
  end: number
): 'searchable' | 'tool_completed' | 'ignore' {
  for (let k = start; k < end; k += 1) {
    if (buf[k] === 0x5c) return 'searchable'
  }
  if (asciiBytesEqual(buf, start, end, B_TOOL_COMPLETED)) return 'tool_completed'
  for (let i = 0; i < UNCONDITIONAL_EVENT_TYPES.length; i += 1) {
    if (asciiBytesEqual(buf, start, end, UNCONDITIONAL_EVENT_TYPES[i]!)) return 'searchable'
  }
  return 'ignore'
}

function evaluateToolCompletedFieldSignal(
  buf: Buffer,
  keyStart: number,
  keyEnd: number,
  valByte: number
): 'error_true' | 'error_false' | 'extra_signal' | 'none' {
  const keyLen = keyEnd - keyStart
  if (keyLen === 7 && asciiBytesEqual(buf, keyStart, keyEnd, B_KEY_IS_ERROR)) {
    if (valByte === 0x74) return 'error_true'
    if (valByte === 0x66) return 'error_false'
    return 'none'
  }
  const hasExtra =
    (keyLen === 5 && valByte === 0x22 && asciiBytesEqual(buf, keyStart, keyEnd, B_KEY_ERROR)) ||
    (keyLen === 4 && valByte === 0x7b && asciiBytesEqual(buf, keyStart, keyEnd, B_KEY_ARGS)) ||
    (keyLen === 5 && valByte === 0x5b && asciiBytesEqual(buf, keyStart, keyEnd, B_KEY_FILES))
  return hasExtra ? 'extra_signal' : 'none'
}

function isLargePayloadKeyLength(keyLen: number): boolean {
  return keyLen === 6 || keyLen === 7 || keyLen === 8 || keyLen === 13
}

function readNextJsonPropertyHeader(
  buf: Buffer,
  fromPos: number,
  end: number
): { keyStart: number; keyEnd: number; valStart: number } | 'end_object' | null {
  let pos = skipJsonWs(buf, fromPos, end)
  if (pos >= end) return null
  if (buf[pos] === 0x7d) return 'end_object'
  if (buf[pos] !== 0x22) return null

  const keyStart = pos + 1
  const keyEnd = findJsonStringEnd(buf, keyStart, end)
  if (keyEnd === -1) return null

  pos = skipJsonWs(buf, keyEnd + 1, end)
  if (pos >= end || buf[pos] !== 0x3a) return null
  const valStart = skipJsonWs(buf, pos + 1, end)
  return valStart < end ? { keyStart, keyEnd, valStart } : null
}

/**
 * Zero-allocation top-level JSON event pre-filter: inspects top-level object keys
 * directly on `[start, end)` UTF-8 bytes without `Buffer.subarray` or `Buffer.compare`
 * bridge crossings on short strings, delegating only >256 B payload strings to SIMD `memchr`.
 */
export function isPotentiallySearchableJsonlLineBytes(
  lineBytes: Buffer,
  start = 0,
  end = lineBytes.length
): boolean {
  if (end - start < 16) return false
  let pos = skipJsonWs(lineBytes, start, end)
  if (pos >= end || lineBytes[pos] !== 0x7b) return false
  pos += 1

  let sawToolCompleted = false
  let sawIsErrorFalse = false
  let hasToolCompletedSignal = false

  while (pos < end) {
    const header = readNextJsonPropertyHeader(lineBytes, pos, end)
    if (!header) return false
    if (header === 'end_object') break
    const { keyStart, keyEnd, valStart } = header
    const keyLen = keyEnd - keyStart

    if (keyLen === 4 && asciiBytesEqual(lineBytes, keyStart, keyEnd, B_KEY_TYPE)) {
      if (lineBytes[valStart] !== 0x22) return false
      const valEnd = findJsonStringEnd(lineBytes, valStart + 1, end)
      if (valEnd === -1) return false
      const verdict = classifyTopLevelEventType(lineBytes, valStart + 1, valEnd)
      if (verdict === 'searchable') return true
      if (verdict === 'ignore') return false
      sawToolCompleted = true
      if (sawIsErrorFalse) return false
      if (hasToolCompletedSignal) return true
      pos = valEnd + 1
    } else {
      const sig = evaluateToolCompletedFieldSignal(
        lineBytes,
        keyStart,
        keyEnd,
        lineBytes[valStart]!
      )
      if (sig === 'error_false') {
        sawIsErrorFalse = true
        if (sawToolCompleted) return false
      } else if (sig !== 'none') {
        hasToolCompletedSignal = true
        if (sawToolCompleted) return true
      }
      const preferSimd = end - valStart > 256 && isLargePayloadKeyLength(keyLen)
      pos = skipJsonValue(lineBytes, valStart, end, preferSimd)
      if (pos === -1) return false
    }

    pos = skipJsonWs(lineBytes, pos, end)
    if (pos < end && lineBytes[pos] === 0x2c) {
      pos += 1
      continue
    }
    return (
      pos < end &&
      lineBytes[pos] === 0x7d &&
      sawToolCompleted &&
      !sawIsErrorFalse &&
      hasToolCompletedSignal
    )
  }

  return sawToolCompleted && !sawIsErrorFalse && hasToolCompletedSignal
}

function parseJsonlLineRange(buf: Buffer, start: number, end: number): StoredSessionEvent | null {
  if (!isPotentiallySearchableJsonlLineBytes(buf, start, end)) return null
  const text = buf.toString('utf8', start, end).trim()
  if (!text) return null
  try {
    const parsed = JSON.parse(text) as StoredSessionEvent
    return parsed && typeof parsed === 'object' && typeof parsed.eventId === 'string'
      ? parsed
      : null
  } catch {
    return null
  }
}

function readNewJsonlEvents(
  messagesPath: string,
  fromOffset: number,
  fileSize: number
): { events: StoredSessionEvent[]; nextOffset: number } {
  if (fileSize <= fromOffset) {
    return { events: [], nextOffset: fromOffset }
  }

  const fd = openSync(messagesPath, 'r')
  try {
    const buffer = Buffer.allocUnsafe(
      Math.min(READ_CHUNK_BYTES, Math.max(4096, fileSize - fromOffset))
    )
    const events: StoredSessionEvent[] = []
    let carry: Buffer | null = null
    let position = fromOffset
    let remaining = fileSize - fromOffset
    let committedOffset = fromOffset

    while (remaining > 0) {
      const toRead = Math.min(remaining, buffer.length)
      const bytesRead = readSync(fd, buffer, 0, toRead, position)
      if (bytesRead <= 0) break

      let start = 0
      for (
        let nl = buffer.indexOf(0x0a, start);
        nl !== -1 && nl < bytesRead;
        nl = buffer.indexOf(0x0a, start)
      ) {
        let parsed: StoredSessionEvent | null
        if (carry) {
          const fullLine = Buffer.concat([carry, buffer.subarray(start, nl)])
          carry = null
          parsed = parseJsonlLineRange(fullLine, 0, fullLine.length)
        } else {
          parsed = parseJsonlLineRange(buffer, start, nl)
        }
        if (parsed) events.push(parsed)
        start = nl + 1
        committedOffset = position + start
      }

      if (start < bytesRead) {
        const tail = buffer.subarray(start, bytesRead)
        carry = carry ? Buffer.concat([carry, tail]) : Buffer.from(tail)
      }

      position += bytesRead
      remaining -= bytesRead
    }

    return { events, nextOffset: committedOffset }
  } finally {
    closeSync(fd)
  }
}

function resolveProjectName(
  manifest: PhiSessionManifest,
  projectsById: Map<string, ProjectLookupEntry>,
  projectsByCwd: Map<string, ProjectLookupEntry>
): { projectId: string | null; projectName: string | null } {
  if (manifest.projectId) {
    const matched = projectsById.get(manifest.projectId)
    if (matched) return { projectId: matched.id, projectName: matched.name }
  }
  if (manifest.kind === 'project') {
    const byCwd = projectsByCwd.get(manifest.cwdRealPath) ?? projectsByCwd.get(manifest.cwd)
    if (byCwd) return { projectId: byCwd.id, projectName: byCwd.name }
  }
  return { projectId: manifest.projectId ?? null, projectName: null }
}

function extractMessagesFromEvents(
  events: readonly StoredSessionEvent[],
  existingFirstMessage: string
): { messages: ExtractedSearchMessage[]; firstMessage: string } {
  const messages: ExtractedSearchMessage[] = []
  let firstMessage = existingFirstMessage
  for (const event of events) {
    const extracted = extractSearchMessageFromEvent(event)
    if (!extracted) continue
    messages.push(extracted)
    if (!firstMessage && extracted.role === 'user') {
      firstMessage = extracted.content.slice(0, 240)
    }
  }
  return { messages, firstMessage }
}

export class SearchIndexer {
  private readonly dirtySessions = new Set<string>()
  private readonly deletedSessions = new Set<string>()
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null
  private reconcileInFlight = false
  private closed = false
  private status: SearchIndexStatus = {
    state: 'ready',
    indexedSessions: 0,
    totalSessions: 0
  }

  private readonly getAgentDir: () => string
  private readonly debounceMs: number
  private readonly batchSize: number

  constructor(private readonly options: SearchIndexerOptions) {
    this.getAgentDir = options.getAgentDir ?? getPhiAgentDir
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE
  }

  getStatus(): SearchIndexStatus {
    return this.options.db.isDegraded ? { ...this.status, state: 'degraded' } : { ...this.status }
  }

  markSessionDirty(sessionId: string): void {
    if (this.closed || !sessionId) return
    this.deletedSessions.delete(sessionId)
    this.dirtySessions.add(sessionId)
    this.scheduleFlush()
  }

  markSessionDeleted(sessionId: string): void {
    if (this.closed || !sessionId) return
    this.dirtySessions.delete(sessionId)
    this.deletedSessions.add(sessionId)
    this.scheduleFlush()
  }

  private scheduleFlush(): void {
    if (this.debounceTimer || this.closed) return
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      this.flushPending()
    }, this.debounceMs)
    if (typeof this.debounceTimer.unref === 'function') {
      this.debounceTimer.unref()
    }
  }

  flushPending(): void {
    if (this.closed) return
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }

    const toDelete = [...this.deletedSessions]
    this.deletedSessions.clear()
    for (const sessionId of toDelete) {
      this.safeDeleteSession(sessionId)
    }

    const toIndex = [...this.dirtySessions]
    this.dirtySessions.clear()
    if (toIndex.length === 0) return

    const { byId, byCwd } = this.buildProjectMaps()
    for (const sessionId of toIndex) {
      this.safeIndexSession(sessionId, byId, byCwd)
    }
  }

  scheduleBackgroundReconcile(delayMs = 500): void {
    if (this.closed || this.reconcileTimer || this.reconcileInFlight) return
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null
      void this.reconcileAllAsync()
    }, delayMs)
    if (typeof this.reconcileTimer.unref === 'function') {
      this.reconcileTimer.unref()
    }
  }

  /**
   * Fast non-blocking cold-start hydration: indexes only manifest metadata (no JSONL body scan)
   * for up to `maxFastSessions` sessions so the first modal open stays instant while full-text
   * indexing runs asynchronously in background chunks.
   */
  hydrateMetadataFast(maxFastSessions = 150): void {
    if (this.closed) return
    const sessionsDir = join(this.getAgentDir(), 'sessions')
    const diskIds = existsSync(sessionsDir) ? listSessionDirIds(sessionsDir) : []
    if (diskIds.length === 0) return

    const { byId, byCwd } = this.buildProjectMaps()
    const limit = Math.min(diskIds.length, maxFastSessions)
    for (let i = 0; i < limit; i += 1) {
      this.safeIndexSession(diskIds[i]!, byId, byCwd, true)
    }
    this.status = {
      state: 'indexing',
      indexedSessions: 0,
      totalSessions: diskIds.length
    }
    this.scheduleBackgroundReconcile(0)
  }

  reconcileAllSync(): void {
    if (this.closed) return
    this.flushPending()
    const diskIds = this.listDiskSessionIds()
    const { byId, byCwd } = this.buildProjectMaps()

    this.status = { state: 'indexing', indexedSessions: 0, totalSessions: diskIds.length }
    try {
      this.pruneRemovedSessions(diskIds)
      for (let i = 0; i < diskIds.length; i += 1) {
        this.safeIndexSession(diskIds[i]!, byId, byCwd)
        this.status = {
          state: i + 1 < diskIds.length ? 'indexing' : 'ready',
          indexedSessions: i + 1,
          totalSessions: diskIds.length
        }
      }
      this.status = {
        state: this.options.db.isDegraded ? 'degraded' : 'ready',
        indexedSessions: diskIds.length,
        totalSessions: diskIds.length
      }
    } catch {
      this.status = { ...this.status, state: 'degraded', totalSessions: diskIds.length }
    }
  }

  async reconcileAllAsync(): Promise<void> {
    if (this.closed || this.reconcileInFlight) return
    this.reconcileInFlight = true
    try {
      this.flushPending()
      const diskIds = this.listDiskSessionIds()
      const { byId, byCwd } = this.buildProjectMaps()
      this.status = { state: 'indexing', indexedSessions: 0, totalSessions: diskIds.length }

      this.pruneRemovedSessions(diskIds)

      for (let i = 0; i < diskIds.length; i += this.batchSize) {
        if (this.closed) return
        const chunk = diskIds.slice(i, i + this.batchSize)
        for (const sessionId of chunk) {
          this.safeIndexSession(sessionId, byId, byCwd)
        }
        const processed = Math.min(diskIds.length, i + chunk.length)
        this.status = {
          state: processed < diskIds.length ? 'indexing' : 'ready',
          indexedSessions: processed,
          totalSessions: diskIds.length
        }
        if (processed < diskIds.length) {
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      }

      this.status = {
        state: this.options.db.isDegraded ? 'degraded' : 'ready',
        indexedSessions: diskIds.length,
        totalSessions: diskIds.length
      }
    } catch {
      this.status = { ...this.status, state: 'degraded' }
    } finally {
      this.reconcileInFlight = false
    }
  }

  private listDiskSessionIds(): readonly string[] {
    const sessionsDir = join(this.getAgentDir(), 'sessions')
    return existsSync(sessionsDir) ? listSessionDirIds(sessionsDir) : []
  }

  private pruneRemovedSessions(diskIds: readonly string[]): void {
    const diskSet = new Set(diskIds)
    for (const existingId of this.options.db.listIndexedSessionIds()) {
      if (!diskSet.has(existingId)) {
        this.safeDeleteSession(existingId)
      }
    }
  }

  private buildProjectMaps(): {
    byId: Map<string, ProjectLookupEntry>
    byCwd: Map<string, ProjectLookupEntry>
  } {
    const byId = new Map<string, ProjectLookupEntry>()
    const byCwd = new Map<string, ProjectLookupEntry>()
    for (const project of this.options.listProjects()) {
      byId.set(project.id, project)
      byCwd.set(project.workingDirectory, project)
    }
    return { byId, byCwd }
  }

  private safeDeleteSession(sessionId: string): void {
    try {
      this.options.db.deleteSession(sessionId)
    } catch {
      // Non-fatal; background reconcile will converge.
    }
  }

  private safeIndexSession(
    sessionId: string,
    projectsById: Map<string, ProjectLookupEntry>,
    projectsByCwd: Map<string, ProjectLookupEntry>,
    metadataOnly = false
  ): void {
    try {
      this.indexSingleSession(sessionId, projectsById, projectsByCwd, metadataOnly)
    } catch {
      // Skip unreadable individual session without breaking the indexer.
    }
  }

  private indexSingleSession(
    sessionId: string,
    projectsById: Map<string, ProjectLookupEntry>,
    projectsByCwd: Map<string, ProjectLookupEntry>,
    metadataOnly = false
  ): void {
    const sessionDir = join(this.getAgentDir(), 'sessions', sessionId)
    const manifestPath = join(sessionDir, 'manifest.json')
    const messagesPath = join(sessionDir, 'messages.jsonl')

    if (!existsSync(manifestPath)) {
      this.options.db.deleteSession(sessionId)
      return
    }

    const manifestMtimeMs = Math.trunc(statSync(manifestPath).mtimeMs)
    const messagesSizeBytes = existsSync(messagesPath) ? statSync(messagesPath).size : 0
    const existing = this.options.db.getSessionRow(sessionId)

    const unchanged =
      existing &&
      existing.manifestMtimeMs === manifestMtimeMs &&
      existing.messagesSizeBytes === messagesSizeBytes &&
      (metadataOnly || existing.indexedByteOffset >= messagesSizeBytes)
    if (unchanged) return

    const { manifest } = readManifestFileEntry(manifestPath, sessionId)
    const { projectId, projectName } = resolveProjectName(manifest, projectsById, projectsByCwd)

    const mustReplaceMessages =
      !existing || messagesSizeBytes < existing.indexedByteOffset || existing.indexedByteOffset < 0
    const startOffset = mustReplaceMessages ? 0 : existing.indexedByteOffset

    let messages: ExtractedSearchMessage[] = []
    let nextOffset = startOffset
    let firstMessage = existing?.firstMessage ?? ''

    if (!metadataOnly && existsSync(messagesPath) && messagesSizeBytes > startOffset) {
      const readResult = readNewJsonlEvents(messagesPath, startOffset, messagesSizeBytes)
      nextOffset = readResult.nextOffset
      const extracted = extractMessagesFromEvents(readResult.events, firstMessage)
      messages = extracted.messages
      firstMessage = extracted.firstMessage
    } else if (mustReplaceMessages) {
      nextOffset = 0
      firstMessage = ''
    }

    const persistedMessagesSize = metadataOnly
      ? mustReplaceMessages
        ? 0
        : (existing?.messagesSizeBytes ?? 0)
      : messagesSizeBytes

    const row: IndexedSessionRow = {
      sessionId: manifest.sessionId,
      sessionPath: phiOnlySessionPath(manifest.sessionId),
      projectId,
      projectName,
      title: manifest.title ?? '',
      firstMessage,
      cwd: manifest.cwd,
      status: manifest.status,
      lastActivityAt: manifest.lastActivityAt ?? manifest.updatedAt ?? manifest.createdAt,
      manifestMtimeMs,
      messagesSizeBytes: persistedMessagesSize,
      indexedByteOffset: nextOffset,
      updatedAtMs: Date.now()
    }

    this.options.db.upsertSessionAndMessages(row, messages, mustReplaceMessages)
  }

  close(): void {
    this.closed = true
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.reconcileTimer) {
      clearTimeout(this.reconcileTimer)
      this.reconcileTimer = null
    }
  }
}
