import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SearchMessageRole } from '../../../shared/searchTypes'
import type { ExtractedSearchMessage } from './event-text-extractor'

const SEARCH_SCHEMA_VERSION = '1'
const MAX_INLINE_SESSION_IDS = 400

export interface IndexedSessionRow {
  sessionId: string
  sessionPath: string
  projectId: string | null
  projectName: string | null
  title: string
  firstMessage: string
  cwd: string
  status: string
  lastActivityAt: string
  manifestMtimeMs: number
  messagesSizeBytes: number
  indexedByteOffset: number
  updatedAtMs: number
}

export interface MessageFtsMatchRow {
  eventId: string
  sessionId: string
  role: SearchMessageRole
  createdAt: string
  content: string
  rank: number
}

export interface MessageSearchFilter {
  roleFilter?: SearchMessageRole | null
  projectId?: string | null
  allowedSessionIds?: readonly string[] | null
  limit?: number
}

function escapeFtsPhrase(token: string): string {
  return `"${token.replace(/"/g, '""')}"`
}

function escapeLikePattern(token: string): string {
  return token.replace(/[\\%_]/g, '\\$&')
}

function removeSqliteFiles(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    const file = `${dbPath}${suffix}`
    if (existsSync(file)) {
      try {
        rmSync(file, { force: true })
      } catch {
        // Ignore cleanup failures; reopen will report if fatal.
      }
    }
  }
}

function mapIndexedSessionRow(row: Record<string, unknown>): IndexedSessionRow {
  return {
    sessionId: String(row.session_id),
    sessionPath: String(row.session_path),
    projectId: typeof row.project_id === 'string' ? row.project_id : null,
    projectName: typeof row.project_name === 'string' ? row.project_name : null,
    title: String(row.title ?? ''),
    firstMessage: String(row.first_message ?? ''),
    cwd: String(row.cwd ?? ''),
    status: String(row.status ?? 'idle'),
    lastActivityAt: String(row.last_activity_at ?? ''),
    manifestMtimeMs: Number(row.manifest_mtime_ms ?? 0),
    messagesSizeBytes: Number(row.messages_size_bytes ?? 0),
    indexedByteOffset: Number(row.indexed_byte_offset ?? 0),
    updatedAtMs: Number(row.updated_at_ms ?? 0)
  }
}

export class SearchDatabase {
  private db: DatabaseSync | null = null
  private corruptedFallback = false

  constructor(private readonly dbPath: string) {}

  get isDegraded(): boolean {
    return this.corruptedFallback
  }

  private ensureOpen(): DatabaseSync {
    if (this.db) return this.db
    mkdirSync(dirname(this.dbPath), { recursive: true })
    try {
      this.db = this.openAndInitialize()
      this.corruptedFallback = false
      return this.db
    } catch {
      this.close()
      removeSqliteFiles(this.dbPath)
      try {
        this.db = this.openAndInitialize()
        this.corruptedFallback = false
        return this.db
      } catch (retryError) {
        this.corruptedFallback = true
        throw retryError
      }
    }
  }

  private openAndInitialize(): DatabaseSync {
    const db = new DatabaseSync(this.dbPath)
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS search_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)

    const row = db.prepare(`SELECT value FROM search_meta WHERE key = 'schema_version'`).get() as
      { value?: string } | undefined

    if (row?.value && row.value !== SEARCH_SCHEMA_VERSION) {
      db.close()
      removeSqliteFiles(this.dbPath)
      return this.openAndInitialize()
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS indexed_sessions (
        session_id TEXT PRIMARY KEY,
        session_path TEXT NOT NULL,
        project_id TEXT,
        project_name TEXT,
        title TEXT NOT NULL,
        first_message TEXT NOT NULL,
        cwd TEXT NOT NULL,
        status TEXT NOT NULL,
        last_activity_at TEXT NOT NULL,
        manifest_mtime_ms INTEGER NOT NULL,
        messages_size_bytes INTEGER NOT NULL,
        indexed_byte_offset INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_indexed_sessions_activity
        ON indexed_sessions(last_activity_at DESC);
      CREATE INDEX IF NOT EXISTS idx_indexed_sessions_project
        ON indexed_sessions(project_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
        session_id UNINDEXED,
        title,
        project_name,
        first_message,
        cwd,
        tokenize = 'trigram'
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        event_id UNINDEXED,
        session_id UNINDEXED,
        role UNINDEXED,
        created_at UNINDEXED,
        content,
        tokenize = 'trigram'
      );
    `)

    if (!row?.value) {
      db.prepare(
        `INSERT OR REPLACE INTO search_meta (key, value) VALUES ('schema_version', ?)`
      ).run(SEARCH_SCHEMA_VERSION)
    }

    return db
  }

  getSessionRow(sessionId: string): IndexedSessionRow | null {
    const db = this.ensureOpen()
    const row = db
      .prepare(
        `SELECT session_id, session_path, project_id, project_name, title, first_message,
                cwd, status, last_activity_at, manifest_mtime_ms, messages_size_bytes,
                indexed_byte_offset, updated_at_ms
         FROM indexed_sessions
         WHERE session_id = ?`
      )
      .get(sessionId) as Record<string, unknown> | undefined
    return row ? mapIndexedSessionRow(row) : null
  }

  listAllSessions(): IndexedSessionRow[] {
    const db = this.ensureOpen()
    const rows = db
      .prepare(
        `SELECT session_id, session_path, project_id, project_name, title, first_message,
                cwd, status, last_activity_at, manifest_mtime_ms, messages_size_bytes,
                indexed_byte_offset, updated_at_ms
         FROM indexed_sessions
         ORDER BY last_activity_at DESC`
      )
      .all() as Record<string, unknown>[]
    return rows.map(mapIndexedSessionRow)
  }

  listIndexedSessionIds(): string[] {
    const db = this.ensureOpen()
    const rows = db.prepare(`SELECT session_id FROM indexed_sessions`).all() as Array<{
      session_id: string
    }>
    return rows.map((row) => row.session_id)
  }

  upsertSessionAndMessages(
    session: IndexedSessionRow,
    messages: readonly ExtractedSearchMessage[],
    replaceAllMessages: boolean
  ): void {
    const db = this.ensureOpen()
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare(
        `INSERT OR REPLACE INTO indexed_sessions (
           session_id, session_path, project_id, project_name, title, first_message,
           cwd, status, last_activity_at, manifest_mtime_ms, messages_size_bytes,
           indexed_byte_offset, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        session.sessionId,
        session.sessionPath,
        session.projectId,
        session.projectName,
        session.title,
        session.firstMessage,
        session.cwd,
        session.status,
        session.lastActivityAt,
        session.manifestMtimeMs,
        session.messagesSizeBytes,
        session.indexedByteOffset,
        session.updatedAtMs
      )

      db.prepare(`DELETE FROM sessions_fts WHERE session_id = ?`).run(session.sessionId)
      db.prepare(
        `INSERT INTO sessions_fts (session_id, title, project_name, first_message, cwd)
         VALUES (?, ?, ?, ?, ?)`
      ).run(
        session.sessionId,
        session.title,
        session.projectName ?? '',
        session.firstMessage,
        session.cwd
      )

      if (replaceAllMessages) {
        db.prepare(`DELETE FROM messages_fts WHERE session_id = ?`).run(session.sessionId)
      }

      if (messages.length > 0) {
        const deleteExistingEvent = replaceAllMessages
          ? null
          : db.prepare(`DELETE FROM messages_fts WHERE session_id = ? AND event_id = ?`)
        const insertMessage = db.prepare(
          `INSERT INTO messages_fts (event_id, session_id, role, created_at, content)
           VALUES (?, ?, ?, ?, ?)`
        )
        const seenEventIds = new Set<string>()
        for (const msg of messages) {
          if (seenEventIds.has(msg.eventId)) continue
          seenEventIds.add(msg.eventId)
          if (deleteExistingEvent) {
            deleteExistingEvent.run(msg.sessionId, msg.eventId)
          }
          insertMessage.run(msg.eventId, msg.sessionId, msg.role, msg.createdAt, msg.content)
        }
      }

      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Ignore rollback failure.
      }
      throw error
    }
  }

  deleteSession(sessionId: string): void {
    const db = this.ensureOpen()
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare(`DELETE FROM indexed_sessions WHERE session_id = ?`).run(sessionId)
      db.prepare(`DELETE FROM sessions_fts WHERE session_id = ?`).run(sessionId)
      db.prepare(`DELETE FROM messages_fts WHERE session_id = ?`).run(sessionId)
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Ignore rollback failure.
      }
      throw error
    }
  }

  /**
   * Searches message bodies using FTS5 trigram for tokens >= 3 chars,
   * and bounded LIKE filtering for 1-2 char tokens (e.g. 2-char CJK queries).
   * Uses a subquery for projectId and avoids exceeding SQLite's variable limit.
   */
  searchMessages(
    terms: readonly string[],
    phrases: readonly string[],
    options: MessageSearchFilter = {}
  ): MessageFtsMatchRow[] {
    const tokens = [...phrases, ...terms].filter((token) => token.length > 0)
    if (tokens.length === 0) return []

    const db = this.ensureOpen()
    const limit = Math.max(1, Math.min(options.limit ?? 250, 500))
    const trigramTokens = tokens.filter((token) => token.length >= 3)
    const shortTokens = tokens.filter((token) => token.length < 3)

    const whereClauses: string[] = []
    const params: (string | number)[] = []

    if (trigramTokens.length > 0) {
      whereClauses.push(`messages_fts MATCH ?`)
      params.push(trigramTokens.map(escapeFtsPhrase).join(' AND '))
    }
    for (const shortToken of shortTokens) {
      whereClauses.push(`lower(content) LIKE ? ESCAPE '\\'`)
      params.push(`%${escapeLikePattern(shortToken)}%`)
    }
    if (options.roleFilter) {
      whereClauses.push(`role = ?`)
      params.push(options.roleFilter)
    }
    if (options.projectId) {
      whereClauses.push(
        `session_id IN (SELECT session_id FROM indexed_sessions WHERE project_id = ?)`
      )
      params.push(options.projectId)
    }

    const allowedIds = options.allowedSessionIds
    const filterInJs = Boolean(allowedIds && allowedIds.length > MAX_INLINE_SESSION_IDS)
    if (allowedIds && allowedIds.length > 0 && !filterInJs) {
      const placeholders = allowedIds.map(() => '?').join(', ')
      whereClauses.push(`session_id IN (${placeholders})`)
      params.push(...allowedIds)
    }

    const rankExpr = trigramTokens.length > 0 ? 'bm25(messages_fts)' : '0.0'
    const orderBy = trigramTokens.length > 0 ? 'rank ASC, created_at DESC' : 'created_at DESC'
    const sqlLimit = filterInJs ? Math.min(limit * 3, 1500) : limit
    const sql = `
      SELECT event_id, session_id, role, created_at, content, ${rankExpr} AS rank
      FROM messages_fts
      WHERE ${whereClauses.join(' AND ')}
      ORDER BY ${orderBy}
      LIMIT ?
    `
    params.push(sqlLimit)

    const rows = db.prepare(sql).all(...params) as Array<{
      event_id: string
      session_id: string
      role: SearchMessageRole
      created_at: string
      content: string
      rank: number
    }>

    const allowedSet = filterInJs && allowedIds ? new Set(allowedIds) : null
    const results: MessageFtsMatchRow[] = []
    for (const row of rows) {
      if (allowedSet && !allowedSet.has(row.session_id)) continue
      results.push({
        eventId: row.event_id,
        sessionId: row.session_id,
        role: row.role,
        createdAt: row.created_at,
        content: row.content,
        rank: Number.isFinite(row.rank) ? row.rank : 0
      })
      if (results.length >= limit) break
    }
    return results
  }

  close(): void {
    if (this.db) {
      try {
        this.db.close()
      } catch {
        // Ignore close errors.
      }
      this.db = null
    }
  }
}
