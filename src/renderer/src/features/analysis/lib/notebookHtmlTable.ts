export type ParsedHtmlTable = {
  headers: string[]
  rows: string[][]
  columnTypes: string[]
}

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  nbsp: ' ',
  quot: '"'
}

const TABLE_RE = /<table\b[\s\S]*?<\/table>/i
const THEAD_RE = /<thead\b[\s\S]*?<\/thead>/i
const TBODY_RE = /<tbody\b[\s\S]*?<\/tbody>/i
const TR_RE = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi
const CELL_RE = /<(td|th)\b[^>]*>([\s\S]*?)<\/\1>/gi
const BR_RE = /<br\s*\/?>/gi
const TAG_RE = /<[^>]*>/g
const ENTITY_RE = /&(#x?[0-9a-f]+|\w+);/gi
const INTEGER_TEXT_RE = /^-?\d+$/
const UNSIGNED_DIGITS_RE = /^\d+$/

function decodeHtmlText(value: string): string {
  if (!value.includes('<') && !value.includes('&') && !value.includes('\u00a0')) {
    return value.trim()
  }

  return value
    .replace(BR_RE, '\n')
    .replace(TAG_RE, '')
    .replace(ENTITY_RE, (match, entity: string) => {
      const normalized = entity.toLowerCase()
      if (normalized.startsWith('#x')) {
        return String.fromCodePoint(Number.parseInt(normalized.slice(2), 16))
      }
      if (normalized.startsWith('#')) {
        return String.fromCodePoint(Number.parseInt(normalized.slice(1), 10))
      }
      return HTML_ENTITIES[normalized] ?? match
    })
    .replace(/\u00a0/g, ' ')
    .trim()
}

type ParsedCell = { tag: string; text: string }

function parseCells(rowHtml: string): ParsedCell[] {
  const cells: ParsedCell[] = []
  CELL_RE.lastIndex = 0
  for (let match = CELL_RE.exec(rowHtml); match !== null; match = CELL_RE.exec(rowHtml)) {
    cells.push({
      tag: match[1].toLowerCase(),
      text: decodeHtmlText(match[2])
    })
  }
  return cells
}

function parseRows(html: string): ParsedCell[][] {
  if (!html) return []
  const rows: ParsedCell[][] = []
  TR_RE.lastIndex = 0
  for (let match = TR_RE.exec(html); match !== null; match = TR_RE.exec(html)) {
    const cells = parseCells(match[1])
    if (cells.length > 0) rows.push(cells)
  }
  return rows
}

function inferColumnTypeAt(rows: readonly string[][], columnIndex: number): string {
  let nonEmptyCount = 0
  let allIntegers = true
  for (let r = 0; r < rows.length; r += 1) {
    const raw = rows[r]?.[columnIndex]
    if (!raw) continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    nonEmptyCount += 1
    const cleaned = trimmed.includes(',') ? trimmed.replace(/,/g, '') : trimmed
    if (!Number.isFinite(Number(cleaned))) {
      return 'object'
    }
    if (allIntegers && !INTEGER_TEXT_RE.test(cleaned)) {
      allIntegers = false
    }
  }
  if (nonEmptyCount === 0) return 'object'
  return allIntegers ? 'int64' : 'float64'
}

const MAX_PARSED_HTML_TABLE_CACHE = 32
const MAX_CACHEABLE_HTML_LENGTH = 8_000_000
const parsedHtmlTableCache = new Map<string, ParsedHtmlTable | null>()

function parseHtmlTableUncached(html: string): ParsedHtmlTable | null {
  if (!html.includes('<table') && !html.includes('<TABLE')) {
    if (!/<table\b/i.test(html)) return null
  }
  const tableHtml = TABLE_RE.exec(html)?.[0]
  if (!tableHtml) return null

  const theadHtml = THEAD_RE.exec(tableHtml)?.[0] ?? ''
  const tbodyHtml = TBODY_RE.exec(tableHtml)?.[0] ?? ''
  const headRows = theadHtml ? parseRows(theadHtml) : []
  const bodyRows = tbodyHtml ? parseRows(tbodyHtml) : []

  let fallbackAllRows: ParsedCell[][] | null = null
  const getParsedRows = (): ParsedCell[][] => (fallbackAllRows ??= parseRows(tableHtml))

  const hasStandardHeadAndBody =
    headRows.length > 0 && bodyRows.length > 0 && headRows[0].every((cell) => cell.tag === 'th')

  if (!hasStandardHeadAndBody && getParsedRows().length === 0) {
    return null
  }

  const firstRow = headRows[0] ?? getParsedRows()[0]
  if (!firstRow) return null
  const firstRowIsHeader = hasStandardHeadAndBody || firstRow.every((cell) => cell.tag === 'th')
  let headers = firstRowIsHeader
    ? firstRow.map((cell) => cell.text)
    : firstRow.map((_, index) => `Column ${index + 1}`)
  let rows =
    firstRowIsHeader && bodyRows.length > 0
      ? bodyRows.map((row) => row.map((cell) => cell.text))
      : (firstRowIsHeader ? getParsedRows().slice(1) : getParsedRows()).map((row) =>
          row.map((cell) => cell.text)
        )

  const pandasIndexNameRow =
    headRows.length > 1 &&
    bodyRows.length > 0 &&
    headRows[1].length === headers.length &&
    headRows[1][0]?.tag === 'th' &&
    headRows[1][0].text.length > 0 &&
    headRows[1].slice(1).every((cell) => cell.text === '') &&
    bodyRows.every((row) => row.length === headers.length)

  if (pandasIndexNameRow) {
    headers = [headRows[1][0].text, ...headers.slice(1)]
    rows = bodyRows.map((row) => row.map((cell) => cell.text))
  }

  const hasPandasIndex =
    headers[0] === '' &&
    rows.length > 0 &&
    rows.every((row) => row.length === headers.length && UNSIGNED_DIGITS_RE.test(row[0] ?? ''))

  const normalizedHeaders = hasPandasIndex ? headers.slice(1) : headers
  const normalizedRows = hasPandasIndex ? rows.map((row) => row.slice(1)) : rows

  if (normalizedHeaders.length === 0) return null

  return {
    headers: normalizedHeaders.map((header, index) => header || `Column ${index + 1}`),
    rows: normalizedRows,
    columnTypes: normalizedHeaders.map((_, columnIndex) =>
      inferColumnTypeAt(normalizedRows, columnIndex)
    )
  }
}

export function parseHtmlTable(html: string): ParsedHtmlTable | null {
  if (!html) return null
  if (html.length > MAX_CACHEABLE_HTML_LENGTH) {
    return parseHtmlTableUncached(html)
  }
  if (parsedHtmlTableCache.has(html)) {
    const cached = parsedHtmlTableCache.get(html) ?? null
    parsedHtmlTableCache.delete(html)
    parsedHtmlTableCache.set(html, cached)
    return cached
  }
  const parsed = parseHtmlTableUncached(html)
  if (parsedHtmlTableCache.size >= MAX_PARSED_HTML_TABLE_CACHE) {
    const oldestKey = parsedHtmlTableCache.keys().next().value
    if (oldestKey !== undefined) parsedHtmlTableCache.delete(oldestKey)
  }
  parsedHtmlTableCache.set(html, parsed)
  return parsed
}
