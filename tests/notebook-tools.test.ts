import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildNotebookCustomTools,
  formatNotebookToolResultText,
  NOTEBOOK_TOOL_DESCRIPTIONS,
  NOTEBOOK_TOOL_NAMES,
  type NotebookToolRequest
} from '../src/main/agent/notebook/notebook-tools'
import { outputSummary } from '../src/main/agent/notebook/notebook-tool-helpers'

function fakeCtx(cwd: string): { cwd: string; recentUserImages: () => [] } {
  return { cwd, recentUserImages: () => [] }
}

test('buildNotebookCustomTools exposes live notebook operations', () => {
  const tools = buildNotebookCustomTools(async () => ({}))

  assert.deepEqual(
    tools.map((tool) => tool.name),
    [...NOTEBOOK_TOOL_NAMES]
  )
  assert.deepEqual(
    tools.map((tool) => tool.description),
    NOTEBOOK_TOOL_NAMES.map((name) => NOTEBOOK_TOOL_DESCRIPTIONS.get(name))
  )
  assert.deepEqual(
    tools.map((tool) => tool.approval),
    ['read', 'write', 'read', 'write', 'write', 'write', 'write', 'write', 'write', 'write']
  )
})

test('notebook create tool exposes optional path and initialCode and forwards create action', async () => {
  const calls: NotebookToolRequest[] = []
  const tools = buildNotebookCustomTools(async (request) => {
    calls.push(request)
    return { summary: 'created', kind: 'notebook_created' }
  })
  const tool = tools.find((candidate) => candidate.name === 'notebook_create')
  assert.ok(tool)
  assert.equal(tool.approval, 'write')
  const parameters = tool.parameters as {
    required?: string[]
    properties?: Record<string, unknown>
  }
  assert.equal(parameters.required, undefined)
  assert.ok(parameters.properties?.path)
  assert.ok(parameters.properties?.initialCode)

  const result = await tool.execute(
    'call-create-1',
    { path: 'notebooks/explore.ipynb', initialCode: 'import scanpy as sc\n' },
    undefined,
    fakeCtx('/tmp/project') as never
  )
  assert.equal(result.isError, undefined)
  assert.deepEqual(calls, [
    {
      action: 'create',
      cwd: '/tmp/project',
      params: { path: 'notebooks/explore.ipynb', initialCode: 'import scanpy as sc\n' },
      requestId: 'call-create-1'
    }
  ])
})

test('notebook insert tool exposes one-based cellNumber instead of zero-based index', () => {
  const tools = buildNotebookCustomTools(async () => ({}))
  const tool = tools.find((candidate) => candidate.name === 'notebook_insert_cell')
  assert.ok(tool)

  const parameters = tool.parameters as {
    properties?: Record<string, unknown>
  }

  assert.ok(parameters.properties?.cellNumber)
  assert.equal(parameters.properties?.index, undefined)
})

test('notebook tools forward the session cwd, action, and params to the host executor', async () => {
  const calls: NotebookToolRequest[] = []
  const tools = buildNotebookCustomTools(async (request) => {
    calls.push(request)
    return { summary: 'ok', kind: 'test_result', value: 42 }
  })
  const tool = tools.find((candidate) => candidate.name === 'notebook_update_cell')
  assert.ok(tool)

  const result = await tool.execute(
    'call-1',
    { path: 'analysis.ipynb', cellId: 'cell-1', source: 'x = 2' },
    undefined,
    fakeCtx('/tmp/project') as never
  )

  assert.equal(result.isError, undefined)
  assert.equal(result.content[0]?.type, 'text')
  assert.equal(result.content[0]?.text, 'ok')
  assert.deepEqual(calls, [
    {
      action: 'update_cell',
      cwd: '/tmp/project',
      params: { path: 'analysis.ipynb', cellId: 'cell-1', source: 'x = 2' },
      requestId: 'call-1'
    }
  ])
  assert.deepEqual(result.details, { summary: 'ok', kind: 'test_result', value: 42 })
})

test('notebook tools return tool errors instead of throwing host failures', async () => {
  const [tool] = buildNotebookCustomTools(async () => {
    throw new Error('host failed')
  })

  const result = await tool.execute('call-1', {}, undefined, fakeCtx('/tmp/project') as never)

  assert.equal(result.isError, true)
  const [content] = result.content
  assert.ok(content?.type === 'text')
  assert.equal(content.text, 'host failed')
})

test('remote notebook tools attach trusted routing identity outside model params', async () => {
  const calls: NotebookToolRequest[] = []
  const tools = buildNotebookCustomTools(
    async (request) => {
      calls.push(request)
      return { summary: 'ok' }
    },
    {
      remoteProject: {
        runtimeSessionId: 'runtime-1',
        sessionId: 'phi-session-1',
        projectId: 'project-1'
      }
    }
  )
  const tool = tools.find((candidate) => candidate.name === 'notebook_read')
  assert.ok(tool)

  await tool.execute(
    'call-1',
    { path: 'analysis.ipynb', remoteProject: { projectId: 'forged' } },
    undefined,
    fakeCtx('/local/private/remote-project-anchor') as never
  )

  assert.deepEqual(calls, [
    {
      action: 'read',
      cwd: '/local/private/remote-project-anchor',
      params: { path: 'analysis.ipynb', remoteProject: { projectId: 'forged' } },
      requestId: 'call-1',
      remoteProject: {
        runtimeSessionId: 'runtime-1',
        sessionId: 'phi-session-1',
        projectId: 'project-1'
      }
    }
  ])
})

test('formatNotebookToolResultText includes compact cell execution duration and preserves tail', () => {
  const fastText = formatNotebookToolResultText({
    kind: 'notebook_cell_executed',
    summary: 'done',
    cellId: 'c1',
    cellNumber: 1,
    saved: true,
    execution: {
      startedAt: '2026-12-20T10:00:00.000Z',
      completedAt: '2026-12-20T10:00:00.450Z',
      outputs: ['[image/png] <Figure size 640x480>']
    },
    kernelVariables: [{ name: 'df', datatype: 'DataFrame', shape: '100, 4' }]
  })
  assert.match(fastText, /Cell 1 \[id=c1, saved=true, 450ms\]/)
  assert.match(fastText, /\[image\/png\] <Figure size 640x480>/)
  assert.match(fastText, /\[Kernel Vars\] df: DataFrame\(100, 4\)/)

  const slowText = formatNotebookToolResultText({
    kind: 'notebook_cell_executed',
    summary: 'done',
    cellId: 'c2',
    cellNumber: 2,
    saved: true,
    execution: {
      startedAt: '2026-12-20T10:00:00.000Z',
      completedAt: '2026-12-20T10:00:01.500Z',
      outputs: []
    }
  })
  assert.match(slowText, /Cell 2 \[id=c2, saved=true, 1\.5s\]/)

  const invertedText = formatNotebookToolResultText({
    kind: 'notebook_cell_executed',
    summary: 'done',
    cellId: 'c3',
    cellNumber: 3,
    execution: {
      startedAt: '2026-12-20T10:00:05.000Z',
      completedAt: '2026-12-20T10:00:01.000Z',
      outputs: []
    }
  })
  assert.match(invertedText, /Cell 3 \[id=c3\]/)
})

test('outputSummary tags rendered image MIME types alongside text/plain', () => {
  const summaries = outputSummary({
    id: 'plot-1',
    cellType: 'code',
    source: 'plt.plot([1, 2])',
    executionCount: 1,
    metadata: {},
    outputs: [
      {
        outputType: 'display_data',
        data: {
          'image/png': 'iVBORw0KGgo=',
          'text/plain': '<Figure size 640x480 with 1 Axes>'
        },
        metadata: {}
      },
      {
        outputType: 'display_data',
        data: { 'image/svg+xml': '<svg></svg>' },
        metadata: {}
      },
      {
        outputType: 'display_data',
        data: { 'image/png': '   ', 'text/plain': 'fallback text' },
        metadata: {}
      },
      {
        outputType: 'display_data',
        data: undefined as never,
        metadata: {}
      }
    ]
  })
  assert.deepEqual(summaries, [
    '[image/png] <Figure size 640x480 with 1 Axes>',
    '[image/svg+xml]',
    'fallback text',
    'display_data'
  ])
})
