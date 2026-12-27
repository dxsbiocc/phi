import { analysisCopy } from './analysisUiCopy'
import { getUiLocale } from '../../../lib/i18n'
import { parseHtmlTable } from './notebookHtmlTable'
import { notebookExecutionCompletedAt } from './notebookExecutionTime'
import { type SyntaxLanguage } from '../../../lib/syntaxHighlight'
import {
  updateNotebookMetadata,
  type JsonObject,
  type NotebookDocument,
  type NotebookOutput
} from '../../../../../shared/notebookDocument'
import type {
  AnalysisKernelDiagnostics,
  AnalysisKernelLanguage,
  AnalysisKernelSummary,
  AnalysisNotebookContextReference,
  AnalysisNotebookFile,
  AnalysisNotebookRegistry,
  AnalysisNotebookSessionStatus,
  AnalysisNotebookSummary,
  JupyterServerStatus
} from '../../../types'

export type CellState = 'idle' | 'running' | 'error' | 'stale'

const SERVER_EXISTING_KERNEL_ID = 'server-python'

export type CanvasCell = {
  id: string
  count: number | null
  type: 'markdown' | 'code' | 'raw'
  language?: SyntaxLanguage
  state: CellState
  source: string
  executionDurationMs?: number
  executionCompletedAt?: string
  outputs: NotebookOutput[]
}

export type NotebookOutlineItem = {
  id: string
  cellId: string
  level: number
  title: string
}

export type NotebookArtifact = {
  id: string
  source: string
  name: string
  kind: string
  size: string
}

export type NotebookListEntry = {
  id: string
  path: string
  name: string
  status: string
  absolutePath?: string
}

export type NotebookCellAccent = 'markdown' | 'python' | 'r' | 'code' | 'ai'

export function notebookContextKindLabel(
  kind: AnalysisNotebookContextReference['kind'],
  detail?: string
): string {
  if (kind === 'dataframe') return analysisCopy.dataframe
  if (kind === 'data_source') return analysisCopy.dataSource
  if (kind === 'cell_output') return analysisCopy.cellOutput
  if (kind === 'variable' && detail === 'module') return analysisCopy.module
  return analysisCopy.variable
}

export function contextReferenceForFilePath(path: string): AnalysisNotebookContextReference {
  const name = path.split(/[/\\]/).pop() || path
  return {
    id: `data_source:${path}`,
    kind: 'data_source',
    name,
    detail: path,
    preview: { source: path }
  }
}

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

export function dataframeShapeFromOutputs(outputs: NotebookOutput[]): string | undefined {
  for (const text of notebookOutputTextChunks(outputs)) {
    const explicitShape = text.match(/shape:\s*\((\d+)\s*,\s*(\d+)\)/i)
    if (explicitShape) return analysisCopy.tableShape(explicitShape[1], explicitShape[2])

    const pandasSummary = text.match(/\[(\d+)\s+rows?\s+x\s+(\d+)\s+columns?\]/i)
    if (pandasSummary) return analysisCopy.tableShape(pandasSummary[1], pandasSummary[2])
  }
  return undefined
}

export function dataframeColumnTypeLabel(type: string): string {
  if (type === 'float64' || type === 'int64') return 'number'
  if (type === 'bool') return 'boolean'
  if (type === 'object') return 'string'
  return type
}

const cachedColumnsByOutputs = new WeakMap<
  readonly unknown[],
  NonNullable<AnalysisNotebookContextReference['preview']>['columns'] | null
>()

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

function cachedDataframeColumnsFromOutputs(
  outputs: CanvasCell['outputs']
): NonNullable<AnalysisNotebookContextReference['preview']>['columns'] {
  if (cachedColumnsByOutputs.has(outputs)) {
    return cachedColumnsByOutputs.get(outputs) ?? undefined
  }
  const resolved = dataframeColumnsFromOutputs(outputs)
  cachedColumnsByOutputs.set(outputs, resolved ?? null)
  return resolved
}

function compileVariableMentionPattern(name: string): RegExp {
  return new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`)
}

export function sourceMentionsVariable(source: string, name: string): boolean {
  return compileVariableMentionPattern(name).test(source)
}

export function dataframePreviewFromCells(
  name: string,
  cells: CanvasCell[],
  startIndex: number
): Pick<NonNullable<AnalysisNotebookContextReference['preview']>, 'shape' | 'columns'> {
  const mentionPattern = compileVariableMentionPattern(name)
  for (let index = startIndex; index < cells.length; index += 1) {
    const cell = cells[index]
    if (
      !cell ||
      cell.type !== 'code' ||
      cell.outputs.length === 0 ||
      !mentionPattern.test(cell.source)
    ) {
      continue
    }

    const shape = dataframeShapeFromOutputs(cell.outputs)
    const columns = cachedDataframeColumnsFromOutputs(cell.outputs)
    if (shape || columns?.length) {
      return { shape, columns }
    }
  }
  return {}
}

export function importContextPreviewValue(match: RegExpMatchArray): string | undefined {
  const importedModule = match[1] ?? match[3]
  const importedName = match[4]
  if (!importedModule) return undefined
  return importedName ? `${importedModule}.${importedName}` : importedModule
}

function pushNotebookContextReference(
  references: AnalysisNotebookContextReference[],
  seen: Set<string>,
  reference: AnalysisNotebookContextReference
): void {
  if (seen.has(reference.id)) return
  seen.add(reference.id)
  references.push(reference)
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

export function buildNotebookAiContextOptions(
  cells: CanvasCell[]
): AnalysisNotebookContextReference[] {
  const references: AnalysisNotebookContextReference[] = []
  const seen = new Set<string>()
  const dataframeNames = new Set<string>()
  const dataframeSourcePaths = new Set<string>()
  const dataPathPattern = DATA_PATH_PATTERN

  for (const cell of cells) {
    if (cell.type !== 'code') continue

    const assignmentPattern = dataframeAssignmentPatternForCell(cell)
    for (const match of cell.source.matchAll(assignmentPattern)) {
      const name = match[1]
      const expression = match[2]?.trim() ?? ''
      if (name) dataframeNames.add(name)
      for (const pathMatch of expression.matchAll(dataPathPattern)) {
        dataframeSourcePaths.add(pathMatch[1])
      }
    }
  }

  cells.forEach((cell, index) => {
    if (cell.type === 'code') {
      const assignmentPattern = dataframeAssignmentPatternForCell(cell)
      for (const match of cell.source.matchAll(assignmentPattern)) {
        const name = match[1]
        const expression = match[2]?.trim()
        const dataframePreview = dataframePreviewFromCells(name, cells, index)
        pushNotebookContextReference(references, seen, {
          id: `dataframe:${name}`,
          kind: 'dataframe',
          name,
          detail: expression ? expression.slice(0, 80) : 'in-memory',
          cellId: cell.id,
          preview: {
            source: expression ? truncateContextPreview(expression, 180) : 'in-memory',
            ...dataframePreview
          }
        })
      }

      const importPattern = importPatternForCell(cell)
      if (importPattern) {
        for (const match of cell.source.matchAll(importPattern)) {
          const name = match[2] ?? match[4]
          if (!name) continue
          pushNotebookContextReference(references, seen, {
            id: `variable:${name}`,
            kind: 'variable',
            name,
            detail: 'module',
            cellId: cell.id,
            preview: {
              value: importContextPreviewValue(match)
            }
          })
        }
      }

      const simpleAssignmentPattern = simpleAssignmentPatternForCell(cell)
      for (const match of cell.source.matchAll(simpleAssignmentPattern)) {
        const name = match[1]
        const expression = match[2]?.trim()
        if (!name) continue
        if (dataframeNames.has(name)) continue
        pushNotebookContextReference(references, seen, {
          id: `variable:${name}`,
          kind: 'variable',
          name,
          detail: 'in-memory',
          cellId: cell.id,
          preview: expression
            ? {
                value: truncateContextPreview(expression, 180)
              }
            : undefined
        })
      }

      for (const match of cell.source.matchAll(dataPathPattern)) {
        const name = match[1]
        if (dataframeSourcePaths.has(name)) continue
        pushNotebookContextReference(references, seen, {
          id: `data_source:${name}`,
          kind: 'data_source',
          name,
          detail: 'file path',
          cellId: cell.id,
          preview: {
            source: name
          }
        })
      }
    }

    if (cell.outputs.length > 0) {
      const output = notebookOutputPreview(cell.outputs)
      pushNotebookContextReference(references, seen, {
        id: `cell_output:${cell.id}`,
        kind: 'cell_output',
        name: `cell-${index + 1}`,
        detail: output
          ? 'output preview'
          : `${cell.outputs.length} output${cell.outputs.length === 1 ? '' : 's'}`,
        cellId: cell.id,
        preview: {
          code: truncateContextPreview(cell.source, 420),
          output
        }
      })
    }
  })

  return references
}

export function notebookCellAccent(cell: CanvasCell): NotebookCellAccent {
  if (cell.type === 'markdown') return 'markdown'
  if (cell.language === 'python') return 'python'
  if (cell.language === 'r') return 'r'
  return 'code'
}

export function compactPath(path: string): string {
  const parts = path.split(/[\\/]+/)
  return parts.length <= 2 ? path : `${parts[0]}/.../${parts[parts.length - 1]}`
}

export function stringFromMetadata(metadata: JsonObject, key: string): string | undefined {
  const value = metadata[key]
  return typeof value === 'string' ? value : undefined
}

export function objectFromMetadata(metadata: JsonObject, key: string): JsonObject | undefined {
  const value = metadata[key]
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined
}

export function notebookLanguage(document: NotebookDocument): string {
  const languageInfo = objectFromMetadata(document.metadata, 'language_info')
  const kernelSpec = objectFromMetadata(document.metadata, 'kernelspec')
  return (
    stringFromMetadata(languageInfo ?? {}, 'name') ??
    stringFromMetadata(kernelSpec ?? {}, 'language') ??
    stringFromMetadata(kernelSpec ?? {}, 'display_name') ??
    'Code'
  )
}

export function notebookKernelLanguage(document: NotebookDocument): AnalysisKernelLanguage | null {
  const language = notebookLanguage(document).toLocaleLowerCase()
  if (language === 'python' || language.startsWith('python')) return 'python'
  if (language === 'r' || language === 'ir') return 'r'
  return null
}

export function notebookKernelName(document: NotebookDocument): string {
  const kernelSpec = objectFromMetadata(document.metadata, 'kernelspec')
  return stringFromMetadata(kernelSpec ?? {}, 'name') ?? ''
}

/** Mirrors the main-process kernel selection rules for renderer labels and auto-connect. */
export function resolveNotebookKernel(
  document: NotebookDocument,
  diagnostics: AnalysisKernelDiagnostics
): AnalysisKernelSummary | undefined {
  const kernelSpec = objectFromMetadata(document.metadata, 'kernelspec')
  const requestedName = stringFromMetadata(kernelSpec ?? {}, 'name')
  if (requestedName) {
    const exact = diagnostics.kernels.find((kernel) => kernel.name === requestedName)
    if (exact) return exact
  }

  const defaults = diagnostics.kernels.filter((kernel) => kernel.source !== 'host')
  const requestedDisplayName = stringFromMetadata(kernelSpec ?? {}, 'display_name')
  if (requestedDisplayName) {
    const exactDisplay = defaults.find(
      (kernel) =>
        kernel.displayName.toLocaleLowerCase() === requestedDisplayName.toLocaleLowerCase()
    )
    if (exactDisplay) return exactDisplay
  }

  const preferred = diagnostics.preferredKernelName
    ? defaults.find((kernel) => kernel.name === diagnostics.preferredKernelName)
    : undefined
  const language = notebookKernelLanguage(document)
  if (language) {
    if (preferred?.language === language) return preferred
    return defaults.find((kernel) => kernel.language === language)
  }
  return preferred ?? defaults[0]
}

export function withNotebookKernel(
  document: NotebookDocument,
  kernel: AnalysisKernelSummary
): NotebookDocument {
  const currentLanguageInfo = objectFromMetadata(document.metadata, 'language_info') ?? {}
  return updateNotebookMetadata(document, {
    ...document.metadata,
    kernelspec: {
      name: kernel.name,
      display_name: kernel.displayName,
      language: kernel.rawLanguage
    },
    language_info: {
      ...currentLanguageInfo,
      name: kernel.rawLanguage
    }
  })
}

export function notebookSyntaxLanguage(document: NotebookDocument): SyntaxLanguage {
  const language = notebookLanguage(document).toLocaleLowerCase()
  if (language === 'python' || language.startsWith('python')) return 'python'
  if (language === 'r' || language === 'ir') return 'r'
  if (language === 'javascript' || language === 'js' || language === 'node') return 'javascript'
  if (language === 'typescript' || language === 'ts') return 'typescript'
  if (language === 'shell' || language === 'bash' || language === 'zsh') return 'shell'
  return 'plain'
}

export function kernelAvailabilityLabel(
  document: NotebookDocument | null,
  diagnostics: AnalysisKernelDiagnostics | null | undefined,
  isLoading: boolean,
  error: string | null | undefined
): string {
  if (isLoading) return analysisCopy.checkingKernels
  if (error) return analysisCopy.kernelCheckFailed
  if (!diagnostics) return document ? analysisCopy.kernelUnchecked : analysisCopy.kernelPreview
  if (!diagnostics.jupyterServer.available) return analysisCopy.jupyterMissing
  if (!document) return analysisCopy.jupyterReady

  const language = notebookKernelLanguage(document)
  if (language === 'python' && !diagnostics.hasPythonKernel) return analysisCopy.pythonKernelMissing
  if (language === 'r' && !diagnostics.hasRKernel) return analysisCopy.rKernelMissing

  const matchingKernel =
    diagnostics.kernels.find((kernel) => kernel.name === notebookKernelName(document)) ??
    diagnostics.kernels.find((kernel) => kernel.language === language) ??
    diagnostics.kernels.find((kernel) => kernel.name === diagnostics.preferredKernelName)
  return matchingKernel
    ? `${matchingKernel.displayName} · ${analysisCopy.notStarted}`
    : analysisCopy.kernelMissing
}

export function kernelAvailabilityColor(
  label: string
): 'default' | 'primary' | 'success' | 'warning' | 'error' {
  if (label === analysisCopy.kernelCheckFailed || label.includes('failed')) return 'error'
  if (
    [
      analysisCopy.jupyterMissing,
      analysisCopy.pythonKernelMissing,
      analysisCopy.rKernelMissing,
      analysisCopy.kernelMissing
    ].includes(label) ||
    label.includes('missing')
  )
    return 'warning'
  if (label.endsWith(` · ${analysisCopy.notStarted}`) || label.includes('not started'))
    return 'primary'
  if (label === analysisCopy.jupyterReady || label.includes('ready')) return 'success'
  return 'default'
}

export function jupyterServerStateLabel(status: JupyterServerStatus | null | undefined): string {
  if (!status) return analysisCopy.jupyterUnchecked
  if (status.state === 'starting') return analysisCopy.jupyterStarting
  if (status.state === 'ready') return analysisCopy.jupyterServerReady
  if (status.state === 'error') return analysisCopy.jupyterError
  if (status.state === 'exited') return analysisCopy.jupyterExited
  return analysisCopy.jupyterStopped
}

export function jupyterServerStateColor(
  status: JupyterServerStatus | null | undefined
): 'default' | 'primary' | 'success' | 'warning' | 'error' {
  if (!status) return 'default'
  if (status.state === 'ready') return 'success'
  if (status.state === 'starting') return 'primary'
  if (status.state === 'error') return 'error'
  if (status.state === 'exited') return 'warning'
  return 'default'
}

export function notebookSessionStateLabel(
  status: AnalysisNotebookSessionStatus | null | undefined
): string {
  if (!status) return analysisCopy.kernelDisconnected
  if (status.state === 'missing') return analysisCopy.kernelMissing
  if (status.state === 'idle') return analysisCopy.kernelIdle
  if (status.state === 'busy') return analysisCopy.kernelBusy
  if (status.state === 'restarting') return analysisCopy.kernelRestarting
  if (status.state === 'disconnected') return analysisCopy.kernelDisconnected
  if (status.state === 'error') return analysisCopy.kernelError
  return analysisCopy.kernelUnknown
}

export function notebookSessionStateColor(
  status: AnalysisNotebookSessionStatus | null | undefined
): 'default' | 'primary' | 'success' | 'warning' | 'error' {
  if (!status) return 'default'
  if (status.state === 'idle') return 'success'
  if (status.state === 'busy' || status.state === 'restarting') return 'primary'
  if (status.state === 'missing' || status.state === 'disconnected') return 'warning'
  if (status.state === 'error') return 'error'
  return 'default'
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

export function notebookOutputDataBytes(value: unknown): number {
  if (typeof value === 'string') return value.length
  try {
    return JSON.stringify(value).length
  } catch {
    return 0
  }
}

export function localizedKernelDisplayName(
  kernelName: string | undefined,
  displayName: string | undefined
): string | undefined {
  return kernelName === SERVER_EXISTING_KERNEL_ID ? analysisCopy.serverExistingKernel : displayName
}

export function kernelOptionLabel(kernel: AnalysisKernelSummary): string {
  const displayName =
    localizedKernelDisplayName(kernel.name, kernel.displayName) ?? kernel.displayName
  return kernel.name === displayName ? displayName : `${displayName} (${kernel.name})`
}

export function notebookArtifacts(
  document: NotebookDocument | null | undefined
): NotebookArtifact[] {
  if (!document) return []
  return document.cells.flatMap((cell, cellIndex) => {
    if (cell.cellType !== 'code') return []
    return cell.outputs.flatMap((output, outputIndex) => {
      const entries = Object.entries(output.data).filter(
        ([key]) => key !== 'text/plain' && key !== 'text/markdown'
      )
      return entries.map(([key, value], dataIndex) => {
        const kind = notebookOutputDataKind(key)
        return {
          id: `${cell.id}:${outputIndex}:${key}`,
          source:
            cell.executionCount !== null ? `Cell ${cell.executionCount}` : `Cell ${cellIndex + 1}`,
          name: `${cell.id || `cell-${cellIndex + 1}`}.${kind.toLocaleLowerCase()}`,
          kind,
          size: formatBytes(notebookOutputDataBytes(value) + dataIndex)
        }
      })
    })
  })
}

const EMPTY_CELL_OUTPUTS: NotebookOutput[] = []

type CachedCanvasCellEntry = {
  id: string
  count: number | null
  type: CanvasCell['type']
  language: SyntaxLanguage | undefined
  executing: boolean
  source: string
  outputs: NotebookOutput[]
  metadata: JsonObject
  hasErrorOutput: boolean
  executionDurationMs: number | undefined
  executionCompletedAt: string | undefined
  canvasCell: CanvasCell
}

const canvasCellCache = new WeakMap<NotebookDocument['cells'][number], CachedCanvasCellEntry>()

export function documentCells(
  document: NotebookDocument,
  executingCellId?: string | null
): CanvasCell[] {
  const language = notebookSyntaxLanguage(document)
  return document.cells.map((cell) => {
    const cellLanguage = cell.cellType === 'code' ? language : undefined
    const cellOutputs = cell.cellType === 'code' ? cell.outputs : EMPTY_CELL_OUTPUTS
    const executing = executingCellId === cell.id
    const cached = canvasCellCache.get(cell)
    if (
      cached &&
      cached.id === cell.id &&
      cached.count === cell.executionCount &&
      cached.type === cell.cellType &&
      cached.language === cellLanguage &&
      cached.executing === executing &&
      cached.source === cell.source &&
      cached.outputs === cellOutputs &&
      cached.metadata === cell.metadata
    ) {
      return cached.canvasCell
    }
    const hasErrorOutput =
      cached && cached.outputs === cellOutputs
        ? cached.hasErrorOutput
        : cell.outputs.some((output) => output.outputType === 'error')
    const executionDurationMs =
      cached && cached.metadata === cell.metadata
        ? cached.executionDurationMs
        : cellExecutionDurationMs(cell.metadata)
    const executionCompletedAt =
      cached && cached.metadata === cell.metadata
        ? cached.executionCompletedAt
        : notebookExecutionCompletedAt(cell.metadata)
    const canvasCell: CanvasCell = {
      id: cell.id,
      count: cell.executionCount,
      type: cell.cellType,
      language: cellLanguage,
      state: executing ? 'running' : hasErrorOutput ? 'error' : 'idle',
      source: cell.source,
      executionDurationMs,
      executionCompletedAt,
      outputs: cellOutputs
    }
    canvasCellCache.set(cell, {
      id: cell.id,
      count: cell.executionCount,
      type: cell.cellType,
      language: cellLanguage,
      executing,
      source: cell.source,
      outputs: cellOutputs,
      metadata: cell.metadata,
      hasErrorOutput,
      executionDurationMs,
      executionCompletedAt,
      canvasCell
    })
    return canvasCell
  })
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

const outlineItemsByMarkdownCell = new WeakMap<
  CanvasCell,
  { source: string; items: NotebookOutlineItem[] }
>()

export function notebookOutline(cells: CanvasCell[]): NotebookOutlineItem[] {
  const result: NotebookOutlineItem[] = []
  for (const cell of cells) {
    if (cell.type !== 'markdown') continue
    let cached = outlineItemsByMarkdownCell.get(cell)
    if (!cached || cached.source !== cell.source) {
      const items = cell.source
        .split(/\r?\n/)
        .map((line, lineIndex) => {
          const heading = markdownHeadingTitle(line)
          if (!heading) return null
          return {
            id: `${cell.id}:heading-${lineIndex}`,
            cellId: cell.id,
            level: heading.level,
            title: heading.title
          }
        })
        .filter((item): item is NotebookOutlineItem => Boolean(item))
      cached = { source: cell.source, items }
      outlineItemsByMarkdownCell.set(cell, cached)
    }
    for (const item of cached.items) result.push(item)
  }
  return result
}

export function cellExecutionDurationMs(metadata: JsonObject): number | undefined {
  const phi = objectFromMetadata(metadata, 'phi')
  const duration = phi?.executionDurationMs
  return typeof duration === 'number' && Number.isFinite(duration) ? duration : undefined
}

export function formatExecutionDuration(durationMs: number): string {
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`
  if (durationMs < 10_000) return `${(durationMs / 1000).toFixed(1)}s`
  return `${Math.round(durationMs / 1000)}s`
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function notebookStatus(
  notebook: AnalysisNotebookSummary,
  locale: string = getUiLocale()
): string {
  return `${formatBytes(notebook.bytes)} · ${new Date(notebook.modifiedAt).toLocaleDateString(locale)}`
}

export function registryNotebooks(
  registry: AnalysisNotebookRegistry | null | undefined,
  locale: string = getUiLocale()
): NotebookListEntry[] {
  if (!registry) return []
  return registry.notebooks.map((notebook) => ({
    id: notebook.path,
    path: notebook.relativePath,
    name: notebook.name,
    absolutePath: notebook.path,
    status: notebookStatus(notebook, locale)
  }))
}

export function notebookFileEntry(
  file: AnalysisNotebookFile | null | undefined,
  locale: string = getUiLocale()
): NotebookListEntry | null {
  if (!file) return null
  return {
    id: file.path,
    path: file.relativePath,
    name: file.name,
    absolutePath: file.path,
    status: `${formatBytes(file.bytes)} · ${new Date(file.modifiedAt).toLocaleDateString(locale)}`
  }
}

export function notebookTabLabel(path: string): string {
  return (
    path
      .split(/[\\/]+/)
      .filter(Boolean)
      .at(-1) ?? path
  )
}
