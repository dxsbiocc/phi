import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync, truncateSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { writeAppLog } from '../app-logger'
import { manifestStatEquals, statManifestFile, type ManifestStatStamp } from './manifest-cache'
import type { StoredSessionEvent } from './session-store'

const READ_CHUNK_BYTES = 64 * 1024

/** Phi's writer always terminates records with a newline. Be conservative:
 * only an unterminated object whose JSON parser actually reached EOF is torn. */
function isTornTail(line: string, error: unknown): boolean {
  if (!line.trimStart().startsWith('{') || !(error instanceof SyntaxError)) return false
  if (error.message === 'Unexpected end of JSON input') return true
  const position = / at position (\d+) \(line \d+ column \d+\)$/.exec(error.message)
  return position !== null && Number(position[1]) === line.length
}

function parseEventLine(
  line: string,
  sessionId: string,
  unterminated = false
): StoredSessionEvent | undefined {
  // App-owned JSONL starts with an object, so do not trim or allocate a second
  // string on every normal record. Keep the old whitespace/legacy semantics.
  if (line[0] !== '{' && line.trim().length === 0) return undefined
  try {
    return JSON.parse(line) as StoredSessionEvent
  } catch (error) {
    if (!unterminated || !isTornTail(line, error)) throw error
    // The next append will quarantine the incomplete bytes before truncating.
    // Until then, the caller can still recover all complete records.
    writeAppLog({
      level: 'warn',
      event: 'session_event_log_torn_tail',
      sessionId,
      metadata: { bytes: Buffer.byteLength(line) }
    })
    return undefined
  }
}

/** Parse a file snapshot one record at a time. Keep only the read window plus
 * the longest pending record; do not allocate the whole log or split string.
 * Complete consumption validates every line; early return closes the file. */
export function iterateSessionEventLog(
  path: string,
  sessionId: string
): IterableIterator<StoredSessionEvent> {
  return scanSessionEventLog(path, sessionId, false)
}

/** Byte offsets let a validated snapshot reread just one page. Range endpoints
 * must already be known record boundaries, never supplied directly by callers. */
export function iterateSessionEventLogRecords(
  path: string,
  sessionId: string,
  range?: { start: bigint; end: bigint },
  onChunk?: (bytes: Buffer) => void
): IterableIterator<SessionEventLogRecord> {
  return scanSessionEventLog(path, sessionId, true, range, onChunk)
}

interface SessionEventLogRecord {
  event: StoredSessionEvent
  start: number
  end: number
}

function scanSessionEventLog(
  path: string,
  sessionId: string,
  indexed: false
): IterableIterator<StoredSessionEvent>
function scanSessionEventLog(
  path: string,
  sessionId: string,
  indexed: true,
  range?: { start: bigint; end: bigint },
  onChunk?: (bytes: Buffer) => void
): IterableIterator<SessionEventLogRecord>
function* scanSessionEventLog(
  path: string,
  sessionId: string,
  indexed: boolean,
  range?: { start: bigint; end: bigint },
  onChunk?: (bytes: Buffer) => void
): IterableIterator<StoredSessionEvent | SessionEventLogRecord> {
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  try {
    const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES)
    const size = fstatSync(fd, { bigint: true }).size
    let position = range?.start ?? 0n
    const endPosition = range?.end ?? size
    if (position < 0n || position > endPosition || endPosition > size) {
      throw new Error('Session history range changed while reading')
    }
    // Indexed offsets must round-trip exactly. Ordinary history traversal still
    // uses bigint positions, including files beyond the paged index's range.
    if (indexed && endPosition > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Session history exceeds indexed offset range')
    }
    let lineStart = indexed ? Number(position) : 0
    let fragments: Buffer[] = []
    while (position < endPosition) {
      const remaining = endPosition - position
      const length = Number(remaining < BigInt(buffer.length) ? remaining : BigInt(buffer.length))
      const count = readSync(fd, buffer, 0, length, range ? position : null)
      if (count === 0) throw new Error('Session history changed while reading')
      const bytes = buffer.subarray(0, count)
      onChunk?.(bytes)
      const chunkStart = indexed ? Number(position) : 0
      let start = 0
      for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
        const line = fragments.length
          ? Buffer.concat([...fragments, bytes.subarray(start, end)]).toString('utf-8')
          : bytes.toString('utf-8', start, end)
        fragments = []
        start = end + 1
        const event = parseEventLine(line, sessionId)
        if (indexed) {
          const lineEnd = chunkStart + start
          if (event !== undefined) yield { event, start: lineStart, end: lineEnd }
          lineStart = lineEnd
        } else if (event !== undefined) {
          yield event
        }
      }
      if (start < count) fragments.push(Buffer.from(bytes.subarray(start)))
      position += BigInt(count)
    }
    if (fragments.length) {
      if (range) throw new Error('Session history range is not a complete record')
      const event = parseEventLine(Buffer.concat(fragments).toString('utf-8'), sessionId, true)
      if (event !== undefined) {
        yield indexed ? { event, start: lineStart, end: Number(endPosition) } : event
      }
    }
  } finally {
    closeSync(fd)
  }
}

/** Verify the original immutable byte prefix after a trusted app append. File
 * metadata alone cannot distinguish an append from a concurrent same-size rewrite. */
export function digestSessionEventLogPrefix(
  path: string,
  length: bigint,
  range: { start: bigint; end: bigint }
): { digest: string; rangeDigest: string } {
  const fd = openSync(path, 'r')
  try {
    if (
      length < 0n ||
      length > fstatSync(fd, { bigint: true }).size ||
      range.start < 0n ||
      range.start > range.end ||
      range.end > length
    ) {
      throw new Error('Session history prefix changed while reading')
    }
    const buffer = Buffer.allocUnsafe(256 * 1024)
    const hash = createHash('sha256')
    const rangeHash = createHash('sha256')
    let remaining = length
    while (remaining > 0n) {
      const requested = Number(
        remaining < BigInt(buffer.length) ? remaining : BigInt(buffer.length)
      )
      const count = readSync(fd, buffer, 0, requested, null)
      if (count === 0) throw new Error('Session history prefix changed while reading')
      const bytes = buffer.subarray(0, count)
      hash.update(bytes)
      const position = length - remaining
      const end = position + BigInt(count)
      if (position < range.end && end > range.start) {
        const startOffset = range.start > position ? Number(range.start - position) : 0
        const endOffset = range.end < end ? Number(range.end - position) : count
        rangeHash.update(bytes.subarray(startOffset, endOffset))
      }
      remaining -= BigInt(count)
    }
    return { digest: hash.digest('hex'), rangeDigest: rangeHash.digest('hex') }
  } finally {
    closeSync(fd)
  }
}

function readUnterminatedTail(fd: number, size: bigint): { start: bigint; tail: Buffer } {
  const fragments: Buffer[] = []
  const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES)
  let position = size
  while (position > 0n) {
    const length = Number(position < BigInt(buffer.length) ? position : BigInt(buffer.length))
    position -= BigInt(length)
    if (readSync(fd, buffer, 0, length, position) !== length) {
      throw new Error('Session history changed while checking append boundary')
    }
    const bytes = buffer.subarray(0, length)
    const separator = bytes.lastIndexOf(10)
    fragments.push(Buffer.from(bytes.subarray(separator + 1)))
    if (separator !== -1) {
      position += BigInt(separator + 1)
      break
    }
  }
  return { start: position, tail: Buffer.concat(fragments.reverse()) }
}

/** Validate a previously unobserved append boundary. Read backward only to
 * the last newline when the final record is unterminated. */
export function recoverSessionEventAppendBoundary(
  path: string,
  expected: ManifestStatStamp,
  sessionId: string
): { separator: string; repaired: boolean } {
  const { size } = expected
  const clean = { separator: '', repaired: false }
  if (size === 0n) return clean
  const byte = Buffer.allocUnsafe(1)
  const fd = openSync(path, 'r')
  let tailRecord: { start: bigint; tail: Buffer }
  try {
    if (readSync(fd, byte, 0, 1, size - 1n) !== 1) {
      throw new Error('Session history changed while checking append boundary')
    }
    if (byte[0] === 10) return clean
    tailRecord = readUnterminatedTail(fd, size)
  } finally {
    closeSync(fd)
  }

  if (!manifestStatEquals(statManifestFile(path), expected)) {
    throw new Error('Session history changed while checking append boundary')
  }
  const { start, tail } = tailRecord
  const line = tail.toString('utf-8')
  if (!line.trim()) return { separator: '\n', repaired: false }
  try {
    JSON.parse(line)
    // Complete final record with a missing LF: preserve every byte.
    return { separator: '\n', repaired: false }
  } catch (error) {
    if (!isTornTail(line, error)) throw error
  }

  // Preserve the incomplete bytes first. If quarantine cannot be written, fail
  // the append rather than touching the original history.
  const recoveryPath = `${path}.torn-tail-${randomUUID()}`
  writeFileSync(recoveryPath, tail, { flag: 'wx', mode: 0o600, flush: true })
  if (!manifestStatEquals(statManifestFile(path), expected)) {
    throw new Error('Session history changed while preparing torn-tail recovery')
  }
  if (start > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error('Session history too large to repair')
  truncateSync(path, Number(start))
  writeAppLog({
    level: 'warn',
    event: 'session_event_log_tail_recovered',
    sessionId,
    metadata: { bytes: tail.length, recoveryFile: basename(recoveryPath) }
  })
  return { separator: '', repaired: true }
}
