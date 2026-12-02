import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import packageJson from '../package.json' with { type: 'json' }
import type { PhiAgentDefinition } from '../src/main/agent/agents/definition'
import { AgentRunRegistry } from '../src/main/agent/agents/registry'
import { buildAgentTool } from '../src/main/agent/agents/tool'
import type { PhiToolContext } from '../src/main/agent/engine/types'
import { AnalysisNotebookToolExecutor } from '../src/main/agent/notebook/notebook-tool-executor'
import {
  createProjectNotebook,
  openProjectNotebook
} from '../src/main/agent/notebook/analysis-notebook-files'
import { registerAnalysisIpc } from '../src/main/ipc/analysis-ipc'
import { IPC } from '../src/shared/ipcChannels'
import type { JsonObject, NotebookDocument } from '../src/shared/notebookDocument'

function withTempDir<T>(prefix: string, callback: (root: string) => T | Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), prefix))
  return Promise.resolve(callback(root)).finally(() =>
    rmSync(root, { recursive: true, force: true })
  )
}

const SPECIALIST: PhiAgentDefinition = {
  name: 'Wrapper',
  description: 'Runs Nextflow wrappers.',
  tools: ['read'],
  skills: [],
  systemPrompt: 'You are Wrapper.',
  source: 'phi',
  filePath: '/agents/Wrapper.md',
  visibility: 'entry',
  warnings: []
}

const TOOL_CONTEXT: PhiToolContext = {
  cwd: process.cwd(),
  recentUserImages: () => []
}

test('T3 tool execution records managed conda-meta environment provenance without save-time re-detection', async () => {
  await withTempDir('phi-t3-tool-managed-', async (root) => {
    const notebook = createProjectNotebook(root, 'notebooks/managed.ipynb')
    const codeCell = notebook.document.cells.find((cell) => cell.cellType === 'code')
    assert.ok(codeCell)

    const envPrefix = join(root, 'runtime', 'envs', 'env_py312')
    const pythonExe = join(envPrefix, 'bin', 'python')
    mkdirSync(join(envPrefix, 'bin'), { recursive: true })
    mkdirSync(join(envPrefix, 'conda-meta'), { recursive: true })
    writeFileSync(pythonExe, '', 'utf-8')
    writeFileSync(join(envPrefix, 'conda-meta', 'python-3.12.7-h12345_0.json'), '{}', 'utf-8')

    const lockSha256 = 'c'.repeat(64)
    const kernels = {
      jupyterServer: { available: true, command: 'jupyter' as const, managed: true },
      kernels: [
        {
          name: 'phi-python',
          displayName: 'Python 3.12 (phi-python)',
          language: 'python' as const,
          rawLanguage: 'python',
          executable: pythonExe,
          source: 'managed' as const,
          status: 'ready' as const,
          environment: {
            ref: 'phi:python@1',
            envId: 'env_py312',
            lockSha256
          }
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
        kernelDisplayName: 'Python 3.12 (phi-python)'
      }),
      executionTarget: () => ({
        connection: { url: 'http://127.0.0.1:30001/', runtimeId: 'runtime-1' },
        sessionId: 'session-1',
        kernelId: 'kernel-1',
        kernelName: 'phi-python'
      }),
      updateSessionState: () => ({
        state: 'idle',
        kernelName: 'phi-python',
        kernelDisplayName: 'Python 3.12 (phi-python)'
      })
    }

    const executor = new AnalysisNotebookToolExecutor({
      resolveWorkspaceByCwd: () => ({ workingDirectory: root, name: 'test' }),
      resolveKernelsByCwd: () => kernels,
      ensureJupyterServerReady: async () => undefined,
      notebookSessionRegistry: sessions as never,
      notebookExecutor: {
        executeCell: async () => ({
          cellId: codeCell.id,
          executionCount: 1,
          outputs: [],
          state: 'idle',
          startedAt: '2026-12-01T10:00:00.000Z',
          completedAt: '2026-12-01T10:00:01.000Z'
        })
      } as never
    })

    await executor.execute({
      action: 'run_cell',
      cwd: root,
      params: { path: 'notebooks/managed.ipynb', cellId: codeCell.id }
    })

    // Remove the prefix before save to prove provenance was captured at execution time, not re-detected at save time.
    rmSync(envPrefix, { recursive: true, force: true })

    await executor.execute({
      action: 'save',
      cwd: root,
      params: { path: 'notebooks/managed.ipynb' }
    })

    const raw = JSON.parse(readFileSync(notebook.path, 'utf-8')) as {
      nbformat: number
      nbformat_minor: number
      metadata: { phi: JsonObject }
    }
    assert.equal(raw.nbformat, 4)
    assert.equal(raw.nbformat_minor, 5)
    assert.deepEqual(raw.metadata.phi.environment, {
      managed: true,
      envId: 'env_py312',
      lockSha256,
      ref: 'phi:python@1',
      interpreterVersion: 'Python 3.12.7',
      phiVersion: packageJson.version
    })
  })
})

test('T3 tool execution records unmanaged host kernel provenance explicitly and never leaks managed fields', async () => {
  await withTempDir('phi-t3-tool-host-', async (root) => {
    const notebook = createProjectNotebook(root, 'notebooks/host.ipynb')
    const codeCell = notebook.document.cells.find((cell) => cell.cellType === 'code')
    assert.ok(codeCell)

    const kernels = {
      jupyterServer: { available: true, command: 'jupyter' as const, managed: true },
      kernels: [
        {
          name: 'host-python3',
          displayName: 'Python 3.11 · host (unmanaged)',
          language: 'python' as const,
          rawLanguage: 'python',
          source: 'host' as const,
          status: 'ready' as const,
          hostName: 'python3'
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
        kernelName: 'host-python3',
        kernelDisplayName: 'Python 3.11 · host (unmanaged)'
      }),
      executionTarget: () => ({
        connection: { url: 'http://127.0.0.1:30002/', runtimeId: 'runtime-2' },
        sessionId: 'session-2',
        kernelId: 'kernel-2',
        kernelName: 'host-python3'
      }),
      updateSessionState: () => ({
        state: 'idle',
        kernelName: 'host-python3',
        kernelDisplayName: 'Python 3.11 · host (unmanaged)'
      })
    }

    const executor = new AnalysisNotebookToolExecutor({
      resolveWorkspaceByCwd: () => ({ workingDirectory: root, name: 'test' }),
      resolveKernelsByCwd: () => kernels,
      ensureJupyterServerReady: async () => undefined,
      notebookSessionRegistry: sessions as never,
      notebookExecutor: {
        executeCell: async () => ({
          cellId: codeCell.id,
          executionCount: 1,
          outputs: [],
          state: 'idle',
          startedAt: '2026-12-01T10:00:00.000Z',
          completedAt: '2026-12-01T10:00:01.000Z'
        })
      } as never
    })

    await executor.execute({
      action: 'run_cell',
      cwd: root,
      params: { path: 'notebooks/host.ipynb', cellId: codeCell.id }
    })
    await executor.execute({
      action: 'save',
      cwd: root,
      params: { path: 'notebooks/host.ipynb' }
    })

    const reopened = openProjectNotebook(root, 'notebooks/host.ipynb')
    const phi = reopened.document.metadata.phi as JsonObject
    assert.deepEqual(phi.environment, {
      managed: false,
      kernelName: 'host-python3',
      displayName: 'Python 3.11 · host (unmanaged)',
      interpreterVersion: 'Python 3.11',
      phiVersion: packageJson.version
    })
    const environment = phi.environment as JsonObject
    assert.equal('envId' in environment, false)
    assert.equal('lockSha256' in environment, false)
  })
})

test('T3 analysis IPC executeNotebookCell stamps metadata.phi.environment for managed and host kernels', async () => {
  await withTempDir('phi-t3-ipc-', async (root) => {
    const file = createProjectNotebook(root, 'notebooks/ipc.ipynb')
    const codeCell = file.document.cells.find((cell) => cell.cellType === 'code')
    assert.ok(codeCell)

    let activeKernelName = 'phi-r'
    const lockSha256 = 'd'.repeat(64)
    const kernels = {
      jupyterServer: { available: true, command: 'jupyter' as const, managed: true },
      kernels: [
        {
          name: 'phi-r',
          displayName: 'R 4.4 (phi-r)',
          language: 'r' as const,
          rawLanguage: 'R',
          source: 'managed' as const,
          status: 'ready' as const,
          environment: {
            ref: 'phi:r@1',
            envId: 'env_r44',
            lockSha256
          }
        },
        {
          name: 'host-ir',
          displayName: 'R 4.3.2 · host (unmanaged)',
          language: 'r' as const,
          rawLanguage: 'R',
          source: 'host' as const,
          status: 'ready' as const,
          hostName: 'ir'
        }
      ],
      preferredKernelName: 'phi-python',
      hasPythonKernel: false,
      hasRKernel: true,
      messages: []
    }

    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
    registerAnalysisIpc({
      ipcMain: {
        handle: (channel, handler) => {
          handlers.set(channel, handler as (...args: unknown[]) => Promise<unknown>)
        }
      },
      notebooks: {
        resolveWorkspaceByCwd: () => ({ workingDirectory: root, name: 'test', project: null }),
        activePathByProjectCwd: new Map(),
        activeRemoteNotebookBackends: () => [],
        operations: {
          remoteBackendFor: () => null,
          openFile: async () => file,
          saveFile: async () => file,
          createFile: async () => file,
          closeFile: async () => ({ path: file.path }),
          deleteFile: async () => ({ path: file.path, relativePath: file.relativePath }),
          syncDraft: () => undefined as never,
          kernels: () => kernels,
          sessions: () =>
            ({
              ensureSession: async () => ({
                state: 'idle',
                kernelName: activeKernelName,
                kernelDisplayName: kernels.kernels.find((k) => k.name === activeKernelName)
                  ?.displayName
              }),
              executionTarget: () => ({
                connection: { url: 'http://127.0.0.1:30003/', runtimeId: 'runtime-3' },
                sessionId: 'session-3',
                kernelId: 'kernel-3',
                kernelName: activeKernelName
              }),
              updateSessionState: () => ({
                state: 'idle',
                kernelName: activeKernelName
              })
            }) as never
        } as never
      },
      jupyter: {
        getCurrentCwd: () => root,
        isRemoteAnalysisCwd: () => false,
        serverRegistry: {} as never,
        localSessions: {} as never,
        executor: {
          completeCode: async () => ({
            matches: [],
            cursorStart: 0,
            cursorEnd: 0,
            metadata: {},
            status: 'ok'
          }),
          executeCell: async () => ({
            cellId: codeCell.id,
            executionCount: 1,
            outputs: [],
            state: 'idle',
            startedAt: '2026-12-01T11:00:00.000Z',
            completedAt: '2026-12-01T11:00:02.000Z'
          })
        },
        fileWatcher: {} as never,
        ensureServerReady: async () => undefined
      },
      generation: {
        listJobs: () => [],
        generate: async () => ({}) as never
      }
    })

    const executeHandler = handlers.get(IPC.analysis.executeNotebookCell)
    assert.ok(executeHandler)

    const managedResult = (await executeHandler(
      {},
      root,
      'notebooks/ipc.ipynb',
      file.document,
      codeCell.id
    )) as { document: NotebookDocument }
    assert.deepEqual((managedResult.document.metadata.phi as JsonObject).environment, {
      managed: true,
      envId: 'env_r44',
      lockSha256,
      ref: 'phi:r@1',
      interpreterVersion: 'R 4.4',
      phiVersion: packageJson.version
    })

    activeKernelName = 'host-ir'
    const hostResult = (await executeHandler(
      {},
      root,
      'notebooks/ipc.ipynb',
      managedResult.document,
      codeCell.id
    )) as { document: NotebookDocument }
    assert.deepEqual((hostResult.document.metadata.phi as JsonObject).environment, {
      managed: false,
      kernelName: 'host-ir',
      displayName: 'R 4.3.2 · host (unmanaged)',
      interpreterVersion: 'R 4.3.2',
      phiVersion: packageJson.version
    })
  })
})

test('Observation 2 enforces requireDeclaredCompletion for origin: tool delegations as well as origin: host', async () => {
  const registry = new AgentRunRegistry()

  const undeclaredTool = await registry.launch({
    agent: 'Wrapper',
    task: 'Check outputs',
    background: false,
    origin: 'tool',
    runner: async () => ({ text: 'Looks finished.', toolCalls: 1 })
  }).done
  assert.equal(undeclaredTool.origin, 'tool')
  assert.equal(undeclaredTool.reportStatus, 'partial')
  assert.equal(undeclaredTool.report, 'Looks finished.')

  const malformedTool = await registry.launch({
    agent: 'Wrapper',
    task: 'Check outputs',
    background: false,
    origin: 'tool',
    runner: async () => ({
      text: '<phi_agent_result>{not json}</phi_agent_result>\nLooks finished.',
      toolCalls: 1
    })
  }).done
  assert.equal(malformedTool.reportStatus, 'partial')

  const declaredTool = await registry.launch({
    agent: 'Wrapper',
    task: 'Check outputs',
    background: false,
    origin: 'tool',
    runner: async () => ({
      text: '<phi_agent_result>{"status":"completed","missingInputs":[]}</phi_agent_result>\nVerified outputs.',
      toolCalls: 1
    })
  }).done
  assert.equal(declaredTool.reportStatus, 'completed')
  assert.equal(declaredTool.report, 'Verified outputs.')

  const blockedTool = await registry.launch({
    agent: 'Wrapper',
    task: 'Check outputs',
    background: false,
    origin: 'tool',
    runner: async () => ({
      text: '<phi_agent_result>{"status":"blocked","missingInputs":["design.csv"]}</phi_agent_result>\nMissing sample sheet.',
      toolCalls: 1
    })
  }).done
  assert.equal(blockedTool.reportStatus, 'blocked')
  assert.deepEqual(blockedTool.missingInputs, ['design.csv'])

  // Direct foreground tool delegation surfaces the downgraded partial status to the main agent.
  const tool = buildAgentTool(
    SPECIALIST,
    async () => ({ text: 'Ran step without structured block.', toolCalls: 2 }),
    registry
  )
  const toolResult = await tool.execute('call-undeclared', { task: 'run' }, undefined, TOOL_CONTEXT)
  assert.deepEqual(toolResult.details, {
    kind: 'agent_result',
    agent: 'Wrapper',
    status: 'partial',
    missingInputs: [],
    toolCalls: 2
  })
  assert.match(JSON.stringify(toolResult.content), /Specialist outcome: partial\./)
})
