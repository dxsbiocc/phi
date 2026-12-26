import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import assert from 'node:assert/strict'
import test from 'node:test'
import { presentedFilesItemFromPhiTimelineEvent } from '../src/renderer/src/features/chat/lib/presentedFiles'
import {
  chatItemsFromSessionMessages,
  extractNotebookToolSummary,
  extractToolText,
  extractWrapperPlanId,
  isNotebookToolName,
  isWrapperToolName
} from '../src/renderer/src/lib/chatItems'

// Existing Chinese timeline assertions select their locale explicitly.
setUiLanguage('zh-CN')

test('plan run history hides updates and restores one finished execution record', () => {
  const snapshot = {
    id: 'plan-1',
    status: 'stopped',
    replans: 0,
    createdAt: '2026-10-23T00:00:00.000Z',
    updatedAt: '2026-10-23T00:00:05.000Z',
    goal: 'Ship the renderer loop',
    steps: []
  }
  const items = chatItemsFromSessionMessages([
    { source: 'phi', type: 'plan_run_updated', eventId: 'update-1', state: snapshot },
    { source: 'phi', type: 'plan_run_finished', eventId: 'finished-1', state: snapshot }
  ])
  assert.equal(items.length, 1)
  assert.equal(items[0]?.role, 'plan_run')
  if (items[0]?.role !== 'plan_run') return
  assert.equal(items[0].run.goal, 'Ship the renderer loop')
  assert.equal(items[0].run.status, 'stopped')
})

test('isWrapperToolName recognizes wrapper_<id> execute tool names only', () => {
  assert.equal(isWrapperToolName('wrapper_phi_ngs_fastq_qc'), true)
  assert.equal(isWrapperToolName('bash'), false)
  assert.equal(isWrapperToolName('wrap_per'), false)
})

test('automatic model fallback notices survive session history restoration', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'model_fallback',
      eventId: 'fallback-1',
      runId: 'run-1',
      fromProviderId: 'first-provider',
      fromModelId: 'first-model',
      toProviderId: 'second-provider',
      toModelId: 'second-model'
    }
  ])
  assert.equal(items.length, 1)
  assert.equal(items[0].role, 'warning')
  assert.equal(items[0].runId, 'run-1')
  assert.match(
    items[0].content,
    /first-provider\/first-model 请求失败，正在尝试 second-provider\/second-model/
  )
})

test('session history restores declared final files as a separate card', () => {
  const items = chatItemsFromSessionMessages([
    { source: 'phi', type: 'user_message', eventId: 'user-1', content: 'make a report' },
    {
      source: 'phi',
      type: 'files_presented',
      eventId: 'delivery-1',
      runId: 'run-1',
      files: [
        {
          path: '/project/report.pdf',
          displayPath: 'report.pdf',
          bytes: 123,
          description: 'Final report'
        }
      ]
    }
  ])
  assert.equal(items.length, 2)
  assert.deepEqual(items[1], {
    id: 'delivery-1',
    role: 'presented_files',
    runId: 'run-1',
    files: [
      {
        path: '/project/report.pdf',
        displayPath: 'report.pdf',
        bytes: 123,
        description: 'Final report'
      }
    ]
  })
})

test('session history restores validated ui blocks beside the completed tool call', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'tool_call_started',
      toolCallId: 'ui-call-1',
      toolName: 'render_blocks',
      args: { blocks: [] },
      runId: 'run-1'
    },
    {
      source: 'phi',
      type: 'tool_call_completed',
      toolCallId: 'ui-call-1',
      toolName: 'render_blocks',
      output: '已显示 1 个结构化结果。',
      details: {
        kind: 'ui_blocks',
        blocks: [{ type: 'metrics', items: [{ label: '样本数', value: 12 }] }]
      },
      runId: 'run-1'
    }
  ])

  assert.deepEqual(
    items.map((item) => item.role),
    ['tool', 'ui_blocks']
  )
  assert.deepEqual(items[1], {
    id: 'ui-blocks-ui-call-1',
    role: 'ui_blocks',
    runId: 'run-1',
    blocks: [{ type: 'metrics', items: [{ label: '样本数', value: 12 }] }]
  })
})

test('session history keeps a bounded unavailable item for invalid ui block details', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'tool_call_started',
      toolCallId: 'ui-call-invalid',
      toolName: 'render_blocks',
      args: {}
    },
    {
      source: 'phi',
      type: 'tool_call_completed',
      toolCallId: 'ui-call-invalid',
      toolName: 'render_blocks',
      details: { kind: 'ui_blocks', blocks: [{ type: 'html', content: '<script />' }] }
    }
  ])

  assert.deepEqual(items.at(-1), {
    id: 'ui-blocks-ui-call-invalid',
    role: 'ui_blocks',
    blocks: null
  })
})

test('session history restores a reviewed plan and the user decision', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'plan_review_submitted',
      eventId: 'plan-event',
      reviewId: 'review-1',
      runId: 'run-1',
      title: 'Analysis',
      content: '# Analysis',
      planFilePath: 'local://analysis-plan.md'
    },
    {
      source: 'phi',
      type: 'plan_review_decided',
      reviewId: 'review-1',
      decision: 'approve'
    }
  ])
  assert.equal(items.length, 1)
  assert.equal(items[0].role, 'plan_review')
  if (items[0].role === 'plan_review') assert.equal(items[0].status, 'approved')
})

test('isWrapperToolName excludes wrapper_search/wrapper_inspect — they never produce a planId, so routing them through WrapperPlanCard would strand the card on "正在加载计划…" forever', () => {
  assert.equal(isWrapperToolName('wrapper_search'), false)
  assert.equal(isWrapperToolName('wrapper_inspect'), false)
})

test('isWrapperToolName excludes wrapper_run — it executes directly and returns wrapper_run_result, never a planId', () => {
  assert.equal(isWrapperToolName('wrapper_run'), false)
})

test('the Wrapper agent (a delegation tool named after the agent) is not a wrapper_<id> plan tool', () => {
  assert.equal(isWrapperToolName('Wrapper'), false)
})

test('extractWrapperPlanId reads the P1.8 wrapper_* tool result convention', () => {
  assert.equal(
    extractWrapperPlanId({
      content: [{ type: 'text', text: 'Plan created' }],
      details: { kind: 'wrapper_plan', planId: 'wplan_abc123' }
    }),
    'wplan_abc123'
  )
})

test('extractWrapperPlanId ignores results that are not the wrapper_plan shape', () => {
  assert.equal(extractWrapperPlanId(undefined), undefined)
  assert.equal(extractWrapperPlanId({ content: [] }), undefined)
  assert.equal(
    extractWrapperPlanId({ details: { kind: 'something_else', planId: 'x' } }),
    undefined
  )
  assert.equal(extractWrapperPlanId({ details: { kind: 'wrapper_plan' } }), undefined)
})

test('isNotebookToolName recognizes current and saved notebook tool names', () => {
  assert.equal(isNotebookToolName('notebook_run_cell'), true)
  assert.equal(isNotebookToolName('notebook_save'), true)
  assert.equal(isNotebookToolName('notebook.run_cell'), true)
  assert.equal(isNotebookToolName('jupyter.run_cell'), false)
  assert.equal(isNotebookToolName('bash'), false)
})

test('extractNotebookToolSummary keeps notebook tool receipts compact', () => {
  assert.deepEqual(
    extractNotebookToolSummary({
      content: [{ type: 'text', text: 'Ran Cell 2' }],
      details: {
        kind: 'notebook_cell_executed',
        path: '/workspace/eda.ipynb',
        relativePath: 'eda.ipynb',
        summary: 'Ran Cell 2',
        cell: {
          id: 'cell-2',
          index: 1,
          cellType: 'code',
          source: 'large source should not be copied'
        },
        execution: {
          state: 'idle',
          executionCount: 4,
          outputs: [{ text: 'large output should not be copied' }]
        },
        document: { cells: new Array(100).fill({}) }
      }
    }),
    {
      kind: 'notebook_cell_executed',
      path: '/workspace/eda.ipynb',
      relativePath: 'eda.ipynb',
      cellNumber: 2,
      cellId: 'cell-2',
      cellType: 'code',
      executionState: 'idle',
      executionCount: 4,
      summary: 'Ran Cell 2'
    }
  )
})

test('extractNotebookToolSummary treats a top-level null count as a nested fallback', () => {
  assert.equal(
    extractNotebookToolSummary({
      kind: 'notebook_cell_executed',
      executionCount: null,
      execution: { executionCount: 7 }
    })?.executionCount,
    7
  )
  assert.equal(
    'executionCount' in
      (extractNotebookToolSummary({
        kind: 'notebook_cell_executed',
        executionCount: null
      }) ?? {}),
    false
  )
})

test('extractToolText returns strings unchanged', () => {
  assert.equal(extractToolText('plain output'), 'plain output')
})

test('extractToolText reads output and text properties from objects', () => {
  assert.equal(extractToolText({ output: 'stdout text' }), 'stdout text')
  assert.equal(extractToolText({ text: 'result text' }), 'result text')
})

test('extractToolText joins text from top-level content arrays', () => {
  assert.equal(
    extractToolText([
      { type: 'text', text: 'first line\n' },
      { type: 'image', data: 'ignored' },
      { text: 'second line' }
    ]),
    'first line\nsecond line'
  )
})

test('extractToolText joins text from object content arrays', () => {
  assert.equal(
    extractToolText({
      content: [
        { type: 'text', text: 'restored ' },
        { type: 'input_text', text: 'tool output' },
        { type: 'image', data: 'ignored' }
      ]
    }),
    'restored tool output'
  )
})

test('extractToolText handles non-text inputs without throwing', () => {
  assert.equal(extractToolText(null), '')
  assert.equal(extractToolText(undefined), '')
  assert.equal(extractToolText(42), '42')
  assert.equal(extractToolText([{ type: 'image', data: 'ignored' }]), '')
  assert.equal(extractToolText({ content: [{ type: 'image', data: 'ignored' }] }), '')
  assert.equal(
    extractToolText({ content: [{ type: 'image', data: 'ignored' }], output: 'fallback' }),
    'fallback'
  )
})

test('chatItemsFromSessionMessages restores tool result content arrays as plain output', () => {
  const items = chatItemsFromSessionMessages([
    {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'call-1',
          name: 'shell',
          arguments: { command: 'pwd' }
        }
      ]
    },
    {
      role: 'toolResult',
      toolCallId: 'call-1',
      content: [{ type: 'text', text: '/tmp/project\n' }]
    }
  ])

  assert.equal(items.length, 1)
  assert.equal(items[0].role, 'tool')
  assert.equal(items[0].output, '/tmp/project\n')
})

test('chatItemsFromSessionMessages restores Phi tool and approval timeline events', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'tool_call_started',
      eventId: 'event-1',
      toolCallId: 'call-1',
      toolName: 'bash',
      args: { command: 'npm test' }
    },
    {
      source: 'phi',
      type: 'tool_call_completed',
      eventId: 'event-2',
      toolCallId: 'call-1',
      toolName: 'bash',
      output: 'preview',
      outputPath: '/tmp/out.txt',
      outputBytes: 120000,
      outputTruncated: true,
      outputArtifact: { kind: 'tool_output', path: '/tmp/out.txt', bytes: 120000 },
      isError: false
    },
    {
      source: 'phi',
      type: 'approval_denied',
      eventId: 'event-3'
    }
  ])

  assert.deepEqual(items, [
    {
      id: 'call-1',
      role: 'tool',
      toolName: 'bash',
      argsPreview: 'npm test',
      argsJson: '{\n  "command": "npm test"\n}',
      output: 'preview',
      outputPath: '/tmp/out.txt',
      outputBytes: 120000,
      outputTruncated: true,
      outputArtifact: { kind: 'tool_output', path: '/tmp/out.txt', bytes: 120000 },
      status: 'done'
    },
    { id: 'event-3', role: 'error', content: '权限请求已拒绝。' }
  ])
})

test('chatItemsFromSessionMessages restores structured agent executions from Phi timeline events', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'agent_execution_started',
      eventId: 'event-agent-start',
      runId: 'run-1',
      toolCallId: 'agent-1',
      agentName: 'Wrapper',
      task: 'run fastqc',
      args: { task: 'run fastqc', apiKey: '[redacted]' },
      createdAt: '2026-09-20T00:00:00.000Z'
    },
    {
      source: 'phi',
      type: 'agent_execution_step',
      eventId: 'event-step-start',
      runId: 'run-1',
      toolCallId: 'agent-1',
      agentName: 'Wrapper',
      step: {
        id: 'inner-1',
        toolName: 'wrapper_search',
        status: 'running',
        args: { query: 'fastqc' },
        createdAt: '2026-09-20T00:00:01.000Z'
      },
      createdAt: '2026-09-20T00:00:01.000Z'
    },
    {
      source: 'phi',
      type: 'agent_execution_step',
      eventId: 'event-step-end',
      runId: 'run-1',
      toolCallId: 'agent-1',
      agentName: 'Wrapper',
      step: {
        id: 'inner-1',
        toolName: 'wrapper_search',
        status: 'done',
        output: 'found fastqc',
        outputPath: '/tmp/out.txt',
        outputBytes: 120000,
        outputTruncated: true,
        outputArtifact: { kind: 'tool_output', path: '/tmp/out.txt', bytes: 120000 },
        completedAt: '2026-09-20T00:00:03.000Z'
      },
      createdAt: '2026-09-20T00:00:03.000Z'
    },
    {
      source: 'phi',
      type: 'agent_execution_completed',
      eventId: 'event-agent-end',
      runId: 'run-1',
      toolCallId: 'agent-1',
      agentName: 'Wrapper',
      finalReport: 'FastQC completed.',
      finalReportBytes: 17,
      toolCalls: 1,
      isError: false,
      createdAt: '2026-09-20T00:00:05.000Z'
    }
  ])

  assert.deepEqual(items, [
    {
      id: 'agent-1',
      role: 'agent_execution',
      runId: 'run-1',
      agentName: 'Wrapper',
      task: 'run fastqc',
      argsPreview: 'run fastqc',
      argsJson: '{\n  "task": "run fastqc",\n  "apiKey": "[redacted]"\n}',
      status: 'done',
      steps: [
        {
          id: 'inner-1',
          toolName: 'wrapper_search',
          argsPreview: 'fastqc',
          argsJson: '{\n  "query": "fastqc"\n}',
          output: 'found fastqc',
          status: 'done',
          createdAt: '2026-09-20T00:00:01.000Z',
          completedAt: '2026-09-20T00:00:03.000Z',
          durationMs: 2000,
          outputPath: '/tmp/out.txt',
          outputBytes: 120000,
          outputTruncated: true,
          outputArtifact: { kind: 'tool_output', path: '/tmp/out.txt', bytes: 120000 }
        }
      ],
      createdAt: '2026-09-20T00:00:00.000Z',
      completedAt: '2026-09-20T00:00:05.000Z',
      durationMs: 5000,
      finalReport: 'FastQC completed.',
      finalReportBytes: 17,
      toolCalls: 1
    }
  ])
})

test('chatItemsFromSessionMessages finalizes restored running tools on interrupted runs', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'run_started',
      eventId: 'event-start',
      runId: 'run-1',
      createdAt: '2026-09-10T00:00:00.000Z'
    },
    {
      source: 'phi',
      type: 'tool_call_started',
      eventId: 'event-tool',
      runId: 'run-1',
      toolCallId: 'call-1',
      toolName: 'bash',
      args: { command: 'long task' },
      createdAt: '2026-09-10T00:00:05.000Z'
    },
    {
      source: 'phi',
      type: 'run_interrupted',
      eventId: 'event-interrupted',
      runId: 'run-1',
      reason: 'app_restarted',
      createdAt: '2026-09-10T00:00:20.000Z'
    }
  ])

  assert.deepEqual(
    items.filter((item) => item.role === 'tool'),
    [
      {
        id: 'call-1',
        role: 'tool',
        runId: 'run-1',
        toolName: 'bash',
        argsPreview: 'long task',
        argsJson: '{\n  "command": "long task"\n}',
        output: '',
        status: 'error',
        createdAt: '2026-09-10T00:00:05.000Z',
        completedAt: '2026-09-10T00:00:20.000Z',
        durationMs: 15000
      }
    ]
  )
})

test('chatItemsFromSessionMessages restores notebook details from Phi timeline events', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'tool_call_started',
      eventId: 'event-1',
      toolCallId: 'call-1',
      toolName: 'notebook_run_cell',
      args: { path: 'eda.ipynb', cellId: 'cell-2' },
      createdAt: '2026-09-10T00:00:00.000Z'
    },
    {
      source: 'phi',
      type: 'tool_call_completed',
      eventId: 'event-2',
      toolCallId: 'call-1',
      toolName: 'notebook_run_cell',
      output: 'Ran Cell 2',
      details: {
        kind: 'notebook_cell_executed',
        relativePath: 'eda.ipynb',
        cellNumber: 2,
        cellId: 'cell-2',
        cellType: 'code',
        executionState: 'idle',
        executionCount: 7,
        summary: 'Ran Cell 2'
      },
      isError: false,
      createdAt: '2026-09-10T00:00:01.000Z'
    }
  ])

  assert.equal(items.length, 1)
  assert.equal(items[0].role, 'tool')
  assert.deepEqual(items[0].notebook, {
    kind: 'notebook_cell_executed',
    relativePath: 'eda.ipynb',
    cellNumber: 2,
    cellId: 'cell-2',
    cellType: 'code',
    executionState: 'idle',
    executionCount: 7,
    summary: 'Ran Cell 2'
  })
})

test('chatItemsFromSessionMessages restores notebook details from runtime tool results', () => {
  const items = chatItemsFromSessionMessages([
    {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'call-1',
          name: 'notebook_update_cell',
          arguments: { path: 'eda.ipynb', cellId: 'cell-1', source: 'df.head()' }
        }
      ]
    },
    {
      role: 'toolResult',
      toolCallId: 'call-1',
      content: {
        content: [{ type: 'text', text: 'Updated Cell 1' }],
        details: {
          kind: 'notebook_cell_updated',
          relativePath: 'eda.ipynb',
          cellNumber: 1,
          cellId: 'cell-1',
          cellType: 'code',
          summary: 'Updated Cell 1'
        }
      }
    }
  ])

  assert.equal(items.length, 1)
  assert.equal(items[0].role, 'tool')
  assert.deepEqual(items[0].notebook, {
    kind: 'notebook_cell_updated',
    relativePath: 'eda.ipynb',
    cellNumber: 1,
    cellId: 'cell-1',
    cellType: 'code',
    summary: 'Updated Cell 1'
  })
})

test('chatItemsFromSessionMessages restores todo details from Phi timeline events', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'tool_call_started',
      eventId: 'event-1',
      toolCallId: 'call-1',
      toolName: 'todo',
      args: { op: 'init', list: [{ phase: 'Foundation', items: ['Read the CSV'] }] },
      createdAt: '2026-09-10T00:00:00.000Z'
    },
    {
      source: 'phi',
      type: 'tool_call_completed',
      eventId: 'event-2',
      toolCallId: 'call-1',
      toolName: 'todo',
      output: 'Todo initialized',
      details: {
        op: 'init',
        storage: 'session',
        phases: [{ name: 'Foundation', tasks: [{ content: 'Read the CSV', status: 'pending' }] }]
      },
      isError: false,
      createdAt: '2026-09-10T00:00:01.000Z'
    }
  ])

  assert.equal(items.length, 1)
  assert.equal(items[0].role, 'tool')
  assert.deepEqual(items[0].todo, {
    op: 'init',
    phases: [{ name: 'Foundation', tasks: [{ content: 'Read the CSV', status: 'pending' }] }]
  })
})

test('chatItemsFromSessionMessages restores todo details from runtime tool results', () => {
  const items = chatItemsFromSessionMessages([
    {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'call-1',
          name: 'todo',
          arguments: { op: 'done', task: 'Read the CSV' }
        }
      ]
    },
    {
      role: 'toolResult',
      toolCallId: 'call-1',
      content: {
        content: [{ type: 'text', text: 'Marked done' }],
        details: {
          op: 'done',
          storage: 'session',
          phases: [
            { name: 'Foundation', tasks: [{ content: 'Read the CSV', status: 'completed' }] }
          ]
        }
      }
    }
  ])

  assert.equal(items.length, 1)
  assert.equal(items[0].role, 'tool')
  assert.deepEqual(items[0].todo, {
    op: 'done',
    phases: [{ name: 'Foundation', tasks: [{ content: 'Read the CSV', status: 'completed' }] }]
  })
})

test('chatItemsFromSessionMessages restores run failure details', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'run_failed',
      eventId: 'event-failed',
      errorMessage:
        '401 Invalid Authentication\nInvalid Authentication (type=invalid_authentication_error)'
    }
  ])

  assert.deepEqual(items, [
    {
      id: 'event-failed',
      role: 'error',
      content:
        '401 Invalid Authentication\nInvalid Authentication (type=invalid_authentication_error)'
    }
  ])
})

test('chatItemsFromSessionMessages restores a compact per-run file change summary', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'workspace_changes',
      eventId: 'changes-1',
      runId: 'run-1',
      files: [
        {
          path: '/project/result.txt',
          displayPath: 'result.txt',
          status: 'modified',
          added: 2,
          deleted: 1,
          diff: {
            sessionId: '11111111-1111-1111-1111-111111111111',
            id: 'a'.repeat(64),
            bytes: 32
          },
          content: 'must not enter the chat item'
        }
      ],
      totalChanged: 1,
      truncated: false
    }
  ])
  assert.deepEqual(items, [
    {
      id: 'changes-1',
      role: 'workspace_changes',
      runId: 'run-1',
      files: [
        {
          path: '/project/result.txt',
          displayPath: 'result.txt',
          status: 'modified',
          added: 2,
          deleted: 1,
          diff: {
            sessionId: '11111111-1111-1111-1111-111111111111',
            id: 'a'.repeat(64),
            bytes: 32
          }
        }
      ],
      totalChanged: 1,
      truncated: false
    }
  ])
})

test('chatItemsFromSessionMessages restores pasted image references without inlining image bytes', () => {
  const image = {
    sessionId: 'session-1',
    id: 'a'.repeat(64),
    mimeType: 'image/png'
  }
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'user_message',
      eventId: 'event-image',
      content: '',
      images: [{ ...image, data: 'do not inline' }]
    }
  ])
  assert.deepEqual(items, [{ id: 'event-image', role: 'user', content: '', images: [image] }])
})

test('image-only retry keeps the original user image when the live bubble used a temporary id', () => {
  const image = { sessionId: 'session-1', id: 'b'.repeat(64), mimeType: 'image/png' }
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'user_message',
      eventId: 'persisted-user',
      content: '',
      images: [image]
    },
    { source: 'phi', type: 'run_failed', eventId: 'failed', errorMessage: 'try again' },
    {
      source: 'phi',
      type: 'user_message_retry',
      eventId: 'retry',
      userMessageId: 'temporary-user',
      content: '',
      images: [image]
    }
  ])
  assert.deepEqual(items, [{ id: 'persisted-user', role: 'user', content: '', images: [image] }])
})

test('chatItemsFromSessionMessages clears failed output after a persisted retry marker', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'user_message',
      eventId: 'event-user',
      content: '帮我检索THRSP基因的信息'
    },
    {
      source: 'phi',
      type: 'run_failed',
      eventId: 'event-failed',
      runId: 'run-1',
      errorMessage: '账户余额不足'
    },
    {
      source: 'phi',
      type: 'user_message_retry',
      eventId: 'event-retry',
      runId: 'run-2',
      userMessageId: 'event-user',
      content: '帮我检索THRSP基因的信息'
    },
    {
      source: 'phi',
      type: 'run_started',
      eventId: 'event-run-started',
      runId: 'run-2',
      createdAt: '2026-09-18T00:00:00.000Z'
    }
  ])

  assert.deepEqual(
    items.map((item) => item.id),
    ['event-user', 'run-event-run-started']
  )
})

test('chatItemsFromSessionMessages restores inline edits from a persisted retry marker', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'user_message',
      eventId: 'event-user',
      content: 'before'
    },
    {
      source: 'phi',
      type: 'assistant_message',
      eventId: 'event-old-answer',
      content: 'old answer'
    },
    {
      source: 'phi',
      type: 'user_message_retry',
      eventId: 'event-retry',
      runId: 'run-2',
      userMessageId: 'event-user',
      content: 'after'
    }
  ])

  assert.deepEqual(items, [{ id: 'event-user', role: 'user', content: 'after' }])
})

test('chatItemsFromSessionMessages deduplicates equivalent run failure errors', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'run_failed',
      eventId: 'event-failed-1',
      runId: 'run-1',
      errorMessage: '404 Not found the model kimi-k2.5 or Permission denied',
      createdAt: '2026-09-07T00:00:10.000Z'
    },
    {
      source: 'phi',
      type: 'run_failed',
      eventId: 'event-failed-2',
      runId: 'run-1',
      errorMessage: '404 Not found the model kimi-k2.5 or Permission denied',
      createdAt: '2026-09-07T00:00:11.000Z'
    }
  ])

  assert.equal(items.filter((item) => item.role === 'error').length, 1)
  assert.deepEqual(
    items.filter((item) => item.role === 'error'),
    [
      {
        id: 'event-failed-1',
        role: 'error',
        runId: 'run-1',
        content: '404 Not found the model kimi-k2.5 or Permission denied',
        createdAt: '2026-09-07T00:00:10.000Z'
      }
    ]
  )
  assert.equal(items.filter((item) => item.role === 'run').length, 2)
})

test('moved data-directory kernel history failures are localized on the timeline path', () => {
  setUiLanguage('en')
  try {
    const history = chatItemsFromSessionMessages([
      {
        source: 'phi',
        type: 'run_failed',
        eventId: 'event-history-missing',
        runId: 'run-1',
        errorMessage:
          "[PHI_KERNEL:CAPABILITY_UNAVAILABLE] The conversation's kernel history was not found in the current data directory (it was recorded under /old/path). The requested session was not found. [reason:kernel_history_missing] [recorded:%2Fold%2Fpath]"
      }
    ])
    const historyItem = history[0]
    assert.ok(historyItem?.role === 'error')
    assert.equal(
      historyItem.content,
      "This conversation's history was not found in the current data directory. It was recorded under /old/path."
    )

    const raw = '[PHI_KERNEL:CAPABILITY_UNAVAILABLE] The requested session was not found.'
    const unrelated = chatItemsFromSessionMessages([
      {
        source: 'phi',
        type: 'run_failed',
        eventId: 'event-unrelated',
        runId: 'run-2',
        errorMessage: raw
      }
    ])
    const unrelatedItem = unrelated[0]
    assert.ok(unrelatedItem?.role === 'error')
    assert.equal(unrelatedItem.content, raw)
  } finally {
    setUiLanguage('zh-CN')
  }
})

test('chatItemsFromSessionMessages keeps equivalent errors from different runs', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'run_failed',
      eventId: 'event-failed-1',
      runId: 'run-1',
      errorMessage: '404 Not found the model kimi-k2.5 or Permission denied',
      createdAt: '2026-09-07T00:00:10.000Z'
    },
    {
      source: 'phi',
      type: 'run_failed',
      eventId: 'event-failed-2',
      runId: 'run-2',
      errorMessage: '404 Not found the model kimi-k2.5 or Permission denied',
      createdAt: '2026-09-07T00:01:10.000Z'
    }
  ])

  assert.deepEqual(
    items.filter((item) => item.role === 'error'),
    [
      {
        id: 'event-failed-1',
        role: 'error',
        runId: 'run-1',
        content: '404 Not found the model kimi-k2.5 or Permission denied',
        createdAt: '2026-09-07T00:00:10.000Z'
      },
      {
        id: 'event-failed-2',
        role: 'error',
        runId: 'run-2',
        content: '404 Not found the model kimi-k2.5 or Permission denied',
        createdAt: '2026-09-07T00:01:10.000Z'
      }
    ]
  )
})

test('chatItemsFromSessionMessages falls back for run failures without details', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'run_failed',
      eventId: 'event-failed'
    }
  ])

  assert.deepEqual(items, [{ id: 'event-failed', role: 'error', content: '运行失败。' }])
})

test('chatItemsFromSessionMessages restores Phi text timeline and skips duplicate runtime messages', () => {
  const items = chatItemsFromSessionMessages([
    { role: 'user', content: [{ type: 'text', text: 'phi user' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'phi assistant' }] },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'user_message',
      eventId: 'event-user',
      content: 'phi user'
    },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'assistant_message_finalized',
      eventId: 'event-assistant',
      content: 'phi assistant'
    }
  ])

  assert.deepEqual(items, [
    { id: 'event-user', role: 'user', content: 'phi user' },
    { id: 'event-assistant', role: 'assistant', content: 'phi assistant' }
  ])
})

test('legacy runtime prompt suffix does not create a second user bubble or expose Phi instructions', () => {
  const userText = '你有哪些工具可以调用'
  const oldRuntimeText = `${userText}\n\n<phi_next_action_instruction>\n当这次回复有明确、有用的后续操作时，请在最终回复最后单独输出一行：\n推荐下一步：<一句中文操作>\n</phi_next_action_instruction>`
  const items = chatItemsFromSessionMessages([
    { role: 'user', content: [{ type: 'text', text: oldRuntimeText }] },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'user_message',
      eventId: 'event-user',
      content: userText
    },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'run_failed',
      eventId: 'event-failed',
      errorMessage: 'Provider 请求失败'
    }
  ])

  assert.deepEqual(items, [
    { id: 'event-user', role: 'user', content: userText },
    { id: 'event-failed', role: 'error', content: 'Provider 请求失败' }
  ])
  assert.deepEqual(
    chatItemsFromSessionMessages([
      { role: 'user', content: [{ type: 'text', text: oldRuntimeText }] }
    ]),
    [{ id: 'user-0', role: 'user', content: userText }]
  )
})

test('chatItemsFromSessionMessages skips assistant placeholder dots', () => {
  const items = chatItemsFromSessionMessages([
    { role: 'assistant', content: [{ type: 'text', text: '.' }] },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'assistant_message_finalized',
      eventId: 'event-placeholder',
      content: '.'
    },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'assistant_message_finalized',
      eventId: 'event-answer',
      content: '正常回复。'
    }
  ])

  assert.deepEqual(items, [{ id: 'event-answer', role: 'assistant', content: '正常回复。' }])
})

test('chatItemsFromSessionMessages keeps runtime history that is missing from Phi timeline', () => {
  const items = chatItemsFromSessionMessages([
    { role: 'user', content: [{ type: 'text', text: 'older user question' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'older assistant answer' }] },
    { role: 'user', content: [{ type: 'text', text: 'phi user' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'phi assistant' }] },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'user_message',
      eventId: 'event-user',
      content: 'phi user'
    },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'assistant_message_finalized',
      eventId: 'event-assistant',
      content: 'phi assistant'
    }
  ])

  assert.deepEqual(items, [
    { id: 'user-0', role: 'user', content: 'older user question' },
    { id: 'assistant-1', role: 'assistant', content: 'older assistant answer' },
    { id: 'event-user', role: 'user', content: 'phi user' },
    { id: 'event-assistant', role: 'assistant', content: 'phi assistant' }
  ])
})

test('chatItemsFromSessionMessages restores missing tools while skipping duplicate runtime text', () => {
  const items = chatItemsFromSessionMessages([
    { role: 'user', content: [{ type: 'text', text: 'older user question' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'older assistant answer' }] },
    { role: 'user', content: [{ type: 'text', text: 'current question' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'runtime thinking that should not render first' },
        {
          type: 'toolCall',
          id: 'call-runtime',
          name: 'bash',
          arguments: { command: 'date' }
        },
        { type: 'text', text: 'current answer' }
      ]
    },
    {
      role: 'toolResult',
      toolCallId: 'call-runtime',
      content: [{ type: 'text', text: 'runtime output' }]
    },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'user_message',
      eventId: 'event-user',
      runId: 'run-current',
      content: 'current question'
    },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'assistant_thinking_completed',
      eventId: 'event-thinking',
      runId: 'run-current',
      content: 'persisted thinking',
      durationMs: 3000
    },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'assistant_message_finalized',
      eventId: 'event-assistant',
      runId: 'run-current',
      content: 'current answer'
    }
  ])

  assert.deepEqual(items, [
    { id: 'user-0', role: 'user', content: 'older user question' },
    { id: 'assistant-1', role: 'assistant', content: 'older assistant answer' },
    { id: 'event-user', role: 'user', content: 'current question' },
    {
      id: 'event-thinking',
      role: 'thinking',
      content: 'persisted thinking',
      durationMs: 3000
    },
    {
      id: 'call-runtime',
      role: 'tool',
      toolName: 'bash',
      argsPreview: 'date',
      argsJson: '{\n  "command": "date"\n}',
      output: 'runtime output',
      status: 'done'
    },
    { id: 'event-assistant', role: 'assistant', content: 'current answer' }
  ])
})

test('chatItemsFromSessionMessages recovers a provider tool omitted from the Phi timeline', () => {
  const items = chatItemsFromSessionMessages([
    { role: 'user', content: [{ type: 'text', text: 'Find papers' }] },
    {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'provider-call-1',
          name: 'web_fetch',
          arguments: { url: 'https://example.com' }
        },
        { type: 'text', text: 'Papers found.' }
      ]
    },
    {
      role: 'toolResult',
      toolCallId: 'provider-call-1',
      content: [{ type: 'text', text: 'Fetched page' }]
    },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'user_message',
      eventId: 'user-1',
      content: 'Find papers'
    },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'assistant_message_finalized',
      eventId: 'answer-1',
      content: 'Papers found.'
    }
  ])

  assert.deepEqual(
    items.map((item) => item.role),
    ['user', 'tool', 'assistant']
  )
  assert.equal(items[1].id, 'provider-call-1')
  assert.equal(items[1].role === 'tool' && items[1].output, 'Fetched page')
})

test('old hosted calls return to their positions between thinking blocks', () => {
  const createdAt = '2026-09-29T03:24:50.462Z'
  const items = chatItemsFromSessionMessages([
    { role: 'user', content: [{ type: 'text', text: 'MID1IP1 papers' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'before first' },
        {
          type: 'toolCall',
          id: 'fetch-1',
          name: 'web_fetch',
          arguments: { url: 'https://example.com/?term=MID1IP1' }
        },
        { type: 'thinking', thinking: 'before second' },
        {
          type: 'toolCall',
          id: 'fetch-2',
          name: 'web_fetch',
          arguments: { url: 'https://example.com/123' }
        },
        { type: 'text', text: 'Papers found.' }
      ]
    },
    {
      role: 'toolResult',
      toolCallId: 'fetch-1',
      content: [{ type: 'text', text: 'Search results' }]
    },
    { role: 'toolResult', toolCallId: 'fetch-2', content: [{ type: 'text', text: 'Article' }] },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'user_message',
      eventId: 'user-1',
      content: 'MID1IP1 papers'
    },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'assistant_thinking_completed',
      eventId: 'think-1',
      runId: 'run-1',
      createdAt,
      content: 'before first'
    },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'assistant_thinking_completed',
      eventId: 'think-2',
      runId: 'run-1',
      createdAt,
      content: 'before second'
    },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'assistant_message_finalized',
      eventId: 'answer-1',
      runId: 'run-1',
      createdAt,
      content: 'Papers found.'
    }
  ])

  assert.deepEqual(
    items.map((item) => item.role),
    ['user', 'thinking', 'tool', 'thinking', 'tool', 'assistant']
  )
  assert.deepEqual(
    items.filter((item) => item.role === 'tool').map((item) => item.output),
    ['Search results', 'Article']
  )
})

test('chatItemsFromSessionMessages restores Phi thinking timeline events', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'assistant_thinking_completed',
      eventId: 'event-thinking',
      content: 'Inspect project state first.',
      durationMs: 4000
    },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'assistant_message_finalized',
      eventId: 'event-assistant',
      content: 'Done.'
    }
  ])

  assert.deepEqual(items, [
    {
      id: 'event-thinking',
      role: 'thinking',
      content: 'Inspect project state first.',
      durationMs: 4000
    },
    { id: 'event-assistant', role: 'assistant', content: 'Done.' }
  ])
})

test('chatItemsFromSessionMessages restores Phi run lifecycle timestamps as hidden metadata', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'run_started',
      eventId: 'event-start',
      runId: 'run-1',
      createdAt: '2026-09-07T00:00:00.000Z'
    },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'assistant_message_finalized',
      eventId: 'event-assistant',
      runId: 'run-1',
      content: 'Done.',
      createdAt: '2026-09-07T00:00:10.000Z'
    },
    {
      source: 'phi',
      preferPhiTimeline: true,
      type: 'run_completed',
      eventId: 'event-end',
      runId: 'run-1',
      createdAt: '2026-09-07T00:00:12.000Z',
      durationMs: 12000
    }
  ])

  assert.deepEqual(items, [
    {
      id: 'run-event-start',
      role: 'run',
      event: 'started',
      runId: 'run-1',
      createdAt: '2026-09-07T00:00:00.000Z'
    },
    {
      id: 'event-assistant',
      role: 'assistant',
      content: 'Done.',
      createdAt: '2026-09-07T00:00:10.000Z'
    },
    {
      id: 'run-event-end',
      role: 'run',
      event: 'completed',
      runId: 'run-1',
      createdAt: '2026-09-07T00:00:12.000Z',
      durationMs: 12000
    }
  ])
})

test('chatItemsFromSessionMessages restores context compaction notices', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'context_compacted',
      eventId: 'event-compact',
      action: 'remote',
      reason: 'threshold',
      tokensBefore: 24000,
      tokensAfter: 5000,
      shortSummary: 'Earlier work summarized.',
      summary: 'The complete summary remains available after reopening.'
    },
    {
      source: 'phi',
      type: 'context_compaction_failed',
      eventId: 'event-compact-failed',
      errorMessage: 'provider rejected summary'
    }
  ])

  assert.equal(items[0].role, 'warning')
  assert.match(items[0].content, /上下文已压缩/)
  assert.deepEqual(items[0].contextCompaction, {
    action: 'remote',
    reason: 'threshold',
    tokensBefore: 24000,
    tokensAfter: 5000,
    shortSummary: 'Earlier work summarized.',
    summary: 'The complete summary remains available after reopening.'
  })
  assert.deepEqual(items[1], {
    id: 'event-compact-failed',
    role: 'error',
    content: '上下文压缩失败：provider rejected summary',
    contextCompaction: { action: 'unknown' }
  })
})

test('session history keeps context cleanup concise and hides informational maintenance mechanics', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'context_shaken',
      eventId: 'shake-1',
      runId: 'run-1',
      tokensAfter: 12000
    },
    {
      source: 'phi',
      type: 'context_maintenance_notice',
      eventId: 'archive-info',
      runId: 'run-1',
      noticeLevel: 'info',
      noticeText:
        'Compaction dead-end recovery: elided 103 heavy blocks (~173,720 tokens) to an artifact'
    },
    {
      source: 'phi',
      type: 'context_maintenance_notice',
      eventId: 'rescue-1',
      runId: 'run-1',
      noticeText: 'dropped 2 attached images so maintenance could make progress'
    },
    {
      source: 'phi',
      type: 'context_maintenance_notice',
      eventId: 'rescue-error',
      noticeLevel: 'error',
      noticeText: 'provider rejected recovery'
    }
  ])

  assert.equal(items.length, 2)
  assert.ok(items[0]?.role === 'warning')
  assert.ok(items[1]?.role === 'error')
  assert.equal(items[0].content, '上下文已压缩')
  assert.equal(items[0].contextCompaction?.action, 'shake')
  assert.doesNotMatch(JSON.stringify(items), /elided|173,720|移除了 2 张历史图片/)
  assert.equal(items[1].role, 'error')
})

test('chatItemsFromSessionMessages restores model selection migration notices', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'model_selection_migrated',
      eventId: 'event-model-migrated',
      fromProviderId: 'kimi-code',
      fromModelId: 'kimi-k2.5',
      toProviderId: 'kimi-code',
      toModelId: 'kimi-for-coding',
      toModelName: 'K2.7 Coding'
    }
  ])

  assert.deepEqual(items, [
    {
      id: 'event-model-migrated',
      noticeKind: 'model_migrated',
      role: 'warning',
      content: 'kimi-code/kimi-k2.5 当前不可用，已切换到 kimi-code/kimi-for-coding。'
    }
  ])
})

const FINISHED_EVENT = {
  source: 'phi',
  type: 'wrapper_run_finished',
  eventId: 'event-wrapper-done',
  createdAt: '2026-09-20T10:03:00.000Z',
  wrapperRunId: 'wrun_abc',
  wrapperId: 'nf-core/modules/fastqc',
  state: 'completed',
  exitCode: 0,
  outDir: '/data/qc',
  elapsedSeconds: 125
}

test('chatItemsFromSessionMessages restores the notice for a finished background wrapper run', () => {
  const items = chatItemsFromSessionMessages([FINISHED_EVENT])
  assert.equal(items.length, 1)
  assert.equal(items[0].role, 'warning')
  assert.equal(items[0].id, 'event-wrapper-done')
  const notice = (
    items[0] as {
      backgroundJobNotice?: {
        state: string
        wrapperId?: string
        exitCode?: number
        summaryLine?: string
        formatSummaryLine?: (attemptCount?: number) => string
      }
    }
  ).backgroundJobNotice
  assert.equal(notice?.state, 'completed')
  assert.equal(notice?.wrapperId, 'nf-core/modules/fastqc')
  assert.equal(notice?.exitCode, 0)
  assert.equal(typeof notice?.formatSummaryLine, 'function')
  const content = (items[0] as { content: string }).content
  assert.match(content, /^Wrapper 运行已完成\n/)
  assert.match(content, /nf-core\/modules\/fastqc/)
  assert.match(content, /2 分 5 秒/)
  assert.match(content, /\/data\/qc/)
  assert.match(content, /wrun_abc/)
})

test('a failed background wrapper run is restored with its cause and a next step', () => {
  const items = chatItemsFromSessionMessages([
    { ...FINISHED_EVENT, state: 'failed', exitCode: 137 }
  ])
  const content = (items[0] as { content: string }).content
  assert.match(content, /^Wrapper 运行失败\n/)
  assert.match(content, /137/)
  assert.match(content, /让 Wrapper 查看/)
})

test('chatItemsFromSessionMessages restores a numbered General run notice with its symbol', () => {
  const event = {
    source: 'phi',
    type: 'agent_run_finished',
    eventId: 'event-agent-done',
    createdAt: '2026-09-20T10:03:00.000Z',
    agentRunId: 'run_2',
    agent: 'Alpha 2',
    state: 'error',
    task: 'look up TP53 in ClinVar',
    elapsedSeconds: 125,
    error: 'The agent failed: runner offline'
  }
  const items = chatItemsFromSessionMessages([event])
  assert.equal(items.length, 1)
  assert.equal(items[0].role, 'warning')
  assert.equal(items[0].id, 'event-agent-done')
  assert.deepEqual((items[0] as { backgroundJobNotice?: unknown }).backgroundJobNotice, {
    state: 'failed'
  })
  const content = (items[0] as { content: string }).content
  assert.match(content, /^α2 后台任务失败\n/)
  assert.match(content, /TP53/)
  assert.match(content, /runner offline/)
  assert.match(content, /2 分 5 秒/)
  assert.match(content, /run_2/)
  assert.equal(event.agent, 'Alpha 2')
})

// ── restoring agent cards: background runs ───────────────────────────────

const RESTORED_AGENT_EVENTS = [
  {
    source: 'phi',
    type: 'agent_execution_started',
    eventId: 'e1',
    runId: 'run-1',
    toolCallId: 'call-1',
    agentName: 'Wrapper',
    task: 'align the reads',
    createdAt: '2026-09-20T10:00:00.000Z'
  },
  {
    source: 'phi',
    type: 'agent_execution_background',
    eventId: 'e2',
    runId: 'run-1',
    toolCallId: 'call-1',
    agentName: 'Wrapper',
    agentRunId: 'run_3',
    agentSessionId: 'runtime-9',
    createdAt: '2026-09-20T10:00:01.000Z'
  },
  {
    source: 'phi',
    type: 'run_completed',
    eventId: 'e3',
    runId: 'run-1',
    createdAt: '2026-09-20T10:00:05.000Z'
  }
]

test('a restored background card is still running after its chat run completed', () => {
  const items = chatItemsFromSessionMessages(RESTORED_AGENT_EVENTS)
  const card = items.find((item) => item.role === 'agent_execution') as unknown as Record<
    string,
    unknown
  >
  assert.equal(card.status, 'running')
  assert.equal(card.background, true)
  assert.equal(card.agentRunId, 'run_3')
  assert.equal(card.agentSessionId, 'runtime-9')
})

test('a restored background card gets its later steps and completion', () => {
  const items = chatItemsFromSessionMessages([
    ...RESTORED_AGENT_EVENTS,
    {
      source: 'phi',
      type: 'agent_execution_step',
      eventId: 'e4',
      toolCallId: 'call-1',
      agentName: 'Wrapper',
      agentRunId: 'run_3',
      step: { id: 's1', toolName: 'wrapper_run', status: 'done', output: 'ok' }
    },
    {
      source: 'phi',
      type: 'agent_execution_completed',
      eventId: 'e5',
      toolCallId: 'call-1',
      agentName: 'Wrapper',
      isError: false,
      finalReport: 'Aligned.',
      createdAt: '2026-09-20T10:03:00.000Z'
    }
  ])
  const card = items.find((item) => item.role === 'agent_execution') as unknown as {
    status: string
    steps: unknown[]
    finalReport?: string
  }
  assert.equal(card.status, 'done')
  assert.equal(card.steps.length, 1)
  assert.equal(card.finalReport, 'Aligned.')
})

test('a restored foreground card is still finished by its chat run', () => {
  const items = chatItemsFromSessionMessages([RESTORED_AGENT_EVENTS[0], RESTORED_AGENT_EVENTS[2]])
  const card = items.find((item) => item.role === 'agent_execution') as unknown as {
    status: string
  }
  assert.equal(card.status, 'done')
})

test('a restored cancelled background card is cancelled, not failed', () => {
  const items = chatItemsFromSessionMessages([
    ...RESTORED_AGENT_EVENTS,
    {
      source: 'phi',
      type: 'agent_execution_completed',
      eventId: 'e5',
      toolCallId: 'call-1',
      agentName: 'Wrapper',
      isError: false,
      cancelled: true,
      createdAt: '2026-09-20T10:03:00.000Z'
    }
  ])
  const card = items.find((item) => item.role === 'agent_execution') as unknown as {
    status: string
    cancelled?: boolean
    error?: string
  }
  assert.equal(card.status, 'done')
  assert.equal(card.cancelled, true)
  assert.equal(card.error, undefined)
})

test('a restored card keeps the user’s steering messages', () => {
  const items = chatItemsFromSessionMessages([
    ...RESTORED_AGENT_EVENTS,
    {
      source: 'phi',
      type: 'agent_execution_steered',
      eventId: 'e6',
      toolCallId: 'call-1',
      agentRunId: 'run_3',
      text: 'use hg38',
      createdAt: '2026-09-20T10:01:00.000Z'
    }
  ])
  const card = items.find((item) => item.role === 'agent_execution') as unknown as {
    steers?: Array<{ text: string; createdAt?: string }>
  }
  assert.deepEqual(card.steers, [{ text: 'use hg38', createdAt: '2026-09-20T10:01:00.000Z' }])
})

test('a restored General card shows the Greek-letter name Phi gave the run', () => {
  const items = chatItemsFromSessionMessages([
    ...RESTORED_AGENT_EVENTS,
    {
      source: 'phi',
      type: 'agent_execution_named',
      eventId: 'e6',
      toolCallId: 'call-1',
      agentName: 'Sigma',
      agentRunId: 'run_3',
      createdAt: '2026-09-20T10:00:30.000Z'
    }
  ])
  const card = items.find((item) => item.role === 'agent_execution') as unknown as {
    agentName: string
  }
  assert.equal(card.agentName, 'Sigma')
})

test('presented files keep a valid artifact and drop invalid artifact metadata', () => {
  const kept = presentedFilesItemFromPhiTimelineEvent({
    type: 'files_presented',
    eventId: 'delivery-artifact',
    runId: 'run-1',
    files: [
      {
        path: '/project/figures/plot.png',
        displayPath: 'figures/plot.png',
        bytes: 12,
        description: 'Volcano plot',
        artifact: { kind: 'figure', title: 'Volcano plot', envId: 'env-1', extra: 'ignored' }
      }
    ]
  })
  assert.deepEqual(kept?.files[0]?.artifact, {
    kind: 'figure',
    title: 'Volcano plot',
    envId: 'env-1'
  })

  const history = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'files_presented',
      eventId: 'delivery-artifact',
      runId: 'run-1',
      files: [
        {
          path: '/project/figures/plot.png',
          displayPath: 'figures/plot.png',
          bytes: 12,
          description: 'Volcano plot',
          artifact: { kind: 'figure', title: 'Volcano plot', envId: 'env-1' }
        }
      ]
    }
  ])
  assert.equal(history[0]?.role, 'presented_files')
  if (history[0]?.role === 'presented_files') {
    assert.deepEqual(history[0].files[0]?.artifact, {
      kind: 'figure',
      title: 'Volcano plot',
      envId: 'env-1'
    })
  }

  const dropped = presentedFilesItemFromPhiTimelineEvent({
    type: 'files_presented',
    eventId: 'delivery-bad-artifact',
    files: [
      {
        path: '/project/figures/plot.png',
        displayPath: 'figures/plot.png',
        bytes: 12,
        artifact: { kind: 1, title: 'Volcano plot' }
      }
    ]
  })
  assert.equal(dropped?.files.length, 1)
  assert.equal(dropped?.files[0]?.artifact, undefined)

  const partial = presentedFilesItemFromPhiTimelineEvent({
    type: 'files_presented',
    eventId: 'delivery-partial-artifact',
    files: [
      {
        path: '/project/figures/plot.png',
        displayPath: 'figures/plot.png',
        bytes: 12,
        artifact: { kind: 'table', title: 'Counts', envId: 4 }
      }
    ]
  })
  assert.deepEqual(partial?.files[0]?.artifact, { kind: 'table', title: 'Counts' })
})

test('a stopped previous remote run is shown as a warning item', () => {
  const items = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'remote_run_stopped',
      eventId: 'run-stopped-1',
      noticeText: '已停止上一次未结束的远端运行'
    }
  ])
  assert.equal(items.length, 1)
  assert.equal(items[0].role, 'warning')
  assert.equal(items[0].content, '已停止上一次未结束的远端运行。')
})

test('skipped MCP servers are announced with a localized warning in both languages', () => {
  const event = {
    source: 'phi',
    type: 'mcp_servers_skipped',
    eventId: 'mcp-skipped-1',
    skippedMcpServers: [
      { name: 'biomcp', reason: 'stdio_not_allowed' },
      { name: 'qq-email-mcp', reason: 'stdio_not_allowed' },
      { name: 'notion', reason: 'connect_failed' },
      { name: 'exa', reason: 'api_key_missing' }
    ],
    skippedMcpOmitted: 3
  }
  try {
    setUiLanguage('zh-CN')
    const zh = chatItemsFromSessionMessages([event])
    assert.equal(zh.length, 1)
    assert.ok(zh[0]?.role === 'warning')
    assert.equal(
      zh[0].content,
      '本机连接器 biomcp、qq-email-mcp 在远程项目中不可用（它们只能在本机运行）。 以下连接器本次会话未启用：notion（未连接）、exa（缺少密钥）。 另有 3 个连接器未列出。'
    )
    setUiLanguage('en')
    const en = chatItemsFromSessionMessages([event])
    assert.ok(en[0]?.role === 'warning')
    assert.match(
      en[0].content,
      /^Local connectors biomcp, qq-email-mcp are unavailable in remote projects/
    )
    assert.match(en[0].content, /notion \(not connected\), exa \(missing key\)/)
    assert.match(en[0].content, /3 more connectors are not listed/)
  } finally {
    setUiLanguage('zh-CN')
  }
})

test('a malformed skipped MCP notice renders nothing', () => {
  assert.equal(
    chatItemsFromSessionMessages([
      { source: 'phi', type: 'mcp_servers_skipped', eventId: 'bad', skippedMcpServers: 'x' }
    ]).length,
    0
  )
})
