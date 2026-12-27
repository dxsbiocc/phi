import type { NotebookOutput } from '../../../../../shared/notebookDocument'
import { getUiLanguage } from '../../../lib/i18n'
import type { AnalysisNotebookContextReference } from '../../../types'
import { analysisCopy } from './analysisUiCopy'
import { parseHtmlTable } from './notebookHtmlTable'
import type { CanvasCell, NotebookOutlineItem } from './notebookViewModel'

export function truncateContextPreview(value: string, maxLength = 360): string {
  const trimmed = value.trim()
  if (trimmed.length <= maxLength) return trimmed
  return `${trimmed.slice(0, maxLength - 1).trimEnd()}…`
}

export function previewTextValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map((item) => previewTextValue(item)).join('')
  if (value === null || value === undefined) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

export function stripHtmlPreview(value: string): string {
  return value
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function notebookOutputDataKind(key: string): string {
  if (key === 'text/html') return 'HTML'
  if (key === 'image/png') return 'PNG'
  if (key === 'image/jpeg') return 'JPEG'
  if (key === 'image/svg+xml') return 'SVG'
  if (key === 'application/vnd.plotly.v1+json') return 'Plotly'
  if (key === 'application/javascript' || key === 'text/javascript') return 'JavaScript'
  if (key === 'application/json') return 'JSON'
  if (key.startsWith('text/')) return key.slice('text/'.length).toUpperCase()
  return key
}

export function notebookOutputPreview(
  outputs: NotebookOutput[],
  maxLength = 360
): string | undefined {
  const chunks: string[] = []

  for (const output of outputs) {
    if (output.text) {
      chunks.push(output.text)
    }

    if (output.ename || output.evalue) {
      chunks.push([output.ename, output.evalue].filter(Boolean).join(': '))
    } else if (output.traceback?.length) {
      chunks.push(output.traceback.join('\n'))
    }

    const data = output.data
    const preferredMime = ['text/markdown', 'text/plain', 'text/html'].find(
      (key) => data[key] !== undefined
    )

    if (preferredMime) {
      const raw = previewTextValue(data[preferredMime])
      const text = preferredMime === 'text/html' ? stripHtmlPreview(raw) : raw
      if (text) chunks.push(text)
    } else {
      const mime = Object.keys(data)[0]
      if (mime) chunks.push(`[${notebookOutputDataKind(mime)} output]`)
    }
  }

  const preview = truncateContextPreview(chunks.filter(Boolean).join('\n\n'), maxLength)
  return preview || undefined
}

export function notebookOutputTextChunks(outputs: NotebookOutput[]): string[] {
  const chunks: string[] = []
  for (const output of outputs) {
    if (output.text) chunks.push(output.text)
    if (output.traceback?.length) chunks.push(output.traceback.join('\n'))
    for (const value of Object.values(output.data)) {
      const text = previewTextValue(value)
      if (text) chunks.push(text)
    }
  }
  return chunks
}

const EXPLICIT_SHAPE_RE = /shape:\s*\((\d+)\s*,\s*(\d+)\)/i
const PANDAS_SUMMARY_SHAPE_RE = /\[(\d+)\s+rows?\s+x\s+(\d+)\s+columns?\]/i
const SHAPE_ELIGIBLE_MIMES = ['text/plain', 'text/markdown', 'text/html'] as const

function matchRawShapeInText(text: string): { rows: string; cols: string } | null {
  const explicitShape = EXPLICIT_SHAPE_RE.exec(text)
  if (explicitShape) return { rows: explicitShape[1], cols: explicitShape[2] }
  const pandasSummary = PANDAS_SUMMARY_SHAPE_RE.exec(text)
  if (pandasSummary) return { rows: pandasSummary[1], cols: pandasSummary[2] }
  return null
}

function rawDataframeShapeFromOutputs(
  outputs: NotebookOutput[]
): { rows: string; cols: string } | null {
  for (let i = 0; i < outputs.length; i += 1) {
    const output = outputs[i]
    if (output.text) {
      const hit = matchRawShapeInText(output.text)
      if (hit) return hit
    }
    if (output.traceback?.length) {
      const hit = matchRawShapeInText(output.traceback.join('\n'))
      if (hit) return hit
    }
    const { data } = output
    for (let m = 0; m < SHAPE_ELIGIBLE_MIMES.length; m += 1) {
      const raw = data[SHAPE_ELIGIBLE_MIMES[m]]
      if (raw === undefined) continue
      const text = previewTextValue(raw)
      if (text) {
        const hit = matchRawShapeInText(text)
        if (hit) return hit
      }
    }
    for (const [mime, value] of Object.entries(data)) {
      if (
        mime === 'text/plain' ||
        mime === 'text/markdown' ||
        mime === 'text/html' ||
        mime.startsWith('image/')
      ) {
        continue
      }
      const text = previewTextValue(value)
      if (text) {
        const hit = matchRawShapeInText(text)
        if (hit) return hit
      }
    }
  }
  return null
}

export function dataframeShapeFromOutputs(outputs: NotebookOutput[]): string | undefined {
  const raw = rawDataframeShapeFromOutputs(outputs)
  return raw ? analysisCopy.tableShape(raw.rows, raw.cols) : undefined
}

export function dataframeColumnTypeLabel(type: string): string {
  if (type === 'float64' || type === 'int64') return 'number'
  if (type === 'bool') return 'boolean'
  if (type === 'object') return 'string'
  return type
}

export function dataframeColumnsFromOutputs(
  outputs: NotebookOutput[]
): Array<{ name: string; type?: string }> | undefined {
  for (const output of outputs) {
    const html = output.data['text/html']
    const htmlText = previewTextValue(html)
    if (!htmlText) continue

    const table = parseHtmlTable(htmlText)
    if (!table) continue

    return table.headers.map((name, index) => ({
      name,
      type: dataframeColumnTypeLabel(table.columnTypes[index] ?? 'object')
    }))
  }
  return undefined
}

const VARIABLE_MENTION_RE_CACHE = new Map<string, RegExp>()
const MAX_VARIABLE_MENTION_RE_CACHE = 512
const PLAIN_WORD_IDENTIFIER_RE = /^[A-Za-z0-9_]+$/
const WORD_TOKEN_SCAN_RE = /[A-Za-z0-9_]+/g

function getVariableMentionRegex(name: string): RegExp {
  let cached = VARIABLE_MENTION_RE_CACHE.get(name)
  if (!cached) {
    if (VARIABLE_MENTION_RE_CACHE.size >= MAX_VARIABLE_MENTION_RE_CACHE) {
      VARIABLE_MENTION_RE_CACHE.clear()
    }
    cached = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`)
    VARIABLE_MENTION_RE_CACHE.set(name, cached)
  }
  return cached
}

export function sourceMentionsVariable(source: string, name: string): boolean {
  if (!name || !source.includes(name)) return false
  return getVariableMentionRegex(name).test(source)
}

export function markdownHeadingTitle(line: string): { level: number; title: string } | null {
  const match = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line.trim())
  if (!match) return null
  const title = match[2].trim()
  if (!title) return null
  return { level: match[1].length, title }
}

export function plainMarkdownInlineText(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .trim()
}

export function importContextPreviewValue(match: RegExpMatchArray): string | undefined {
  const importedModule = match[1] ?? match[3]
  const importedName = match[4]
  if (!importedModule) return undefined
  return importedName ? `${importedModule}.${importedName}` : importedModule
}

const PYTHON_IDENTIFIER_SOURCE = '[A-Za-z_][A-Za-z0-9_]*'
const R_IDENTIFIER_SOURCE = '(?:[A-Za-z]|\\.(?!\\d))[A-Za-z0-9._]*'
const R_DATAFRAME_CALL_SOURCE =
  '(?:read(?:\\.csv2?|\\.delim|\\.table)|readr::read_(?:csv|csv2|tsv|delim)|readxl::read_excel|arrow::read_parquet|data\\.table::fread|vroom::vroom|data\\.frame|as\\.data\\.frame|tibble(?:::tibble)?|dplyr::as_tibble|jsonlite::fromJSON|readRDS)'

const R_DATAFRAME_ASSIGNMENT_PATTERN = new RegExp(
  `(?:^|\\n)\\s*(${R_IDENTIFIER_SOURCE})\\s*(?:<-|=)\\s*([^\\n#]*(?:${R_DATAFRAME_CALL_SOURCE})[^\\n#]*)`,
  'g'
)
const PYTHON_DATAFRAME_ASSIGNMENT_PATTERN = new RegExp(
  `(?:^|\\n)\\s*(${PYTHON_IDENTIFIER_SOURCE})\\s*=\\s*([^\\n#]*(?:read_csv|read_json|read_excel|read_parquet|DataFrame|scanpy\\.read|sc\\.read|anndata\\.read)[^\\n#]*)`,
  'g'
)
const R_SIMPLE_ASSIGNMENT_PATTERN = new RegExp(
  `(?:^|\\n)\\s*(${R_IDENTIFIER_SOURCE})\\s*(?:<-|=)\\s*([^\\n#]+)`,
  'g'
)
const PYTHON_SIMPLE_ASSIGNMENT_PATTERN = new RegExp(
  `(?:^|\\n)\\s*(${PYTHON_IDENTIFIER_SOURCE})\\s*=\\s*([^\\n#]+)`,
  'g'
)
const PYTHON_IMPORT_PATTERN = new RegExp(
  `(?:^|\\n)\\s*(?:import\\s+([A-Za-z_][A-Za-z0-9_.]*)\\s+as\\s+(${PYTHON_IDENTIFIER_SOURCE})|from\\s+([A-Za-z_][A-Za-z0-9_.]*)\\s+import\\s+(${PYTHON_IDENTIFIER_SOURCE}))`,
  'g'
)
const DATA_PATH_PATTERN =
  /['"]([^'"]+\.(?:csv|tsv|json|jsonl|xlsx|xls|parquet|h5ad|loom|rds|rda|rdata|feather|fst))['"]/gi

function dataframeAssignmentPatternForCell(cell: CanvasCell): RegExp {
  return cell.language === 'r'
    ? R_DATAFRAME_ASSIGNMENT_PATTERN
    : PYTHON_DATAFRAME_ASSIGNMENT_PATTERN
}

function simpleAssignmentPatternForCell(cell: CanvasCell): RegExp {
  return cell.language === 'r' ? R_SIMPLE_ASSIGNMENT_PATTERN : PYTHON_SIMPLE_ASSIGNMENT_PATTERN
}

function importPatternForCell(cell: CanvasCell): RegExp | null {
  return cell.language === 'r' ? null : PYTHON_IMPORT_PATTERN
}

interface PreparedCellOutputsSummary {
  readonly hasOutputs: boolean
  readonly hasTableShapeOrColumns: boolean
  readonly rawOutputShape: { rows: string; cols: string } | null
  readonly outputColumns: Array<{ name: string; type?: string }> | undefined
  readonly outputPreview: string | undefined
}

const EMPTY_OUTPUTS_SUMMARY: PreparedCellOutputsSummary = {
  hasOutputs: false,
  hasTableShapeOrColumns: false,
  rawOutputShape: null,
  outputColumns: undefined,
  outputPreview: undefined
}

const preparedCellOutputsCache = new WeakMap<
  readonly NotebookOutput[],
  PreparedCellOutputsSummary
>()

function getPreparedCellOutputsSummary(
  outputs: readonly NotebookOutput[],
  isCodeCell: boolean
): PreparedCellOutputsSummary {
  if (outputs.length === 0) return EMPTY_OUTPUTS_SUMMARY
  const cached = preparedCellOutputsCache.get(outputs)
  if (cached) return cached

  const mutableOutputs = outputs as NotebookOutput[]
  const rawOutputShape = isCodeCell ? rawDataframeShapeFromOutputs(mutableOutputs) : null
  const outputColumns = isCodeCell ? dataframeColumnsFromOutputs(mutableOutputs) : undefined
  const summary: PreparedCellOutputsSummary = {
    hasOutputs: true,
    hasTableShapeOrColumns: Boolean(rawOutputShape || outputColumns?.length),
    rawOutputShape,
    outputColumns,
    outputPreview: notebookOutputPreview(mutableOutputs)
  }
  preparedCellOutputsCache.set(outputs, summary)
  return summary
}

interface PreparedDataframeAssignment {
  readonly name: string
  readonly detail: string
  readonly previewSource: string
  readonly expressionPaths: readonly string[]
}

interface PreparedCodeBinding {
  readonly name: string
  readonly previewValue: string | undefined
}

interface PreparedCanvasCellAnalysis {
  readonly wordTokens: ReadonlySet<string>
  readonly dataframeAssignments: readonly PreparedDataframeAssignment[]
  readonly imports: readonly PreparedCodeBinding[]
  readonly simpleAssignments: readonly PreparedCodeBinding[]
  readonly dataPaths: readonly string[]
  readonly hasOutputs: boolean
  readonly hasTableShapeOrColumns: boolean
  readonly rawOutputShape: { rows: string; cols: string } | null
  readonly outputColumns: Array<{ name: string; type?: string }> | undefined
  readonly outputPreview: string | undefined
  readonly truncatedCode420: string
  readonly outlineItems: readonly NotebookOutlineItem[]
}

const EMPTY_WORD_TOKENS: ReadonlySet<string> = new Set()
const EMPTY_OUTLINE_ITEMS: readonly NotebookOutlineItem[] = []
const EMPTY_CELL_REFS: readonly AnalysisNotebookContextReference[] = []
const preparedCanvasCellAnalysisCache = new WeakMap<CanvasCell, PreparedCanvasCellAnalysis>()

function extractWordTokens(source: string): ReadonlySet<string> {
  if (!source) return EMPTY_WORD_TOKENS
  const tokens = new Set<string>()
  WORD_TOKEN_SCAN_RE.lastIndex = 0
  for (
    let match = WORD_TOKEN_SCAN_RE.exec(source);
    match !== null;
    match = WORD_TOKEN_SCAN_RE.exec(source)
  ) {
    tokens.add(match[0])
  }
  return tokens
}

function extractMarkdownOutlineItems(cell: CanvasCell): readonly NotebookOutlineItem[] {
  if (cell.type !== 'markdown' || !cell.source.includes('#')) return EMPTY_OUTLINE_ITEMS
  const items: NotebookOutlineItem[] = []
  const lines = cell.source.split(/\r?\n/)
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const heading = markdownHeadingTitle(lines[lineIndex])
    if (!heading) continue
    items.push({
      id: `${cell.id}:heading-${lineIndex}`,
      cellId: cell.id,
      level: heading.level,
      title: heading.title
    })
  }
  return items.length > 0 ? items : EMPTY_OUTLINE_ITEMS
}

function getPreparedCanvasCellAnalysis(cell: CanvasCell): PreparedCanvasCellAnalysis {
  const existing = preparedCanvasCellAnalysisCache.get(cell)
  if (existing) return existing

  const dataframeAssignments: PreparedDataframeAssignment[] = []
  const imports: PreparedCodeBinding[] = []
  const simpleAssignments: PreparedCodeBinding[] = []
  const dataPaths: string[] = []
  let wordTokens: ReadonlySet<string> = EMPTY_WORD_TOKENS

  if (cell.type === 'code') {
    wordTokens = extractWordTokens(cell.source)

    const dfPattern = dataframeAssignmentPatternForCell(cell)
    for (const match of cell.source.matchAll(dfPattern)) {
      const name = match[1]
      if (!name) continue
      const expression = match[2]?.trim() ?? ''
      const expressionPaths: string[] = []
      if (expression) {
        for (const pathMatch of expression.matchAll(DATA_PATH_PATTERN)) {
          if (pathMatch[1]) expressionPaths.push(pathMatch[1])
        }
      }
      dataframeAssignments.push({
        name,
        detail: expression ? expression.slice(0, 80) : 'in-memory',
        previewSource: expression ? truncateContextPreview(expression, 180) : 'in-memory',
        expressionPaths
      })
    }

    const importPattern = importPatternForCell(cell)
    if (importPattern) {
      for (const match of cell.source.matchAll(importPattern)) {
        const name = match[2] ?? match[4]
        if (!name) continue
        imports.push({
          name,
          previewValue: importContextPreviewValue(match)
        })
      }
    }

    const simplePattern = simpleAssignmentPatternForCell(cell)
    for (const match of cell.source.matchAll(simplePattern)) {
      const name = match[1]
      if (!name) continue
      const expression = match[2]?.trim()
      simpleAssignments.push({
        name,
        previewValue: expression ? truncateContextPreview(expression, 180) : undefined
      })
    }

    for (const match of cell.source.matchAll(DATA_PATH_PATTERN)) {
      if (match[1]) dataPaths.push(match[1])
    }
  }

  const outputsSummary = getPreparedCellOutputsSummary(cell.outputs, cell.type === 'code')
  const truncatedCode420 = outputsSummary.hasOutputs ? truncateContextPreview(cell.source, 420) : ''
  const outlineItems = extractMarkdownOutlineItems(cell)

  const prepared: PreparedCanvasCellAnalysis = {
    wordTokens,
    dataframeAssignments,
    imports,
    simpleAssignments,
    dataPaths,
    hasOutputs: outputsSummary.hasOutputs,
    hasTableShapeOrColumns: outputsSummary.hasTableShapeOrColumns,
    rawOutputShape: outputsSummary.rawOutputShape,
    outputColumns: outputsSummary.outputColumns,
    outputPreview: outputsSummary.outputPreview,
    truncatedCode420,
    outlineItems
  }
  preparedCanvasCellAnalysisCache.set(cell, prepared)
  return prepared
}

function cellMentionsVariable(
  cell: CanvasCell,
  analysis: PreparedCanvasCellAnalysis,
  name: string
): boolean {
  if (!name) return false
  if (PLAIN_WORD_IDENTIFIER_RE.test(name)) {
    return analysis.wordTokens.has(name)
  }
  return sourceMentionsVariable(cell.source, name)
}

export function dataframePreviewFromCells(
  name: string,
  cells: CanvasCell[],
  startIndex: number
): Pick<NonNullable<AnalysisNotebookContextReference['preview']>, 'shape' | 'columns'> {
  for (let i = Math.max(0, startIndex); i < cells.length; i += 1) {
    const cell = cells[i]
    if (cell.type !== 'code' || cell.outputs.length === 0) continue
    const analysis = getPreparedCanvasCellAnalysis(cell)
    if (!cellMentionsVariable(cell, analysis, name)) continue
    const shape = analysis.rawOutputShape
      ? analysisCopy.tableShape(analysis.rawOutputShape.rows, analysis.rawOutputShape.cols)
      : undefined
    const columns = analysis.outputColumns
    if (shape || columns?.length) {
      return { shape, columns }
    }
  }
  return {}
}

type CodeOutputCellEntry = {
  readonly index: number
  readonly cell: CanvasCell
  readonly analysis: PreparedCanvasCellAnalysis
}

interface IncrementalContextSnapshot {
  localeSig: string
  cells: CanvasCell[]
  analyses: PreparedCanvasCellAnalysis[]
  dataframeNames: ReadonlySet<string>
  dataframeSourcePaths: ReadonlySet<string>
  codeOutputCells: readonly CodeOutputCellEntry[]
  perCellRefs: Array<readonly AnalysisNotebookContextReference[]>
  cellResultOffsets: Int32Array
  idCounts: Map<string, number>
  result: AnalysisNotebookContextReference[]
}

let lastContextSnapshot: IncrementalContextSnapshot | null = null

function projectSingleCellReferences(
  cell: CanvasCell,
  index: number,
  analysis: PreparedCanvasCellAnalysis,
  dataframeNames: ReadonlySet<string>,
  dataframeSourcePaths: ReadonlySet<string>,
  codeOutputCells: readonly CodeOutputCellEntry[]
): readonly AnalysisNotebookContextReference[] {
  if (cell.type !== 'code' && !analysis.hasOutputs) {
    return EMPTY_CELL_REFS
  }

  const emitted: AnalysisNotebookContextReference[] = []

  if (cell.type === 'code') {
    for (let d = 0; d < analysis.dataframeAssignments.length; d += 1) {
      const df = analysis.dataframeAssignments[d]
      let shape: string | undefined
      let columns: Array<{ name: string; type?: string }> | undefined
      for (let k = 0; k < codeOutputCells.length; k += 1) {
        const entry = codeOutputCells[k]
        if (entry.index < index) continue
        if (!cellMentionsVariable(entry.cell, entry.analysis, df.name)) continue
        shape = entry.analysis.rawOutputShape
          ? analysisCopy.tableShape(
              entry.analysis.rawOutputShape.rows,
              entry.analysis.rawOutputShape.cols
            )
          : undefined
        columns = entry.analysis.outputColumns
        if (shape || columns?.length) break
      }
      emitted.push({
        id: `dataframe:${df.name}`,
        kind: 'dataframe',
        name: df.name,
        detail: df.detail,
        cellId: cell.id,
        preview: {
          source: df.previewSource,
          ...(shape ? { shape } : {}),
          ...(columns ? { columns } : {})
        }
      })
    }

    for (let m = 0; m < analysis.imports.length; m += 1) {
      const imp = analysis.imports[m]
      emitted.push({
        id: `variable:${imp.name}`,
        kind: 'variable',
        name: imp.name,
        detail: 'module',
        cellId: cell.id,
        preview: {
          value: imp.previewValue
        }
      })
    }

    for (let s = 0; s < analysis.simpleAssignments.length; s += 1) {
      const assign = analysis.simpleAssignments[s]
      if (dataframeNames.has(assign.name)) continue
      emitted.push({
        id: `variable:${assign.name}`,
        kind: 'variable',
        name: assign.name,
        detail: 'in-memory',
        cellId: cell.id,
        preview: assign.previewValue
          ? {
              value: assign.previewValue
            }
          : undefined
      })
    }

    for (let p = 0; p < analysis.dataPaths.length; p += 1) {
      const pathName = analysis.dataPaths[p]
      if (dataframeSourcePaths.has(pathName)) continue
      emitted.push({
        id: `data_source:${pathName}`,
        kind: 'data_source',
        name: pathName,
        detail: 'file path',
        cellId: cell.id,
        preview: {
          source: pathName
        }
      })
    }
  }

  if (analysis.hasOutputs) {
    const output = analysis.outputPreview
    emitted.push({
      id: `cell_output:${cell.id}`,
      kind: 'cell_output',
      name: `cell-${index + 1}`,
      detail: output
        ? 'output preview'
        : `${cell.outputs.length} output${cell.outputs.length === 1 ? '' : 's'}`,
      cellId: cell.id,
      preview: {
        code: analysis.truncatedCode420,
        output
      }
    })
  }

  return emitted.length > 0 ? emitted : EMPTY_CELL_REFS
}

function buildDedupSnapshotState(
  perCellRefs: ReadonlyArray<readonly AnalysisNotebookContextReference[]>,
  priorResult?: readonly AnalysisNotebookContextReference[]
): {
  result: AnalysisNotebookContextReference[]
  cellResultOffsets: Int32Array
  idCounts: Map<string, number>
} {
  const idCounts = new Map<string, number>()
  const seen = new Set<string>()
  const flat: AnalysisNotebookContextReference[] = []
  const offsets = new Int32Array(perCellRefs.length)

  for (let i = 0; i < perCellRefs.length; i += 1) {
    offsets[i] = flat.length
    const slice = perCellRefs[i]
    for (let j = 0; j < slice.length; j += 1) {
      const ref = slice[j]
      idCounts.set(ref.id, (idCounts.get(ref.id) ?? 0) + 1)
      if (seen.has(ref.id)) continue
      seen.add(ref.id)
      flat.push(ref)
    }
  }

  if (priorResult && flat.length === priorResult.length) {
    let identical = true
    for (let i = 0; i < flat.length; i += 1) {
      if (flat[i] !== priorResult[i]) {
        identical = false
        break
      }
    }
    if (identical) {
      return {
        result: priorResult as AnalysisNotebookContextReference[],
        cellResultOffsets: offsets,
        idCounts
      }
    }
  }

  return { result: flat, cellResultOffsets: offsets, idCounts }
}

function areContextRefsStructurallyEqual(
  left: AnalysisNotebookContextReference,
  right: AnalysisNotebookContextReference
): boolean {
  if (
    left.id !== right.id ||
    left.kind !== right.kind ||
    left.name !== right.name ||
    left.detail !== right.detail ||
    left.cellId !== right.cellId
  ) {
    return false
  }
  const lp = left.preview
  const rp = right.preview
  if (lp === rp) return true
  if (!lp || !rp) return false
  return (
    lp.source === rp.source &&
    lp.shape === rp.shape &&
    lp.value === rp.value &&
    lp.code === rp.code &&
    lp.output === rp.output &&
    lp.columns === rp.columns
  )
}

function reconcileSliceIdentity(
  oldSlice: readonly AnalysisNotebookContextReference[],
  newSlice: readonly AnalysisNotebookContextReference[]
): readonly AnalysisNotebookContextReference[] {
  if (oldSlice.length === 0 || newSlice.length === 0) return newSlice
  let allSame = oldSlice.length === newSlice.length
  const reconciled = new Array<AnalysisNotebookContextReference>(newSlice.length)
  for (let i = 0; i < newSlice.length; i += 1) {
    const candidate = newSlice[i]
    let matchedPrior: AnalysisNotebookContextReference | undefined
    for (let j = 0; j < oldSlice.length; j += 1) {
      if (
        oldSlice[j].id === candidate.id &&
        areContextRefsStructurallyEqual(oldSlice[j], candidate)
      ) {
        matchedPrior = oldSlice[j]
        break
      }
    }
    reconciled[i] = matchedPrior ?? candidate
    if (allSame && reconciled[i] !== oldSlice[i]) {
      allSame = false
    }
  }
  return allSame ? oldSlice : reconciled
}

function canFastSpliceSingleCellSlice(
  oldSlice: readonly AnalysisNotebookContextReference[],
  newSlice: readonly AnalysisNotebookContextReference[],
  idCounts: ReadonlyMap<string, number>
): boolean {
  for (let i = 0; i < oldSlice.length; i += 1) {
    if ((idCounts.get(oldSlice[i].id) ?? 0) !== 1) return false
  }
  for (let i = 0; i < newSlice.length; i += 1) {
    const id = newSlice[i].id
    for (let j = 0; j < i; j += 1) {
      if (newSlice[j].id === id) return false
    }
    const existingCount = idCounts.get(id) ?? 0
    if (existingCount > 0) {
      let wasInOld = false
      for (let j = 0; j < oldSlice.length; j += 1) {
        if (oldSlice[j].id === id) {
          wasInOld = true
          break
        }
      }
      if (!wasInOld) return false
    }
  }
  return true
}

export function buildNotebookAiContextOptions(
  cells: CanvasCell[]
): AnalysisNotebookContextReference[] {
  if (cells.length === 0) return []
  const localeSig = getUiLanguage()

  const prev = lastContextSnapshot
  if (prev && prev.localeSig === localeSig && prev.cells.length === cells.length) {
    let diff1 = -1
    let tooManyDiffs = false
    for (let i = 0; i < cells.length; i += 1) {
      if (cells[i] !== prev.cells[i]) {
        if (diff1 === -1) diff1 = i
        else {
          tooManyDiffs = true
          break
        }
      }
    }

    if (!tooManyDiffs) {
      if (diff1 === -1) {
        return prev.result
      }

      const nextAnalysis = getPreparedCanvasCellAnalysis(cells[diff1])
      const prevAnalysis = prev.analyses[diff1]

      if (
        prevAnalysis.dataframeAssignments.length === 0 &&
        nextAnalysis.dataframeAssignments.length === 0 &&
        !prevAnalysis.hasTableShapeOrColumns &&
        !nextAnalysis.hasTableShapeOrColumns
      ) {
        const oldSlice = prev.perCellRefs[diff1]
        const rawNewSlice = projectSingleCellReferences(
          cells[diff1],
          diff1,
          nextAnalysis,
          prev.dataframeNames,
          prev.dataframeSourcePaths,
          prev.codeOutputCells
        )
        const newSlice = reconcileSliceIdentity(oldSlice, rawNewSlice)

        prev.cells[diff1] = cells[diff1]
        prev.analyses[diff1] = nextAnalysis

        if (newSlice === oldSlice) {
          return prev.result
        }

        prev.perCellRefs[diff1] = newSlice

        if (
          oldSlice.length === newSlice.length &&
          canFastSpliceSingleCellSlice(oldSlice, newSlice, prev.idCounts)
        ) {
          for (let i = 0; i < oldSlice.length; i += 1) prev.idCounts.delete(oldSlice[i].id)
          for (let i = 0; i < newSlice.length; i += 1) prev.idCounts.set(newSlice[i].id, 1)

          const startOffset = prev.cellResultOffsets[diff1]
          const nextResult = prev.result.slice()
          for (let i = 0; i < newSlice.length; i += 1) {
            nextResult[startOffset + i] = newSlice[i]
          }
          prev.result = nextResult
          return nextResult
        }

        const deduped = buildDedupSnapshotState(prev.perCellRefs, prev.result)
        prev.cellResultOffsets = deduped.cellResultOffsets
        prev.idCounts = deduped.idCounts
        prev.result = deduped.result
        return deduped.result
      }
    }
  }

  const dataframeNames = new Set<string>()
  const dataframeSourcePaths = new Set<string>()
  const preparedCells = new Array<PreparedCanvasCellAnalysis>(cells.length)
  const codeOutputCells: CodeOutputCellEntry[] = []

  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i]
    const analysis = getPreparedCanvasCellAnalysis(cell)
    preparedCells[i] = analysis
    if (cell.type !== 'code') continue
    if (analysis.hasTableShapeOrColumns) {
      codeOutputCells.push({ index: i, cell, analysis })
    }
    for (let d = 0; d < analysis.dataframeAssignments.length; d += 1) {
      const df = analysis.dataframeAssignments[d]
      dataframeNames.add(df.name)
      for (let p = 0; p < df.expressionPaths.length; p += 1) {
        dataframeSourcePaths.add(df.expressionPaths[p])
      }
    }
  }

  const perCellRefs = new Array<readonly AnalysisNotebookContextReference[]>(cells.length)
  for (let index = 0; index < cells.length; index += 1) {
    const rawSlice = projectSingleCellReferences(
      cells[index],
      index,
      preparedCells[index],
      dataframeNames,
      dataframeSourcePaths,
      codeOutputCells
    )
    const oldSlice =
      prev && prev.cells.length === cells.length ? prev.perCellRefs[index] : EMPTY_CELL_REFS
    perCellRefs[index] = reconcileSliceIdentity(oldSlice, rawSlice)
  }

  const deduped = buildDedupSnapshotState(perCellRefs, prev?.result)
  lastContextSnapshot = {
    localeSig,
    cells: cells.slice(),
    analyses: preparedCells,
    dataframeNames,
    dataframeSourcePaths,
    codeOutputCells,
    perCellRefs,
    cellResultOffsets: deduped.cellResultOffsets,
    idCounts: deduped.idCounts,
    result: deduped.result
  }
  return deduped.result
}

let lastOutlineAllCells: readonly CanvasCell[] | null = null
let lastOutlineItems: NotebookOutlineItem[] = []

function haveSameMarkdownCells(
  prevCells: readonly CanvasCell[],
  nextCells: readonly CanvasCell[]
): boolean {
  let i = 0
  let j = 0
  while (true) {
    while (i < prevCells.length && prevCells[i].type !== 'markdown') i += 1
    while (j < nextCells.length && nextCells[j].type !== 'markdown') j += 1
    if (i >= prevCells.length || j >= nextCells.length) {
      return i >= prevCells.length && j >= nextCells.length
    }
    if (prevCells[i] !== nextCells[j]) return false
    i += 1
    j += 1
  }
}

export function notebookOutline(cells: CanvasCell[]): NotebookOutlineItem[] {
  if (
    lastOutlineAllCells &&
    (lastOutlineAllCells === cells || haveSameMarkdownCells(lastOutlineAllCells, cells))
  ) {
    lastOutlineAllCells = cells
    return lastOutlineItems
  }

  const outline: NotebookOutlineItem[] = []
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i]
    if (cell.type !== 'markdown') continue
    const cachedItems = getPreparedCanvasCellAnalysis(cell).outlineItems
    for (let j = 0; j < cachedItems.length; j += 1) {
      outline.push(cachedItems[j])
    }
  }
  lastOutlineAllCells = cells
  lastOutlineItems = outline
  return outline
}
