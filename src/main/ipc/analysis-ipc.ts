// Owns registration and request orchestration for the analysis notebook IPC domain.
// Receives live notebook, Jupyter, and generation collaborators from main-process assembly.
// It does not own application lifecycle, window state, or collaborator construction.
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { IpcMain } from 'electron'
import { IPC } from '../../shared/ipcChannels'
import { errorMessage } from '../../shared/errorCodes'
import {
  buildNotebookEnvironmentProvenance,
  notebookMetadataWithEnvironmentProvenance,
  updateNotebookCell,
  updateNotebookMetadata,
  type NotebookDocument
} from '../../shared/notebookDocument'
import {
  notebookCellMetadataWithExecutionDuration,
  notebookDocumentMetadataWithExecutionEnvironment
} from '../../shared/notebookExecutionMetadata'
import { notebookExecutionEnvironmentForKernel } from '../agent/notebook/analysis-kernels'
import { type SaveProjectNotebookInput } from '../agent/notebook/analysis-notebook-files'
import {
  emptyNotebookRegistry,
  initializeProjectAnalysis,
  listProjectNotebooks
} from '../agent/notebook/analysis-notebooks'
import type { AnalysisNotebookFileWatcher } from '../agent/notebook/analysis-notebook-watch'
import type { JupyterServerRegistry } from '../agent/notebook/analysis-jupyter-server'
import type { AnalysisNotebookExecutor } from '../agent/notebook/analysis-jupyter-execution'
import type { AnalysisNotebookSessionRegistry } from '../agent/notebook/analysis-jupyter-sessions'
import type { RemoteAnalysisNotebookBackend } from '../agent/notebook/remote-analysis-notebook-backend'
import {
  emptyAnalysisRuntimeStatus,
  emptyNotebookCompletionResult,
  isPythonNotebookDocument,
  stoppedJupyterStatus,
  type AnalysisNotebookOperations,
  type AnalysisWorkspaceContext
} from '../agent/notebook/analysis-notebook-operations'
import {
  completeNotebookPythonStaticCompletion,
  mergeNotebookCompletionResults
} from '../agent/notebook/analysis-notebook-completion'
import { formatNotebookCellSource } from '../agent/notebook/analysis-notebook-formatting'
import type { AnalysisNotebookCodeGenerator } from '../agent/notebook/analysis-notebook-code-generator'
import type { AnalysisNotebookCodeGenerationInput } from '../agent/notebook/notebook-code-generation'
import { detectConfiguredAnalysisKernels } from '../agent/environment'

export interface AnalysisIpcOptions {
  ipcMain: Pick<IpcMain, 'handle'>
  notebooks: {
    resolveWorkspaceByCwd: (cwd?: string) => AnalysisWorkspaceContext | null
    operations: AnalysisNotebookOperations
    activePathByProjectCwd: Map<string, string>
    activeRemoteNotebookBackends: () => RemoteAnalysisNotebookBackend[]
  }
  jupyter: {
    getCurrentCwd: () => string
    isRemoteAnalysisCwd: (cwd: string) => boolean
    serverRegistry: Pick<JupyterServerRegistry, 'status' | 'start' | 'stop' | 'activeStatuses'>
    localSessions: Pick<AnalysisNotebookSessionRegistry, 'projectSummary' | 'closeProject'>
    executor: Pick<AnalysisNotebookExecutor, 'completeCode' | 'executeCell'>
    fileWatcher: Pick<AnalysisNotebookFileWatcher, 'unwatchProject'>
    ensureServerReady: (projectCwd: string) => Promise<void>
    waitForEnvironmentReady?: () => Promise<void>
  }
  generation: Pick<AnalysisNotebookCodeGenerator, 'listJobs' | 'generate'>
}

export function registerAnalysisIpc(options: AnalysisIpcOptions): void {
  registerNotebookOpenIpc(options)
  registerNotebookSaveIpc(options)
  registerNotebookRemovalIpc(options)
  registerJupyterIpc(options)
  registerNotebookSessionIpc(options)
  registerNotebookCompletionIpc(options)
  registerNotebookFormattingIpc(options)
  registerNotebookGenerationIpc(options)
  registerNotebookExecutionIpc(options)
}

function registerNotebookOpenIpc(options: AnalysisIpcOptions): void {
  options.ipcMain.handle(IPC.analysis.listNotebooks, async (_, cwd?: string) => {
    const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
    if (!workspace) {
      return emptyNotebookRegistry('选择一个项目或当前 workspace 后显示 notebooks')
    }
    const remote = options.notebooks.operations.remoteBackendFor(workspace)
    const registry = remote
      ? await remote.workspace.list()
      : listProjectNotebooks(workspace.workingDirectory)
    return {
      projectCwd: workspace.workingDirectory,
      projectName: workspace.name,
      ...registry
    }
  })
  options.ipcMain.handle(IPC.analysis.initializeProject, async (_, cwd: string) => {
    const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
    if (!workspace) {
      throw new Error('请选择一个已添加的项目或当前 workspace')
    }
    return (
      options.notebooks.operations.remoteBackendFor(workspace)?.initializeProject() ??
      initializeProjectAnalysis(workspace.workingDirectory)
    )
  })
  options.ipcMain.handle(
    IPC.analysis.refreshNotebook,
    async (_, cwd: string, notebookPath: string) => {
      const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
      if (!workspace) {
        throw new Error('请选择一个已添加的项目或当前 workspace')
      }
      // Revalidation reads disk without replacing the tool draft or active path.
      return options.notebooks.operations.openFile(workspace, notebookPath, true)
    }
  )
  options.ipcMain.handle(
    IPC.analysis.openNotebook,
    async (_, cwd: string, notebookPath: string) => {
      const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
      if (!workspace) {
        throw new Error('请选择一个已添加的项目或当前 workspace')
      }
      const file = await options.notebooks.operations.openFile(workspace, notebookPath, true)
      options.notebooks.activePathByProjectCwd.set(workspace.workingDirectory, file.path)
      options.notebooks.operations.syncDraft(
        workspace,
        file,
        file.document,
        file.savedRevision,
        true
      )
      return file
    }
  )
}

function registerNotebookSaveIpc(options: AnalysisIpcOptions): void {
  options.ipcMain.handle(
    IPC.analysis.saveNotebook,
    async (_, cwd: string, input: SaveProjectNotebookInput) => {
      const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
      if (!workspace) {
        throw new Error('请选择一个已添加的项目或当前 workspace')
      }
      const file = await options.notebooks.operations.saveFile(workspace, input)
      options.notebooks.activePathByProjectCwd.set(workspace.workingDirectory, file.path)
      options.notebooks.operations.syncDraft(
        workspace,
        file,
        file.document,
        file.savedRevision,
        true
      )
      return file
    }
  )
  options.ipcMain.handle(
    IPC.analysis.syncNotebookDraft,
    async (
      _,
      cwd: string,
      notebookPath: string,
      document: NotebookDocument,
      savedRevision?: string
    ) => {
      const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
      if (!workspace) {
        throw new Error('请选择一个已添加的项目或当前 workspace')
      }
      const file = await options.notebooks.operations.resolveOpenOrDraftFile(
        workspace,
        notebookPath
      )
      options.notebooks.activePathByProjectCwd.set(workspace.workingDirectory, file.path)
      return options.notebooks.operations.syncDraft(
        workspace,
        file,
        document,
        savedRevision ?? file.savedRevision
      )
    }
  )
  options.ipcMain.handle(
    IPC.analysis.createNotebook,
    async (_, cwd: string, relativePath?: string, initialCode?: unknown) => {
      if (initialCode !== undefined && (typeof initialCode !== 'string' || !initialCode.trim())) {
        throw new Error('Expected non-empty Python source')
      }
      const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
      if (!workspace) {
        throw new Error('请选择一个已添加的项目或当前 workspace')
      }
      const file = await options.notebooks.operations.createFile(
        workspace,
        relativePath,
        initialCode
      )
      if (initialCode === undefined) {
        options.notebooks.activePathByProjectCwd.set(workspace.workingDirectory, file.path)
      }
      return file
    }
  )
}

function registerNotebookRemovalIpc(options: AnalysisIpcOptions): void {
  options.ipcMain.handle(
    IPC.analysis.closeNotebook,
    async (_, cwd: string, notebookPath: string) => {
      const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
      if (!workspace) {
        throw new Error('请选择一个已添加的项目或当前 workspace')
      }
      const closed = await options.notebooks.operations.closeFile(workspace, notebookPath)
      if (
        options.notebooks.activePathByProjectCwd.get(workspace.workingDirectory) === closed.path
      ) {
        options.notebooks.activePathByProjectCwd.delete(workspace.workingDirectory)
      }
      return closed
    }
  )
  options.ipcMain.handle(
    IPC.analysis.deleteNotebook,
    async (_, cwd: string, notebookPath: string) => {
      const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
      if (!workspace) {
        throw new Error('请选择一个已添加的项目或当前 workspace')
      }
      const deleted = await options.notebooks.operations.deleteFile(workspace, notebookPath)
      if (
        options.notebooks.activePathByProjectCwd.get(workspace.workingDirectory) === deleted.path
      ) {
        options.notebooks.activePathByProjectCwd.delete(workspace.workingDirectory)
      }
      return deleted
    }
  )
}

function remoteSessionSummary(
  backend: RemoteAnalysisNotebookBackend
): ReturnType<AnalysisNotebookSessionRegistry['projectSummary']> {
  return typeof backend.sessions.allSummary === 'function'
    ? backend.sessions.allSummary()
    : backend.sessions.projectSummary(backend.projectCwd)
}

async function closeRemoteSessions(
  backend: RemoteAnalysisNotebookBackend,
  cwd: string
): Promise<void> {
  if (typeof backend.sessions.closeAll === 'function') {
    await backend.sessions.closeAll()
    return
  }
  await backend.sessions.closeProject(cwd)
}

function findActiveRemoteBackend(
  options: AnalysisIpcOptions,
  cwd: string
): RemoteAnalysisNotebookBackend | undefined {
  const activeBackends = options.notebooks.activeRemoteNotebookBackends()
  return (
    activeBackends.find((backend) => backend.projectCwd === cwd) ??
    activeBackends.find((backend) => backend.controller.status().projectCwd === cwd)
  )
}

function registerJupyterIpc(options: AnalysisIpcOptions): void {
  options.ipcMain.handle(IPC.analysis.listJupyterRuntimeStatuses, async () => {
    const local = options.jupyter.serverRegistry.activeStatuses().map((server) => ({
      server,
      notebooks: options.jupyter.localSessions.projectSummary(server.projectCwd)
    }))
    const seenHosts = new Set<string>()
    const remote = options.notebooks.activeRemoteNotebookBackends().flatMap((backend) => {
      const server = backend.controller.status()
      const hostKey = backend.hostProfileId ?? server.serverLabel ?? backend.projectCwd
      if (seenHosts.has(hostKey)) return []
      seenHosts.add(hostKey)
      return [{ server, notebooks: remoteSessionSummary(backend) }]
    })
    return [...local, ...remote]
  })
  options.ipcMain.handle(IPC.analysis.listKernels, async (_, cwd?: string) => {
    const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
    if (workspace) {
      if (!options.notebooks.operations.remoteBackendFor(workspace)) {
        await options.jupyter.waitForEnvironmentReady?.()
      }
      return options.notebooks.operations.kernels(workspace)
    }
    const targetCwd = cwd ?? options.jupyter.getCurrentCwd()
    if (options.jupyter.isRemoteAnalysisCwd(targetCwd)) {
      throw new Error('远程 Notebook 会话或后端不可用；没有探测或回退到本机 Jupyter kernel。')
    }
    await options.jupyter.waitForEnvironmentReady?.()
    return detectConfiguredAnalysisKernels()
  })
  options.ipcMain.handle(IPC.analysis.jupyterStatus, async (_, cwd: string) => {
    const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
    if (!workspace) {
      return stoppedJupyterStatus(cwd, '请选择一个已添加的项目或当前 workspace')
    }
    return (
      options.notebooks.operations.remoteBackendFor(workspace)?.controller.status() ??
      options.jupyter.serverRegistry.status(workspace.workingDirectory)
    )
  })
  options.ipcMain.handle(IPC.analysis.jupyterRuntimeStatus, async (_, cwd: string) => {
    const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
    if (!workspace) {
      return emptyAnalysisRuntimeStatus(cwd, '请选择一个已添加的项目或当前 workspace')
    }
    const remote = options.notebooks.operations.remoteBackendFor(workspace)
    const sessions = options.notebooks.operations.sessions(workspace)
    return {
      server:
        remote?.controller.status() ??
        options.jupyter.serverRegistry.status(workspace.workingDirectory),
      notebooks: remote
        ? remoteSessionSummary(remote)
        : sessions.projectSummary(workspace.workingDirectory)
    }
  })
  options.ipcMain.handle(IPC.analysis.startJupyter, async (_, cwd: string) => {
    const activeRemote = findActiveRemoteBackend(options, cwd)
    if (activeRemote) {
      return activeRemote.controller.start(
        undefined,
        activeRemote.projectCwd === cwd
          ? {
              projectCwd: activeRemote.projectCwd,
              projectId: activeRemote.projectId,
              projectName: activeRemote.projectName
            }
          : undefined
      )
    }
    if (
      options.jupyter.serverRegistry.activeStatuses().some((server) => server.projectCwd === cwd)
    ) {
      await options.jupyter.waitForEnvironmentReady?.()
      return options.jupyter.serverRegistry.start(cwd)
    }
    const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
    if (!workspace) {
      throw new Error('请选择一个已添加的项目或当前 workspace')
    }
    const remote = options.notebooks.operations.remoteBackendFor(workspace)
    if (remote) {
      return remote.controller.start(undefined, {
        projectCwd: remote.projectCwd,
        projectId: remote.projectId,
        projectName: remote.projectName
      })
    }
    await options.jupyter.waitForEnvironmentReady?.()
    return options.jupyter.serverRegistry.start(workspace.workingDirectory)
  })
  options.ipcMain.handle(
    IPC.analysis.stopJupyter,
    async (_, cwd: string, handlerOptions?: { abandonUnconfirmed?: boolean }) => {
      const activeRemote = findActiveRemoteBackend(options, cwd)
      if (activeRemote) {
        await closeRemoteSessions(activeRemote, cwd)
        const status = await activeRemote.controller.stop({
          abandonUnconfirmed: handlerOptions?.abandonUnconfirmed === true
        })
        await closeRemoteSessions(activeRemote, cwd)
        return status
      }
      if (
        options.jupyter.serverRegistry.activeStatuses().some((server) => server.projectCwd === cwd)
      ) {
        await options.jupyter.localSessions.closeProject(cwd)
        options.jupyter.fileWatcher.unwatchProject(cwd)
        return options.jupyter.serverRegistry.stop(cwd)
      }
      const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
      if (!workspace) {
        throw new Error('请选择一个已添加的项目或当前 workspace')
      }
      const remote = options.notebooks.operations.remoteBackendFor(workspace)
      const sessions = options.notebooks.operations.sessions(workspace)
      if (remote) {
        await closeRemoteSessions(remote, workspace.workingDirectory)
        const status = await remote.controller.stop({
          abandonUnconfirmed: handlerOptions?.abandonUnconfirmed === true
        })
        await closeRemoteSessions(remote, workspace.workingDirectory)
        return status
      }
      await sessions.closeProject(workspace.workingDirectory)
      options.jupyter.fileWatcher.unwatchProject(workspace.workingDirectory)
      return options.jupyter.serverRegistry.stop(workspace.workingDirectory)
    }
  )
}

function registerNotebookSessionIpc(options: AnalysisIpcOptions): void {
  options.ipcMain.handle(
    IPC.analysis.notebookSessionStatus,
    async (_, cwd: string, notebookPath: string, document: NotebookDocument) => {
      const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
      if (!workspace) {
        throw new Error('请选择一个已添加的项目或当前 workspace')
      }
      const file = await options.notebooks.operations.resolveOpenOrDraftFile(
        workspace,
        notebookPath
      )
      return options.notebooks.operations.sessions(workspace).status({
        projectCwd: workspace.workingDirectory,
        notebookPath: file.path,
        document,
        kernels: options.notebooks.operations.kernels(workspace)
      })
    }
  )
  options.ipcMain.handle(
    IPC.analysis.ensureNotebookSession,
    async (_, cwd: string, notebookPath: string, document: NotebookDocument) => {
      const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
      if (!workspace) {
        throw new Error('请选择一个已添加的项目或当前 workspace')
      }
      const file = await options.notebooks.operations.openFile(workspace, notebookPath)
      return options.notebooks.operations.sessions(workspace).ensureSession({
        projectCwd: workspace.workingDirectory,
        notebookPath: file.path,
        document,
        kernels: options.notebooks.operations.kernels(workspace)
      })
    }
  )
  options.ipcMain.handle(
    IPC.analysis.closeNotebookSession,
    async (_, cwd: string, notebookPath: string) => {
      const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
      if (!workspace) {
        throw new Error('请选择一个已添加的项目或当前 workspace')
      }
      const sessions = options.notebooks.operations.sessions(workspace)
      let targetPath = notebookPath
      try {
        const file = await options.notebooks.operations.openFile(workspace, notebookPath)
        targetPath = file.path
      } catch (error) {
        const activeSession = sessions
          .projectSummary(workspace.workingDirectory)
          .sessions.find((session) => session.notebookPath === notebookPath)
        if (!activeSession) throw error
      }
      return sessions.closeSession(workspace.workingDirectory, targetPath)
    }
  )
  options.ipcMain.handle(
    IPC.analysis.interruptNotebookExecution,
    async (_, cwd: string, notebookPath: string) => {
      const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
      if (!workspace) {
        throw new Error('请选择一个已添加的项目或当前 workspace')
      }
      const file = await options.notebooks.operations.resolveOpenOrDraftFile(
        workspace,
        notebookPath
      )
      return options.notebooks.operations
        .sessions(workspace)
        .interruptSession(workspace.workingDirectory, file.path)
    }
  )
}

function registerNotebookCompletionIpc(options: AnalysisIpcOptions): void {
  options.ipcMain.handle(
    IPC.analysis.completeNotebookCell,
    async (
      _,
      cwd: string,
      input: {
        path: string
        document: NotebookDocument
        cellId: string
        source: string
        cursorPosition: number
      }
    ) => {
      const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
      if (!workspace) {
        throw new Error('请选择一个已添加的项目或当前 workspace')
      }
      const remote = options.notebooks.operations.remoteBackendFor(workspace)
      const file = await options.notebooks.operations.resolveOpenOrDraftFile(workspace, input.path)
      const cell = input.document.cells.find((item) => item.id === input.cellId)
      const cursorPosition = Number.isFinite(input.cursorPosition)
        ? Math.max(0, Math.min(input.cursorPosition, input.source.length))
        : 0
      if (!cell || cell.cellType !== 'code') {
        return emptyNotebookCompletionResult(cursorPosition, 'Notebook cell is not a code cell')
      }

      const staticCompletion =
        !remote && isPythonNotebookDocument(input.document)
          ? completeNotebookPythonStaticCompletion({
              projectCwd: workspace.workingDirectory,
              source: input.source,
              cursorPosition
            })
          : null
      const target = options.notebooks.operations
        .sessions(workspace)
        .executionTarget(workspace.workingDirectory, file.path)
      if (!target) {
        return (
          staticCompletion ??
          emptyNotebookCompletionResult(cursorPosition, 'Notebook kernel is not connected')
        )
      }

      try {
        const kernelCompletion = await options.jupyter.executor.completeCode({
          connection: target.connection,
          sessionId: target.sessionId,
          kernelId: target.kernelId,
          code: input.source,
          cursorPosition
        })
        return mergeNotebookCompletionResults(kernelCompletion, staticCompletion)
      } catch (error) {
        return (
          staticCompletion ?? emptyNotebookCompletionResult(cursorPosition, errorMessage(error))
        )
      }
    }
  )
}

function registerNotebookFormattingIpc(options: AnalysisIpcOptions): void {
  options.ipcMain.handle(
    IPC.analysis.formatNotebookCell,
    async (
      _,
      cwd: string,
      input: {
        path: string
        document: NotebookDocument
        cellId: string
        source: string
        language?: string
        lineLength?: number
      }
    ) => {
      const workspace = options.notebooks.resolveWorkspaceByCwd(cwd)
      if (!workspace) {
        throw new Error('请选择一个已添加的项目或当前 workspace')
      }
      await options.notebooks.operations.resolveOpenOrDraftFile(workspace, input.path)
      const cell = input.document.cells.find((item) => item.id === input.cellId)
      if (!cell || cell.cellType !== 'code') {
        return {
          source: input.source,
          changed: false,
          formatter: 'none' as const,
          message: 'Notebook cell is not a code cell'
        }
      }

      if (options.notebooks.operations.remoteBackendFor(workspace)) {
        throw new Error(
          '远程 Notebook 暂不支持桌面端本机 formatter；请在登录节点环境中格式化。没有回退到本机执行。'
        )
      }

      return formatNotebookCellSource({
        projectCwd: workspace.workingDirectory,
        source: input.source,
        language: input.language,
        lineLength: input.lineLength
      })
    }
  )
}

function registerNotebookGenerationIpc(options: AnalysisIpcOptions): void {
  options.ipcMain.handle(IPC.analysis.listNotebookAiGenerationJobs, () =>
    options.generation.listJobs()
  )
  options.ipcMain.handle(
    IPC.analysis.generateNotebookCode,
    async (
      event,
      cwd: string,
      notebookPath: string,
      document: NotebookDocument,
      input: AnalysisNotebookCodeGenerationInput
    ) =>
      options.generation.generate(cwd, notebookPath, document, input, (progress) => {
        event.sender.send(IPC.analysis.notebookCodeGenerationProgress, progress)
      })
  )
}

type NotebookExecutionTargetResult = {
  workspace: AnalysisWorkspaceContext
  file: Awaited<ReturnType<AnalysisNotebookOperations['openFile']>>
  kernels: ReturnType<AnalysisNotebookOperations['kernels']>
  sessions: ReturnType<AnalysisNotebookOperations['sessions']>
  sessionStatus: Awaited<
    ReturnType<ReturnType<AnalysisNotebookOperations['sessions']>['ensureSession']>
  >
  target: NonNullable<
    ReturnType<ReturnType<AnalysisNotebookOperations['sessions']>['executionTarget']>
  >
}

async function ensureNotebookExecutionTarget(
  options: AnalysisIpcOptions,
  workspace: AnalysisWorkspaceContext | null | undefined,
  notebookPath: string,
  document: NotebookDocument
): Promise<NotebookExecutionTargetResult> {
  if (!workspace) throw new Error('请选择一个已添加的项目或当前 workspace')
  const remote = options.notebooks.operations.remoteBackendFor(workspace)
  const file = await options.notebooks.operations.openFile(workspace, notebookPath)
  const kernels = options.notebooks.operations.kernels(workspace)
  const sessions = options.notebooks.operations.sessions(workspace)
  const ensure = (): Promise<NotebookExecutionTargetResult['sessionStatus']> =>
    sessions.ensureSession({
      projectCwd: workspace.workingDirectory,
      notebookPath: file.path,
      document,
      kernels
    })
  let sessionStatus = await ensure()
  let target = sessions.executionTarget(workspace.workingDirectory, file.path)
  if (!target) {
    if (remote) remote.controller.requireReady()
    else await options.jupyter.ensureServerReady(workspace.workingDirectory)
    sessionStatus = await ensure()
    target = sessions.executionTarget(workspace.workingDirectory, file.path)
  }
  if (!target) throw new Error(sessionStatus.message ?? '请先连接 notebook kernel')
  return { workspace, file, kernels, sessions, sessionStatus, target }
}

function registerNotebookExecutionIpc(options: AnalysisIpcOptions): void {
  options.ipcMain.handle(
    IPC.analysis.executeNotebookCell,
    async (_, cwd: string, notebookPath: string, document: NotebookDocument, cellId: string) => {
      const { workspace, file, kernels, sessions, sessionStatus, target } =
        await ensureNotebookExecutionTarget(
          options,
          options.notebooks.resolveWorkspaceByCwd(cwd),
          notebookPath,
          document
        )
      const cell = document.cells.find((item) => item.id === cellId)
      if (!cell) throw new Error(`Notebook cell not found: ${cellId}`)

      sessions.updateSessionState(
        workspace.workingDirectory,
        file.path,
        'busy',
        'Notebook kernel 正在执行'
      )
      try {
        const execution = await options.jupyter.executor.executeCell({
          connection: target.connection,
          sessionId: target.sessionId,
          kernelId: target.kernelId,
          cell
        })
        const nextDocument = applyExecutedCellMetadata(
          document,
          cell,
          execution,
          {
            sessionKernelName: sessionStatus.kernelName,
            sessionDisplayName: sessionStatus.kernelDisplayName,
            targetKernelName: target.kernelName
          },
          kernels
        )
        options.notebooks.operations.syncDraft(workspace, file, nextDocument)
        const nextSessionStatus =
          sessions.updateSessionState(
            workspace.workingDirectory,
            file.path,
            'idle',
            execution.state === 'error' ? 'Cell 执行出错，kernel 仍可继续使用' : 'Cell 执行完成'
          ) ?? sessionStatus
        return { ...execution, document: nextDocument, sessionStatus: nextSessionStatus }
      } catch (error) {
        sessions.updateSessionState(
          workspace.workingDirectory,
          file.path,
          'error',
          errorMessage(error)
        )
        throw error
      }
    }
  )
}

function applyExecutedCellMetadata(
  document: NotebookDocument,
  cell: NotebookDocument['cells'][number],
  execution: Awaited<ReturnType<AnalysisNotebookExecutor['executeCell']>>,
  kernelContext: {
    sessionKernelName?: string
    sessionDisplayName?: string
    targetKernelName: string
  },
  kernels: ReturnType<AnalysisNotebookOperations['kernels']>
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
