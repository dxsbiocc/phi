import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  activeProcessingGroupIndex,
  groupMessages,
  isAgentExecutionTurnSettled,
  processingGroupStatus,
  processingStatusText,
  type ProcessingItem
} from '../src/renderer/src/lib/chatRenderGroups'
import type { ChatItem } from '../src/renderer/src/types'

// Keep the existing Chinese behavior assertions explicit; English switching has dedicated coverage.
setUiLanguage('zh-CN')

test('an error card does not make a still running turn look completed', () => {
  const groups = groupMessages(
    [
      { id: 'user-1', role: 'user', content: '测试连接' },
      { id: 'run-1', role: 'run', event: 'started', createdAt: '2026-09-29T00:00:00.000Z' },
      { id: 'error-1', role: 'error', content: 'Provider unavailable' }
    ],
    { activeRun: true }
  )

  assert.equal(groups.at(-1)?.key, 'error-1')
  assert.equal(groups[activeProcessingGroupIndex(groups, true)]?.kind, 'processing-group')
  assert.equal(activeProcessingGroupIndex(groups, false), -1)
})

test('a finished turn reports a dropped connection as interrupted', () => {
  const groups = groupMessages([
    { id: 'user-1', role: 'user', content: '跑 sleep 180' },
    { id: 'run-1', role: 'run', event: 'started', createdAt: '2026-09-29T00:00:00.000Z' },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'bash',
      argsPreview: '{}',
      argsJson: '{}',
      output: '',
      status: 'running'
    },
    {
      id: 'error-1',
      role: 'error',
      content: 'RPC output stream ended',
      runId: 'run-1'
    }
  ])

  const group = groups.find((candidate) => candidate.kind === 'processing-group')
  assert.equal(group?.kind, 'processing-group')
  assert.equal(group?.kind === 'processing-group' && group.failed, true)
  assert.equal(
    group?.kind === 'processing-group' &&
      processingStatusText({
        items: group.items,
        isActive: false,
        failed: group.failed,
        nowMs: 0,
        fallbackStartedAtMs: 0,
        durationMs: 59_000
      }),
    '已中断，总共用时 59 秒'
  )
})

test('a stopped turn reports the fold as interrupted too', () => {
  const groups = groupMessages([
    { id: 'user-1', role: 'user', content: '跑 sleep 180' },
    { id: 'run-1', role: 'run', event: 'started', createdAt: '2026-09-29T00:00:00.000Z' },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'bash',
      argsPreview: '{}',
      argsJson: '{}',
      output: 'Tool execution was aborted',
      status: 'error'
    },
    {
      id: 'run-1-end',
      role: 'run',
      event: 'interrupted',
      runId: 'run-1',
      createdAt: '2026-09-29T00:03:11.000Z',
      durationMs: 191_000
    }
  ])

  const group = groups.find((candidate) => candidate.kind === 'processing-group')
  assert.equal(group?.kind === 'processing-group' && group.failed, true)
  assert.equal(
    group?.kind === 'processing-group' &&
      processingStatusText({
        items: group.items,
        isActive: false,
        failed: group.failed,
        nowMs: 0,
        fallbackStartedAtMs: 0,
        durationMs: group.durationMs
      }),
    '已中断，总共用时 3 分钟 11 秒'
  )
})

test('a denied approval inside a completed run does not mark the turn failed', () => {
  const groups = groupMessages([
    { id: 'user-1', role: 'user', content: '检查项目外的文件' },
    { id: 'run-1', role: 'run', event: 'started', createdAt: '2026-09-29T00:00:00.000Z' },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'glob',
      argsPreview: '{"path":"../outside"}',
      argsJson: '{"path":"../outside"}',
      output: 'User denied tool execution',
      status: 'error',
      createdAt: '2026-09-29T00:00:01.000Z',
      completedAt: '2026-09-29T00:00:02.000Z'
    },
    {
      id: 'approval-1',
      role: 'error',
      content: '已拒绝 glob',
      approval: {
        status: 'denied',
        approvalId: 'approval-1',
        toolName: 'glob',
        summary: '../outside'
      },
      runId: 'run-1',
      createdAt: '2026-09-29T00:00:02.000Z',
      completedAt: '2026-09-29T00:00:02.000Z'
    },
    {
      id: 'tool-2',
      role: 'tool',
      toolName: 'read',
      argsPreview: '{"path":"README.md"}',
      argsJson: '{"path":"README.md"}',
      output: 'contents',
      status: 'done',
      createdAt: '2026-09-29T00:00:03.000Z',
      completedAt: '2026-09-29T00:00:04.000Z'
    },
    { id: 'assistant-1', role: 'assistant', content: '计划已经提交。' },
    {
      id: 'run-1-end',
      role: 'run',
      event: 'completed',
      runId: 'run-1',
      createdAt: '2026-09-29T00:00:59.000Z',
      durationMs: 59_000
    }
  ])

  const group = groups.find((candidate) => candidate.kind === 'processing-group')
  assert.equal(group?.kind, 'processing-group')
  assert.equal(group?.kind === 'processing-group' && group.failed === true, false)
  assert.equal(
    group?.kind === 'processing-group' &&
      processingStatusText({
        items: group.items,
        isActive: false,
        failed: group.failed,
        nowMs: 0,
        fallbackStartedAtMs: 0,
        durationMs: group.durationMs
      }),
    '已完成，总共用时 59 秒'
  )
})

test('chat render groups leave wrapper plans as persistent artifacts', () => {
  const messages: ChatItem[] = [
    { id: 'user-1', role: 'user', content: 'run wrapper' },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'wrapper.fastq_qc',
      argsPreview: '{}',
      argsJson: '{}',
      output: 'planning',
      status: 'done'
    },
    {
      id: 'plan-1',
      role: 'wrapper_plan',
      toolName: 'wrapper.fastq_qc',
      planId: 'plan-1',
      status: 'done'
    }
  ]

  const groups = groupMessages(messages)

  assert.equal(groups.at(-1)?.kind, 'single')
  assert.equal(groups.at(-1)?.key, 'plan-1')
})

test('an active turn shows an earlier wrapper plan only once', () => {
  const groups = groupMessages(
    [
      { id: 'user-1', role: 'user', content: 'run wrapper' },
      {
        id: 'tool-1',
        role: 'tool',
        toolName: 'wrapper.fastq_qc',
        argsPreview: '{}',
        argsJson: '{}',
        output: 'planning',
        status: 'done'
      },
      {
        id: 'plan-1',
        role: 'wrapper_plan',
        toolName: 'wrapper.fastq_qc',
        planId: 'plan-1',
        status: 'done'
      },
      {
        id: 'tool-2',
        role: 'tool',
        toolName: 'read',
        argsPreview: '{}',
        argsJson: '{}',
        output: 'reading',
        status: 'running'
      }
    ],
    { activeRun: true }
  )

  assert.equal(groups.filter((group) => group.key === 'plan-1').length, 1)
})

test('chat render groups keep file changes visible after the processing fold', () => {
  const messages: ChatItem[] = [
    { id: 'user-1', role: 'user', content: 'edit result' },
    { id: 'run-start', role: 'run', event: 'started', createdAt: '2026-09-11T00:00:00.000Z' },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'edit',
      argsPreview: '{}',
      argsJson: '{}',
      output: 'done',
      status: 'done'
    },
    { id: 'run-end', role: 'run', event: 'completed', createdAt: '2026-09-11T00:00:01.000Z' },
    {
      id: 'changes-1',
      role: 'workspace_changes',
      files: [
        {
          path: '/project/result.txt',
          displayPath: 'result.txt',
          status: 'modified',
          added: 1,
          deleted: 0
        }
      ],
      totalChanged: 1,
      truncated: false
    }
  ]
  const groups = groupMessages(messages)
  assert.equal(groups.at(-1)?.kind, 'single')
  assert.equal(groups.at(-1)?.key, 'changes-1')
})

test('chat render groups keep delivered files outside the processing fold', () => {
  const groups = groupMessages([
    { id: 'user-1', role: 'user', content: 'make a report' },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'present_files',
      argsPreview: '',
      argsJson: '',
      output: 'done',
      status: 'done'
    },
    {
      id: 'delivery-1',
      role: 'presented_files',
      files: [{ path: '/project/report.pdf', displayPath: 'report.pdf', bytes: 123 }]
    },
    { id: 'assistant-1', role: 'assistant', content: 'Report ready.' }
  ])
  assert.equal(groups.find((group) => group.key === 'delivery-1')?.kind, 'single')
  assert.equal(groups.at(-1)?.key, 'delivery-1')
})

test('chat render groups keep ui blocks inline outside the processing fold', () => {
  const groups = groupMessages(
    [
      { id: 'user-1', role: 'user', content: 'show QC' },
      {
        id: 'tool-1',
        role: 'tool',
        toolName: 'render_blocks',
        argsPreview: '',
        argsJson: '',
        output: 'done',
        status: 'done'
      },
      {
        id: 'ui-blocks-tool-1',
        role: 'ui_blocks',
        blocks: [{ type: 'metrics', items: [{ label: '样本数', value: 12 }] }]
      },
      { id: 'assistant-1', role: 'assistant', content: '质控完成。' }
    ],
    { activeRun: true }
  )

  const uiGroup = groups.find((group) => group.key === 'ui-blocks-tool-1')
  assert.equal(uiGroup?.kind, 'single')
  assert.equal(
    groups.some(
      (group) =>
        group.kind === 'processing-group' &&
        group.items.some((item) => item.id === 'ui-blocks-tool-1')
    ),
    false
  )
})

test('separate PNG and PDF delivery events in one turn share a single file card', () => {
  const messages: ChatItem[] = [
    { id: 'user-1', role: 'user', content: 'make a heatmap in PNG and PDF' },
    {
      id: 'delivery-png',
      role: 'presented_files',
      runId: 'run-1',
      files: [{ path: '/project/heatmap.png', displayPath: 'heatmap.png', bytes: 302_000 }]
    },
    {
      id: 'delivery-pdf',
      role: 'presented_files',
      runId: 'run-1',
      files: [{ path: '/project/heatmap.pdf', displayPath: 'heatmap.pdf', bytes: 8_800 }]
    },
    { id: 'assistant-final', role: 'assistant', content: 'The heatmap is ready.' }
  ]

  const tool: ChatItem = {
    id: 'present-tool',
    role: 'tool',
    toolName: 'present_files',
    argsPreview: '',
    argsJson: '',
    output: 'done',
    status: 'done'
  }
  for (const withTool of [false, true]) {
    for (const activeRun of [false, true]) {
      const groups = groupMessages(withTool ? [...messages, tool] : messages, { activeRun })
      const deliveries = groups.flatMap((group) =>
        group.kind === 'single' && group.item.role === 'presented_files' ? [group.item] : []
      )
      assert.equal(deliveries.length, 1)
      assert.deepEqual(
        deliveries[0].files.map((file) => file.displayPath),
        ['heatmap.png', 'heatmap.pdf']
      )
      assert.equal(groups.at(-1)?.key, 'delivery-png')
    }
  }
})

test('delivery grouping merges multi-run receipts in one turn while preserving turn boundaries', () => {
  const delivery = (id: string, runId?: string): ChatItem => ({
    id,
    role: 'presented_files',
    runId,
    files: [{ path: `/project/${id}.pdf`, displayPath: `${id}.pdf`, bytes: 123 }]
  })
  const groups = groupMessages([
    { id: 'user-1', role: 'user', content: 'first report' },
    delivery('legacy-1'),
    delivery('legacy-2'),
    { id: 'user-2', role: 'user', content: 'second report' },
    delivery('legacy-3'),
    delivery('delivery-1', 'run-1'),
    delivery('delivery-2', 'run-2')
  ])
  const deliveries = groups.flatMap((group) =>
    group.kind === 'single' && group.item.role === 'presented_files' ? [group.item] : []
  )

  assert.deepEqual(
    deliveries.map((item) => item.files.map((file) => file.displayPath)),
    [
      ['legacy-1.pdf', 'legacy-2.pdf'],
      ['legacy-3.pdf', 'delivery-1.pdf', 'delivery-2.pdf']
    ]
  )
})

test('multi-run turn deliveries deduplicate overlapping files and keep the latest metadata', () => {
  const groups = groupMessages([
    { id: 'user-1', role: 'user', content: 'run analysis' },
    {
      id: 'delivery-1',
      role: 'presented_files',
      runId: 'run-1',
      files: [
        {
          path: '/project/answer.txt',
          displayPath: 'answer.txt',
          bytes: 1009,
          description: 'Initial proportions'
        },
        {
          path: '/project/trace.md',
          displayPath: 'trace.md',
          bytes: 20_000,
          description: 'Initial trace'
        },
        {
          path: '/project/analyze.py',
          displayPath: 'analyze.py',
          bytes: 9_000,
          description: 'Script'
        }
      ]
    },
    {
      id: 'delivery-2',
      role: 'presented_files',
      runId: 'run-2',
      files: [
        {
          path: '/project/answer.txt',
          displayPath: 'answer.txt',
          bytes: 1009,
          description: 'Verified proportions'
        },
        {
          path: '/project/trace.md',
          displayPath: './trace.md',
          bytes: 21_000,
          description: 'Corrected trace'
        }
      ]
    }
  ])

  const deliveries = groups.flatMap((group) =>
    group.kind === 'single' && group.item.role === 'presented_files' ? [group.item] : []
  )
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].id, 'delivery-1')
  assert.deepEqual(deliveries[0].files, [
    {
      path: '/project/answer.txt',
      displayPath: 'answer.txt',
      bytes: 1009,
      description: 'Verified proportions'
    },
    {
      path: '/project/trace.md',
      displayPath: './trace.md',
      bytes: 21_000,
      description: 'Corrected trace'
    },
    {
      path: '/project/analyze.py',
      displayPath: 'analyze.py',
      bytes: 9_000,
      description: 'Script'
    }
  ])
})

test('multi-run turn deliveries preserve prior description and artifact and never emit duplicate paths', () => {
  const groups = groupMessages([
    { id: 'user-1', role: 'user', content: 'run analysis' },
    {
      id: 'delivery-1',
      role: 'presented_files',
      runId: 'run-1',
      files: [
        {
          path: '/project/results/plot.png',
          displayPath: 'results\\plot.png',
          bytes: 12_000,
          description: 'Subgroup Kaplan-Meier figure',
          artifact: { kind: 'figure', title: 'KM curve' }
        },
        {
          path: '/project/trace.md',
          displayPath: 'trace.md',
          bytes: 20_000,
          description: 'Detailed trace'
        }
      ]
    },
    {
      id: 'delivery-2',
      role: 'presented_files',
      runId: 'run-2',
      files: [
        {
          path: '/project/results/plot.png',
          displayPath: './results/plot.png',
          bytes: 13_500
        },
        {
          path: '/project/trace.md',
          displayPath: 'subdir/../trace.md',
          bytes: 21_500
        }
      ]
    }
  ])

  const deliveries = groups.flatMap((group) =>
    group.kind === 'single' && group.item.role === 'presented_files' ? [group.item] : []
  )
  assert.equal(deliveries.length, 1)
  assert.deepEqual(deliveries[0].files, [
    {
      path: '/project/results/plot.png',
      displayPath: './results/plot.png',
      bytes: 13_500,
      description: 'Subgroup Kaplan-Meier figure',
      artifact: { kind: 'figure', title: 'KM curve' }
    },
    {
      path: '/project/trace.md',
      displayPath: 'subdir/../trace.md',
      bytes: 21_500,
      description: 'Detailed trace'
    }
  ])
})

test('repeated deliveries show the latest file metadata once without mutating history', () => {
  const messages: ChatItem[] = [
    {
      id: 'delivery-1',
      role: 'presented_files',
      runId: 'run-1',
      files: [{ path: '/project/report.pdf', displayPath: 'report.pdf', bytes: 100 }]
    },
    {
      id: 'changes-1',
      role: 'workspace_changes',
      files: [
        {
          path: '/project/report.pdf',
          displayPath: 'report.pdf',
          status: 'modified',
          added: 1,
          deleted: 0
        }
      ],
      totalChanged: 1,
      truncated: false
    },
    {
      id: 'delivery-2',
      role: 'presented_files',
      runId: 'run-1',
      files: [
        {
          path: '/project/report.pdf',
          displayPath: 'report.pdf',
          bytes: 200,
          description: 'Revised'
        },
        { path: '/project/report.png', displayPath: 'report.png', bytes: 300 }
      ]
    }
  ]
  const original = structuredClone(messages)
  const groups = groupMessages(messages)
  const delivery = groups[0]

  assert.deepEqual(
    groups.map((group) => group.key),
    ['delivery-1', 'changes-1']
  )
  assert.ok(delivery.kind === 'single' && delivery.item.role === 'presented_files')
  assert.deepEqual(delivery.item.files, [
    { path: '/project/report.pdf', displayPath: 'report.pdf', bytes: 200, description: 'Revised' },
    { path: '/project/report.png', displayPath: 'report.png', bytes: 300 }
  ])
  assert.deepEqual(messages, original)
})

test('file deliveries remain at the turn tail when a later tool call follows their event', () => {
  const groups = groupMessages([
    { id: 'user-1', role: 'user', content: 'make a figure' },
    { id: 'assistant-summary', role: 'assistant', content: 'The figure is ready.' },
    {
      id: 'delivery-1',
      role: 'presented_files',
      files: [{ path: '/project/figure.png', displayPath: 'figure.png', bytes: 123 }]
    },
    {
      id: 'present-tool',
      role: 'tool',
      toolName: 'present_files',
      argsPreview: '',
      argsJson: '',
      output: 'done',
      status: 'done'
    },
    { id: 'assistant-final', role: 'assistant', content: 'Everything is done.' }
  ])

  assert.equal(groups.at(-2)?.key, 'assistant-final')
  assert.equal(groups.at(-1)?.key, 'delivery-1')
})

test('changed files remain visible at the turn tail when a later tool call follows their event', () => {
  const groups = groupMessages([
    { id: 'user-1', role: 'user', content: 'edit a file' },
    {
      id: 'changes-1',
      role: 'workspace_changes',
      files: [
        {
          path: '/project/data.tsv',
          displayPath: 'data.tsv',
          status: 'modified',
          added: 0,
          deleted: 0
        }
      ],
      totalChanged: 1,
      truncated: false
    },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'read',
      argsPreview: '',
      argsJson: '',
      output: 'done',
      status: 'done'
    },
    { id: 'assistant-final', role: 'assistant', content: 'Updated.' }
  ])

  assert.equal(groups.at(-1)?.key, 'changes-1')
})

test('chat render groups keep a reviewed plan outside the processing fold', () => {
  const groups = groupMessages([
    { id: 'user-1', role: 'user', content: 'plan first' },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'write',
      argsPreview: '',
      argsJson: '',
      output: '',
      status: 'done'
    },
    {
      id: 'plan-1',
      role: 'plan_review',
      reviewId: 'review-1',
      title: 'Analysis',
      content: '# Analysis',
      planFilePath: 'local://analysis-plan.md',
      status: 'approved'
    }
  ])
  assert.equal(groups.at(-1)?.kind, 'single')
  assert.equal(groups.at(-1)?.key, 'plan-1')
})

test('chat render groups keep streaming assistant text inside active processing turns', () => {
  const messages: ChatItem[] = [
    { id: 'user-1', role: 'user', content: 'do it' },
    { id: 'run-1', role: 'run', event: 'started', createdAt: '2026-09-11T00:00:00.000Z' },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'bash',
      argsPreview: '{}',
      argsJson: '{}',
      output: 'working',
      status: 'running'
    },
    { id: 'assistant-1', role: 'assistant', content: 'still streaming' }
  ]

  const processing = groupMessages(messages, { activeRun: true }).find(
    (group) => group.kind === 'processing-group'
  )

  assert.equal(processing?.kind, 'processing-group')
  assert.deepEqual(
    processing?.items.map((item) => item.id),
    ['tool-1', 'assistant-1']
  )
})

test('chat render groups keep active processing key stable as stream items arrive', () => {
  const pending = groupMessages(
    [
      { id: 'user-1', role: 'user', content: 'do it' },
      {
        id: 'run-start-1',
        role: 'run',
        event: 'started',
        runId: 'run-1',
        createdAt: '2026-09-11T00:00:00.000Z'
      }
    ],
    { activeRun: true }
  ).find((group) => group.kind === 'processing-group')

  const streaming = groupMessages(
    [
      { id: 'user-1', role: 'user', content: 'do it' },
      {
        id: 'run-start-1',
        role: 'run',
        event: 'started',
        runId: 'run-1',
        createdAt: '2026-09-11T00:00:00.000Z'
      },
      {
        id: 'thinking-1',
        role: 'thinking',
        content: 'checking',
        createdAt: '2026-09-11T00:00:02.000Z'
      }
    ],
    { activeRun: true }
  ).find((group) => group.kind === 'processing-group')

  assert.equal(pending?.kind, 'processing-group')
  assert.equal(streaming?.kind, 'processing-group')
  assert.equal(pending?.key, 'processing-run-1')
  assert.equal(streaming?.key, pending?.key)
})

test('processing status text uses stored terminal duration before timestamps', () => {
  const items: ProcessingItem[] = [
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'bash',
      argsPreview: '{}',
      argsJson: '{}',
      output: 'done',
      status: 'done',
      durationMs: 90_000
    }
  ]

  assert.equal(
    processingStatusText({
      items,
      isActive: false,
      nowMs: Date.parse('2026-09-11T00:02:00.000Z'),
      fallbackStartedAtMs: Date.parse('2026-09-11T00:00:00.000Z'),
      durationMs: 90_000
    }),
    '已完成，总共用时 1 分钟 30 秒'
  )
})

test('processing status text reports an interrupted run instead of completion', () => {
  const items: ProcessingItem[] = [
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'bash',
      argsPreview: '{}',
      argsJson: '{}',
      output: '',
      status: 'error'
    }
  ]

  assert.equal(
    processingStatusText({
      items,
      isActive: false,
      failed: true,
      nowMs: Date.parse('2026-09-11T00:02:00.000Z'),
      fallbackStartedAtMs: Date.parse('2026-09-11T00:00:00.000Z'),
      durationMs: 59_000
    }),
    '已中断，总共用时 59 秒'
  )
})

test('background finish notices fold with the run, not under the answer', () => {
  const groups = groupMessages([
    { id: 'user-1', role: 'user', content: '并行委派两个子智能体' },
    { id: 'run-1', role: 'run', event: 'started', createdAt: '2026-11-07T05:18:50.000Z' },
    {
      id: 'tool-wait',
      role: 'tool',
      toolName: 'agent_wait',
      argsPreview: '{}',
      argsJson: '{}',
      output: '',
      status: 'done'
    },
    {
      id: 'notice-1',
      role: 'warning',
      content: 'Omega 后台任务已完成',
      backgroundJobNotice: { state: 'completed' }
    },
    {
      id: 'notice-2',
      role: 'warning',
      content: 'Xi 后台任务已完成',
      backgroundJobNotice: { state: 'completed' }
    },
    { id: 'answer-1', role: 'assistant', content: '两个都结束了。' },
    { id: 'run-1-done', role: 'run', event: 'completed', createdAt: '2026-11-07T05:19:43.000Z' }
  ])
  const fold = groups.find((group) => group.kind === 'processing-group')
  assert.deepEqual(fold?.kind === 'processing-group' ? fold.items.map((item) => item.id) : [], [
    'tool-wait',
    'notice-1',
    'notice-2'
  ])
  assert.deepEqual(
    groups.filter((group) => group.kind === 'single').map((group) => group.key),
    ['user-1', 'answer-1']
  )
})

test('multi-run turns report full wall-clock duration instead of only the final continuation run', () => {
  const groups = groupMessages([
    { id: 'user-1', role: 'user', content: '执行研究计划并总结结果' },
    {
      id: 'run-1-start',
      role: 'run',
      event: 'started',
      runId: 'run-1',
      createdAt: '2026-12-06T00:00:00.000Z'
    },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'plan_create',
      argsPreview: '{}',
      argsJson: '{}',
      output: 'created',
      status: 'done',
      createdAt: '2026-12-06T00:00:05.000Z',
      completedAt: '2026-12-06T00:00:25.000Z'
    },
    {
      id: 'run-1-done',
      role: 'run',
      event: 'completed',
      runId: 'run-1',
      createdAt: '2026-12-06T00:00:30.000Z',
      durationMs: 30_000
    },
    // Background plan runs from 00:00:30 to 00:10:00, then automatic continuation runs for 50 s.
    {
      id: 'run-2-start',
      role: 'run',
      event: 'started',
      runId: 'run-2',
      createdAt: '2026-12-06T00:10:00.000Z'
    },
    {
      id: 'thinking-2',
      role: 'thinking',
      content: 'summarizing plan outputs',
      createdAt: '2026-12-06T00:10:05.000Z'
    },
    {
      id: 'answer-1',
      role: 'assistant',
      content: 'Sleep-deprived samples: sample1, sample2, sample5, sample6',
      createdAt: '2026-12-06T00:10:49.000Z'
    },
    {
      id: 'run-2-done',
      role: 'run',
      event: 'completed',
      runId: 'run-2',
      createdAt: '2026-12-06T00:10:50.000Z',
      durationMs: 50_000
    }
  ])

  const group = groups.find((candidate) => candidate.kind === 'processing-group')
  assert.equal(group?.kind, 'processing-group')
  assert.equal(group?.kind === 'processing-group' && group.durationMs, 650_000)
  assert.equal(
    group?.kind === 'processing-group' &&
      processingStatusText({
        items: group.items,
        isActive: false,
        failed: group.failed,
        nowMs: 0,
        fallbackStartedAtMs: 0,
        startedAtMs: group.startedAtMs,
        completedAtMs: group.completedAtMs,
        durationMs: group.durationMs
      }),
    '已完成，总共用时 10 分钟 50 秒'
  )
})

test('multi-run turns infer earliest start when the first run_started event is omitted', () => {
  const groups = groupMessages([
    { id: 'user-1', role: 'user', content: '执行研究计划并总结结果' },
    {
      id: 'run-1-done',
      role: 'run',
      event: 'completed',
      runId: 'run-1',
      createdAt: '2026-12-06T00:00:30.000Z',
      durationMs: 30_000
    },
    {
      id: 'run-2-start',
      role: 'run',
      event: 'started',
      runId: 'run-2',
      createdAt: '2026-12-06T00:05:00.000Z'
    },
    {
      id: 'tool-2',
      role: 'tool',
      toolName: 'read',
      argsPreview: '{}',
      argsJson: '{}',
      output: 'ok',
      status: 'done',
      createdAt: '2026-12-06T00:05:10.000Z',
      completedAt: '2026-12-06T00:05:20.000Z'
    },
    {
      id: 'run-2-done',
      role: 'run',
      event: 'completed',
      runId: 'run-2',
      createdAt: '2026-12-06T00:05:50.000Z',
      durationMs: 50_000
    }
  ])

  const group = groups.find((candidate) => candidate.kind === 'processing-group')
  assert.equal(group?.kind, 'processing-group')
  assert.equal(
    group?.kind === 'processing-group' && group.startedAtMs,
    Date.parse('2026-12-06T00:00:00.000Z')
  )
  assert.equal(group?.kind === 'processing-group' && group.durationMs, 350_000)
  assert.equal(
    group?.kind === 'processing-group' &&
      processingStatusText({
        items: group.items,
        isActive: false,
        nowMs: 0,
        fallbackStartedAtMs: 0,
        startedAtMs: group.startedAtMs,
        completedAtMs: group.completedAtMs,
        durationMs: group.durationMs
      }),
    '已完成，总共用时 5 分钟 50 秒'
  )
})

test('an active continuation run keeps the turn start time and leaves duration open', () => {
  const groups = groupMessages(
    [
      { id: 'user-1', role: 'user', content: '执行研究计划' },
      {
        id: 'run-1-start',
        role: 'run',
        event: 'started',
        runId: 'run-1',
        createdAt: '2026-12-06T00:00:00.000Z'
      },
      {
        id: 'run-1-done',
        role: 'run',
        event: 'completed',
        runId: 'run-1',
        createdAt: '2026-12-06T00:00:30.000Z',
        durationMs: 30_000
      },
      {
        id: 'run-2-start',
        role: 'run',
        event: 'started',
        runId: 'run-2',
        createdAt: '2026-12-06T00:05:00.000Z'
      },
      {
        id: 'thinking-2',
        role: 'thinking',
        content: 'working',
        createdAt: '2026-12-06T00:05:05.000Z'
      }
    ],
    { activeRun: true }
  )

  const group = groups.find((candidate) => candidate.kind === 'processing-group')
  assert.equal(group?.kind, 'processing-group')
  assert.equal(
    group?.kind === 'processing-group' && group.startedAtMs,
    Date.parse('2026-12-06T00:00:00.000Z')
  )
  assert.equal(group?.kind === 'processing-group' && group.durationMs, undefined)
  assert.equal(
    group?.kind === 'processing-group' &&
      processingStatusText({
        items: group.items,
        isActive: true,
        nowMs: Date.parse('2026-12-06T00:05:20.000Z'),
        fallbackStartedAtMs: Date.parse('2026-12-06T00:05:00.000Z'),
        startedAtMs: group.startedAtMs,
        completedAtMs: group.completedAtMs,
        durationMs: group.durationMs
      }),
    '正在处理，已耗时 5 分钟 20 秒'
  )
})

test('a continuation run dropped without a terminal event does not fall back to the first run duration', () => {
  const groups = groupMessages([
    { id: 'user-1', role: 'user', content: '执行研究计划' },
    {
      id: 'run-1-start',
      role: 'run',
      event: 'started',
      runId: 'run-1',
      createdAt: '2026-12-06T00:00:00.000Z'
    },
    {
      id: 'run-1-done',
      role: 'run',
      event: 'completed',
      runId: 'run-1',
      createdAt: '2026-12-06T00:00:30.000Z',
      durationMs: 30_000
    },
    {
      id: 'run-2-start',
      role: 'run',
      event: 'started',
      runId: 'run-2',
      createdAt: '2026-12-06T00:05:00.000Z'
    },
    {
      id: 'tool-2',
      role: 'tool',
      toolName: 'bash',
      argsPreview: '{}',
      argsJson: '{}',
      output: '',
      status: 'running',
      createdAt: '2026-12-06T00:05:10.000Z'
    },
    {
      id: 'error-2',
      role: 'error',
      content: 'RPC output stream ended',
      runId: 'run-2',
      createdAt: '2026-12-06T00:05:40.000Z'
    }
  ])

  const group = groups.find((candidate) => candidate.kind === 'processing-group')
  assert.equal(group?.kind, 'processing-group')
  assert.equal(group?.kind === 'processing-group' && group.durationMs, undefined)
  assert.equal(group?.kind === 'processing-group' && group.failed, true)
  assert.equal(
    group?.kind === 'processing-group' &&
      processingStatusText({
        items: group.items,
        isActive: false,
        failed: group.failed,
        nowMs: 0,
        fallbackStartedAtMs: 0,
        startedAtMs: group.startedAtMs,
        completedAtMs: group.completedAtMs,
        durationMs: group.durationMs
      }),
    '已中断，总共用时 5 分钟 40 秒'
  )
})

test('an active continuation run infers earliest start when the first run_started event is omitted', () => {
  const groups = groupMessages(
    [
      { id: 'user-1', role: 'user', content: '执行研究计划' },
      {
        id: 'run-1-done',
        role: 'run',
        event: 'completed',
        runId: 'run-1',
        createdAt: '2026-12-06T00:00:30.000Z',
        durationMs: 30_000
      },
      {
        id: 'run-2-start',
        role: 'run',
        event: 'started',
        runId: 'run-2',
        createdAt: '2026-12-06T00:05:00.000Z'
      }
    ],
    { activeRun: true }
  )

  const group = groups.find((candidate) => candidate.kind === 'processing-group')
  assert.equal(group?.kind, 'processing-group')
  assert.equal(
    group?.kind === 'processing-group' && group.startedAtMs,
    Date.parse('2026-12-06T00:00:00.000Z')
  )
  assert.equal(
    group?.kind === 'processing-group' &&
      processingStatusText({
        items: group.items,
        isActive: true,
        nowMs: Date.parse('2026-12-06T00:05:20.000Z'),
        fallbackStartedAtMs: Date.parse('2026-12-06T00:05:00.000Z'),
        startedAtMs: group.startedAtMs,
        completedAtMs: group.completedAtMs,
        durationMs: group.durationMs
      }),
    '正在处理，已耗时 5 分钟 20 秒'
  )
})

test('settled turns mark settled true and ignore dangling running tools in processingGroupStatus', () => {
  const groupsWithTool = groupMessages([
    { id: 'user-1', role: 'user', content: '执行命令' },
    {
      id: 'run-1',
      role: 'run',
      event: 'started',
      runId: 'run-1',
      createdAt: '2026-12-06T00:00:00.000Z'
    },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'bash',
      argsPreview: 'sleep 120',
      argsJson: '{}',
      output: '',
      status: 'running'
    },
    {
      id: 'run-1-end',
      role: 'run',
      event: 'interrupted',
      runId: 'run-1',
      createdAt: '2026-12-06T00:00:20.000Z',
      durationMs: 20_000
    }
  ])
  const groupWithTool = groupsWithTool.find((candidate) => candidate.kind === 'processing-group')
  assert.ok(groupWithTool && groupWithTool.kind === 'processing-group')
  assert.equal(groupWithTool.settled, true)
  assert.equal(
    processingGroupStatus(groupWithTool.items, false, { settled: groupWithTool.settled }),
    null
  )

  const groupsWithoutTool = groupMessages([
    { id: 'user-1', role: 'user', content: '你好' },
    {
      id: 'run-1',
      role: 'run',
      event: 'started',
      runId: 'run-1',
      createdAt: '2026-12-06T00:00:00.000Z'
    },
    { id: 'assistant-1', role: 'assistant', content: '你好！' },
    {
      id: 'run-1-end',
      role: 'run',
      event: 'completed',
      runId: 'run-1',
      createdAt: '2026-12-06T00:00:02.000Z',
      durationMs: 2_000
    }
  ])
  const groupWithoutTool = groupsWithoutTool.find(
    (candidate) => candidate.kind === 'processing-group'
  )
  assert.ok(groupWithoutTool && groupWithoutTool.kind === 'processing-group')
  assert.equal(groupWithoutTool.settled, true)
})

test('unsettled continuation runs leave settled falsy and keep running tools active', () => {
  const groups = groupMessages([
    { id: 'user-1', role: 'user', content: '继续分析' },
    {
      id: 'run-1-start',
      role: 'run',
      event: 'started',
      runId: 'run-1',
      createdAt: '2026-12-06T00:00:00.000Z'
    },
    {
      id: 'run-1-done',
      role: 'run',
      event: 'completed',
      runId: 'run-1',
      createdAt: '2026-12-06T00:00:10.000Z'
    },
    {
      id: 'run-2-start',
      role: 'run',
      event: 'started',
      runId: 'run-2',
      createdAt: '2026-12-06T00:01:00.000Z'
    },
    {
      id: 'tool-2',
      role: 'tool',
      toolName: 'bash',
      argsPreview: 'run',
      argsJson: '{}',
      output: '',
      status: 'running'
    }
  ])
  const group = groups.find((candidate) => candidate.kind === 'processing-group')
  assert.ok(group && group.kind === 'processing-group')
  assert.equal(Boolean(group.settled), false)
  assert.equal(processingGroupStatus(group.items, false, { settled: group.settled }), 'running')
})

test('settled main-chat turns with a still-running background agent execution stay running', () => {
  const groups = groupMessages([
    { id: 'user-1', role: 'user', content: '后台委派' },
    {
      id: 'run-1-start',
      role: 'run',
      event: 'started',
      runId: 'run-1',
      createdAt: '2026-12-06T00:00:00.000Z'
    },
    {
      id: 'agent-1',
      role: 'agent_execution',
      agentName: 'General',
      task: 'Long task',
      argsPreview: 'Long task',
      argsJson: '{}',
      status: 'running',
      background: true,
      steps: []
    },
    { id: 'assistant-1', role: 'assistant', content: '已在后台启动。' },
    {
      id: 'run-1-done',
      role: 'run',
      event: 'completed',
      runId: 'run-1',
      createdAt: '2026-12-06T00:00:05.000Z'
    }
  ])
  const group = groups.find((candidate) => candidate.kind === 'processing-group')
  assert.ok(group && group.kind === 'processing-group')
  assert.equal(group.settled, true)
  assert.equal(processingGroupStatus(group.items, false, { settled: group.settled }), 'running')
})

test('settled main-chat turns ignore dangling running foreground agent executions while unsettled turns keep them running', () => {
  for (const background of [undefined, false] as const) {
    const fgAgent: ChatItem = {
      id: 'agent-fg',
      role: 'agent_execution',
      agentName: 'General',
      task: 'Foreground task',
      argsPreview: 'Foreground task',
      argsJson: '{}',
      status: 'running',
      ...(background !== undefined ? { background } : {}),
      steps: []
    }
    const settledGroups = groupMessages([
      { id: 'user-1', role: 'user', content: '执行前台委派' },
      {
        id: 'run-1-start',
        role: 'run',
        event: 'started',
        runId: 'run-1',
        createdAt: '2026-12-06T00:00:00.000Z'
      },
      fgAgent,
      {
        id: 'run-1-end',
        role: 'run',
        event: 'interrupted',
        runId: 'run-1',
        createdAt: '2026-12-06T00:00:10.000Z'
      }
    ])
    const settledGroup = settledGroups.find((candidate) => candidate.kind === 'processing-group')
    assert.ok(settledGroup && settledGroup.kind === 'processing-group')
    assert.equal(settledGroup.settled, true)
    assert.equal(
      processingGroupStatus(settledGroup.items, false, { settled: settledGroup.settled }),
      null
    )
    assert.equal(processingGroupStatus(settledGroup.items, false, { settled: false }), 'running')
    assert.equal(
      isAgentExecutionTurnSettled(
        [
          { id: 'user-1', role: 'user', content: '执行前台委派' },
          {
            id: 'run-1-start',
            role: 'run',
            event: 'started',
            runId: 'run-1',
            createdAt: '2026-12-06T00:00:00.000Z'
          },
          fgAgent,
          {
            id: 'run-1-end',
            role: 'run',
            event: 'interrupted',
            runId: 'run-1',
            createdAt: '2026-12-06T00:00:10.000Z'
          },
          { id: 'user-2', role: 'user', content: '下一轮还在运行' },
          {
            id: 'run-2-start',
            role: 'run',
            event: 'started',
            runId: 'run-2',
            createdAt: '2026-12-06T00:00:20.000Z'
          },
          { ...fgAgent, id: 'agent-fg-active' }
        ],
        'agent-fg'
      ),
      true
    )
    assert.equal(
      isAgentExecutionTurnSettled(
        [
          { id: 'user-1', role: 'user', content: '执行前台委派' },
          {
            id: 'run-1-start',
            role: 'run',
            event: 'started',
            runId: 'run-1',
            createdAt: '2026-12-06T00:00:00.000Z'
          },
          fgAgent,
          {
            id: 'run-1-end',
            role: 'run',
            event: 'interrupted',
            runId: 'run-1',
            createdAt: '2026-12-06T00:00:10.000Z'
          },
          { id: 'user-2', role: 'user', content: '下一轮还在运行' },
          {
            id: 'run-2-start',
            role: 'run',
            event: 'started',
            runId: 'run-2',
            createdAt: '2026-12-06T00:00:20.000Z'
          },
          { ...fgAgent, id: 'agent-fg-active' }
        ],
        'agent-fg-active'
      ),
      false
    )
  }
})

test('dequeued run excludes queue wait time from processing group start time', () => {
  const groups = groupMessages(
    [
      { id: 'user-1', role: 'user', content: 'run queued analysis' },
      {
        id: 'run-q-start',
        role: 'run',
        event: 'started',
        queued: true,
        runId: 'run-q',
        createdAt: '2026-12-22T00:00:00.000Z'
      },
      {
        id: 'run-q-dequeued',
        role: 'run',
        event: 'started',
        runId: 'run-q',
        createdAt: '2026-12-22T00:05:00.000Z'
      }
    ],
    { activeRun: true }
  )

  const processing = groups.find((group) => group.kind === 'processing-group')
  assert.equal(processing?.kind, 'processing-group')
  assert.equal(
    processing?.kind === 'processing-group' ? processing.startedAtMs : undefined,
    Date.parse('2026-12-22T00:05:00.000Z')
  )

  const completedGroups = groupMessages([
    { id: 'user-1', role: 'user', content: 'run queued analysis' },
    {
      id: 'run-q-start',
      role: 'run',
      event: 'started',
      queued: true,
      runId: 'run-q',
      createdAt: '2026-12-22T00:00:00.000Z'
    },
    {
      id: 'run-q-dequeued',
      role: 'run',
      event: 'started',
      runId: 'run-q',
      createdAt: '2026-12-22T00:05:00.000Z'
    },
    {
      id: 'run-q-done',
      role: 'run',
      event: 'completed',
      runId: 'run-q',
      createdAt: '2026-12-22T00:05:12.000Z',
      durationMs: 12_000
    }
  ])
  const completedProcessing = completedGroups.find((group) => group.kind === 'processing-group')
  assert.equal(completedProcessing?.kind, 'processing-group')
  assert.equal(
    completedProcessing?.kind === 'processing-group' ? completedProcessing.durationMs : undefined,
    12_000
  )
})

test('manual run_interrupted notices are deduplicated while app_restarted notices stay visible outside the fold', () => {
  const withTool = groupMessages([
    { id: 'user-1', role: 'user', content: '分析数据' },
    {
      id: 'run-1-start',
      role: 'run',
      event: 'started',
      runId: 'run-1',
      createdAt: '2026-12-22T00:00:00.000Z'
    },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'bash',
      argsPreview: 'sleep 120',
      argsJson: '{}',
      output: 'aborted',
      status: 'error'
    },
    {
      id: 'run-1-end',
      role: 'run',
      event: 'interrupted',
      runId: 'run-1',
      createdAt: '2026-12-22T00:11:13.000Z',
      durationMs: 673_000
    },
    {
      id: 'notice-interrupted',
      role: 'warning',
      noticeKind: 'run_interrupted',
      content: '运行已中断。',
      createdAt: '2026-12-22T00:11:13.000Z'
    }
  ])

  assert.deepEqual(
    withTool.map((group) => group.kind),
    ['single', 'processing-group']
  )
  const foldWithTool = withTool[1]
  assert.ok(foldWithTool?.kind === 'processing-group')
  assert.equal(foldWithTool.failed, true)
  assert.deepEqual(
    foldWithTool.items.map((item) => item.id),
    ['tool-1']
  )

  // Interrupted before any tool or thinking artifact keeps a 0-item processing status row without duplicating the notice.
  const withoutTool = groupMessages([
    { id: 'user-2', role: 'user', content: '立刻停止' },
    {
      id: 'run-2-start',
      role: 'run',
      event: 'started',
      runId: 'run-2',
      createdAt: '2026-12-22T00:00:00.000Z'
    },
    {
      id: 'run-2-end',
      role: 'run',
      event: 'interrupted',
      runId: 'run-2',
      createdAt: '2026-12-22T00:00:03.000Z',
      durationMs: 3_000
    },
    {
      id: 'notice-interrupted-2',
      role: 'warning',
      noticeKind: 'run_interrupted',
      content: '运行已中断。',
      createdAt: '2026-12-22T00:00:03.000Z'
    }
  ])

  assert.deepEqual(
    withoutTool.map((group) => group.kind),
    ['single', 'processing-group']
  )
  const foldWithoutTool = withoutTool[1]
  assert.ok(foldWithoutTool?.kind === 'processing-group')
  assert.equal(foldWithoutTool.failed, true)
  assert.deepEqual(foldWithoutTool.items, [])

  // App-restarted notices carry distinct recovery copy and stay visible outside the fold.
  const appRestarted = groupMessages([
    { id: 'user-3', role: 'user', content: '重启前任务' },
    {
      id: 'run-3-start',
      role: 'run',
      event: 'started',
      runId: 'run-3',
      createdAt: '2026-12-22T00:00:00.000Z'
    },
    {
      id: 'tool-3',
      role: 'tool',
      toolName: 'bash',
      argsPreview: 'sleep 120',
      argsJson: '{}',
      output: '',
      status: 'running'
    },
    {
      id: 'run-3-end',
      role: 'run',
      event: 'interrupted',
      runId: 'run-3',
      createdAt: '2026-12-22T00:01:00.000Z',
      durationMs: 60_000
    },
    {
      id: 'notice-restarted',
      role: 'warning',
      noticeKind: 'run_interrupted',
      interruptedReason: 'app_restarted',
      content: '应用重启导致上次运行中断。',
      createdAt: '2026-12-22T00:01:00.000Z'
    }
  ])
  assert.deepEqual(
    appRestarted.map((group) => group.key),
    ['user-3', 'processing-run-3', 'notice-restarted']
  )
  assert.equal(appRestarted[1]?.kind === 'processing-group' && appRestarted[1].failed, true)
  assert.deepEqual(
    appRestarted[1]?.kind === 'processing-group'
      ? appRestarted[1].items.map((item) => item.id)
      : [],
    ['tool-3']
  )

  // A bare run_interrupted notice without any processing group stays visible standalone.
  const bareNotice = groupMessages([
    {
      id: 'notice-bare',
      role: 'warning',
      noticeKind: 'run_interrupted',
      content: '运行已中断。'
    }
  ])
  assert.deepEqual(
    bareNotice.map((group) => ({ kind: group.kind, key: group.key })),
    [{ kind: 'single', key: 'notice-bare' }]
  )
})

test('turn failure follows chronological order across multi-run retries and continuations', () => {
  const recovered = groupMessages([
    { id: 'user-1', role: 'user', content: '重试后成功' },
    {
      id: 'run-1-start',
      role: 'run',
      event: 'started',
      runId: 'run-1',
      createdAt: '2026-12-22T00:00:00.000Z'
    },
    {
      id: 'error-1',
      role: 'error',
      content: 'Transient network failure',
      runId: 'run-1',
      createdAt: '2026-12-22T00:00:10.000Z'
    },
    {
      id: 'run-1-failed',
      role: 'run',
      event: 'failed',
      runId: 'run-1',
      createdAt: '2026-12-22T00:00:10.000Z'
    },
    {
      id: 'run-2-start',
      role: 'run',
      event: 'started',
      runId: 'run-2',
      createdAt: '2026-12-22T00:00:20.000Z'
    },
    {
      id: 'answer-1',
      role: 'assistant',
      content: '已完成。',
      createdAt: '2026-12-22T00:00:30.000Z'
    },
    {
      id: 'run-2-done',
      role: 'run',
      event: 'completed',
      runId: 'run-2',
      createdAt: '2026-12-22T00:00:31.000Z',
      durationMs: 11_000
    }
  ])
  const group = recovered.find((candidate) => candidate.kind === 'processing-group')
  assert.equal(group?.kind, 'processing-group')
  assert.equal(group?.kind === 'processing-group' && group.failed === true, false)
})

test('early run_interrupted notices before later turn artifacts are never folded: manual is suppressed and app_restarted stays visible', () => {
  const manualEarly = groupMessages([
    { id: 'user-1', role: 'user', content: '多阶段中断' },
    {
      id: 'run-1-start',
      role: 'run',
      event: 'started',
      runId: 'run-1',
      createdAt: '2026-12-22T00:00:00.000Z'
    },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'bash',
      argsPreview: 'step1',
      argsJson: '{}',
      output: '',
      status: 'error'
    },
    {
      id: 'notice-manual-early',
      role: 'warning',
      noticeKind: 'run_interrupted',
      content: '运行已中断。',
      createdAt: '2026-12-22T00:00:10.000Z'
    },
    {
      id: 'tool-2',
      role: 'tool',
      toolName: 'bash',
      argsPreview: 'cleanup',
      argsJson: '{}',
      output: '',
      status: 'done'
    },
    {
      id: 'run-1-end',
      role: 'run',
      event: 'interrupted',
      runId: 'run-1',
      createdAt: '2026-12-22T00:00:12.000Z',
      durationMs: 12_000
    }
  ])
  assert.deepEqual(
    manualEarly.map((group) => group.kind),
    ['single', 'processing-group']
  )
  assert.ok(manualEarly[1]?.kind === 'processing-group')
  assert.deepEqual(
    manualEarly[1].items.map((item) => item.id),
    ['tool-1', 'tool-2']
  )

  const restartedEarly = groupMessages([
    { id: 'user-2', role: 'user', content: '重启后残留过程项' },
    {
      id: 'run-2-start',
      role: 'run',
      event: 'started',
      runId: 'run-2',
      createdAt: '2026-12-22T00:00:00.000Z'
    },
    {
      id: 'notice-restarted-early',
      role: 'warning',
      noticeKind: 'run_interrupted',
      interruptedReason: 'app_restarted',
      content: '应用重启导致上次运行中断。',
      createdAt: '2026-12-22T00:00:10.000Z'
    },
    {
      id: 'tool-late',
      role: 'tool',
      toolName: 'bash',
      argsPreview: 'late',
      argsJson: '{}',
      output: '',
      status: 'error'
    },
    {
      id: 'run-2-end',
      role: 'run',
      event: 'interrupted',
      runId: 'run-2',
      createdAt: '2026-12-22T00:00:12.000Z',
      durationMs: 12_000
    }
  ])
  assert.deepEqual(
    restartedEarly.map((group) => group.key),
    ['user-2', 'processing-run-2', 'notice-restarted-early']
  )
  assert.ok(restartedEarly[1]?.kind === 'processing-group')
  assert.deepEqual(
    restartedEarly[1].items.map((item) => item.id),
    ['tool-late']
  )
})

test('sameRenderGroup detects settled transitions on processing-group', async () => {
  const { sameRenderGroup } = await import('../src/renderer/src/lib/chatListMemo')
  const items: ProcessingItem[] = []
  const unsettled = {
    kind: 'processing-group' as const,
    key: 'processing-run-1',
    items,
    failed: true,
    settled: false,
    startedAtMs: 1000,
    completedAtMs: 2000,
    durationMs: 1000
  }
  const settled = { ...unsettled, settled: true }
  assert.equal(sameRenderGroup(unsettled, { ...unsettled }), true)
  assert.equal(sameRenderGroup(unsettled, settled), false)
})
