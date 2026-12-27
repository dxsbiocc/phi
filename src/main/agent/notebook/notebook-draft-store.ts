import type { NotebookDocument } from '../../../shared/notebookDocument'
import { openProjectNotebook, type AnalysisNotebookFile } from './analysis-notebook-files'
import { createLocalNotebookWorkspace, type NotebookWorkspace } from './notebook-workspace'

export type NotebookWorkspaceRef = {
  workingDirectory: string
  name?: string
}

export type NotebookWorkspaceState = {
  file: AnalysisNotebookFile
  document: NotebookDocument
  savedRevision: string
}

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

export type NotebookDraftChangeMetadata = Pick<
  NotebookDraftChange,
  'changeKind' | 'changedCellId' | 'focusCellId'
>

type NotebookDraftStoreOptions = {
  resolveWorkspaceByCwd: (cwd: string) => NotebookWorkspaceRef | null | undefined
  resolveNotebookWorkspaceByCwd?: (cwd: string) => NotebookWorkspace | null | undefined
  onDraftChanged?: (change: NotebookDraftChange) => void
}

export class NotebookDraftStore {
  private readonly resolveWorkspaceByCwd: NotebookDraftStoreOptions['resolveWorkspaceByCwd']
  private readonly resolveNotebookWorkspaceByCwd?: NotebookDraftStoreOptions['resolveNotebookWorkspaceByCwd']
  private readonly onDraftChanged?: NotebookDraftStoreOptions['onDraftChanged']
  private readonly states = new Map<string, NotebookWorkspaceState>()
  private readonly aliases = new Map<string, string>()
  private readonly localWorkspaces = new Map<string, NotebookWorkspace>()

  constructor(options: NotebookDraftStoreOptions) {
    this.resolveWorkspaceByCwd = options.resolveWorkspaceByCwd
    this.resolveNotebookWorkspaceByCwd = options.resolveNotebookWorkspaceByCwd
    this.onDraftChanged = options.onDraftChanged
  }

  workspaceForCwd(cwd: string): NotebookWorkspaceRef {
    const workspace = this.resolveWorkspaceByCwd(cwd)
    if (!workspace) throw new Error('请选择一个已添加的项目或当前 workspace')
    return workspace
  }

  stateKey(projectCwd: string, notebookPath: string): string {
    return `${projectCwd}\0${notebookPath}`
  }

  existingStateFor(
    project: NotebookWorkspaceRef,
    notebookPath: string
  ): NotebookWorkspaceState | undefined {
    const alias = this.aliases.get(this.stateKey(project.workingDirectory, notebookPath))
    if (alias) {
      const existing = this.states.get(alias)
      if (existing) return existing
    }
    return undefined
  }

  storeState(
    project: NotebookWorkspaceRef,
    notebookPath: string,
    file: AnalysisNotebookFile
  ): NotebookWorkspaceState {
    const key = this.stateKey(project.workingDirectory, file.path)
    const existing = this.states.get(key)
    if (existing) {
      this.aliases.set(this.stateKey(project.workingDirectory, notebookPath), key)
      return existing
    }
    const state = { file, document: file.document, savedRevision: file.savedRevision }
    this.states.set(key, state)
    for (const alias of [notebookPath, file.path, file.relativePath]) {
      this.aliases.set(this.stateKey(project.workingDirectory, alias), key)
    }
    return state
  }

  async stateFor(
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

  notebookWorkspace(project: NotebookWorkspaceRef): NotebookWorkspace {
    const injected = this.resolveNotebookWorkspaceByCwd?.(project.workingDirectory)
    if (injected) return injected
    let workspace = this.localWorkspaces.get(project.workingDirectory)
    if (!workspace) {
      workspace = createLocalNotebookWorkspace(project.workingDirectory)
      this.localWorkspaces.set(project.workingDirectory, workspace)
    }
    return workspace
  }

  evict(projectCwd: string, notebookPath: string): void {
    const lookupKey = this.stateKey(projectCwd, notebookPath)
    const canonicalKey = this.aliases.get(lookupKey) ?? lookupKey
    this.states.delete(canonicalKey)
    for (const [aliasKey, targetKey] of this.aliases) {
      if (aliasKey === lookupKey || targetKey === canonicalKey) {
        this.aliases.delete(aliasKey)
      }
    }
  }

  evictProject(projectCwd: string): void {
    const prefix = `${projectCwd}\0`
    for (const key of this.states.keys()) {
      if (key.startsWith(prefix)) this.states.delete(key)
    }
    for (const aliasKey of this.aliases.keys()) {
      if (aliasKey.startsWith(prefix)) this.aliases.delete(aliasKey)
    }
    this.localWorkspaces.delete(projectCwd)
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

  emitDraftChanged(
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
}
