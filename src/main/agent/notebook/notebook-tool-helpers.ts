import { readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { errorMessage } from '../../../shared/errorCodes'
import {
  buildNotebookEnvironmentProvenance,
  insertNotebookCell,
  notebookMetadataWithEnvironmentProvenance,
  updateNotebookCell,
  updateNotebookMetadata,
  type NotebookCell,
  type NotebookCellType,
  type NotebookDocument
} from '../../../shared/notebookDocument'
import {
  notebookCellMetadataWithExecutionDuration,
  notebookDocumentMetadataWithExecutionEnvironment
} from '../../../shared/notebookExecutionMetadata'
import { detectConfiguredAnalysisKernels } from '../environment/index'
import { jupyterConnectionIdentity } from './jupyter-runtime-backend'
import type { JupyterServerConnection } from './analysis-jupyter-server'
import type {
  AnalysisNotebookExecutor,
  NotebookKernelVariableSummary
} from './analysis-jupyter-execution'
import type { NotebookToolAction } from './notebook-tools'
import { notebookExecutionEnvironmentForKernel } from './analysis-kernels'

export type NotebookExecution = Awaited<ReturnType<AnalysisNotebookExecutor['executeCell']>>

export function stringValue(value: unknown, name: string): string {
  if (typeof value === 'string' && value.trim()) return value
  throw new Error(`缺少必填参数: ${name}`)
}

export function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

export function optionalBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

export function optionalIndex(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined
}

export function optionalCellNumber(value: unknown, paramName = 'cellNumber'): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error(`${paramName} 必须是从 1 开始的整数`)
  }
  return value
}

export function cellTypeValue(value: unknown): NotebookCellType {
  if (value === 'markdown' || value === 'raw' || value === 'code') return value
  return 'code'
}

export function execModeValue(value: unknown): 'append' | 'replace_last' {
  if (value === undefined || value === null) return 'append'
  if (value === 'append' || value === 'replace_last') return value
  throw new Error('mode 必须是 append 或 replace_last')
}

export function isNotebookMissingError(error: unknown): boolean {
  const code = error instanceof Error && 'code' in error ? String(error.code) : ''
  const message = errorMessage(error).toLocaleLowerCase()
  return (
    code === 'ENOENT' ||
    ['does not exist', 'no such file', 'missing', '不存在'].some((text) => message.includes(text))
  )
}

export function isUntouchedEmptyCodeCell(cell: NotebookCell): boolean {
  return (
    cell.cellType === 'code' &&
    cell.source.trim().length === 0 &&
    cell.executionCount === null &&
    cell.outputs.length === 0
  )
}

function truncate(value: string, maxLength = 1200): string {
  if (value.length <= maxLength) return value
  return `${value.slice(0, maxLength - 1)}…`
}

const RICH_IMAGE_MIME_TYPES = ['image/png', 'image/svg+xml', 'image/jpeg'] as const

function hasNonEmptyMimeValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0
  if (Array.isArray(value)) {
    return value.some((item) => typeof item === 'string' && item.trim().length > 0)
  }
  return false
}

export function outputSummary(cell: NotebookCell): string[] {
  return cell.outputs
    .map((output) => {
      if (output.outputType === 'stream') return truncate(output.text ?? '', 600)
      if (output.outputType === 'error') {
        return truncate(`${output.ename ?? 'Error'}: ${output.evalue ?? ''}`, 600)
      }
      const dataRecord =
        output.data && typeof output.data === 'object' && !Array.isArray(output.data)
          ? output.data
          : {}
      const imageMime = RICH_IMAGE_MIME_TYPES.find((mime) => hasNonEmptyMimeValue(dataRecord[mime]))
      const data = dataRecord['text/plain']
      const plainText =
        typeof data === 'string'
          ? truncate(data, 600)
          : Array.isArray(data)
            ? truncate(data.filter((item) => typeof item === 'string').join(''), 600)
            : ''
      if (imageMime) return plainText ? `[${imageMime}] ${plainText}` : `[${imageMime}]`
      if (plainText) return plainText
      return output.outputType
    })
    .filter((text) => text.length > 0)
}

export function cellNumberForIndex(index: number): number {
  return index + 1
}

export function cellLabel(index: number): string {
  return `Cell ${cellNumberForIndex(index)}`
}

export function summarizeCell(
  cell: NotebookCell,
  index: number,
  includeOutputs: boolean
): Record<string, unknown> {
  return {
    cellNumber: cellNumberForIndex(index),
    id: cell.id,
    cellType: cell.cellType,
    executionCount: cell.executionCount,
    source: cell.source,
    ...(includeOutputs ? { outputs: outputSummary(cell) } : {})
  }
}

const CONDA_INTERPRETER_VERSION_CACHE = new Map<
  string,
  { condaMetaDir: string | null; mtimeMs: number; version: string | undefined }
>()
const MAX_CONDA_VERSION_CACHE_ENTRIES = 64

export function applyExecutedCellMetadata(
  document: NotebookDocument,
  cell: NotebookCell,
  execution: NotebookExecution,
  kernelContext: {
    sessionKernelName?: string
    sessionDisplayName?: string
    targetKernelName: string
  },
  kernels: ReturnType<typeof detectConfiguredAnalysisKernels>
): NotebookDocument {
  const executedKernelName = kernelContext.sessionKernelName ?? kernelContext.targetKernelName
  const executionEnvironment = notebookExecutionEnvironmentForKernel(executedKernelName, kernels)
  const executedKernel = kernels.kernels.find((item) => item.name === executedKernelName)
  const environmentProvenance = buildNotebookEnvironmentProvenance({
    kernelName: executedKernelName,
    kernelDisplayName: kernelContext.sessionDisplayName,
    kernel: executedKernel,
    interpreterVersion: condaMetaInterpreterVersion(
      executedKernel?.executable,
      executedKernel?.language
    ),
    documentMetadata: document.metadata
  })
  let nextDocument = updateNotebookCell(document, cell.id, {
    executionCount: execution.executionCount,
    outputs: execution.outputs,
    metadata: notebookCellMetadataWithExecutionDuration(
      cell.metadata,
      execution,
      executionEnvironment
    )
  })
  if (executionEnvironment || environmentProvenance) {
    let nextMetadata = nextDocument.metadata
    if (executionEnvironment) {
      nextMetadata = notebookDocumentMetadataWithExecutionEnvironment(
        nextMetadata,
        executionEnvironment,
        execution.completedAt
      )
    }
    if (environmentProvenance) {
      nextMetadata = notebookMetadataWithEnvironmentProvenance(nextMetadata, environmentProvenance)
    }
    nextDocument = updateNotebookMetadata(nextDocument, nextMetadata)
  }
  return nextDocument
}

function condaMetaInterpreterVersion(
  executable: string | undefined,
  language: string | undefined
): string | undefined {
  if (!executable || (language !== 'python' && language !== 'r')) return undefined
  const cacheKey = `${language}\0${executable}`
  const cached = CONDA_INTERPRETER_VERSION_CACHE.get(cacheKey)
  if (cached) {
    if (cached.condaMetaDir === null) return cached.version
    try {
      if (statSync(cached.condaMetaDir).mtimeMs === cached.mtimeMs) return cached.version
    } catch {
      CONDA_INTERPRETER_VERSION_CACHE.delete(cacheKey)
    }
  }
  const pattern =
    language === 'python' ? /^python-(\d[^-]*)-.*\.json$/ : /^r-base-(\d[^-]*)-.*\.json$/
  const label = language === 'python' ? 'Python' : 'R'
  let dir = dirname(executable)
  for (let depth = 0; depth < 5; depth += 1) {
    const condaMetaDir = join(dir, 'conda-meta')
    try {
      const mtimeMs = statSync(condaMetaDir).mtimeMs
      const record = readdirSync(condaMetaDir).find((file) => pattern.test(file))
      const match = record?.match(pattern)
      const version = match?.[1] ? `${label} ${match[1]}` : undefined
      if (CONDA_INTERPRETER_VERSION_CACHE.size >= MAX_CONDA_VERSION_CACHE_ENTRIES) {
        const oldest = CONDA_INTERPRETER_VERSION_CACHE.keys().next().value
        if (oldest !== undefined) CONDA_INTERPRETER_VERSION_CACHE.delete(oldest)
      }
      CONDA_INTERPRETER_VERSION_CACHE.set(cacheKey, { condaMetaDir, mtimeMs, version })
      if (version) return version
    } catch {
      // Not a conda prefix at this directory depth.
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

export function formatRunAllSummary(input: {
  relativePath: string
  totalCodeCells: number
  executedCount: number
  passedCount: number
  failedCount: number
  stoppedOnError: boolean
}): string {
  if (input.totalCodeCells === 0) return `${input.relativePath} 没有可运行的 code cell。`
  if (input.failedCount === 0) {
    return `已顺序运行 ${input.relativePath} 的全部 ${input.executedCount} 个 code cell，全部通过。`
  }
  return `已顺序运行 ${input.relativePath} 的 ${input.executedCount}/${input.totalCodeCells} 个 code cell：${input.passedCount} 个通过，${input.failedCount} 个出错${input.stoppedOnError ? '（已在首个错误处停止）' : ''}。`
}

export function applyExecCellMutation(input: {
  document: NotebookDocument
  mode: 'append' | 'replace_last'
  code: string
  heading?: string
}): {
  document: NotebookDocument
  targetCellId: string
  changes: Array<{ changeKind: 'inserted' | 'updated'; cellId: string }>
} {
  let document = input.document
  const changes: Array<{ changeKind: 'inserted' | 'updated'; cellId: string }> = []
  const appendCells = (): string => {
    if (input.heading) {
      const idx = document.cells.length
      document = insertNotebookCell(document, idx, { cellType: 'markdown', source: input.heading })
      changes.push({ changeKind: 'inserted', cellId: document.cells[idx].id })
    }
    const codeIdx = document.cells.length
    document = insertNotebookCell(document, codeIdx, { cellType: 'code', source: input.code })
    const codeCell = document.cells[codeIdx]
    changes.push({ changeKind: 'inserted', cellId: codeCell.id })
    return codeCell.id
  }

  if (document.cells.length === 1 && isUntouchedEmptyCodeCell(document.cells[0])) {
    const emptyCell = document.cells[0]
    if (input.heading) {
      document = insertNotebookCell(document, 0, { cellType: 'markdown', source: input.heading })
      changes.push({ changeKind: 'inserted', cellId: document.cells[0].id })
    }
    document = updateNotebookCell(document, emptyCell.id, { source: input.code })
    changes.push({ changeKind: 'updated', cellId: emptyCell.id })
    return { document, targetCellId: emptyCell.id, changes }
  }

  if (input.mode === 'replace_last') {
    const lastCodeCell = [...document.cells].reverse().find((cell) => cell.cellType === 'code')
    if (lastCodeCell) {
      document = updateNotebookCell(document, lastCodeCell.id, {
        source: input.code,
        executionCount: null,
        outputs: []
      })
      changes.push({ changeKind: 'updated', cellId: lastCodeCell.id })
      return { document, targetCellId: lastCodeCell.id, changes }
    }
    const targetCellId = appendCells()
    return { document, targetCellId, changes }
  }

  const targetCellId = appendCells()
  return { document, targetCellId, changes }
}

export function validateMachineActionTimeoutMs(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(
      `machineActionTimeoutMs must be a positive finite number, got ${String(timeoutMs)}`
    )
  }
  return timeoutMs
}

export function abortErrorForSignal(signal: AbortSignal, action: NotebookToolAction): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error(
    typeof reason === 'string' && reason.length > 0
      ? reason
      : `Notebook action '${action}' was aborted.`
  )
  error.name = 'AbortError'
  return error
}

export function runBoundedNotebookAction<T>(
  action: Exclude<NotebookToolAction, 'run_cell' | 'exec' | 'run_all'>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  operation: (phaseSignal: AbortSignal) => Promise<T>
): Promise<T> {
  signal?.throwIfAborted()
  const phaseController = new AbortController()
  return new Promise<T>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      signal?.removeEventListener('abort', onAbort)
    }
    const finishResolve = (value: T): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const finishReject = (error: unknown): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onAbort = (): void => {
      const abortError = abortErrorForSignal(signal!, action)
      phaseController.abort(abortError)
      finishReject(abortError)
    }
    timer = setTimeout(() => {
      const timeoutError = new Error(`Notebook action '${action}' timed out after ${timeoutMs}ms.`)
      phaseController.abort(timeoutError)
      finishReject(timeoutError)
    }, timeoutMs)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
    Promise.resolve()
      .then(() => operation(phaseController.signal))
      .then(finishResolve, finishReject)
  })
}

export function resolveCellInsertIndex(
  cells: readonly NotebookCell[],
  params: Record<string, unknown>
): number {
  const beforeCellId = optionalString(params.beforeCellId)
  const afterCellId = optionalString(params.afterCellId)
  const cellNumber = optionalCellNumber(params.cellNumber)
  let index =
    cellNumber !== undefined ? cellNumber - 1 : (optionalIndex(params.index) ?? cells.length)
  if (beforeCellId) {
    index = cells.findIndex((cell) => cell.id === beforeCellId)
    if (index < 0) throw new Error(`Notebook cell not found: ${beforeCellId}`)
  } else if (afterCellId) {
    index = cells.findIndex((cell) => cell.id === afterCellId)
    if (index < 0) throw new Error(`Notebook cell not found: ${afterCellId}`)
    index += 1
  }
  return index
}

export function buildExecutedCellToolResult(input: {
  path: string
  relativePath: string
  document: NotebookDocument
  cellId: string
  fallbackCell: NotebookCell
  execution: NotebookExecution
  sessionStatus: unknown
  kernelVariables?: NotebookKernelVariableSummary[]
}): { summary: string; kind: string; [key: string]: unknown } {
  const cell = input.document.cells.find((item) => item.id === input.cellId) ?? input.fallbackCell
  const index = input.document.cells.indexOf(cell)
  return {
    kind: 'notebook_cell_executed',
    summary: `已运行 ${input.relativePath} 的 ${
      index >= 0 ? cellLabel(index) : `cell: ${input.cellId}`
    }，状态 ${input.execution.state}。`,
    path: input.path,
    relativePath: input.relativePath,
    revision: input.document.revision,
    cellId: input.cellId,
    ...(index >= 0
      ? { cellNumber: cellNumberForIndex(index), cell: summarizeCell(cell, index, false) }
      : {}),
    execution: {
      state: input.execution.state,
      executionCount: input.execution.executionCount,
      startedAt: input.execution.startedAt,
      completedAt: input.execution.completedAt,
      outputs: outputSummary(cell)
    },
    ...(input.kernelVariables ? { kernelVariables: input.kernelVariables } : {}),
    sessionStatus: input.sessionStatus
  }
}

export function buildNotebookListToolResult(
  projectCwd: string,
  registry: {
    truncated: boolean
    notebooks: ReadonlyArray<{
      path: string
      relativePath: string
      name: string
      modifiedAt: string
    }>
  }
): { summary: string; kind: string; [key: string]: unknown } {
  return {
    kind: 'notebook_list',
    summary:
      registry.notebooks.length > 0
        ? `找到 ${registry.notebooks.length} 个 notebook。`
        : '当前项目没有找到 .ipynb notebook。',
    projectCwd,
    truncated: registry.truncated,
    notebooks: registry.notebooks.map((notebook) => ({
      path: notebook.path,
      relativePath: notebook.relativePath,
      name: notebook.name,
      modifiedAt: notebook.modifiedAt
    }))
  }
}

export function buildRunAllToolResult(input: {
  path: string
  relativePath: string
  revision: string
  savedRevision: string
  saved: boolean
  saveError?: string
  totalCodeCells: number
  passedCount: number
  failedCount: number
  stoppedOnError: boolean
  results: Array<Record<string, unknown>>
  kernelVariables?: NotebookKernelVariableSummary[]
}): { summary: string; kind: string; [key: string]: unknown } {
  const summary = formatRunAllSummary({
    relativePath: input.relativePath,
    totalCodeCells: input.totalCodeCells,
    executedCount: input.results.length,
    passedCount: input.passedCount,
    failedCount: input.failedCount,
    stoppedOnError: input.stoppedOnError
  })
  return {
    kind: 'notebook_run_all',
    summary,
    path: input.path,
    relativePath: input.relativePath,
    revision: input.revision,
    savedRevision: input.savedRevision,
    saved: input.saved,
    ...(input.saveError ? { saveError: input.saveError } : {}),
    totalCodeCells: input.totalCodeCells,
    executedCount: input.results.length,
    passedCount: input.passedCount,
    failedCount: input.failedCount,
    stoppedOnError: input.stoppedOnError,
    results: input.results,
    ...(input.kernelVariables ? { kernelVariables: input.kernelVariables } : {})
  }
}

export function buildNotebookSnapshotToolResult(input: {
  kind: 'notebook_created' | 'notebook_document'
  summary: string
  path: string
  relativePath: string
  document: NotebookDocument
  savedRevision: string
  includeOutputs: boolean
}): { summary: string; kind: string; [key: string]: unknown } {
  return {
    kind: input.kind,
    summary: input.summary,
    path: input.path,
    relativePath: input.relativePath,
    revision: input.document.revision,
    savedRevision: input.savedRevision,
    cells: input.document.cells.map((cell, index) =>
      summarizeCell(cell, index, input.includeOutputs)
    )
  }
}

export function isSameExecutionTarget(
  current:
    { sessionId: string; kernelId: string; connection: JupyterServerConnection } | null | undefined,
  target: { sessionId: string; kernelId: string; connection: JupyterServerConnection }
): boolean {
  if (!current || current.sessionId !== target.sessionId || current.kernelId !== target.kernelId) {
    return false
  }
  return (
    current.connection === target.connection ||
    jupyterConnectionIdentity(current.connection) === jupyterConnectionIdentity(target.connection)
  )
}

export function buildCellMutationToolResult(input: {
  kind: 'notebook_cell_inserted' | 'notebook_cell_updated' | 'notebook_cell_deleted'
  summary: string
  path: string
  relativePath: string
  revision: string
  cellIndex: number
  cell?: NotebookCell
  cellId?: string
}): { summary: string; kind: string; [key: string]: unknown } {
  return {
    kind: input.kind,
    summary: input.summary,
    path: input.path,
    relativePath: input.relativePath,
    revision: input.revision,
    ...(input.cellIndex >= 0 ? { cellNumber: cellNumberForIndex(input.cellIndex) } : {}),
    ...(input.cellId ? { cellId: input.cellId } : {}),
    ...(input.kind !== 'notebook_cell_deleted'
      ? {
          cell:
            input.cell && input.cellIndex >= 0
              ? summarizeCell(input.cell, input.cellIndex, false)
              : undefined
        }
      : {})
  }
}

export function buildRunAllCellEntry(
  document: NotebookDocument,
  cellId: string,
  execution: NotebookExecution
): Record<string, unknown> {
  const cell = document.cells.find((item) => item.id === cellId)
  const cellIndex = cell ? document.cells.indexOf(cell) : -1
  return {
    ...(cellIndex >= 0 ? { cellNumber: cellNumberForIndex(cellIndex) } : {}),
    cellId,
    state: execution.state,
    executionCount: execution.executionCount,
    outputs: cell ? outputSummary(cell) : []
  }
}
