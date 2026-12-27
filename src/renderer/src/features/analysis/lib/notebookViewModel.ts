import { analysisCopy } from './analysisUiCopy'
import { getUiLocale } from '../../../lib/i18n'
import { fileNameFromPath } from '../../../lib/workspacePaths'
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
  AnalysisNotebookSummary
} from '../../../types'

export {
  buildNotebookAiContextOptions,
  dataframeColumnsFromOutputs,
  dataframeColumnTypeLabel,
  dataframePreviewFromCells,
  dataframeShapeFromOutputs,
  importContextPreviewValue,
  markdownHeadingTitle,
  notebookOutline,
  notebookOutputDataKind,
  notebookOutputPreview,
  notebookOutputTextChunks,
  plainMarkdownInlineText,
  previewTextValue,
  sourceMentionsVariable,
  stripHtmlPreview,
  truncateContextPreview
} from './notebookCellAnalysis'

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
  const name = fileNameFromPath(path) || path
  return {
    id: `data_source:${path}`,
    kind: 'data_source',
    name,
    detail: path,
    preview: { source: path }
  }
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
