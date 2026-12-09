import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { isStateModifyingToolCall } from '../src/main/agent/engine/phi-extension/lib/tool-loop-guard'
import { buildPhiMainSystemPrompt } from '../src/main/agent/main-system-prompt'
import { AnalysisNotebookSessionRegistry } from '../src/main/agent/notebook/analysis-jupyter-sessions'
import {
  AnalysisNotebookExecutor,
  buildKernelSummaryIntrospectionCode,
  JupyterKernelExecutionUnconfirmedError,
  parseKernelSummaryIntrospectionResult,
  resolveIntrospectionLanguage,
  type JupyterKernelClient,
  type JupyterKernelExecuteRequest
} from '../src/main/agent/notebook/analysis-jupyter-execution'
import { openProjectNotebook } from '../src/main/agent/notebook/analysis-notebook-files'
import { AnalysisNotebookToolExecutor } from '../src/main/agent/notebook/notebook-tool-executor'
import {
  buildNotebookCustomTools,
  formatNotebookToolResultText
} from '../src/main/agent/notebook/notebook-tools'
import { createLocalNotebookWorkspace } from '../src/main/agent/notebook/notebook-workspace'
import { KERNEL_HOST_CAPABILITY_REGISTRY } from '../src/shared/kernel-protocol/host-capabilities'
import { updateNotebookCell } from '../src/shared/notebookDocument'

function withProjectDir<T>(callback: (root: string) => T | Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'phi-notebook-tool-executor-'))
  return Promise.resolve(callback(root)).finally(() =>
    rmSync(root, { recursive: true, force: true })
  )
}

function writeNotebook(path: string, source = 'x = 1'): void {
  writeFileSync(
    path,
    JSON.stringify(
      {
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { name: 'python3', display_name: 'Python 3', language: 'python' }
        },
        cells: [
          {
            id: 'cell-1',
            cell_type: 'code',
            execution_count: null,
            metadata: {},
            outputs: [],
            source
          }
        ]
      },
      null,
      2
    ),
    'utf-8'
  )
}

function createExecutor(
  root: string,
  onDraftChanged?: ConstructorParameters<typeof AnalysisNotebookToolExecutor>[0]['onDraftChanged']
): AnalysisNotebookToolExecutor {
  return new AnalysisNotebookToolExecutor({
    resolveWorkspaceByCwd: (cwd) =>
      cwd === root ? { workingDirectory: root, name: 'test' } : null,
    ensureJupyterServerReady: async () => undefined,
    notebookSessionRegistry: new AnalysisNotebookSessionRegistry({ getConnection: () => null }),
    notebookExecutor: new AnalysisNotebookExecutor(),
    onDraftChanged
  })
}

test('notebook tool executor edits a live draft and saves only on request', async () => {
  await withProjectDir(async (root) => {
    mkdirSync(join(root, 'notebooks'))
    const notebookPath = join(root, 'notebooks', 'analysis.ipynb')
    writeNotebook(notebookPath)
    const executor = createExecutor(root)

    const opened = await executor.execute({
      action: 'read',
      cwd: root,
      params: { path: 'notebooks/analysis.ipynb' }
    })
    assert.equal(opened.kind, 'notebook_document')
    assert.match(opened.summary, /1 个 cell/)
    const openedCells = opened.cells as Array<{ cellNumber: number; index?: number }>
    assert.equal(openedCells[0]?.cellNumber, 1)
    assert.equal(openedCells[0]?.index, undefined)

    const updated = await executor.execute({
      action: 'update_cell',
      cwd: root,
      params: { path: 'notebooks/analysis.ipynb', cellId: 'cell-1', source: 'x = 2' }
    })
    assert.equal(updated.kind, 'notebook_cell_updated')
    assert.match(updated.summary, /Cell 1/)
    assert.match(readFileSync(notebookPath, 'utf-8'), /x = 1/)

    const draft = await executor.execute({
      action: 'read',
      cwd: root,
      params: { path: 'notebooks/analysis.ipynb', includeOutputs: false }
    })
    const cells = draft.cells as Array<{ source: string }>
    assert.equal(cells[0]?.source, 'x = 2')

    const saved = await executor.execute({
      action: 'save',
      cwd: root,
      params: { path: 'notebooks/analysis.ipynb' }
    })
    assert.equal(saved.kind, 'notebook_saved')
    assert.match(readFileSync(notebookPath, 'utf-8'), /x = 2/)
  })
})

test('notebook tool executor inserts and deletes cells in the live draft', async () => {
  await withProjectDir(async (root) => {
    mkdirSync(join(root, 'notebooks'))
    const notebookPath = join(root, 'notebooks', 'analysis.ipynb')
    writeNotebook(notebookPath)
    const executor = createExecutor(root)

    const inserted = await executor.execute({
      action: 'insert_cell',
      cwd: root,
      params: {
        path: 'notebooks/analysis.ipynb',
        afterCellId: 'cell-1',
        cellType: 'markdown',
        source: '# Notes'
      }
    })
    assert.match(inserted.summary, /Cell 2/)
    assert.equal(inserted.cellNumber, 2)
    const insertedCell = inserted.cell as {
      id: string
      cellNumber: number
      cellType: string
      source: string
    }
    assert.equal(insertedCell.cellNumber, 2)
    assert.equal(insertedCell.cellType, 'markdown')
    assert.equal(insertedCell.source, '# Notes')

    const deleted = await executor.execute({
      action: 'delete_cell',
      cwd: root,
      params: { path: 'notebooks/analysis.ipynb', cellId: insertedCell.id }
    })
    assert.match(deleted.summary, /Cell 2/)
    assert.equal(deleted.cellNumber, 2)
    const draft = await executor.execute({
      action: 'read',
      cwd: root,
      params: { path: 'notebooks/analysis.ipynb' }
    })
    const cells = draft.cells as Array<{ id: string }>
    assert.deepEqual(
      cells.map((cell) => cell.id),
      ['cell-1']
    )
  })
})

test('notebook tool executor accepts one-based cellNumber for insertion', async () => {
  await withProjectDir(async (root) => {
    mkdirSync(join(root, 'notebooks'))
    const notebookPath = join(root, 'notebooks', 'analysis.ipynb')
    writeNotebook(notebookPath)
    const executor = createExecutor(root)

    const inserted = await executor.execute({
      action: 'insert_cell',
      cwd: root,
      params: {
        path: 'notebooks/analysis.ipynb',
        cellNumber: 1,
        cellType: 'code',
        source: 'print("first")'
      }
    })

    assert.match(inserted.summary, /Cell 1/)
    assert.equal(inserted.cellNumber, 1)

    const draft = await executor.execute({
      action: 'read',
      cwd: root,
      params: { path: 'notebooks/analysis.ipynb', includeOutputs: false }
    })
    const cells = draft.cells as Array<{ cellNumber: number; source: string }>
    assert.deepEqual(
      cells.map((cell) => [cell.cellNumber, cell.source]),
      [
        [1, 'print("first")'],
        [2, 'x = 1']
      ]
    )
  })
})

test('notebook tool executor reports changed cells for agent draft updates', async () => {
  await withProjectDir(async (root) => {
    mkdirSync(join(root, 'notebooks'))
    const notebookPath = join(root, 'notebooks', 'analysis.ipynb')
    writeNotebook(notebookPath)
    const changes: Array<{
      source: string
      changeKind?: string
      changedCellId?: string
      focusCellId?: string
    }> = []
    const executor = createExecutor(root, (change) => {
      changes.push({
        source: change.source,
        changeKind: change.changeKind,
        changedCellId: change.changedCellId,
        focusCellId: change.focusCellId
      })
    })

    const inserted = await executor.execute({
      action: 'insert_cell',
      cwd: root,
      params: {
        path: 'notebooks/analysis.ipynb',
        afterCellId: 'cell-1',
        source: 'print("new")'
      }
    })
    const insertedCell = inserted.cell as { id: string }

    await executor.execute({
      action: 'update_cell',
      cwd: root,
      params: { path: 'notebooks/analysis.ipynb', cellId: 'cell-1', source: 'x = 3' }
    })
    await executor.execute({
      action: 'delete_cell',
      cwd: root,
      params: { path: 'notebooks/analysis.ipynb', cellId: insertedCell.id }
    })
    await executor.execute({
      action: 'save',
      cwd: root,
      params: { path: 'notebooks/analysis.ipynb' }
    })

    assert.deepEqual(changes, [
      {
        source: 'agent',
        changeKind: 'inserted',
        changedCellId: insertedCell.id,
        focusCellId: insertedCell.id
      },
      {
        source: 'agent',
        changeKind: 'updated',
        changedCellId: 'cell-1',
        focusCellId: 'cell-1'
      },
      {
        source: 'agent',
        changeKind: 'deleted',
        changedCellId: insertedCell.id,
        focusCellId: undefined
      },
      {
        source: 'agent',
        changeKind: 'saved',
        changedCellId: undefined,
        focusCellId: undefined
      }
    ])
  })
})

test('notebook tool executor syncs renderer drafts into the live agent workspace', async () => {
  await withProjectDir(async (root) => {
    mkdirSync(join(root, 'notebooks'))
    const notebookPath = join(root, 'notebooks', 'analysis.ipynb')
    writeNotebook(notebookPath)
    const executor = createExecutor(root)

    const opened = await executor.execute({
      action: 'read',
      cwd: root,
      params: { path: 'notebooks/analysis.ipynb' }
    })
    const [cell] = opened.cells as Array<{ id: string }>
    assert.equal(cell.id, 'cell-1')

    const syncedDocument = updateNotebookCell(
      openProjectNotebook(root, 'notebooks/analysis.ipynb').document,
      'cell-1',
      { source: 'x = 99' }
    )
    executor.syncDraft({
      cwd: root,
      path: 'notebooks/analysis.ipynb',
      document: syncedDocument,
      source: 'renderer'
    })

    const draft = await executor.execute({
      action: 'read',
      cwd: root,
      params: { path: 'notebooks/analysis.ipynb', includeOutputs: false }
    })
    const cells = draft.cells as Array<{ source: string }>
    assert.equal(cells[0]?.source, 'x = 99')
    assert.match(readFileSync(notebookPath, 'utf-8'), /x = 1/)
  })
})

test('renderer draft sync does not adopt a changed disk hash as the agent save basis', async () => {
  await withProjectDir(async (root) => {
    mkdirSync(join(root, 'notebooks'))
    const notebookPath = join(root, 'notebooks', 'analysis.ipynb')
    writeNotebook(notebookPath)
    const workspace = createLocalNotebookWorkspace(root)
    const original = await workspace.open('notebooks/analysis.ipynb')
    const executor = new AnalysisNotebookToolExecutor({
      resolveWorkspaceByCwd: () => ({ workingDirectory: root }),
      resolveNotebookWorkspaceByCwd: () => workspace,
      ensureJupyterServerReady: async () => undefined,
      notebookSessionRegistry: new AnalysisNotebookSessionRegistry({ getConnection: () => null }),
      notebookExecutor: new AnalysisNotebookExecutor()
    })
    await executor.execute({
      action: 'read',
      cwd: root,
      params: { path: 'notebooks/analysis.ipynb' }
    })

    writeFileSync(notebookPath, JSON.stringify(JSON.parse(readFileSync(notebookPath, 'utf8'))))
    const externallyReformatted = await workspace.open('notebooks/analysis.ipynb')
    assert.equal(externallyReformatted.savedRevision, original.savedRevision)
    assert.notEqual(externallyReformatted.contentHash, original.contentHash)
    executor.syncDraft({
      cwd: root,
      path: original.path,
      file: externallyReformatted,
      document: original.document,
      savedRevision: original.savedRevision,
      source: 'renderer'
    })

    await assert.rejects(
      executor.execute({
        action: 'save',
        cwd: root,
        params: { path: original.path }
      }),
      /磁盘上变化/
    )
  })
})

test('notebook tool executor resolves kernels from the routed backend', async () => {
  await withProjectDir(async (root) => {
    mkdirSync(join(root, 'notebooks'))
    writeNotebook(join(root, 'notebooks', 'analysis.ipynb'))
    const routedKernels = {
      jupyterServer: { available: true, command: 'jupyter' as const, version: 'remote' },
      kernels: [
        {
          name: 'phi-python',
          displayName: 'Remote Python',
          language: 'python' as const,
          rawLanguage: 'python'
        }
      ],
      preferredKernelName: 'phi-python',
      hasPythonKernel: true,
      hasRKernel: false,
      messages: []
    }
    let selectedKernel = ''
    const sessions = {
      ensureSession: async (input: { kernels: typeof routedKernels }) => {
        selectedKernel = input.kernels.preferredKernelName ?? ''
        return { state: 'idle', kernelDisplayName: 'Remote Python' }
      },
      executionTarget: () => ({
        connection: { url: 'http://127.0.0.1:30000/', runtimeId: 'remote-runtime' },
        sessionId: 'session-1',
        kernelId: 'kernel-1',
        kernelName: 'phi-python'
      }),
      updateSessionState: () => ({ state: 'idle', kernelDisplayName: 'Remote Python' })
    }
    const executor = new AnalysisNotebookToolExecutor({
      resolveWorkspaceByCwd: () => ({ workingDirectory: root }),
      resolveKernelsByCwd: () => routedKernels,
      ensureJupyterServerReady: async () => undefined,
      notebookSessionRegistry: sessions as never,
      notebookExecutor: {
        executeCell: async () => ({
          cellId: 'cell-1',
          executionCount: 1,
          outputs: [],
          state: 'idle',
          startedAt: '2026-10-10T00:00:00.000Z',
          completedAt: '2026-10-10T00:00:01.000Z'
        })
      } as never
    })

    await executor.execute({
      action: 'run_cell',
      cwd: root,
      params: { path: 'notebooks/analysis.ipynb', cellId: 'cell-1' }
    })

    assert.equal(selectedKernel, 'phi-python')
  })
})

test('notebook tool executor keeps the kernel usable after a cell error', async () => {
  await withProjectDir(async (root) => {
    mkdirSync(join(root, 'notebooks'))
    writeNotebook(join(root, 'notebooks', 'analysis.ipynb'), 'ggplot(data)')
    const sessionStates: Array<{ state: string; message?: string }> = []
    const kernels = {
      jupyterServer: { available: true, command: 'jupyter' as const, version: 'test' },
      kernels: [
        {
          name: 'phi-r',
          displayName: 'R 4.4 (phi-r)',
          language: 'r' as const,
          rawLanguage: 'R'
        }
      ],
      preferredKernelName: 'phi-r',
      hasPythonKernel: false,
      hasRKernel: true,
      messages: []
    }
    const sessions = {
      ensureSession: async () => ({ state: 'idle', kernelDisplayName: 'R 4.4 (phi-r)' }),
      executionTarget: () => ({
        connection: { url: 'http://127.0.0.1:30000/', runtimeId: 'runtime-1' },
        sessionId: 'session-1',
        kernelId: 'kernel-1',
        kernelName: 'phi-r'
      }),
      updateSessionState: (_cwd: string, _path: string, state: string, message?: string) => {
        sessionStates.push({ state, message })
        return { state, message, kernelDisplayName: 'R 4.4 (phi-r)' }
      }
    }
    const executor = new AnalysisNotebookToolExecutor({
      resolveWorkspaceByCwd: () => ({ workingDirectory: root }),
      resolveKernelsByCwd: () => kernels,
      ensureJupyterServerReady: async () => undefined,
      notebookSessionRegistry: sessions as never,
      notebookExecutor: {
        executeCell: async () => ({
          cellId: 'cell-1',
          executionCount: 1,
          outputs: [
            {
              outputType: 'error',
              data: {},
              metadata: {},
              ename: 'simpleError',
              evalue: "could not find function 'ggplot'",
              traceback: [],
              extra: {}
            }
          ],
          state: 'error',
          startedAt: '2026-10-12T09:00:00.000Z',
          completedAt: '2026-10-12T09:00:01.000Z'
        })
      } as never
    })

    const result = await executor.execute({
      action: 'run_cell',
      cwd: root,
      params: { path: 'notebooks/analysis.ipynb', cellId: 'cell-1' }
    })

    assert.equal(result.kind, 'notebook_cell_executed')
    assert.equal((result.execution as { state: string }).state, 'error')
    assert.deepEqual(sessionStates, [
      { state: 'busy', message: 'Notebook kernel 正在执行' },
      { state: 'idle', message: 'Cell 执行出错，kernel 仍可继续使用' }
    ])
  })
})

test('notebook tool executor creates notebooks, registers live drafts, and rejects invalid or duplicate paths', async () => {
  await withProjectDir(async (root) => {
    const changes: Array<{
      source: string
      relativePath: string
      changeKind?: string
      focusCellId?: string
    }> = []
    const executor = createExecutor(root, (change) => {
      changes.push({
        source: change.source,
        relativePath: change.relativePath,
        changeKind: change.changeKind,
        focusCellId: change.focusCellId
      })
    })

    const created = await executor.execute({
      action: 'create',
      cwd: root,
      params: { path: 'notebooks/explore/qc.ipynb', initialCode: 'import scanpy as sc' }
    })
    assert.equal(created.kind, 'notebook_created')
    assert.equal(created.relativePath, 'notebooks/explore/qc.ipynb')
    const cells = created.cells as Array<{ id: string; cellNumber: number; source: string }>
    assert.equal(cells.length, 1)
    assert.equal(cells[0]?.cellNumber, 1)
    assert.equal(cells[0]?.source, 'import scanpy as sc')
    assert.ok(cells[0]?.id)
    assert.equal(changes.length, 1)
    assert.deepEqual(changes[0], {
      source: 'agent',
      relativePath: 'notebooks/explore/qc.ipynb',
      changeKind: 'saved',
      focusCellId: cells[0]?.id
    })

    // Immediately insert a second cell and save without needing an extra read round-trip.
    const inserted = await executor.execute({
      action: 'insert_cell',
      cwd: root,
      params: {
        path: 'notebooks/explore/qc.ipynb',
        afterCellId: cells[0]?.id,
        source: 'print("ready")'
      }
    })
    assert.equal(inserted.kind, 'notebook_cell_inserted')
    const saved = await executor.execute({
      action: 'save',
      cwd: root,
      params: { path: 'notebooks/explore/qc.ipynb' }
    })
    assert.equal(saved.kind, 'notebook_saved')
    assert.match(readFileSync(join(root, 'notebooks/explore/qc.ipynb'), 'utf-8'), /ready/)

    // Omitting path auto-names under notebooks/Untitled.ipynb.
    const untitled = await executor.execute({
      action: 'create',
      cwd: root,
      params: {}
    })
    assert.equal(untitled.kind, 'notebook_created')
    assert.equal(untitled.relativePath, 'notebooks/Untitled.ipynb')

    // Duplicate path, non-.ipynb extension, and traversal paths are rejected.
    await assert.rejects(
      executor.execute({
        action: 'create',
        cwd: root,
        params: { path: 'notebooks/explore/qc.ipynb' }
      }),
      /已存在/
    )
    await assert.rejects(
      executor.execute({
        action: 'create',
        cwd: root,
        params: { path: 'scripts/not_a_notebook.py' }
      }),
      /\.ipynb/
    )
    await assert.rejects(
      executor.execute({
        action: 'create',
        cwd: root,
        params: { path: '../outside.ipynb' }
      }),
      /当前项目内/
    )
  })
})

function createMockNotebookRuntime(
  root: string,
  options: {
    executeCode?: (req: JupyterKernelExecuteRequest) => Promise<{
      executionCount: number | null
      outputs: Array<Record<string, unknown>>
      status: 'ok' | 'error'
    }>
    onDraftChanged?: ConstructorParameters<typeof AnalysisNotebookToolExecutor>[0]['onDraftChanged']
  } = {}
): AnalysisNotebookToolExecutor {
  let execCounter = 0
  const client: JupyterKernelClient = {
    async executeCode(req) {
      if (options.executeCode) return (await options.executeCode(req)) as never
      if (req.storeHistory === false && req.code.includes('__PHI_KERNEL_SUMMARY__')) {
        return {
          executionCount: null,
          status: 'ok',
          outputs: [
            {
              outputType: 'stream',
              name: 'stdout',
              text: '__PHI_KERNEL_SUMMARY__{"variables":[{"name":"df","datatype":"DataFrame","shape":"120 x 8"},{"name":"metrics","datatype":"dict","length":3}]}\n',
              data: {},
              metadata: {},
              extra: {}
            }
          ]
        }
      }
      execCounter += 1
      return {
        executionCount: execCounter,
        status: 'ok',
        outputs: [
          {
            outputType: 'stream',
            name: 'stdout',
            text: `ran: ${req.code.trim()}\n`,
            data: {},
            metadata: {},
            extra: {}
          }
        ]
      }
    },
    async completeCode() {
      return { matches: [], cursorStart: 0, cursorEnd: 0, metadata: {}, status: 'ok' }
    }
  }
  const kernels = {
    jupyterServer: { available: true, command: 'jupyter' as const, version: 'test' },
    kernels: [
      {
        name: 'phi-python',
        displayName: 'Python 3',
        language: 'python' as const,
        rawLanguage: 'python'
      }
    ],
    preferredKernelName: 'phi-python',
    hasPythonKernel: true,
    hasRKernel: false,
    messages: []
  }
  const sessions = {
    ensureSession: async () => ({
      state: 'idle',
      kernelName: 'phi-python',
      kernelDisplayName: 'Python 3'
    }),
    executionTarget: () => ({
      connection: { url: 'http://localhost:30123/', runtimeId: 'test-runtime' },
      sessionId: 'sess-1',
      kernelId: 'kern-1',
      kernelName: 'phi-python'
    }),
    updateSessionState: () => ({
      state: 'idle',
      kernelName: 'phi-python',
      kernelDisplayName: 'Python 3'
    }),
    consumeStartingExecution: () => false,
    interruptExecutionTarget: async () => undefined
  }
  return new AnalysisNotebookToolExecutor({
    resolveWorkspaceByCwd: (cwd) =>
      cwd === root ? { workingDirectory: root, name: 'test-project' } : null,
    resolveKernelsByCwd: () => kernels,
    ensureJupyterServerReady: async () => undefined,
    notebookSessionRegistry: sessions as never,
    notebookExecutor: new AnalysisNotebookExecutor({ client }),
    onDraftChanged: options.onDraftChanged
  })
}

test('kernel summary introspection builds safe Python/R probes and parses results cleanly', async () => {
  const pyCode = buildKernelSummaryIntrospectionCode('python', 15)
  assert.match(pyCode, /__PHI_KERNEL_SUMMARY__/)
  assert.match(pyCode, /"_phi_limit": 15/)
  assert.match(pyCode, /types\.ModuleType/)

  const rCode = buildKernelSummaryIntrospectionCode('r', 12)
  assert.match(rCode, /__PHI_KERNEL_SUMMARY__/)
  assert.match(rCode, /\.phi_limit <- 12L/)
  assert.match(rCode, /is\.function/)

  const parsed = parseKernelSummaryIntrospectionResult({
    executionCount: null,
    status: 'ok',
    outputs: [
      {
        outputType: 'stream',
        name: 'stdout',
        text: 'noise\n__PHI_KERNEL_SUMMARY__{"variables":[{"name":"adata","datatype":"AnnData","shape":"5000 x 2000"},{"name":"cfg","datatype":"dict","length":4},{"bad":1}]}\n',
        data: {},
        metadata: {},
        extra: {}
      }
    ]
  })
  assert.deepEqual(parsed, [
    { name: 'adata', datatype: 'AnnData', shape: '5000 x 2000' },
    { name: 'cfg', datatype: 'dict', length: 4 }
  ])
  assert.deepEqual(
    parseKernelSummaryIntrospectionResult({ executionCount: null, status: 'error', outputs: [] }),
    []
  )
})

test('notebook_exec auto-creates notebook with heading, runs, auto-saves, and returns kernel variables', async () => {
  await withProjectDir(async (root) => {
    const draftEvents: string[] = []
    const executor = createMockNotebookRuntime(root, {
      onDraftChanged: (change) => {
        if (change.changeKind) draftEvents.push(change.changeKind)
      }
    })

    const res = await executor.execute({
      action: 'exec',
      cwd: root,
      params: {
        path: 'work/analysis.ipynb',
        heading: '## Step 1: Load data',
        code: 'x = [1, 2, 3]'
      }
    })

    assert.equal(res.kind, 'notebook_cell_executed')
    assert.equal(res.created, true)
    assert.equal(res.saved, true)
    assert.equal(res.cellNumber, 2)
    assert.deepEqual(res.kernelVariables, [
      { name: 'df', datatype: 'DataFrame', shape: '120 x 8' },
      { name: 'metrics', datatype: 'dict', length: 3 }
    ])
    assert.deepEqual(draftEvents, ['saved', 'inserted', 'updated', 'executed', 'saved'])

    const disk = JSON.parse(readFileSync(join(root, 'work/analysis.ipynb'), 'utf8')) as {
      cells: Array<{ cell_type: string; source: string[] }>
    }
    assert.equal(disk.cells.length, 2)
    assert.equal(disk.cells[0]?.cell_type, 'markdown')
    assert.match(disk.cells[0]?.source.join('') ?? '', /Step 1: Load data/)
    assert.equal(disk.cells[1]?.cell_type, 'code')
    assert.match(disk.cells[1]?.source.join('') ?? '', /x = \[1, 2, 3\]/)
  })
})

test('notebook_exec supports replace_last, reuses empty initial cell, and respects autoSave=false', async () => {
  await withProjectDir(async (root) => {
    const executor = createMockNotebookRuntime(root)

    await executor.execute({
      action: 'create',
      cwd: root,
      params: { path: 'notebooks/eda.ipynb', initialCode: '' }
    })

    const first = await executor.execute({
      action: 'exec',
      cwd: root,
      params: { path: 'notebooks/eda.ipynb', heading: '## Init', code: 'x = 1 / 0' }
    })
    assert.equal(first.created, false)
    assert.equal(first.cellNumber, 2)

    const fixed = await executor.execute({
      action: 'exec',
      cwd: root,
      params: {
        path: 'notebooks/eda.ipynb',
        code: 'x = 42',
        mode: 'replace_last',
        autoSave: false
      }
    })
    assert.equal(fixed.mode, 'replace_last')
    assert.equal(fixed.saved, false)
    assert.equal(fixed.cellNumber, 2)

    const draft = await executor.execute({
      action: 'read',
      cwd: root,
      params: { path: 'notebooks/eda.ipynb', includeOutputs: false }
    })
    const cells = draft.cells as Array<{ cellType: string; source: string }>
    assert.deepEqual(
      cells.map((c) => [c.cellType, c.source]),
      [
        ['markdown', '## Init'],
        ['code', 'x = 42']
      ]
    )
    assert.match(readFileSync(join(root, 'notebooks/eda.ipynb'), 'utf8'), /1 \/ 0/)

    await assert.rejects(
      executor.execute({
        action: 'exec',
        cwd: root,
        params: { path: 'notebooks/eda.ipynb', code: 'x = 1', mode: 'bogus' }
      }),
      /mode 必须是/
    )
    await assert.rejects(
      executor.execute({
        action: 'exec',
        cwd: root,
        params: { path: 'scripts/not_a_notebook.py', code: 'x = 1' }
      }),
      /\.ipynb/
    )
  })
})

test('notebook_run_all executes code cells sequentially and respects stopOnError and startCellNumber', async () => {
  await withProjectDir(async (root) => {
    mkdirSync(join(root, 'notebooks'))
    const nbPath = join(root, 'notebooks', 'pipeline.ipynb')
    writeFileSync(
      nbPath,
      JSON.stringify(
        {
          nbformat: 4,
          nbformat_minor: 5,
          metadata: {
            kernelspec: { name: 'phi-python', display_name: 'Python 3', language: 'python' }
          },
          cells: [
            { id: 'c1', cell_type: 'markdown', metadata: {}, source: '# Pipeline' },
            {
              id: 'c2',
              cell_type: 'code',
              execution_count: null,
              metadata: {},
              outputs: [],
              source: 'step = 1'
            },
            {
              id: 'c3',
              cell_type: 'code',
              execution_count: null,
              metadata: {},
              outputs: [],
              source: 'BOOM'
            },
            {
              id: 'c4',
              cell_type: 'code',
              execution_count: null,
              metadata: {},
              outputs: [],
              source: 'step = 3'
            }
          ]
        },
        null,
        2
      ),
      'utf8'
    )

    let count = 0
    const executor = createMockNotebookRuntime(root, {
      executeCode: async (req) => {
        if (req.storeHistory === false && req.code.includes('__PHI_KERNEL_SUMMARY__')) {
          return {
            executionCount: null,
            status: 'ok',
            outputs: [
              {
                outputType: 'stream',
                name: 'stdout',
                text: '__PHI_KERNEL_SUMMARY__{"variables":[{"name":"step","datatype":"int"}]}\n',
                data: {},
                metadata: {},
                extra: {}
              }
            ]
          }
        }
        count += 1
        if (req.code.includes('BOOM')) {
          return {
            executionCount: count,
            status: 'error',
            outputs: [
              {
                outputType: 'error',
                ename: 'ValueError',
                evalue: 'boom',
                traceback: [],
                data: {},
                metadata: {},
                extra: {}
              }
            ]
          }
        }
        return {
          executionCount: count,
          status: 'ok',
          outputs: [
            {
              outputType: 'stream',
              name: 'stdout',
              text: `ok:${req.code}\n`,
              data: {},
              metadata: {},
              extra: {}
            }
          ]
        }
      }
    })

    const stopped = await executor.execute({
      action: 'run_all',
      cwd: root,
      params: { path: 'notebooks/pipeline.ipynb' }
    })
    assert.equal(stopped.kind, 'notebook_run_all')
    assert.equal(stopped.totalCodeCells, 3)
    assert.equal(stopped.executedCount, 2)
    assert.equal(stopped.passedCount, 1)
    assert.equal(stopped.failedCount, 1)
    assert.equal(stopped.stoppedOnError, true)
    assert.equal(stopped.saved, true)
    assert.deepEqual(stopped.kernelVariables, [{ name: 'step', datatype: 'int' }])

    const continued = await executor.execute({
      action: 'run_all',
      cwd: root,
      params: { path: 'notebooks/pipeline.ipynb', stopOnError: false }
    })
    assert.equal(continued.executedCount, 3)
    assert.equal(continued.passedCount, 2)
    assert.equal(continued.failedCount, 1)
    assert.equal(continued.stoppedOnError, false)

    const tail = await executor.execute({
      action: 'run_all',
      cwd: root,
      params: { path: 'notebooks/pipeline.ipynb', startCellNumber: 4 }
    })
    assert.equal(tail.totalCodeCells, 1)
    assert.equal(tail.executedCount, 1)
    assert.equal(tail.passedCount, 1)
    assert.equal(tail.failedCount, 0)
  })
})

test('formatNotebookToolResultText exposes paths, cellIds, outputs, and kernel variables to the LLM', async () => {
  await withProjectDir(async (root) => {
    const executor = createMockNotebookRuntime(root)
    const tools = buildNotebookCustomTools((req) => executor.execute(req))
    const byName = (name: string): (typeof tools)[number] => {
      const found = tools.find((tool) => tool.name === name)
      assert.ok(found, `missing tool ${name}`)
      return found
    }
    const ctx = {
      cwd: root,
      recentUserImages: () => [],
      currentUserTurn: () => ({ toolCallIds: new Set<string>() }),
      containsUserQuestion: () => false
    }

    const firstText = (content: ReadonlyArray<{ type: string; text?: string }>): string =>
      content[0]?.type === 'text' ? (content[0].text ?? '') : ''

    const execOut = await byName('notebook_exec').execute(
      'tc-1',
      { path: 'notebooks/demo.ipynb', heading: '## Demo', code: 'print("hello")' },
      undefined,
      ctx
    )
    const execText = firstText(execOut.content)
    assert.match(execText, /Cell 2 \[id=/)
    assert.match(execText, /saved=true/)
    assert.match(execText, /ran: print\("hello"\)/)
    assert.match(execText, /\[Kernel Vars\] df: DataFrame\(120 x 8\) \| metrics: dict\(len=3\)/)

    const listOut = await byName('notebook_list').execute('tc-2', {}, undefined, ctx)
    assert.match(firstText(listOut.content), /- notebooks\/demo\.ipynb/)

    const readOut = await byName('notebook_read').execute(
      'tc-3',
      { path: 'notebooks/demo.ipynb' },
      undefined,
      ctx
    )
    const readText = firstText(readOut.content)
    assert.match(readText, /Cell 1 \[markdown, id=/)
    assert.match(readText, /## Demo/)
    assert.match(readText, /Cell 2 \[code, id=/)

    const runAllText = formatNotebookToolResultText({
      kind: 'notebook_run_all',
      summary: '已顺序运行 work/demo.ipynb 的全部 1 个 code cell，全部通过。',
      results: [{ cellNumber: 2, state: 'idle', outputs: ['hello'] }],
      kernelVariables: [{ name: 'df', datatype: 'DataFrame', shape: '10 x 2' }]
    })
    assert.match(runAllText, /- Cell 2 \[idle\]: hello/)
    assert.match(runAllText, /\[Kernel Vars\] df: DataFrame\(10 x 2\)/)
  })
})

test('main system prompt and loop guard encode two-axis notebook policy and compound tools', () => {
  const prompt = buildPhiMainSystemPrompt([]).join('\n\n')
  assert.match(prompt, /notebook_exec/)
  assert.match(prompt, /notebook_run_all/)
  assert.match(prompt, /Choosing between notebook cells and scripts/)
  assert.equal(isStateModifyingToolCall('notebook_exec', {}), true)
  assert.equal(isStateModifyingToolCall('notebook_run_all', {}), true)
})

test('code review regression: run_all skips disk save when 0 code cells run, preserves error tail after long stdout, and caps oversized text', async () => {
  await withProjectDir(async (root) => {
    mkdirSync(join(root, 'notebooks'))
    const mdOnlyPath = join(root, 'notebooks', 'notes.ipynb')
    writeFileSync(
      mdOnlyPath,
      JSON.stringify(
        {
          nbformat: 4,
          nbformat_minor: 5,
          metadata: {},
          cells: [{ id: 'm1', cell_type: 'markdown', metadata: {}, source: '# Only notes' }]
        },
        null,
        2
      ),
      'utf8'
    )
    const executor = createMockNotebookRuntime(root)
    const emptyRun = await executor.execute({
      action: 'run_all',
      cwd: root,
      params: { path: 'notebooks/notes.ipynb' }
    })
    assert.equal(emptyRun.totalCodeCells, 0)
    assert.equal(emptyRun.saved, false)

    const longStdout = 'x'.repeat(400)
    const errText = formatNotebookToolResultText({
      kind: 'notebook_run_all',
      summary: 'failed',
      results: [{ cellNumber: 2, state: 'error', outputs: [longStdout, 'KeyError: missing_col'] }]
    })
    assert.match(errText, /KeyError: missing_col/)

    const huge = formatNotebookToolResultText('a'.repeat(40_000))
    assert.ok(huge.length <= 32_050)
    assert.match(huge, /\[truncated /)

    const aborted = new AbortController()
    aborted.abort(new Error('stopped'))
    let probeCalled = false
    const execWithSpy = new AnalysisNotebookExecutor({
      client: {
        executeCode: async () => {
          probeCalled = true
          return { executionCount: null, status: 'ok', outputs: [] }
        },
        completeCode: async () => ({
          matches: [],
          cursorStart: 0,
          cursorEnd: 0,
          metadata: {},
          status: 'ok'
        })
      }
    })
    const vars = await execWithSpy.introspectKernelSummary(
      {
        connection: { url: 'http://localhost:30000/', runtimeId: 'r1' },
        sessionId: 's1',
        kernelId: 'k1'
      },
      { signal: aborted.signal, interrupt: async () => undefined }
    )
    assert.deepEqual(vars, [])
    assert.equal(probeCalled, false)

    const rProbe = buildKernelSummaryIntrospectionCode('r', 10)
    assert.equal(rProbe.includes('return(NULL)'), false)
    assert.doesNotMatch(rProbe, /gsub\("[\r\n]/)

    const disconnectedSessions = {
      ensureSession: async () => ({ state: 'disconnected', message: 'offline' }),
      executionTarget: () => null,
      updateSessionState: () => ({ state: 'disconnected' }),
      consumeStartingExecution: () => false,
      interruptExecutionTarget: async () => undefined
    }
    const failingExec = new AnalysisNotebookToolExecutor({
      resolveWorkspaceByCwd: (cwd) => (cwd === root ? { workingDirectory: root } : null),
      ensureJupyterServerReady: async () => undefined,
      notebookSessionRegistry: disconnectedSessions as never,
      notebookExecutor: new AnalysisNotebookExecutor()
    })
    await failingExec.execute({
      action: 'create',
      cwd: root,
      params: { path: 'notebooks/rollback.ipynb', initialCode: 'base = 1' }
    })
    await assert.rejects(
      failingExec.execute({
        action: 'exec',
        cwd: root,
        params: { path: 'notebooks/rollback.ipynb', heading: '## Fail', code: 'x = 2' }
      })
    )
    const afterFail = await failingExec.execute({
      action: 'read',
      cwd: root,
      params: { path: 'notebooks/rollback.ipynb', includeOutputs: false }
    })
    assert.equal((afterFail.cells as unknown[]).length, 1)

    // Retrying exec on a brand-new notebook after pre-execution failure must not duplicate cells.
    let allowSession = false
    const flakyClient: JupyterKernelClient = {
      async executeCode(req) {
        if (req.storeHistory === false && req.code.includes('__PHI_KERNEL_SUMMARY__')) {
          return { executionCount: null, status: 'ok', outputs: [] }
        }
        return { executionCount: 1, status: 'ok', outputs: [] }
      },
      async completeCode() {
        return { matches: [], cursorStart: 0, cursorEnd: 0, metadata: {}, status: 'ok' }
      }
    }
    const flakySessions = {
      ensureSession: async () =>
        allowSession
          ? { state: 'idle', kernelName: 'phi-python', kernelDisplayName: 'Python 3' }
          : { state: 'disconnected', message: 'offline' },
      executionTarget: () =>
        allowSession
          ? {
              connection: { url: 'http://localhost:30123/', runtimeId: 'flaky' },
              sessionId: 's-flaky',
              kernelId: 'k-flaky',
              kernelName: 'phi-python'
            }
          : null,
      updateSessionState: () => ({ state: 'idle' }),
      consumeStartingExecution: () => false,
      interruptExecutionTarget: async () => undefined
    }
    const flakyExec = new AnalysisNotebookToolExecutor({
      resolveWorkspaceByCwd: (cwd) => (cwd === root ? { workingDirectory: root } : null),
      ensureJupyterServerReady: async () => undefined,
      notebookSessionRegistry: flakySessions as never,
      notebookExecutor: new AnalysisNotebookExecutor({ client: flakyClient })
    })
    await assert.rejects(
      flakyExec.execute({
        action: 'exec',
        cwd: root,
        params: { path: 'notebooks/retry-new.ipynb', heading: '## Step 1', code: 'v = 1' }
      })
    )
    allowSession = true
    const retried = await flakyExec.execute({
      action: 'exec',
      cwd: root,
      params: { path: 'notebooks/retry-new.ipynb', heading: '## Step 1', code: 'v = 1' }
    })
    assert.equal(retried.cellNumber, 2)
    const retryDraft = await flakyExec.execute({
      action: 'read',
      cwd: root,
      params: { path: 'notebooks/retry-new.ipynb', includeOutputs: false }
    })
    assert.equal((retryDraft.cells as unknown[]).length, 2)

    // Non-finite limit falls back cleanly to 20 in both Python and R probes.
    assert.match(buildKernelSummaryIntrospectionCode('python', Number.NaN), /"_phi_limit": 20/)
    assert.match(
      buildKernelSummaryIntrospectionCode('r', Number.POSITIVE_INFINITY),
      /\.phi_limit <- 20L/
    )

    // run_all with autoSave=false still respects abort during trailing kernel probe.
    const runAllAbort = new AbortController()
    const abortingRunAll = createMockNotebookRuntime(root, {
      executeCode: async (req) => {
        if (req.storeHistory === false && req.code.includes('__PHI_KERNEL_SUMMARY__')) {
          runAllAbort.abort(new Error('aborted during probe'))
          throw new Error('aborted during probe')
        }
        return { executionCount: 1, status: 'ok', outputs: [] }
      }
    })
    await assert.rejects(
      abortingRunAll.execute(
        {
          action: 'run_all',
          cwd: root,
          params: { path: 'notebooks/retry-new.ipynb', autoSave: false }
        },
        { signal: runAllAbort.signal }
      ),
      /aborted during probe/
    )
  })
})

test('main adaptation: host-capabilities schema, requestId/AbortSignal forwarding, and autoSave abort/timeout boundaries', async () => {
  const schema = KERNEL_HOST_CAPABILITY_REGISTRY['notebookTool.execute'].params
  for (const action of ['exec', 'run_all'] as const) {
    const parsed = schema.safeParse({
      action,
      cwd: '/tmp/project',
      params: { path: 'notebooks/a.ipynb' },
      requestId: `req-${action}-1`
    })
    assert.equal(parsed.success, true, `host-capabilities must accept action=${action}`)
  }
  assert.equal(
    schema.safeParse({ action: 'unknown_nb_action', cwd: '/tmp/project', params: {} }).success,
    false
  )

  const seen: Array<{ action: string; requestId?: string; hasSignal: boolean }> = []
  const tools = buildNotebookCustomTools(async (req, control) => {
    seen.push({ action: req.action, requestId: req.requestId, hasSignal: Boolean(control?.signal) })
    return {
      kind: req.action === 'run_all' ? 'notebook_run_all' : 'notebook_cell_executed',
      summary: 'ok'
    }
  })
  const controller = new AbortController()
  const ctx = {
    cwd: '/tmp/project',
    recentUserImages: () => [],
    currentUserTurn: () => ({ toolCallIds: new Set<string>() }),
    containsUserQuestion: () => false
  }
  await tools
    .find((t) => t.name === 'notebook_exec')!
    .execute('tc-exec-1', { path: 'a.ipynb', code: 'x = 1' }, undefined, ctx, controller.signal)
  await tools
    .find((t) => t.name === 'notebook_run_all')!
    .execute('tc-run-all-1', { path: 'a.ipynb' }, undefined, ctx, controller.signal)
  assert.deepEqual(seen, [
    { action: 'exec', requestId: 'tc-exec-1', hasSignal: true },
    { action: 'run_all', requestId: 'tc-run-all-1', hasSignal: true }
  ])

  await withProjectDir(async (root) => {
    const baseWorkspace = createLocalNotebookWorkspace(root)
    const abortController = new AbortController()
    const abortingSaveWorkspace = {
      list: () => baseWorkspace.list(),
      open: (notebookPath: string) => baseWorkspace.open(notebookPath),
      create: (notebookPath?: string, initialCode?: string) =>
        baseWorkspace.create(notebookPath, initialCode),
      async save(input: Parameters<typeof baseWorkspace.save>[0]) {
        abortController.abort(new Error('user stopped during autosave'))
        return baseWorkspace.save(input)
      }
    }
    const client: JupyterKernelClient = {
      async executeCode(req) {
        if (req.storeHistory === false && req.code.includes('__PHI_KERNEL_SUMMARY__')) {
          return { executionCount: null, status: 'ok', outputs: [] }
        }
        return { executionCount: 1, status: 'ok', outputs: [] }
      },
      async completeCode() {
        return { matches: [], cursorStart: 0, cursorEnd: 0, metadata: {}, status: 'ok' }
      }
    }
    const sessions = {
      ensureSession: async () => ({
        state: 'idle',
        kernelName: 'phi-python',
        kernelDisplayName: 'Python 3'
      }),
      executionTarget: () => ({
        connection: { url: 'http://localhost:30123/', runtimeId: 'rt-1' },
        sessionId: 's-1',
        kernelId: 'k-1',
        kernelName: 'phi-python'
      }),
      updateSessionState: () => ({ state: 'idle' }),
      consumeStartingExecution: () => false,
      interruptExecutionTarget: async () => undefined
    }
    const abortExec = new AnalysisNotebookToolExecutor({
      resolveWorkspaceByCwd: (cwd) => (cwd === root ? { workingDirectory: root } : null),
      resolveNotebookWorkspaceByCwd: () => abortingSaveWorkspace,
      resolveKernelsByCwd: () => ({
        jupyterServer: { available: true, command: 'jupyter', version: 'test' },
        kernels: [],
        preferredKernelName: 'phi-python',
        hasPythonKernel: true,
        hasRKernel: false,
        messages: []
      }),
      ensureJupyterServerReady: async () => undefined,
      notebookSessionRegistry: sessions as never,
      notebookExecutor: new AnalysisNotebookExecutor({ client })
    })
    await assert.rejects(
      abortExec.execute(
        {
          action: 'exec',
          cwd: root,
          params: { path: 'notebooks/abort-save.ipynb', code: 'x = 1' }
        },
        { signal: abortController.signal }
      ),
      /user stopped during autosave/
    )

    const hangingSaveWorkspace = {
      list: () => baseWorkspace.list(),
      open: (notebookPath: string) => baseWorkspace.open(notebookPath),
      create: (notebookPath?: string, initialCode?: string) =>
        baseWorkspace.create(notebookPath, initialCode),
      save: () => new Promise<never>(() => undefined)
    }
    const timeoutExec = new AnalysisNotebookToolExecutor({
      resolveWorkspaceByCwd: (cwd) => (cwd === root ? { workingDirectory: root } : null),
      resolveNotebookWorkspaceByCwd: () => hangingSaveWorkspace,
      resolveKernelsByCwd: () => ({
        jupyterServer: { available: true, command: 'jupyter', version: 'test' },
        kernels: [],
        preferredKernelName: 'phi-python',
        hasPythonKernel: true,
        hasRKernel: false,
        messages: []
      }),
      ensureJupyterServerReady: async () => undefined,
      notebookSessionRegistry: sessions as never,
      notebookExecutor: new AnalysisNotebookExecutor({ client }),
      machineActionTimeoutMs: 40
    })
    const timedOut = await timeoutExec.execute({
      action: 'exec',
      cwd: root,
      params: { path: 'notebooks/timeout-save.ipynb', code: 'y = 2' }
    })
    assert.equal(timedOut.kind, 'notebook_cell_executed')
    assert.equal(timedOut.saved, false)
    assert.match(String(timedOut.saveError ?? ''), /timed out/)
  })
})

test('adversarial fixes: probe timeout/unconfirmed error, chunked streams, language routing, concurrency, range checks, and tail-safe formatting', async () => {
  // Fix #2: chunked stdout + interleaved stderr + non-newline prefix + earlier decoy sentinel
  const chunked = parseKernelSummaryIntrospectionResult({
    executionCount: null,
    status: 'ok',
    outputs: [
      {
        outputType: 'stream',
        name: 'stdout',
        text: '__PHI_KERNEL_SUMMARY__{"variables":[{"name":"stale","datatype":"int"}]}\nNOISE',
        data: {},
        metadata: {},
        extra: {}
      },
      {
        outputType: 'stream',
        name: 'stderr',
        text: 'Warning: something happened\n',
        data: {},
        metadata: {},
        extra: {}
      },
      {
        outputType: 'stream',
        name: 'stdout',
        text: '\n__PHI_KERNEL_SUMMARY__{"vari',
        data: {},
        metadata: {},
        extra: {}
      },
      {
        outputType: 'stream',
        name: 'stdout',
        text: 'ables":[{"name":"adata","datatype":"AnnData","shape":"500 x 2000"}]}\n',
        data: {},
        metadata: {},
        extra: {}
      }
    ]
  })
  assert.deepEqual(chunked, [{ name: 'adata', datatype: 'AnnData', shape: '500 x 2000' }])

  // Fix #3 & #4: Python probe guards isinstance inside try & single exec dict; R probe guards active bindings & jsonlite fallback
  const pyCode = buildKernelSummaryIntrospectionCode('python', 10)
  assert.equal(pyCode.includes('}, {})'), false)
  assert.match(pyCode, /try:\\n\s+if isinstance\(_v,/)
  assert.match(pyCode, /\\" x \\"\.join\(str\(p\) for p in s\)\[:80\]/)
  const rCode = buildKernelSummaryIntrospectionCode('r', 10)
  assert.match(rCode, /bindingIsActive\(\.nm, \.GlobalEnv\)/)
  assert.match(rCode, /substr\(paste\(\.dims, collapse = " x "\), 1L, 80L\)/)
  assert.match(rCode, /tryCatch\(as\.character\(jsonlite::toJSON/)

  // Fix #7: language resolution skips unsupported kernels and falls back to document metadata for R
  assert.equal(
    resolveIntrospectionLanguage({ kernelLanguage: 'other', kernelName: 'julia-1.10' }),
    null
  )
  assert.equal(
    resolveIntrospectionLanguage({
      kernelLanguage: 'other',
      kernelRawLanguage: 'julia',
      kernelName: 'julia-1.10',
      documentMetadata: {
        kernelspec: { language: 'python', name: 'python3' },
        language_info: { name: 'python' }
      }
    }),
    null
  )
  assert.equal(
    resolveIntrospectionLanguage({
      kernelName: 'ir',
      documentMetadata: {
        kernelspec: { language: 'python', name: 'python3' },
        language_info: { name: 'python' }
      }
    }),
    'r'
  )
  assert.equal(
    resolveIntrospectionLanguage({
      kernelLanguage: 'other',
      kernelRawLanguage: 'unknown',
      kernelName: 'custom-conda-env',
      documentMetadata: { kernelspec: { language: 'python' } }
    }),
    'python'
  )
  assert.equal(
    resolveIntrospectionLanguage({
      kernelName: 'custom-r',
      documentMetadata: { kernelspec: { language: 'R' } }
    }),
    'r'
  )
  assert.equal(
    resolveIntrospectionLanguage({
      kernelLanguage: 'julia',
      documentMetadata: { kernelspec: { language: 'python' } }
    }),
    null
  )
  assert.equal(resolveIntrospectionLanguage({}), 'python')

  // Fix #9: undefined input does not throw; oversized output preserves [Save Warning] and [Kernel Vars]; run_all includes id
  assert.equal(formatNotebookToolResultText(undefined), 'undefined')
  const bigFormatted = formatNotebookToolResultText({
    kind: 'notebook_cell_executed',
    summary: 'done',
    cellId: 'c1',
    cellNumber: 1,
    saved: false,
    execution: { outputs: ['A'.repeat(40_000)] },
    saveError: 'disk conflict',
    kernelVariables: [{ name: 'df', datatype: 'DataFrame', shape: '10 x 2' }]
  })
  assert.ok(bigFormatted.length <= 32_000)
  assert.match(bigFormatted, /\[Save Warning\] disk conflict/)
  assert.match(bigFormatted, /\[Kernel Vars\] df: DataFrame\(10 x 2\)/)
  const runAllWithId = formatNotebookToolResultText({
    kind: 'notebook_run_all',
    summary: 'done',
    results: [{ cellNumber: 2, cellId: 'cell-err', state: 'error', outputs: ['Boom'] }]
  })
  assert.match(runAllWithId, /- Cell 2 \[error, id=cell-err\]: Boom/)

  await withProjectDir(async (root) => {
    // Fix #1: introspectKernelSummary passes bounded timeoutMs and rethrows unconfirmed errors
    let probeTimeoutSeen: number | undefined
    const unconfirmedClient: JupyterKernelClient = {
      async executeCode(req) {
        if (req.storeHistory === false && req.code.includes('__PHI_KERNEL_SUMMARY__')) {
          probeTimeoutSeen = req.timeoutMs
          throw new JupyterKernelExecutionUnconfirmedError(
            new Error('interrupt failed'),
            Promise.resolve(),
            () => undefined
          )
        }
        return { executionCount: 1, status: 'ok', outputs: [] }
      },
      async completeCode() {
        return { matches: [], cursorStart: 0, cursorEnd: 0, metadata: {}, status: 'ok' }
      }
    }
    const recordedStates: string[] = []
    const sessionRegistry = {
      ensureSession: async () => ({
        state: 'idle',
        kernelName: 'phi-python',
        kernelDisplayName: 'Python 3'
      }),
      executionTarget: () => ({
        connection: { url: 'http://localhost:30123/', runtimeId: 'rt-unconf' },
        sessionId: 's-1',
        kernelId: 'k-1',
        kernelName: 'phi-python'
      }),
      updateSessionState: (_cwd: string, _path: string, state: string) => {
        recordedStates.push(state)
        return { state }
      },
      consumeStartingExecution: () => false,
      interruptExecutionTarget: async () => undefined
    }
    const unconfirmedExec = new AnalysisNotebookToolExecutor({
      resolveWorkspaceByCwd: (cwd) => (cwd === root ? { workingDirectory: root } : null),
      resolveKernelsByCwd: () => ({
        jupyterServer: { available: true, command: 'jupyter', version: 'test' },
        kernels: [],
        preferredKernelName: 'phi-python',
        hasPythonKernel: true,
        hasRKernel: false,
        messages: []
      }),
      ensureJupyterServerReady: async () => undefined,
      notebookSessionRegistry: sessionRegistry as never,
      notebookExecutor: new AnalysisNotebookExecutor({ client: unconfirmedClient })
    })
    await assert.rejects(
      unconfirmedExec.execute({
        action: 'exec',
        cwd: root,
        params: { path: 'notebooks/unconfirmed.ipynb', code: 'x = 1' }
      }),
      /未确认 kernel 终止/
    )
    assert.equal(probeTimeoutSeen, 6_500)
    assert.equal(recordedStates.at(-1), 'error')

    // Fix #5: autoSaveState rethrows control.beforeDispatch failure instead of downgrading to saveError
    let dispatchAlive = true
    const baseWorkspace = createLocalNotebookWorkspace(root)
    const bindingChangeWorkspace = {
      list: () => baseWorkspace.list(),
      open: (p: string) => baseWorkspace.open(p),
      create: (p?: string, c?: string) => baseWorkspace.create(p, c),
      async save(input: Parameters<typeof baseWorkspace.save>[0]) {
        dispatchAlive = false
        return baseWorkspace.save(input)
      }
    }
    const simpleClient: JupyterKernelClient = {
      async executeCode(req) {
        if (req.storeHistory === false) return { executionCount: null, status: 'ok', outputs: [] }
        return { executionCount: 1, status: 'ok', outputs: [] }
      },
      async completeCode() {
        return { matches: [], cursorStart: 0, cursorEnd: 0, metadata: {}, status: 'ok' }
      }
    }
    const bindingExec = new AnalysisNotebookToolExecutor({
      resolveWorkspaceByCwd: (cwd) => (cwd === root ? { workingDirectory: root } : null),
      resolveNotebookWorkspaceByCwd: () => bindingChangeWorkspace,
      resolveKernelsByCwd: () => ({
        jupyterServer: { available: true, command: 'jupyter', version: 'test' },
        kernels: [],
        preferredKernelName: 'phi-python',
        hasPythonKernel: true,
        hasRKernel: false,
        messages: []
      }),
      ensureJupyterServerReady: async () => undefined,
      notebookSessionRegistry: sessionRegistry as never,
      notebookExecutor: new AnalysisNotebookExecutor({ client: simpleClient })
    })
    await assert.rejects(
      bindingExec.execute(
        { action: 'exec', cwd: root, params: { path: 'notebooks/binding.ipynb', code: 'x = 1' } },
        {
          beforeDispatch: () => {
            if (!dispatchAlive) throw new Error('session binding changed')
          }
        }
      ),
      /session binding changed/
    )

    // Fix #6: concurrent exec on same notebook during resolveExecutionTarget is rejected immediately
    let ensureStarted!: () => void
    const ensureStartedPromise = new Promise<void>((resolve) => {
      ensureStarted = resolve
    })
    let releaseEnsure!: () => void
    const slowSessionRegistry = {
      ...sessionRegistry,
      ensureSession: () =>
        new Promise((resolve) => {
          releaseEnsure = () =>
            resolve({ state: 'idle', kernelName: 'phi-python', kernelDisplayName: 'Python 3' })
          ensureStarted()
        })
    }
    const concurrentExec = new AnalysisNotebookToolExecutor({
      resolveWorkspaceByCwd: (cwd) => (cwd === root ? { workingDirectory: root } : null),
      resolveKernelsByCwd: () => ({
        jupyterServer: { available: true, command: 'jupyter', version: 'test' },
        kernels: [],
        preferredKernelName: 'phi-python',
        hasPythonKernel: true,
        hasRKernel: false,
        messages: []
      }),
      ensureJupyterServerReady: async () => undefined,
      notebookSessionRegistry: slowSessionRegistry as never,
      notebookExecutor: new AnalysisNotebookExecutor({ client: simpleClient })
    })
    await concurrentExec.execute({
      action: 'create',
      cwd: root,
      params: { path: 'notebooks/concurrent.ipynb', initialCode: 'a = 1' }
    })
    const first = concurrentExec.execute({
      action: 'exec',
      cwd: root,
      params: { path: 'notebooks/concurrent.ipynb', code: 'b = 2' }
    })
    await ensureStartedPromise
    await assert.rejects(
      concurrentExec.execute({
        action: 'exec',
        cwd: root,
        params: { path: 'notebooks/concurrent.ipynb', code: 'c = 3' }
      }),
      /不能重叠运行/
    )
    releaseEnsure()
    await first

    // Fix #8: fractional and out-of-range startCellNumber rejected
    const rangeExec = createMockNotebookRuntime(root)
    await rangeExec.execute({
      action: 'create',
      cwd: root,
      params: { path: 'notebooks/range.ipynb', initialCode: 'x = 1' }
    })
    await assert.rejects(
      rangeExec.execute({
        action: 'run_all',
        cwd: root,
        params: { path: 'notebooks/range.ipynb', startCellNumber: 1.5 }
      }),
      /整数/
    )
    await assert.rejects(
      rangeExec.execute({
        action: 'run_all',
        cwd: root,
        params: { path: 'notebooks/range.ipynb', startCellNumber: 9 }
      }),
      /超出范围/
    )
  })
})
