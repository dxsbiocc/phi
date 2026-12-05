import { createReadStream } from 'node:fs'
import { createGunzip } from 'node:zlib'

const STREAM_CHUNK_BYTES = 64 * 1024
const MAX_LOGICAL_RECORD_CHARS = 8 * 1024 * 1024

/** Parse one complete, consistently quoted CSV/TSV record. Reject ambiguous/malformed quotes. */
export function splitDelimitedLine(line: string, delimiter: string): string[] {
  if (!line.includes('"')) return line.split(delimiter)
  const fields: string[] = []
  let current = ''
  let state: 'start' | 'unquoted' | 'quoted' | 'closed' = 'start'
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (state === 'quoted') {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"'
          i += 1
        } else state = 'closed'
      } else current += ch
      continue
    }
    if (ch === delimiter) {
      fields.push(current)
      current = ''
      state = 'start'
    } else if (state === 'closed') {
      throw new Error('Unexpected character following closed quoted field')
    } else if (ch === '"') {
      if (state !== 'start') throw new Error('Unexpected quote in unquoted field')
      state = 'quoted'
    } else {
      current += ch
      state = 'unquoted'
    }
  }
  if (state === 'quoted') throw new Error('Unterminated quoted field')
  fields.push(current)
  return fields
}

export function inferDelimiter(
  filePath: string,
  firstLine: string,
  explicit?: ',' | '\t'
): ',' | '\t' {
  if (explicit === ',' || explicit === '\t') return explicit
  const lower = filePath.toLowerCase().replace(/\.gz$/, '')
  if (lower.endsWith('.tsv')) return '\t'
  if (lower.endsWith('.csv')) return ','
  const countFields = (delimiter: ',' | '\t'): number => {
    try {
      return splitDelimitedLine(firstLine, delimiter).length
    } catch {
      return 0
    }
  }
  const tabs = countFields('\t')
  const commas = countFields(',')
  return tabs > 0 && tabs >= commas && (tabs > 1 || commas === 0) ? '\t' : ','
}

/**
 * Split text into complete logical records across chunk boundaries. Quote parity
 * keeps line breaks inside quoted fields. The field parser above subsequently
 * rejects malformed quote placement. A bounded record prevents unbounded buffers.
 */
function logicalRecordReader(onLine: (line: string, lineIndex: number) => boolean | void): {
  feed(chunk: string): boolean
  finish(): void
} {
  let record = ''
  let quoted = false
  let lineIndex = 0
  let stopped = false
  const append = (part: string): void => {
    if (record.length + part.length > MAX_LOGICAL_RECORD_CHARS) {
      throw new Error('Delimited logical record exceeds the 8 Mi-character inspection limit')
    }
    record += part
  }
  const emit = (): boolean => {
    const cleaned = (lineIndex === 0 ? record.replace(/^\uFEFF/, '') : record).replace(/\r$/, '')
    record = ''
    // An all-delimiter record (e.g. a TSV row containing only tabs) is data.
    if (cleaned.length === 0) return true
    const keepGoing = onLine(cleaned, lineIndex++)
    if (keepGoing === false) stopped = true
    return !stopped
  }
  return {
    feed(chunk: string): boolean {
      if (stopped) return false
      let start = 0
      for (let i = 0; i < chunk.length; i += 1) {
        const ch = chunk[i]
        if (ch === '"') quoted = !quoted
        else if (ch === '\n' && !quoted) {
          append(chunk.slice(start, i))
          if (!emit()) return false
          start = i + 1
        }
      }
      append(chunk.slice(start))
      return true
    },
    finish(): void {
      if (stopped) return
      if (quoted) throw new Error('Unterminated quoted field at end of table')
      if (record.length > 0) emit()
    }
  }
}

/** Same parser for bounded in-memory metric snapshots and local streamed inspection. */
export function parseLogicalLines(text: string): string[] {
  const records: string[] = []
  const parser = logicalRecordReader((record) => {
    records.push(record)
  })
  parser.feed(text)
  parser.finish()
  return records
}

export function assertRecordWidth(
  cells: readonly string[],
  expected: number,
  logicalIndex: number
): void {
  if (cells.length !== expected) {
    throw new Error(
      `Inconsistent table width at logical record ${logicalIndex + 1}: expected ${expected} fields, observed ${cells.length}. Explicitly include row ID headers and repair irregular records before inspection.`
    )
  }
}

export function assertUniqueHeaders(headers: readonly string[]): void {
  if (new Set(headers).size !== headers.length) {
    throw new Error('Ambiguous duplicate column names in table header')
  }
}

/** Accept only finite decimal/scientific notation, never missing cells as zero. */
export function parseFiniteDecimal(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) return undefined
  const value = Number(trimmed)
  return Number.isFinite(value) ? value : undefined
}

export async function streamLogicalLines(
  realPath: string,
  compressed: boolean,
  signal: AbortSignal,
  onLine: (line: string, lineIndex: number) => boolean | void
): Promise<void> {
  await new Promise<void>((resolveDone, rejectDone) => {
    const fileStream = createReadStream(realPath, { highWaterMark: STREAM_CHUNK_BYTES })
    const gunzip = compressed ? createGunzip() : null
    const source = gunzip ? fileStream.pipe(gunzip) : fileStream
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const parser = logicalRecordReader(onLine)
    let finished = false

    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort)
      fileStream.destroy()
      gunzip?.destroy()
    }
    const fail = (err: unknown): void => {
      if (finished) return
      finished = true
      cleanup()
      rejectDone(err instanceof Error ? err : new Error(String(err)))
    }
    const succeed = (): void => {
      if (finished) return
      finished = true
      cleanup()
      resolveDone()
    }
    const onAbort = (): void => {
      fail(signal.reason ?? new Error('Dataset inspection aborted'))
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })

    fileStream.on('error', fail)
    gunzip?.on('error', fail)

    source.on('data', (chunk: Buffer) => {
      if (finished) return
      try {
        if (!parser.feed(decoder.decode(chunk, { stream: true }))) succeed()
      } catch (err) {
        fail(err)
      }
    })

    source.on('end', () => {
      if (finished) return
      try {
        parser.feed(decoder.decode())
        parser.finish()
        succeed()
      } catch (err) {
        fail(err)
      }
    })
  })
}
