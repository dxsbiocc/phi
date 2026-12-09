import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  buildNotebookEnvironmentProvenance,
  deleteNotebookCell,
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
import { jupyterConnectionIdentity } from './jupyter-runtime-backend'
import { detectConfiguredAnalysisKernels } from '../environment/index'
import { notebookExecutionEnvironmentForKernel } from './analysis-kernels'
import {
  AnalysisNotebookExecutor,
  JupyterKernelExecutionStoppedError
} from './analysis-jupyter-execution'
import { AnalysisNotebookSessionRegistry } from './analysis-jupyter-sessions'
import { openProjectNotebook, type AnalysisNotebookFile } from './analysis-notebook-files'
import { createLocalNotebookWorkspace, type NotebookWorkspace } from './notebook-workspace'
import type {
  NotebookToolAction,
  NotebookToolDispatchControl,
  NotebookToolRequest
} from './notebook-tools'

import { isRecord } from '../../../shared/guards'
import { errorMessage } from '../../../shared/errorCodes'
type NotebookWorkspaceRef = {
  workingDirectory: string
  name?: string
}

type NotebookWorkspaceState = {
  file: AnalysisNotebookFile
  document: NotebookDocument
  savedRevision: string
}

type NotebookExecution = Awaited<ReturnType<AnalysisNotebookExecutor['executeCell']>>
type NotebookExecutionTarget = NonNullable<
  ReturnType<AnalysisNotebookSessionRegistry['executionTarget']>
>
type NotebookSessionStatus = Awaited<ReturnType<AnalysisNotebookSessionRegistry['ensureSession']>>

export type NotebookDraftChangeSource = 'agent' | 'renderer'

export type NotebookDraftChange = {
  source: NotebookDraftChangeSource
  projectCwd: string
  path: string
  relativePath: string
  document: NotebookDocument
  savedRevision: string
  contentHash?: string
  changeKind?: 'synced' | 'inserted' | 'updated' | 'deleted' | 'executed' | 'saved'
  changedCellId?: string
  focusCellId?: string
}

type NotebookDraftChangeMetadata = Pick<
  NotebookDraftChange,
  'changeKind' | 'changedCellId' | 'focusCellId'
>

type NotebookToolResult = {
  summary: string
  kind: string
  [key: string]: unknown
}

const DEFAULT_MACHINE_ACTION_TIMEOUT_MS = 60_000

type ConstructorOptions = {
  resolveWorkspaceByCwd: (cwd: string) => NotebookWorkspaceRef | null | undefined
  resolveNotebookWorkspaceByCwd?: (cwd: string) => NotebookWorkspace | null | undefined
  resolveKernelsByCwd?: (cwd: string) => ReturnType<typeof detectConfiguredAnalysisKernels>
  ensureJupyterServerReady: (
    projectCwd: string,
    control?: NotebookToolDispatchControl
  ) => Promise<void>
  notebookSessionRegistry: AnalysisNotebookSessionRegistry
  notebookExecutor: AnalysisNotebookExecutor
  onDraftChanged?: (change: NotebookDraftChange) => void
  /** Bounds pure-machine non-`run_cell` actions; never cuts off `run_cell` human approval/build waits. */
  machineActionTimeoutMs?: number
}

function stringValue(value: unknown, name: string): string {
  if (typeof value === 'string' && value.trim()) return value
  throw new Error(`缺少必填参数: ${name}`)
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function optionalBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function optionalIndex(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined
}

function optionalCellNumber(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('cellNumber 必须是从 1 开始的数字')
  }
  const cellNumber = Math.trunc(value)
  if (cellNumber < 1) {
    throw new Error('cellNumber 必须从 1 开始')
  }
  return cellNumber
}

function cellTypeValue(value: unknown): NotebookCellType {
  if (value === 'markdown' || value === 'raw' || value === 'code') return value
  return 'code'
}

function truncate(value: string, maxLength = 1200): string {
  if (value.length <= maxLength) return value
  return `${value.slice(0, maxLength - 1)}…`
}

function outputSummary(cell: NotebookCell): string[] {
  return cell.outputs
    .map((output) => {
      if (output.outputType === 'stream') return truncate(output.text ?? '', 600)
      if (output.outputType === 'error') {
        return truncate(`${output.ename ?? 'Error'}: ${output.evalue ?? ''}`, 600)
      }
      const data = output.data['text/plain']
      if (typeof data === 'string') return truncate(data, 600)
      if (Array.isArray(data))
        return truncate(data.filter((item) => typeof item === 'string').join(''), 600)
      return output.outputType
    })
    .filter((text) => text.length > 0)
}

function cellNumberForIndex(index: number): number {
  return index + 1
}

function cellLabel(index: number): string {
  return `Cell ${cellNumberForIndex(index)}`
}

function summarizeCell(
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

export class AnalysisNotebookToolExecutor {
  private readonly resolveWorkspaceByCwd: ConstructorOptions['resolveWorkspaceByCwd']
  private readonly resolveNotebookWorkspaceByCwd?: ConstructorOptions['resolveNotebookWorkspaceByCwd']
  private readonly resolveKernelsByCwd: NonNullable<ConstructorOptions['resolveKernelsByCwd']>
  private readonly ensureJupyterServerReady: ConstructorOptions['ensureJupyterServerReady']
  private readonly notebookSessionRegistry: AnalysisNotebookSessionRegistry
  private readonly notebookExecutor: AnalysisNotebookExecutor
  private readonly onDraftChanged?: ConstructorOptions['onDraftChanged']
  private readonly machineActionTimeoutMs: number
  private readonly states = new Map<string, NotebookWorkspaceState>()
  private readonly aliases = new Map<string, string>()
  private readonly localWorkspaces = new Map<string, NotebookWorkspace>()

  constructor(options: ConstructorOptions) {
    this.resolveWorkspaceByCwd = options.resolveWorkspaceByCwd
    this.resolveNotebookWorkspaceByCwd = options.resolveNotebookWorkspaceByCwd
    this.resolveKernelsByCwd = options.resolveKernelsByCwd ?? detectConfiguredAnalysisKernels
    this.ensureJupyterServerReady = options.ensureJupyterServerReady
    this.notebookSessionRegistry = options.notebookSessionRegistry
    this.notebookExecutor = options.notebookExecutor
    this.onDraftChanged = options.onDraftChanged
    this.machineActionTimeoutMs = validateMachineActionTimeoutMs(
      options.machineActionTimeoutMs ?? DEFAULT_MACHINE_ACTION_TIMEOUT_MS
    )
  }

  async execute(
    request: NotebookToolRequest,
    control: NotebookToolDispatchControl = {}
  ): Promise<NotebookToolResult> {
    this.checkDispatch(control)
    const project = this.workspaceForCwd(request.cwd)
    const params = isRecord(request.params) ? request.params : {}
    switch (request.action) {
      case 'list':
        return this.runBoundedMachineAction('list', control.signal, () => this.list(project))
      case 'create':
        return this.runBoundedMachineAction('create', control.signal, (phaseSignal) =>
          this.create(project, params, phaseSignal, control)
        )
      case 'read':
        return this.runBoundedMachineAction('read', control.signal, (phaseSignal) =>
          this.read(project, params, phaseSignal)
        )
      case 'insert_cell':
        return this.runBoundedMachineAction('insert_cell', control.signal, (phaseSignal) =>
          this.insertCell(project, params, phaseSignal, control)
        )
      case 'update_cell':
        return this.runBoundedMachineAction('update_cell', control.signal, (phaseSignal) =>
          this.updateCell(project, params, phaseSignal, control)
        )
      case 'delete_cell':
        return this.runBoundedMachineAction('delete_cell', control.signal, (phaseSignal) =>
          this.deleteCell(project, params, phaseSignal, control)
        )
      case 'run_cell':
        return this.runCell(project, params, control)
      case 'save':
        return this.runBoundedMachineAction('save', control.signal, (phaseSignal) =>
          this.save(project, params, phaseSignal, control)
        )
      default:
        return assertNever(request.action)
    }
  }

  syncDraft(input: {
    cwd: string
    path: string
    file?: AnalysisNotebookFile
    document: NotebookDocument
    savedRevision?: string
    refreshFileBasis?: boolean
    source?: NotebookDraftChangeSource
  }): NotebookDraftChange {
    const project = this.workspaceForCwd(input.cwd)
    const existing = this.existingStateFor(project, input.path)
    const state =
      existing ??
      (input.file
        ? this.storeState(project, input.path, input.file)
        : this.localStateForSync(project, input.path))
    if (input.file && input.refreshFileBasis) state.file = input.file
    state.document = input.document
    if (input.savedRevision) state.savedRevision = input.savedRevision
    return this.emitDraftChanged(project, state, input.source ?? 'renderer', {
      changeKind: 'synced'
    })
  }

  private workspaceForCwd(cwd: string): NotebookWorkspaceRef {
    const workspace = this.resolveWorkspaceByCwd(cwd)
    if (!workspace) throw new Error('请选择一个已添加的项目或当前 workspace')
    return workspace
  }

  private aliasKey(projectCwd: string, notebookPath: string): string {
    return `${projectCwd}\0${notebookPath}`
  }

  private stateKey(projectCwd: string, notebookPath: string): string {
    return `${projectCwd}\0${notebookPath}`
  }

  private existingStateFor(
    project: NotebookWorkspaceRef,
    notebookPath: string
  ): NotebookWorkspaceState | undefined {
    const alias = this.aliases.get(this.aliasKey(project.workingDirectory, notebookPath))
    if (alias) {
      const existing = this.states.get(alias)
      if (existing) return existing
    }
    return undefined
  }

  private storeState(
    project: NotebookWorkspaceRef,
    notebookPath: string,
    file: AnalysisNotebookFile
  ): NotebookWorkspaceState {
    const key = this.stateKey(project.workingDirectory, file.path)
    const existing = this.states.get(key)
    if (existing) {
      this.aliases.set(this.aliasKey(project.workingDirectory, notebookPath), key)
      return existing
    }
    const state = { file, document: file.document, savedRevision: file.savedRevision }
    this.states.set(key, state)
    for (const alias of [notebookPath, file.path, file.relativePath]) {
      this.aliases.set(this.aliasKey(project.workingDirectory, alias), key)
    }
    return state
  }

  private async stateFor(
    project: NotebookWorkspaceRef,
    notebookPath: string,
    phaseSignal?: AbortSignal
  ): Promise<NotebookWorkspaceState> {
    const existing = this.existingStateFor(project, notebookPath)
    if (existing) return existing
    const file = await this.notebookWorkspace(project).open(notebookPath)
    phaseSignal?.throwIfAborted()
    return this.storeState(project, notebookPath, file)
  }

  private localStateForSync(
    project: NotebookWorkspaceRef,
    notebookPath: string
  ): NotebookWorkspaceState {
    const existing = this.existingStateFor(project, notebookPath)
    if (existing) return existing
    if (this.resolveNotebookWorkspaceByCwd?.(project.workingDirectory)) {
      throw new Error('请先打开 notebook 后再同步草稿')
    }
    const file = openProjectNotebook(project.workingDirectory, notebookPath)
    return this.storeState(project, notebookPath, file)
  }

  private notebookWorkspace(project: NotebookWorkspaceRef): NotebookWorkspace {
    const injected = this.resolveNotebookWorkspaceByCwd?.(project.workingDirectory)
    if (injected) return injected
    let workspace = this.localWorkspaces.get(project.workingDirectory)
    if (!workspace) {
      workspace = createLocalNotebookWorkspace(project.workingDirectory)
      this.localWorkspaces.set(project.workingDirectory, workspace)
    }
    return workspace
  }

  private async list(project: NotebookWorkspaceRef): Promise<NotebookToolResult> {
    const registry = await this.notebookWorkspace(project).list()
    return {
      kind: 'notebook_list',
      summary:
        registry.notebooks.length > 0
          ? `找到 ${registry.notebooks.length} 个 notebook。`
          : '当前项目没有找到 .ipynb notebook。',
      projectCwd: project.workingDirectory,
      truncated: registry.truncated,
      notebooks: registry.notebooks.map((notebook) => ({
        path: notebook.path,
        relativePath: notebook.relativePath,
        name: notebook.name,
        modifiedAt: notebook.modifiedAt
      }))
    }
  }

  private async create(
    project: NotebookWorkspaceRef,
    params: Record<string, unknown>,
    phaseSignal: AbortSignal,
    control: NotebookToolDispatchControl
  ): Promise<NotebookToolResult> {
    const requestedPath = optionalString(params.path)
    const initialCode = typeof params.initialCode === 'string' ? params.initialCode : undefined
    const created = await this.notebookWorkspace(project).create(requestedPath, initialCode)
    this.assertPhaseLive(phaseSignal, control)
    const state = this.storeState(project, requestedPath ?? created.path, created)
    const firstCellId = state.document.cells[0]?.id
    this.emitDraftChanged(project, state, 'agent', {
      changeKind: 'saved',
      ...(firstCellId ? { focusCellId: firstCellId } : {})
    })
    return {
      kind: 'notebook_created',
      summary: `已创建 ${state.file.relativePath}（${state.document.cells.length} 个 cell）。`,
      path: state.file.path,
      relativePath: state.file.relativePath,
      revision: state.document.revision,
      savedRevision: state.savedRevision,
      cells: state.document.cells.map((cell, index) => summarizeCell(cell, index, false))
    }
  }

  private async read(
    project: NotebookWorkspaceRef,
    params: Record<string, unknown>,
    phaseSignal: AbortSignal
  ): Promise<NotebookToolResult> {
    const state = await this.stateFor(project, stringValue(params.path, 'path'), phaseSignal)
    const includeOutputs = optionalBoolean(params.includeOutputs, true)
    return {
      kind: 'notebook_document',
      summary: `${state.file.relativePath}: ${state.document.cells.length} 个 cell，当前草稿 revision ${state.document.revision}。`,
      path: state.file.path,
      relativePath: state.file.relativePath,
      revision: state.document.revision,
      savedRevision: state.savedRevision,
      cells: state.document.cells.map((cell, index) => summarizeCell(cell, index, includeOutputs))
    }
  }

  private async insertCell(
    project: NotebookWorkspaceRef,
    params: Record<string, unknown>,
    phaseSignal: AbortSignal,
    control: NotebookToolDispatchControl
  ): Promise<NotebookToolResult> {
    const state = await this.stateFor(project, stringValue(params.path, 'path'), phaseSignal)
    this.assertPhaseLive(phaseSignal, control)
    const beforeCellId = optionalString(params.beforeCellId)
    const afterCellId = optionalString(params.afterCellId)
    const cellNumber = optionalCellNumber(params.cellNumber)
    let index =
      cellNumber !== undefined
        ? cellNumber - 1
        : (optionalIndex(params.index) ?? state.document.cells.length)
    if (beforeCellId) {
      index = state.document.cells.findIndex((cell) => cell.id === beforeCellId)
      if (index < 0) throw new Error(`Notebook cell not found: ${beforeCellId}`)
    } else if (afterCellId) {
      index = state.document.cells.findIndex((cell) => cell.id === afterCellId)
      if (index < 0) throw new Error(`Notebook cell not found: ${afterCellId}`)
      index += 1
    }

    const boundedIndex = Math.max(0, Math.min(index, state.document.cells.length))
    state.document = insertNotebookCell(state.document, index, {
      cellType: cellTypeValue(params.cellType),
      source: stringValue(params.source, 'source')
    })
    const cell = state.document.cells[boundedIndex]
    this.emitDraftChanged(project, state, 'agent', {
      changeKind: 'inserted',
      changedCellId: cell.id,
      focusCellId: cell.id
    })
    return {
      kind: 'notebook_cell_inserted',
      summary: `已在 ${state.file.relativePath} 插入 ${cell.cellType} ${cellLabel(boundedIndex)}。`,
      path: state.file.path,
      relativePath: state.file.relativePath,
      revision: state.document.revision,
      cellNumber: cellNumberForIndex(boundedIndex),
      cell: summarizeCell(cell, boundedIndex, false)
    }
  }

  private async updateCell(
    project: NotebookWorkspaceRef,
    params: Record<string, unknown>,
    phaseSignal: AbortSignal,
    control: NotebookToolDispatchControl
  ): Promise<NotebookToolResult> {
    const state = await this.stateFor(project, stringValue(params.path, 'path'), phaseSignal)
    this.assertPhaseLive(phaseSignal, control)
    const cellId = stringValue(params.cellId, 'cellId')
    const patch: Parameters<typeof updateNotebookCell>[2] = {
      source: stringValue(params.source, 'source')
    }
    if (params.cellType !== undefined) patch.cellType = cellTypeValue(params.cellType)
    state.document = updateNotebookCell(state.document, cellId, patch)
    const cell = state.document.cells.find((item) => item.id === cellId)
    const cellIndex = cell ? state.document.cells.indexOf(cell) : -1
    this.emitDraftChanged(project, state, 'agent', {
      changeKind: 'updated',
      changedCellId: cellId,
      focusCellId: cell?.id
    })
    return {
      kind: 'notebook_cell_updated',
      summary: `已更新 ${state.file.relativePath} 的 ${
        cellIndex >= 0 ? cellLabel(cellIndex) : `cell: ${cellId}`
      }。`,
      path: state.file.path,
      relativePath: state.file.relativePath,
      revision: state.document.revision,
      ...(cellIndex >= 0 ? { cellNumber: cellNumberForIndex(cellIndex) } : {}),
      cell: cell && cellIndex >= 0 ? summarizeCell(cell, cellIndex, false) : undefined
    }
  }

  private async deleteCell(
    project: NotebookWorkspaceRef,
    params: Record<string, unknown>,
    phaseSignal: AbortSignal,
    control: NotebookToolDispatchControl
  ): Promise<NotebookToolResult> {
    const state = await this.stateFor(project, stringValue(params.path, 'path'), phaseSignal)
    this.assertPhaseLive(phaseSignal, control)
    const cellId = stringValue(params.cellId, 'cellId')
    const cellIndex = state.document.cells.findIndex((item) => item.id === cellId)
    if (cellIndex < 0) throw new Error(`Notebook cell not found: ${cellId}`)
    state.document = deleteNotebookCell(state.document, cellId)
    this.emitDraftChanged(project, state, 'agent', {
      changeKind: 'deleted',
      changedCellId: cellId
    })
    return {
      kind: 'notebook_cell_deleted',
      summary: `已删除 ${state.file.relativePath} 的 ${cellLabel(cellIndex)}。`,
      path: state.file.path,
      relativePath: state.file.relativePath,
      revision: state.document.revision,
      cellNumber: cellNumberForIndex(cellIndex),
      cellId
    }
  }

  private checkDispatch(control: NotebookToolDispatchControl): void {
    control.signal?.throwIfAborted()
    control.beforeDispatch?.()
  }

  private assertPhaseLive(phaseSignal: AbortSignal, control: NotebookToolDispatchControl): void {
    phaseSignal.throwIfAborted()
    this.checkDispatch(control)
  }

  private runBoundedMachineAction<T>(
    action: Exclude<NotebookToolAction, 'run_cell'>,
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
        const timeoutError = new Error(
          `Notebook action '${action}' timed out after ${this.machineActionTimeoutMs}ms.`
        )
        phaseController.abort(timeoutError)
        finishReject(timeoutError)
      }, this.machineActionTimeoutMs)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      Promise.resolve()
        .then(() => operation(phaseController.signal))
        .then(finishResolve, finishReject)
    })
  }

  private async runCell(
    project: NotebookWorkspaceRef,
    params: Record<string, unknown>,
    control: NotebookToolDispatchControl
  ): Promise<NotebookToolResult> {
    const state = await this.stateFor(project, stringValue(params.path, 'path'))
    const cellId = stringValue(params.cellId, 'cellId')
    const cell = state.document.cells.find((item) => item.id === cellId)
    if (!cell) throw new Error(`Notebook cell not found: ${cellId}`)
    if (cell.cellType !== 'code') throw new Error('只能运行 code cell')

    this.checkDispatch(control)
    const existingTarget = this.notebookSessionRegistry.executionTarget(
      project.workingDirectory,
      state.file.path
    )
    if (existingTarget && this.notebookExecutor.isExecuting?.(existingTarget)) {
      throw new Error('Notebook kernel 正在执行，不能重叠运行 cell')
    }
    const { kernels, sessionStatus, target } = await this.resolveExecutionTarget(
      project,
      state,
      control
    )
    this.checkDispatch(control)
    if (sessionStatus.state === 'disconnected') {
      throw new Error('Notebook kernel 尚未就绪，不能运行 cell')
    }
    if (
      this.notebookExecutor.isExecuting?.(target) ||
      (sessionStatus.state === 'busy' &&
        !this.notebookSessionRegistry.consumeStartingExecution(
          project.workingDirectory,
          state.file.path,
          target,
          existingTarget
        ))
    ) {
      throw new Error('Notebook kernel 正在执行，不能重叠运行 cell')
    }
    this.notebookSessionRegistry.updateSessionState(
      project.workingDirectory,
      state.file.path,
      'busy',
      'Notebook kernel 正在执行',
      target
    )
    try {
      return await this.executeCodeCell(
        project,
        state,
        cellId,
        cell,
        target,
        sessionStatus,
        kernels,
        control
      )
    } catch (error) {
      this.notebookSessionRegistry.updateSessionState(
        project.workingDirectory,
        state.file.path,
        error instanceof JupyterKernelExecutionStoppedError ? 'idle' : 'error',
        errorMessage(error),
        target
      )
      throw error
    }
  }

  private async resolveExecutionTarget(
    project: NotebookWorkspaceRef,
    state: NotebookWorkspaceState,
    control: NotebookToolDispatchControl
  ): Promise<{
    kernels: ReturnType<typeof detectConfiguredAnalysisKernels>
    sessionStatus: NotebookSessionStatus
    target: NotebookExecutionTarget
  }> {
    let kernels = this.resolveKernelsByCwd(project.workingDirectory)
    let sessionStatus = await this.notebookSessionRegistry.ensureSession({
      projectCwd: project.workingDirectory,
      notebookPath: state.file.path,
      document: state.document,
      kernels
    })
    this.checkDispatch(control)
    let target = this.notebookSessionRegistry.executionTarget(
      project.workingDirectory,
      state.file.path
    )
    if (!target) {
      this.checkDispatch(control)
      await this.ensureJupyterServerReady(project.workingDirectory, control)
      this.checkDispatch(control)
      // A server started just now publishes its kernels only after it is ready.
      kernels = this.resolveKernelsByCwd(project.workingDirectory)
      sessionStatus = await this.notebookSessionRegistry.ensureSession({
        projectCwd: project.workingDirectory,
        notebookPath: state.file.path,
        document: state.document,
        kernels
      })
      this.checkDispatch(control)
      target = this.notebookSessionRegistry.executionTarget(
        project.workingDirectory,
        state.file.path
      )
    }
    if (!target) throw new Error(sessionStatus.message ?? '请先连接 notebook kernel')
    return { kernels, sessionStatus, target }
  }

  private async executeCodeCell(
    project: NotebookWorkspaceRef,
    state: NotebookWorkspaceState,
    cellId: string,
    cell: NotebookCell,
    target: NotebookExecutionTarget,
    sessionStatus: NotebookSessionStatus,
    kernels: ReturnType<typeof detectConfiguredAnalysisKernels>,
    control: NotebookToolDispatchControl
  ): Promise<NotebookToolResult> {
    const execution = await this.notebookExecutor.executeCell(
      {
        connection: target.connection,
        sessionId: target.sessionId,
        kernelId: target.kernelId,
        cell
      },
      {
        signal: control.signal,
        checkCurrent: () => {
          this.checkDispatch(control)
          const current = this.notebookSessionRegistry.executionTarget(
            project.workingDirectory,
            state.file.path
          )
          if (
            !current ||
            current.sessionId !== target.sessionId ||
            current.kernelId !== target.kernelId ||
            (current.connection !== target.connection &&
              jupyterConnectionIdentity(current.connection) !==
                jupyterConnectionIdentity(target.connection))
          )
            throw new Error('Notebook execution target changed')
        },
        interrupt: () => this.notebookSessionRegistry.interruptExecutionTarget(target)
      }
    )
    this.checkDispatch(control)
    state.document = applyExecutedCellMetadata(
      state.document,
      cell,
      execution,
      {
        sessionKernelName: sessionStatus.kernelName,
        sessionDisplayName: sessionStatus.kernelDisplayName,
        targetKernelName: target.kernelName
      },
      kernels
    )
    this.emitDraftChanged(project, state, 'agent', {
      changeKind: 'executed',
      changedCellId: cellId,
      focusCellId: cellId
    })
    return this.executedCellResult(project, state, cellId, cell, execution, sessionStatus, target)
  }

  private executedCellResult(
    project: NotebookWorkspaceRef,
    state: NotebookWorkspaceState,
    cellId: string,
    fallbackCell: NotebookCell,
    execution: NotebookExecution,
    sessionStatus: NotebookSessionStatus,
    target: NotebookExecutionTarget
  ): NotebookToolResult {
    const nextStatus =
      this.notebookSessionRegistry.updateSessionState(
        project.workingDirectory,
        state.file.path,
        'idle',
        execution.state === 'error' ? 'Cell 执行出错，kernel 仍可继续使用' : 'Cell 执行完成',
        target
      ) ?? sessionStatus
    const cell = state.document.cells.find((item) => item.id === cellId) ?? fallbackCell
    const index = state.document.cells.indexOf(cell)
    return {
      kind: 'notebook_cell_executed',
      summary: `已运行 ${state.file.relativePath} 的 ${
        index >= 0 ? cellLabel(index) : `cell: ${cellId}`
      }，状态 ${execution.state}。`,
      path: state.file.path,
      relativePath: state.file.relativePath,
      revision: state.document.revision,
      cellId,
      ...(index >= 0
        ? { cellNumber: cellNumberForIndex(index), cell: summarizeCell(cell, index, false) }
        : {}),
      execution: {
        state: execution.state,
        executionCount: execution.executionCount,
        startedAt: execution.startedAt,
        completedAt: execution.completedAt,
        outputs: outputSummary(cell)
      },
      sessionStatus: nextStatus
    }
  }

  private async save(
    project: NotebookWorkspaceRef,
    params: Record<string, unknown>,
    phaseSignal: AbortSignal,
    control: NotebookToolDispatchControl
  ): Promise<NotebookToolResult> {
    const state = await this.stateFor(project, stringValue(params.path, 'path'), phaseSignal)
    this.assertPhaseLive(phaseSignal, control)
    const saved = await this.notebookWorkspace(project).save({
      path: state.file.path,
      document: state.document,
      expectedRevision: state.savedRevision,
      ...(state.file.contentHash ? { expectedHash: state.file.contentHash } : {})
    })
    this.assertPhaseLive(phaseSignal, control)
    state.file = saved
    state.document = saved.document
    state.savedRevision = saved.savedRevision
    this.emitDraftChanged(project, state, 'agent', { changeKind: 'saved' })
    return {
      kind: 'notebook_saved',
      summary: `已保存 ${saved.relativePath}。`,
      path: saved.path,
      relativePath: saved.relativePath,
      revision: saved.document.revision,
      savedRevision: saved.savedRevision
    }
  }

  private emitDraftChanged(
    project: NotebookWorkspaceRef,
    state: NotebookWorkspaceState,
    source: NotebookDraftChangeSource,
    metadata: NotebookDraftChangeMetadata = {}
  ): NotebookDraftChange {
    const change: NotebookDraftChange = {
      source,
      projectCwd: project.workingDirectory,
      path: state.file.path,
      relativePath: state.file.relativePath,
      document: state.document,
      savedRevision: state.savedRevision,
      ...(state.file.contentHash ? { contentHash: state.file.contentHash } : {}),
      ...metadata
    }
    this.onDraftChanged?.(change)
    return change
  }
}

function applyExecutedCellMetadata(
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
  const executionEnvironment = notebookExecutionEnvironmentForKernel(
    kernelContext.sessionKernelName,
    kernels
  )
  const executedKernelName = kernelContext.sessionKernelName ?? kernelContext.targetKernelName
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
  const pattern =
    language === 'python' ? /^python-(\d[^-]*)-.*\.json$/ : /^r-base-(\d[^-]*)-.*\.json$/
  const label = language === 'python' ? 'Python' : 'R'
  let dir = dirname(executable)
  for (let depth = 0; depth < 5; depth += 1) {
    try {
      const record = readdirSync(join(dir, 'conda-meta')).find((file) => pattern.test(file))
      const match = record?.match(pattern)
      if (match?.[1]) return `${label} ${match[1]}`
    } catch {
      // Not a conda prefix at this directory depth.
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

function validateMachineActionTimeoutMs(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(
      `machineActionTimeoutMs must be a positive finite number, got ${String(timeoutMs)}`
    )
  }
  return timeoutMs
}

function abortErrorForSignal(signal: AbortSignal, action: NotebookToolAction): Error {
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

function assertNever(action: never): never {
  throw new Error(`Unknown notebook tool action: ${action}`)
}
