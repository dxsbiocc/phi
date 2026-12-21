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

function parseJsonlLine(line: string): StoredSessionEvent | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as StoredSessionEvent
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
    const chunks: Buffer[] = []
    let position = fromOffset
    let remaining = fileSize - fromOffset

    while (remaining > 0) {
      const length = Math.min(remaining, READ_CHUNK_BYTES)
      const buf = Buffer.allocUnsafe(length)
      const bytesRead = readSync(fd, buf, 0, length, position)
      if (bytesRead <= 0) break
      chunks.push(bytesRead === length ? buf : buf.subarray(0, bytesRead))
      position += bytesRead
      remaining -= bytesRead
    }

    const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
    const lastNewline = combined.lastIndexOf(0x0a)
    if (lastNewline === -1) {
      return { events: [], nextOffset: fromOffset }
    }

    const completeSlice = combined.subarray(0, lastNewline + 1)
    const events: StoredSessionEvent[] = []
    for (const line of completeSlice.toString('utf8').split('\n')) {
      const parsed = parseJsonlLine(line)
      if (parsed) events.push(parsed)
    }
    return { events, nextOffset: fromOffset + completeSlice.length }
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
      this.safeIndexSession(diskIds[i], byId, byCwd, true)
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
        this.safeIndexSession(diskIds[i], byId, byCwd)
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
      messagesSizeBytes: metadataOnly ? 0 : messagesSizeBytes,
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
