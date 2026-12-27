import {
  deleteNotebookCell,
  insertNotebookCell,
  updateNotebookCell,
  type NotebookCell
} from '../../../shared/notebookDocument'
import { detectConfiguredAnalysisKernels } from '../environment/index'
import {
  AnalysisNotebookExecutor,
  JupyterKernelExecutionStoppedError,
  JupyterKernelExecutionUnconfirmedError,
  resolveIntrospectionLanguage,
  type JupyterKernelExecutionControl,
  type NotebookKernelVariableSummary
} from './analysis-jupyter-execution'
import { AnalysisNotebookSessionRegistry } from './analysis-jupyter-sessions'
import type { AnalysisNotebookFile } from './analysis-notebook-files'
import {
  NotebookDraftStore,
  type NotebookDraftChange,
  type NotebookDraftChangeSource,
  type NotebookWorkspaceRef,
  type NotebookWorkspaceState
} from './notebook-draft-store'
import type { NotebookWorkspace } from './notebook-workspace'
import type {
  NotebookToolAction,
  NotebookToolDispatchControl,
  NotebookToolRequest
} from './notebook-tools'
import {
  applyExecCellMutation,
  applyExecutedCellMetadata,
  buildCellMutationToolResult,
  buildExecutedCellToolResult,
  buildNotebookListToolResult,
  buildNotebookSnapshotToolResult,
  buildRunAllCellEntry,
  buildRunAllToolResult,
  cellLabel,
  cellTypeValue,
  execModeValue,
  isNotebookMissingError,
  isSameExecutionTarget,
  optionalBoolean,
  optionalCellNumber,
  optionalString,
  resolveCellInsertIndex,
  runBoundedNotebookAction,
  stringValue,
  validateMachineActionTimeoutMs,
  type NotebookExecution
} from './notebook-tool-helpers'

import { isRecord } from '../../../shared/guards'
import { errorMessage } from '../../../shared/errorCodes'

export type { NotebookDraftChange, NotebookDraftChangeSource }

type NotebookExecutionTarget = NonNullable<
  ReturnType<AnalysisNotebookSessionRegistry['executionTarget']>
>
type NotebookSessionStatus = Awaited<ReturnType<AnalysisNotebookSessionRegistry['ensureSession']>>
type ConfiguredAnalysisKernels = ReturnType<typeof detectConfiguredAnalysisKernels>

type ResolvedExecutionTarget = {
  kernels: ConfiguredAnalysisKernels
  sessionStatus: NotebookSessionStatus
  target: NotebookExecutionTarget
}

type ExecutedCellOutcome = ResolvedExecutionTarget & {
  result: NotebookToolResult
  execution: NotebookExecution
}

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
  /** Bounds pure-machine actions; never cuts off execution human approval/build waits. */
  machineActionTimeoutMs?: number
}

export class AnalysisNotebookToolExecutor {
  private readonly drafts: NotebookDraftStore
  private readonly resolveKernelsByCwd: NonNullable<ConstructorOptions['resolveKernelsByCwd']>
  private readonly ensureJupyterServerReady: ConstructorOptions['ensureJupyterServerReady']
  private readonly notebookSessionRegistry: AnalysisNotebookSessionRegistry
  private readonly notebookExecutor: AnalysisNotebookExecutor
  private readonly machineActionTimeoutMs: number
  private readonly activeNotebookOps = new Map<string, { isBindingLive(): boolean }>()

  constructor(options: ConstructorOptions) {
    this.drafts = new NotebookDraftStore({
      resolveWorkspaceByCwd: options.resolveWorkspaceByCwd,
      resolveNotebookWorkspaceByCwd: options.resolveNotebookWorkspaceByCwd,
      onDraftChanged: options.onDraftChanged
    })
    this.resolveKernelsByCwd = options.resolveKernelsByCwd ?? detectConfiguredAnalysisKernels
    this.ensureJupyterServerReady = options.ensureJupyterServerReady
    this.notebookSessionRegistry = options.notebookSessionRegistry
    this.notebookExecutor = options.notebookExecutor
    this.machineActionTimeoutMs = validateMachineActionTimeoutMs(
      options.machineActionTimeoutMs ?? DEFAULT_MACHINE_ACTION_TIMEOUT_MS
    )
  }

  async execute(
    request: NotebookToolRequest,
    control: NotebookToolDispatchControl = {}
  ): Promise<NotebookToolResult> {
    this.checkDispatch(control)
    const project = this.drafts.workspaceForCwd(request.cwd)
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
      case 'exec':
        return this.exec(project, params, control)
      case 'run_all':
        return this.runAll(project, params, control)
      case 'save':
        return this.runBoundedMachineAction('save', control.signal, (phaseSignal) =>
          this.save(project, params, phaseSignal, control)
        )
      default:
        return assertNever(request.action)
    }
  }

  syncDraft(input: Parameters<NotebookDraftStore['syncDraft']>[0]): NotebookDraftChange {
    return this.drafts.syncDraft(input)
  }

  existingDraftFile(cwd: string, notebookPath: string): AnalysisNotebookFile | undefined {
    const project = this.drafts.workspaceForCwd(cwd)
    return this.drafts.existingStateFor(project, notebookPath)?.file
  }

  evictDraft(projectCwd: string, notebookPath: string): void {
    this.drafts.evict(projectCwd, notebookPath)
  }

  evictProjectDrafts(projectCwd: string): void {
    this.drafts.evictProject(projectCwd)
  }

  private async list(project: NotebookWorkspaceRef): Promise<NotebookToolResult> {
    const registry = await this.drafts.notebookWorkspace(project).list()
    return buildNotebookListToolResult(project.workingDirectory, registry)
  }

  private async create(
    project: NotebookWorkspaceRef,
    params: Record<string, unknown>,
    phaseSignal: AbortSignal,
    control: NotebookToolDispatchControl
  ): Promise<NotebookToolResult> {
    const requestedPath = optionalString(params.path)
    const initialCode = typeof params.initialCode === 'string' ? params.initialCode : undefined
    const created = await this.drafts.notebookWorkspace(project).create(requestedPath, initialCode)
    this.assertPhaseLive(phaseSignal, control)
    const state = this.drafts.storeState(project, requestedPath ?? created.path, created)
    const firstCellId = state.document.cells[0]?.id
    this.drafts.emitDraftChanged(project, state, 'agent', {
      changeKind: 'saved',
      ...(firstCellId ? { focusCellId: firstCellId } : {})
    })
    return buildNotebookSnapshotToolResult({
      kind: 'notebook_created',
      summary: `已创建 ${state.file.relativePath}（${state.document.cells.length} 个 cell）。`,
      path: state.file.path,
      relativePath: state.file.relativePath,
      document: state.document,
      savedRevision: state.savedRevision,
      includeOutputs: false
    })
  }

  private async read(
    project: NotebookWorkspaceRef,
    params: Record<string, unknown>,
    phaseSignal: AbortSignal
  ): Promise<NotebookToolResult> {
    const state = await this.drafts.stateFor(project, stringValue(params.path, 'path'), phaseSignal)
    const includeOutputs = optionalBoolean(params.includeOutputs, true)
    return buildNotebookSnapshotToolResult({
      kind: 'notebook_document',
      summary: `${state.file.relativePath}: ${state.document.cells.length} 个 cell，当前草稿 revision ${state.document.revision}。`,
      path: state.file.path,
      relativePath: state.file.relativePath,
      document: state.document,
      savedRevision: state.savedRevision,
      includeOutputs
    })
  }

  private async insertCell(
    project: NotebookWorkspaceRef,
    params: Record<string, unknown>,
    phaseSignal: AbortSignal,
    control: NotebookToolDispatchControl
  ): Promise<NotebookToolResult> {
    const state = await this.drafts.stateFor(project, stringValue(params.path, 'path'), phaseSignal)
    this.assertPhaseLive(phaseSignal, control)
    const index = resolveCellInsertIndex(state.document.cells, params)
    const boundedIndex = Math.max(0, Math.min(index, state.document.cells.length))
    state.document = insertNotebookCell(state.document, index, {
      cellType: cellTypeValue(params.cellType),
      source: stringValue(params.source, 'source')
    })
    const cell = state.document.cells[boundedIndex]
    this.drafts.emitDraftChanged(project, state, 'agent', {
      changeKind: 'inserted',
      changedCellId: cell.id,
      focusCellId: cell.id
    })
    return buildCellMutationToolResult({
      kind: 'notebook_cell_inserted',
      summary: `已在 ${state.file.relativePath} 插入 ${cell.cellType} ${cellLabel(boundedIndex)}。`,
      path: state.file.path,
      relativePath: state.file.relativePath,
      revision: state.document.revision,
      cellIndex: boundedIndex,
      cell
    })
  }

  private async updateCell(
    project: NotebookWorkspaceRef,
    params: Record<string, unknown>,
    phaseSignal: AbortSignal,
    control: NotebookToolDispatchControl
  ): Promise<NotebookToolResult> {
    const state = await this.drafts.stateFor(project, stringValue(params.path, 'path'), phaseSignal)
    this.assertPhaseLive(phaseSignal, control)
    const cellId = stringValue(params.cellId, 'cellId')
    const patch: Parameters<typeof updateNotebookCell>[2] = {
      source: stringValue(params.source, 'source')
    }
    if (params.cellType !== undefined) patch.cellType = cellTypeValue(params.cellType)
    state.document = updateNotebookCell(state.document, cellId, patch)
    const cell = state.document.cells.find((item) => item.id === cellId)
    const cellIndex = cell ? state.document.cells.indexOf(cell) : -1
    this.drafts.emitDraftChanged(project, state, 'agent', {
      changeKind: 'updated',
      changedCellId: cellId,
      focusCellId: cell?.id
    })
    return buildCellMutationToolResult({
      kind: 'notebook_cell_updated',
      summary: `已更新 ${state.file.relativePath} 的 ${
        cellIndex >= 0 ? cellLabel(cellIndex) : `cell: ${cellId}`
      }。`,
      path: state.file.path,
      relativePath: state.file.relativePath,
      revision: state.document.revision,
      cellIndex,
      cell
    })
  }

  private async deleteCell(
    project: NotebookWorkspaceRef,
    params: Record<string, unknown>,
    phaseSignal: AbortSignal,
    control: NotebookToolDispatchControl
  ): Promise<NotebookToolResult> {
    const state = await this.drafts.stateFor(project, stringValue(params.path, 'path'), phaseSignal)
    this.assertPhaseLive(phaseSignal, control)
    const cellId = stringValue(params.cellId, 'cellId')
    const cellIndex = state.document.cells.findIndex((item) => item.id === cellId)
    if (cellIndex < 0) throw new Error(`Notebook cell not found: ${cellId}`)
    state.document = deleteNotebookCell(state.document, cellId)
    this.drafts.emitDraftChanged(project, state, 'agent', {
      changeKind: 'deleted',
      changedCellId: cellId
    })
    return buildCellMutationToolResult({
      kind: 'notebook_cell_deleted',
      summary: `已删除 ${state.file.relativePath} 的 ${cellLabel(cellIndex)}。`,
      path: state.file.path,
      relativePath: state.file.relativePath,
      revision: state.document.revision,
      cellIndex,
      cellId
    })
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
    action: Exclude<NotebookToolAction, 'run_cell' | 'exec' | 'run_all'>,
    signal: AbortSignal | undefined,
    operation: (phaseSignal: AbortSignal) => Promise<T>
  ): Promise<T> {
    return runBoundedNotebookAction(action, this.machineActionTimeoutMs, signal, operation)
  }

  private async stateForOrCreate(
    project: NotebookWorkspaceRef,
    notebookPath: string,
    initialCode: string | undefined,
    control: NotebookToolDispatchControl
  ): Promise<{ state: NotebookWorkspaceState; created: boolean }> {
    const existing = this.drafts.existingStateFor(project, notebookPath)
    if (existing) return { state: existing, created: false }
    try {
      const state = await this.runBoundedMachineAction('read', control.signal, (phaseSignal) =>
        this.drafts.stateFor(project, notebookPath, phaseSignal)
      )
      return { state, created: false }
    } catch (error) {
      if (control.signal?.aborted || !isNotebookMissingError(error)) throw error
      const state = await this.runBoundedMachineAction(
        'create',
        control.signal,
        async (phaseSignal) => {
          const created = await this.drafts
            .notebookWorkspace(project)
            .create(notebookPath, initialCode)
          this.assertPhaseLive(phaseSignal, control)
          const nextState = this.drafts.storeState(project, notebookPath, created)
          const firstCellId = nextState.document.cells[0]?.id
          this.drafts.emitDraftChanged(project, nextState, 'agent', {
            changeKind: 'saved',
            ...(firstCellId ? { focusCellId: firstCellId } : {})
          })
          return nextState
        }
      )
      return { state, created: true }
    }
  }

  private async withExclusiveNotebookExecution<T>(
    project: NotebookWorkspaceRef,
    requestedPath: string,
    control: NotebookToolDispatchControl,
    operation: (claimCanonicalPath: (canonicalPath: string) => void) => Promise<T>
  ): Promise<T> {
    const initialPath =
      this.drafts.existingStateFor(project, requestedPath)?.file.path ?? requestedPath
    const holder = {
      isBindingLive: (): boolean => {
        try {
          control.beforeDispatch?.()
          return true
        } catch {
          return false
        }
      }
    }
    const heldKeys: string[] = []
    const claim = (path: string): void => {
      const key = this.drafts.stateKey(project.workingDirectory, path)
      if (heldKeys.includes(key)) return
      const existing = this.activeNotebookOps.get(key)
      if (existing && existing.isBindingLive()) {
        throw new Error('Notebook kernel 正在执行，不能重叠运行 cell')
      }
      this.activeNotebookOps.set(key, holder)
      heldKeys.push(key)
    }
    claim(initialPath)
    try {
      return await operation(claim)
    } finally {
      for (const key of heldKeys) {
        if (this.activeNotebookOps.get(key) === holder) {
          this.activeNotebookOps.delete(key)
        }
      }
    }
  }

  private async runCell(
    project: NotebookWorkspaceRef,
    params: Record<string, unknown>,
    control: NotebookToolDispatchControl
  ): Promise<NotebookToolResult> {
    const notebookPath = stringValue(params.path, 'path')
    const cellId = stringValue(params.cellId, 'cellId')
    const includeVariables = optionalBoolean(params.includeVariables, false)
    return this.withExclusiveNotebookExecution(project, notebookPath, control, async (claim) => {
      const state = await this.runBoundedMachineAction('read', control.signal, (phaseSignal) =>
        this.drafts.stateFor(project, notebookPath, phaseSignal)
      )
      claim(state.file.path)
      const { result } = await this.runResolvedCell(project, state, cellId, control, {
        includeVariables
      })
      return result
    })
  }

  private async exec(
    project: NotebookWorkspaceRef,
    params: Record<string, unknown>,
    control: NotebookToolDispatchControl
  ): Promise<NotebookToolResult> {
    const notebookPath = stringValue(params.path, 'path')
    const code = stringValue(params.code, 'code')
    const heading = optionalString(params.heading)
    const mode = execModeValue(params.mode)
    const autoSave = optionalBoolean(params.autoSave, true)
    const includeVariables = optionalBoolean(params.includeVariables, true)

    this.checkDispatch(control)
    return this.withExclusiveNotebookExecution(project, notebookPath, control, async (claim) => {
      const preExisting = this.drafts.existingStateFor(project, notebookPath)
      if (preExisting) this.assertExternalKernelIdle(project, preExisting.file.path)

      const { state, created } = await this.stateForOrCreate(project, notebookPath, '', control)
      claim(state.file.path)
      this.checkDispatch(control)
      if (!created) this.assertExternalKernelIdle(project, state.file.path)
      const previousDocument = state.document
      const mutated = applyExecCellMutation({
        document: state.document,
        mode,
        code,
        heading
      })
      state.document = mutated.document
      for (const change of mutated.changes) {
        this.drafts.emitDraftChanged(project, state, 'agent', {
          changeKind: change.changeKind,
          changedCellId: change.cellId,
          focusCellId: change.cellId
        })
      }

      let result: NotebookToolResult
      try {
        ;({ result } = await this.runResolvedCell(project, state, mutated.targetCellId, control, {
          includeVariables
        }))
      } catch (error) {
        if (state.document === mutated.document) {
          state.document = previousDocument
          this.drafts.emitDraftChanged(project, state, 'agent', { changeKind: 'synced' })
        }
        throw error
      }
      const { saved, saveError } = autoSave
        ? await this.autoSaveState(project, state, control)
        : { saved: false, saveError: undefined }
      return {
        ...result,
        revision: state.document.revision,
        savedRevision: state.savedRevision,
        created,
        mode,
        saved,
        ...(saveError ? { saveError } : {})
      }
    })
  }

  private async runAll(
    project: NotebookWorkspaceRef,
    params: Record<string, unknown>,
    control: NotebookToolDispatchControl
  ): Promise<NotebookToolResult> {
    const notebookPath = stringValue(params.path, 'path')
    const startCellNumber = optionalCellNumber(params.startCellNumber, 'startCellNumber') ?? 1
    const stopOnError = optionalBoolean(params.stopOnError, true)
    const autoSave = optionalBoolean(params.autoSave, true)
    const includeVariables = optionalBoolean(params.includeVariables, true)

    return this.withExclusiveNotebookExecution(project, notebookPath, control, async (claim) => {
      const state = await this.runBoundedMachineAction('read', control.signal, (phaseSignal) =>
        this.drafts.stateFor(project, notebookPath, phaseSignal)
      )
      claim(state.file.path)
      if (state.document.cells.length > 0 && startCellNumber > state.document.cells.length) {
        throw new Error(
          `startCellNumber 超出范围：当前 notebook 共有 ${state.document.cells.length} 个 cell`
        )
      }
      const targetCellIds = state.document.cells
        .slice(startCellNumber - 1)
        .filter((cell) => cell.cellType === 'code')
        .map((cell) => cell.id)

      const results: Array<Record<string, unknown>> = []
      let passedCount = 0
      let failedCount = 0
      let stoppedOnError = false
      let lastRunContext: ResolvedExecutionTarget | undefined

      for (const cellId of targetCellIds) {
        this.checkDispatch(control)
        const liveCell = state.document.cells.find((item) => item.id === cellId)
        if (!liveCell || liveCell.cellType !== 'code') continue
        const ran = await this.runResolvedCell(project, state, cellId, control, {
          includeVariables: false
        })
        lastRunContext = ran
        if (ran.execution.state === 'error') failedCount += 1
        else passedCount += 1
        results.push(buildRunAllCellEntry(state.document, cellId, ran.execution))
        if (stopOnError && ran.execution.state === 'error') {
          stoppedOnError = true
          break
        }
      }

      const kernelVariables =
        includeVariables && lastRunContext && !control.signal?.aborted
          ? await this.introspectAfterRunAll(project, state, lastRunContext, control)
          : undefined

      this.checkDispatch(control)
      const { saved, saveError } =
        autoSave && results.length > 0
          ? await this.autoSaveState(project, state, control)
          : { saved: false, saveError: undefined }
      return buildRunAllToolResult({
        path: state.file.path,
        relativePath: state.file.relativePath,
        revision: state.document.revision,
        savedRevision: state.savedRevision,
        saved,
        saveError,
        totalCodeCells: targetCellIds.length,
        passedCount,
        failedCount,
        stoppedOnError,
        results,
        kernelVariables
      })
    })
  }

  private async introspectAfterRunAll(
    project: NotebookWorkspaceRef,
    state: NotebookWorkspaceState,
    lastRunContext: ResolvedExecutionTarget,
    control: NotebookToolDispatchControl
  ): Promise<NotebookKernelVariableSummary[] | undefined> {
    try {
      return await this.introspectKernelVariables(project, state, lastRunContext, control)
    } catch (error) {
      if (error instanceof JupyterKernelExecutionUnconfirmedError) {
        this.notebookSessionRegistry.updateSessionState(
          project.workingDirectory,
          state.file.path,
          'error',
          errorMessage(error),
          lastRunContext.target
        )
      }
      throw error
    }
  }

  private async autoSaveState(
    project: NotebookWorkspaceRef,
    state: NotebookWorkspaceState,
    control: NotebookToolDispatchControl
  ): Promise<{ saved: boolean; saveError?: string }> {
    this.checkDispatch(control)
    try {
      await this.runBoundedMachineAction('save', control.signal, (phaseSignal) =>
        this.saveState(project, state, phaseSignal, control)
      )
      return { saved: true }
    } catch (error) {
      this.checkDispatch(control)
      return { saved: false, saveError: errorMessage(error) }
    }
  }

  private async runResolvedCell(
    project: NotebookWorkspaceRef,
    state: NotebookWorkspaceState,
    cellId: string,
    control: NotebookToolDispatchControl,
    options: { includeVariables: boolean }
  ): Promise<ExecutedCellOutcome> {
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
    const resolved = await this.resolveExecutionTarget(project, state, control)
    const { sessionStatus, target } = resolved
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
      return await this.executeCodeCell({
        project,
        state,
        cellId,
        cell,
        resolved,
        control,
        includeVariables: options.includeVariables
      })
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
  ): Promise<ResolvedExecutionTarget> {
    const attempt = async (): Promise<{
      kernels: ConfiguredAnalysisKernels
      sessionStatus: NotebookSessionStatus
      target: NotebookExecutionTarget | null
    }> => {
      const kernels = this.resolveKernelsByCwd(project.workingDirectory)
      const sessionStatus = await this.notebookSessionRegistry.ensureSession({
        projectCwd: project.workingDirectory,
        notebookPath: state.file.path,
        document: state.document,
        kernels
      })
      this.checkDispatch(control)
      return {
        kernels,
        sessionStatus,
        target: this.notebookSessionRegistry.executionTarget(
          project.workingDirectory,
          state.file.path
        )
      }
    }
    let resolved = await attempt()
    if (!resolved.target) {
      this.checkDispatch(control)
      await this.ensureJupyterServerReady(project.workingDirectory, control)
      this.checkDispatch(control)
      // A server started just now publishes its kernels only after it is ready.
      resolved = await attempt()
    }
    if (!resolved.target) {
      throw new Error(resolved.sessionStatus.message ?? '请先连接 notebook kernel')
    }
    return {
      kernels: resolved.kernels,
      sessionStatus: resolved.sessionStatus,
      target: resolved.target
    }
  }

  private async executeCodeCell(input: {
    project: NotebookWorkspaceRef
    state: NotebookWorkspaceState
    cellId: string
    cell: NotebookCell
    resolved: ResolvedExecutionTarget
    control: NotebookToolDispatchControl
    includeVariables: boolean
  }): Promise<ExecutedCellOutcome> {
    const { project, state, cellId, cell, resolved, control, includeVariables } = input
    const { target, sessionStatus, kernels } = resolved
    const execution = await this.notebookExecutor.executeCell(
      {
        connection: target.connection,
        sessionId: target.sessionId,
        kernelId: target.kernelId,
        cell
      },
      this.executionControl(project, state, target, control)
    )
    if (control.signal?.aborted) {
      throw new JupyterKernelExecutionStoppedError(control.signal.reason)
    }
    this.checkDispatch(control)
    if (state.document.cells.some((item) => item.id === cellId)) {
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
      this.drafts.emitDraftChanged(project, state, 'agent', {
        changeKind: 'executed',
        changedCellId: cellId,
        focusCellId: cellId
      })
    }
    const kernelVariables =
      includeVariables && !control.signal?.aborted
        ? await this.introspectKernelVariables(project, state, resolved, control)
        : undefined
    if (control.signal?.aborted) {
      throw new JupyterKernelExecutionStoppedError(control.signal.reason)
    }
    this.checkDispatch(control)
    const result = this.executedCellResult({
      project,
      state,
      cellId,
      fallbackCell: cell,
      execution,
      sessionStatus,
      target,
      kernelVariables
    })
    return { result, execution, target, sessionStatus, kernels }
  }

  private assertExternalKernelIdle(project: NotebookWorkspaceRef, notebookPath: string): void {
    const busyTarget = this.notebookSessionRegistry.executionTarget(
      project.workingDirectory,
      notebookPath
    )
    if (busyTarget && this.notebookExecutor.isExecuting?.(busyTarget)) {
      throw new Error('Notebook kernel 正在执行，不能重叠运行 cell')
    }
  }

  private executionControl(
    project: NotebookWorkspaceRef,
    state: NotebookWorkspaceState,
    target: NotebookExecutionTarget,
    control: NotebookToolDispatchControl
  ): JupyterKernelExecutionControl {
    return {
      signal: control.signal,
      checkCurrent: () => {
        this.checkDispatch(control)
        const current = this.notebookSessionRegistry.executionTarget(
          project.workingDirectory,
          state.file.path
        )
        if (!isSameExecutionTarget(current, target)) {
          throw new Error('Notebook execution target changed')
        }
      },
      interrupt: () => this.notebookSessionRegistry.interruptExecutionTarget(target)
    }
  }

  private async introspectKernelVariables(
    project: NotebookWorkspaceRef,
    state: NotebookWorkspaceState,
    resolved: ResolvedExecutionTarget,
    control: NotebookToolDispatchControl
  ): Promise<NotebookKernelVariableSummary[] | undefined> {
    const { target, sessionStatus, kernels } = resolved
    if (
      control.signal?.aborted ||
      typeof this.notebookExecutor.introspectKernelSummary !== 'function'
    ) {
      return undefined
    }
    const executedKernelName = sessionStatus.kernelName ?? target.kernelName
    const executedKernel = kernels.kernels.find((item) => item.name === executedKernelName)
    const language = resolveIntrospectionLanguage({
      kernelLanguage: executedKernel?.language,
      kernelRawLanguage: executedKernel?.rawLanguage,
      kernelName: executedKernelName,
      documentMetadata: state.document.metadata
    })
    if (!language) return undefined
    try {
      const variables = await this.notebookExecutor.introspectKernelSummary(
        {
          connection: target.connection,
          sessionId: target.sessionId,
          kernelId: target.kernelId,
          language
        },
        this.executionControl(project, state, target, control)
      )
      return variables.length > 0 ? variables : undefined
    } catch (error) {
      if (error instanceof JupyterKernelExecutionUnconfirmedError) throw error
      return undefined
    }
  }

  private executedCellResult(input: {
    project: NotebookWorkspaceRef
    state: NotebookWorkspaceState
    cellId: string
    fallbackCell: NotebookCell
    execution: NotebookExecution
    sessionStatus: NotebookSessionStatus
    target: NotebookExecutionTarget
    kernelVariables?: NotebookKernelVariableSummary[]
  }): NotebookToolResult {
    const nextStatus =
      this.notebookSessionRegistry.updateSessionState(
        input.project.workingDirectory,
        input.state.file.path,
        'idle',
        input.execution.state === 'error' ? 'Cell 执行出错，kernel 仍可继续使用' : 'Cell 执行完成',
        input.target
      ) ?? input.sessionStatus
    return buildExecutedCellToolResult({
      path: input.state.file.path,
      relativePath: input.state.file.relativePath,
      document: input.state.document,
      cellId: input.cellId,
      fallbackCell: input.fallbackCell,
      execution: input.execution,
      sessionStatus: nextStatus,
      kernelVariables: input.kernelVariables
    })
  }

  private async saveState(
    project: NotebookWorkspaceRef,
    state: NotebookWorkspaceState,
    phaseSignal: AbortSignal,
    control: NotebookToolDispatchControl
  ): Promise<AnalysisNotebookFile> {
    this.assertPhaseLive(phaseSignal, control)
    const savedInputDoc = state.document
    const saved = await this.drafts.notebookWorkspace(project).save({
      path: state.file.path,
      document: savedInputDoc,
      expectedRevision: state.savedRevision,
      ...(state.file.contentHash ? { expectedHash: state.file.contentHash } : {})
    })
    this.assertPhaseLive(phaseSignal, control)
    state.file = saved
    if (state.document === savedInputDoc) state.document = saved.document
    state.savedRevision = saved.savedRevision
    this.drafts.emitDraftChanged(project, state, 'agent', { changeKind: 'saved' })
    return saved
  }

  private async save(
    project: NotebookWorkspaceRef,
    params: Record<string, unknown>,
    phaseSignal: AbortSignal,
    control: NotebookToolDispatchControl
  ): Promise<NotebookToolResult> {
    const state = await this.drafts.stateFor(project, stringValue(params.path, 'path'), phaseSignal)
    const saved = await this.saveState(project, state, phaseSignal, control)
    return {
      kind: 'notebook_saved',
      summary: `已保存 ${saved.relativePath}。`,
      path: saved.path,
      relativePath: saved.relativePath,
      revision: saved.document.revision,
      savedRevision: saved.savedRevision
    }
  }
}

function assertNever(action: never): never {
  throw new Error(`Unknown notebook tool action: ${action}`)
}
