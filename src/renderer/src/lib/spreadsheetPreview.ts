import type { FilePreview } from '../types'

export type SpreadsheetFormat = 'csv' | 'tsv'

export type SpreadsheetPreviewModel = {
  format: SpreadsheetFormat
  rows: string[][]
  columnCount: number
  rowsTruncated: boolean
  columnsTruncated: boolean
}

const SPREADSHEET_ROW_LIMIT = 250
const SPREADSHEET_COLUMN_LIMIT = 60

export function spreadsheetFormatForPath(path: string): SpreadsheetFormat | null {
  const name = path.split(/[\\/]/).pop()?.toLowerCase() ?? path.toLowerCase()
  if (name.endsWith('.csv')) return 'csv'
  if (name.endsWith('.tsv') || name.endsWith('.tab')) return 'tsv'
  return null
}

function spreadsheetDelimiter(format: SpreadsheetFormat): string {
  return format === 'tsv' ? '\t' : ','
}

function advancePastEol(text: string, eolPos: number): number {
  return text.charCodeAt(eolPos) === 13 && text.charCodeAt(eolPos + 1) === 10
    ? eolPos + 2
    : eolPos + 1
}

function advancePastQuotedField(text: string, afterOpenQuote: number): number {
  const len = text.length
  let pos = afterOpenQuote
  while (pos < len) {
    const q = text.indexOf('"', pos)
    if (q === -1) return len
    if (text.charCodeAt(q + 1) === 34) {
      pos = q + 2
      continue
    }
    return q + 1
  }
  return len
}

function skipFieldInRowTail(
  text: string,
  start: number,
  delimCode: number
): { pos: number; endedRow: boolean } {
  const len = text.length
  let pos = text.charCodeAt(start) === 34 ? advancePastQuotedField(text, start + 1) : start
  while (pos < len) {
    const ch = text.charCodeAt(pos)
    if (ch === delimCode) return { pos: pos + 1, endedRow: false }
    if (ch === 10 || ch === 13) return { pos: advancePastEol(text, pos), endedRow: true }
    pos += 1
  }
  return { pos: len, endedRow: true }
}

function skipRestOfRowGeneral(
  text: string,
  start: number,
  delimCode: number,
  hasLf: boolean
): number {
  const len = text.length
  const eolSearch = hasLf ? text.indexOf('\n', start) : text.indexOf('\r', start)
  const lineWindow = eolSearch === -1 ? text.slice(start) : text.slice(start, eolSearch)
  const crRel = hasLf ? lineWindow.indexOf('\r') : -1
  if (eolSearch === -1 && crRel === -1) return len
  const eol = crRel !== -1 ? start + crRel : eolSearch
  const quoteWindow = crRel !== -1 ? lineWindow.slice(0, crRel) : lineWindow
  if (quoteWindow.indexOf('"') === -1) {
    return advancePastEol(text, eol)
  }

  let pos = start
  while (pos < len) {
    const skipped = skipFieldInRowTail(text, pos, delimCode)
    pos = skipped.pos
    if (skipped.endedRow) return pos
  }
  return len
}

function readTrailingAfterClosingQuote(
  text: string,
  afterQuote: number,
  delimCode: number
): { tail: string; nextPos: number } {
  const len = text.length
  if (afterQuote >= len) return { tail: '', nextPos: len }
  const first = text.charCodeAt(afterQuote)
  if (first === delimCode || first === 10 || first === 13) {
    return { tail: '', nextPos: afterQuote }
  }
  let pos = afterQuote + 1
  while (pos < len) {
    const ch = text.charCodeAt(pos)
    if (ch === delimCode || ch === 10 || ch === 13) break
    pos += 1
  }
  return { tail: text.slice(afterQuote, pos), nextPos: pos }
}

function readQuotedCell(
  text: string,
  afterOpenQuote: number,
  delimCode: number
): { cell: string; nextPos: number } {
  const len = text.length
  let pos = afterOpenQuote
  let segStart = pos
  let cell = ''
  let hasEscapes = false

  while (pos < len) {
    const q = text.indexOf('"', pos)
    if (q === -1) {
      return {
        cell: hasEscapes ? cell + text.slice(segStart) : text.slice(segStart),
        nextPos: len
      }
    }
    if (text.charCodeAt(q + 1) === 34) {
      cell += text.slice(segStart, q + 1)
      hasEscapes = true
      pos = q + 2
      segStart = pos
      continue
    }
    const base = hasEscapes ? cell + text.slice(segStart, q) : text.slice(segStart, q)
    const trailing = readTrailingAfterClosingQuote(text, q + 1, delimCode)
    return {
      cell: trailing.tail ? base + trailing.tail : base,
      nextPos: trailing.nextPos
    }
  }
  return { cell, nextPos: len }
}

function readUnquotedCell(
  text: string,
  start: number,
  delimCode: number
): { cell: string; nextPos: number } {
  const len = text.length
  let pos = start
  while (pos < len) {
    const ch = text.charCodeAt(pos)
    if (ch === delimCode || ch === 10 || ch === 13) break
    pos += 1
  }
  return { cell: pos === start ? '' : text.slice(start, pos), nextPos: pos }
}

/**
 * Parses up to `colLimit` cells from an L1-cache-resident, quote-free single-line slice.
 */
function parseCleanLinePrefix(line: string, delimiter: string, colLimit: number): string[] {
  const lineLen = line.length
  const prealloc = colLimit <= 64 ? colLimit : 16
  const row = new Array<string>(prealloc)
  let count = 0
  let cellStart = 0
  while (count < colLimit) {
    const nextDelim = line.indexOf(delimiter, cellStart)
    if (nextDelim === -1) {
      row[count] = cellStart === 0 ? line : cellStart === lineLen ? '' : line.slice(cellStart)
      count += 1
      row.length = count
      return row
    }
    row[count] = cellStart === nextDelim ? '' : line.slice(cellStart, nextDelim)
    count += 1
    cellStart = nextDelim + 1
  }
  row.length = count
  return row
}

export function parseDelimitedText(
  text: string,
  delimiter: string,
  maxRows?: number,
  maxColumns?: number
): string[][] {
  const len = text.length
  let pos = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0
  if (pos >= len) return []

  const rowLimit = maxRows !== undefined && maxRows > 0 ? maxRows : Number.POSITIVE_INFINITY
  const colLimit =
    maxColumns !== undefined && maxColumns > 0 ? maxColumns : Number.POSITIVE_INFINITY
  const delimCode = delimiter.charCodeAt(0)
  const rows: string[][] = []
  let row: string[] = []
  let atFieldStartAfterDelim = false
  let hasLf = true

  while (pos < len) {
    // L1-cache-resident per-row fast path: find `\n` (or `\r` for CR-only files) once,
    // inspect the hot row slice for `"` and stray `\r` while still in L1D cache,
    // and extract only the first `colLimit` cells.
    if (row.length === 0) {
      let eol = hasLf ? text.indexOf('\n', pos) : text.indexOf('\r', pos)
      if (hasLf && eol === -1) {
        const cr = text.indexOf('\r', pos)
        if (cr !== -1 && cr < len - 1) {
          hasLf = false
          eol = cr
        }
      }
      const rawLineEnd = eol === -1 ? len : eol
      const cleanEnd =
        hasLf && rawLineEnd > pos && text.charCodeAt(rawLineEnd - 1) === 13
          ? rawLineEnd - 1
          : rawLineEnd
      const lineSlice = text.slice(pos, cleanEnd)
      if (lineSlice.indexOf('"') === -1 && (!hasLf || lineSlice.indexOf('\r') === -1)) {
        rows.push(parseCleanLinePrefix(lineSlice, delimiter, colLimit))
        pos = eol === -1 ? len : eol + 1
        if (rows.length >= rowLimit) return rows
        continue
      }
    }

    const parsed =
      text.charCodeAt(pos) === 34
        ? readQuotedCell(text, pos + 1, delimCode)
        : readUnquotedCell(text, pos, delimCode)
    row.push(parsed.cell)
    pos = parsed.nextPos

    if (pos >= len) {
      atFieldStartAfterDelim = false
      break
    }

    if (text.charCodeAt(pos) === delimCode) {
      pos += 1
      if (row.length < colLimit) {
        atFieldStartAfterDelim = true
        continue
      }
      pos = skipRestOfRowGeneral(text, pos, delimCode, hasLf)
    } else {
      pos = advancePastEol(text, pos)
    }

    rows.push(row)
    row = []
    atFieldStartAfterDelim = false
    if (rows.length >= rowLimit) return rows
  }

  if (atFieldStartAfterDelim && row.length < colLimit) row.push('')
  if (row.length > 0 && rows.length < rowLimit) rows.push(row)
  return rows
}

export function spreadsheetColumnLabel(index: number): string {
  let value = index + 1
  let label = ''
  while (value > 0) {
    const remainder = (value - 1) % 26
    label = String.fromCharCode(65 + remainder) + label
    value = Math.floor((value - 1) / 26)
  }
  return label
}

export function spreadsheetPreviewModel(
  file: Extract<FilePreview, { kind: 'text' }>
): SpreadsheetPreviewModel | null {
  const format = spreadsheetFormatForPath(file.path)
  if (!format) return null

  const parsedRows = parseDelimitedText(
    file.content,
    spreadsheetDelimiter(format),
    SPREADSHEET_ROW_LIMIT + 1,
    SPREADSHEET_COLUMN_LIMIT + 1
  )
  const rowsTruncated = parsedRows.length > SPREADSHEET_ROW_LIMIT
  if (rowsTruncated) parsedRows.length = SPREADSHEET_ROW_LIMIT

  let sourceColumnCount = 1
  for (let i = 0; i < parsedRows.length; i += 1) {
    const rowLen = parsedRows[i]!.length
    if (rowLen > sourceColumnCount) sourceColumnCount = rowLen
  }
  const columnCount = Math.min(sourceColumnCount, SPREADSHEET_COLUMN_LIMIT)
  if (sourceColumnCount > columnCount) {
    for (let i = 0; i < parsedRows.length; i += 1) {
      const r = parsedRows[i]!
      if (r.length > columnCount) r.length = columnCount
    }
  }

  return {
    format,
    rows: parsedRows,
    columnCount,
    rowsTruncated,
    columnsTruncated: sourceColumnCount > columnCount
  }
}
