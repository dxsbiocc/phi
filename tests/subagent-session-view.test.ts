import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import SubagentSessionView from '../src/renderer/src/features/chat/SubagentSessionView'
import AgentExecutionCard from '../src/renderer/src/features/chat/components/AgentExecutionCard'
import {
  subagentPrompt,
  subagentSessionMessages
} from '../src/renderer/src/features/chat/lib/subagentSession'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import type { AgentExecutionItem } from '../src/renderer/src/types'

const item: AgentExecutionItem = {
  id: 'delegation-1',
  role: 'agent_execution',
  agentName: 'Researcher',
  task: 'Brief task preview',
  argsPreview: '',
  argsJson: JSON.stringify({
    task: 'Full assigned command\nKeep the second line.',
    background: true
  }),
  status: 'running',
  agentSessionId: 'runtime-a',
  agentRunId: 'run-1',
  steps: []
}

function render(overrides: Partial<AgentExecutionItem> = {}, compact = false): string {
  const record = { ...item, ...overrides }
  return renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      compact
        ? createElement(AgentExecutionCard, { item: record, onOpen: () => undefined })
        : createElement(SubagentSessionView, { item: record, cwd: '/project' })
    )
  )
}

test('the temporary conversation uses the full assigned command as the user message', () => {
  setUiLanguage('en')
  const html = render()
  assert.match(html, /Full assigned command/)
  assert.match(html, /Keep the second line\./)
  assert.doesNotMatch(html, /Brief task preview|&quot;task&quot;|&quot;background&quot;/)
  assert.match(html, /data-phi-user-message-actions="true"/)
  assert.match(html, /Temporary agent conversation/)
  assert.match(html, /data-phi-chat-placement="tab"/)
  assert.match(html, /data-phi-composer-editor="codemirror"/)
  assert.match(html, /data-phi-composer-action="stop"/)
  assert.match(html, /aria-label="Message input"/)
})

test('the parent card exposes only identity and status, never execution details or controls', () => {
  setUiLanguage('en')
  const html = render(
    { background: true, finalReport: 'private report', error: 'private error' },
    true
  )
  assert.match(html, /Researcher/)
  assert.match(html, /data-phi-agent-run-loader="true"/)
  assert.match(html, /role="status" aria-label="Running in background"/)
  assert.doesNotMatch(html, />Running in background</)
  assert.match(html, /aria-label="Open Researcher conversation"/)
  assert.doesNotMatch(html, /Full assigned command|Brief task preview|private report|private error/)
  assert.doesNotMatch(html, /aria-expanded|Stop agent|Additional instructions for agent/)
})

test('General run conversations show the Greek symbol with their named avatar', () => {
  setUiLanguage('en')
  const cardHtml = render({ agentName: 'Gamma' }, true)
  const sessionHtml = render({ agentName: 'Gamma' })

  assert.match(cardHtml, /Delegated to.*γ/)
  assert.match(cardHtml, /alt="Gamma"/)
  assert.match(cardHtml, /aria-label="Open Gamma conversation"/)
  assert.doesNotMatch(cardHtml, /Delegated to.*Gamma/)
  assert.match(cardHtml, /data-agent-name="Gamma"/)
  assert.doesNotMatch(cardHtml, /title="Gamma"/)
  assert.match(sessionHtml, /alt="Gamma"/)
  assert.match(sessionHtml, /data-agent-name="Gamma"/)
  assert.match(sessionHtml, />γ <style/)
  assert.doesNotMatch(sessionHtml, /title="Gamma"/)
})

test('running headers expose the loader label without visible status text, while done headers do not', () => {
  setUiLanguage('zh-CN')
  const running = render({ background: true })
  const done = render({ status: 'done', durationMs: 4_000 })

  assert.match(running, /data-phi-agent-run-loader="true"/)
  assert.match(running, /role="status" aria-label="后台运行中"/)
  assert.doesNotMatch(running, />后台运行中</)
  assert.match(done, /完成 · 4 秒/)
  assert.doesNotMatch(done, /data-phi-agent-run-loader=/)
  setUiLanguage('en')
})

test('completed and cancelled conversations preserve the report and remove run controls', () => {
  setUiLanguage('en')
  for (const cancelled of [false, true]) {
    const html = render({
      status: 'done',
      cancelled,
      finalReport: '**All results retained**',
      finalReportPath: '/project/report.md',
      finalReportTruncated: true,
      finalReportBytes: 3200,
      steers: [{ text: 'Please also check the chart' }]
    })
    assert.match(html, /All results retained/)
    assert.match(html, /Full report saved/)
    assert.match(html, /\/project\/report.md/)
    assert.match(html, /Please also check the chart/)
    assert.doesNotMatch(html, /data-phi-composer-action="stop"/)
    if (cancelled) assert.match(html, /Cancelled/)
  }
})

test('failed conversations retain failed tool details and the run error', () => {
  const html = render({
    status: 'error',
    error: 'Agent failed to finish',
    steps: [
      {
        id: 'step-1',
        toolName: 'bash',
        argsPreview: 'run-script',
        argsJson: '{"command":"run-script"}',
        output: 'diagnostic-output',
        status: 'error',
        error: 'command exited with code 1'
      }
    ]
  })
  assert.match(html, /Expand processing details/)
  assert.doesNotMatch(html, /diagnostic-output/)
  assert.doesNotMatch(html, /Request failed:.*command exited with code 1/)
  assert.match(html, /data-notice-level="error"/)
  assert.match(html, /Request failed/)
})

test('both languages retain assigned content while translating temporary-conversation labels', () => {
  setUiLanguage('zh-CN')
  const html = render()
  assert.match(html, /Agent 临时会话/)
  assert.match(html, /Full assigned command/)
  assert.match(render({}, true), /打开 Researcher 的会话/)
  setUiLanguage('en')
})

test('legacy and malformed arguments fall back to the recorded task without dumping JSON', () => {
  for (const argsJson of ['', '{broken', 'null', '[]', '{}', '{"task":3}', '{"task":"  "}']) {
    assert.equal(subagentPrompt({ task: 'Retained assignment', argsJson }), 'Retained assignment')
  }
  assert.equal(
    subagentPrompt({ task: 'Preview', argsJson: '{"task":" full\\ncommand "}' }),
    ' full\ncommand '
  )
})

test('child tool executions use the ordinary folded processing group and composer', () => {
  setUiLanguage('en')
  const html = render({
    createdAt: '2026-11-06T00:00:00Z',
    steps: [
      {
        id: 'step-1',
        toolName: 'bash',
        argsPreview: 'run-script',
        argsJson: '{}',
        output: 'hidden-child-tool-output',
        status: 'running'
      }
    ]
  })
  assert.match(html, /Expand processing details/)
  assert.match(html, /aria-expanded="false"/)
  assert.match(html, /data-phi-composer-editor="codemirror"/)
  assert.doesNotMatch(html, /hidden-child-tool-output/)
})

test('projection preserves tool identity, output metadata, ordering, and run timing', () => {
  const createdAt = '2026-11-06T00:00:00Z'
  const completedAt = '2026-11-06T00:00:10Z'
  const steps: AgentExecutionItem['steps'] = [
    {
      id: 'tool-before',
      toolName: 'read',
      argsPreview: 'file',
      argsJson: '{}',
      status: 'done',
      output: 'preview',
      outputPath: '/project/output.txt',
      outputBytes: 8000,
      outputTruncated: true,
      outputArtifact: { kind: 'tool_output', path: '/project/output.txt', bytes: 8000 },
      createdAt: '2026-11-06T00:00:01Z',
      completedAt: '2026-11-06T00:00:02Z',
      durationMs: 1000
    },
    {
      id: 'tool-after',
      toolName: 'bash',
      argsPreview: 'test',
      argsJson: '{}',
      output: 'done',
      status: 'done',
      createdAt: '2026-11-06T00:00:05Z',
      completedAt: '2026-11-06T00:00:08Z'
    }
  ]
  const messages = subagentSessionMessages({
    ...item,
    status: 'done',
    createdAt,
    completedAt,
    durationMs: 10000,
    steps,
    steers: [{ text: 'Also check outputs', createdAt: '2026-11-06T00:00:04Z' }],
    finalReport: 'Complete'
  })
  assert.deepEqual(
    messages.map((message) => message.id),
    [
      'delegation-1:assignment',
      'delegation-1:started',
      'tool-before',
      'delegation-1:steer:0',
      'tool-after',
      'delegation-1:ended',
      'delegation-1:report'
    ]
  )
  assert.deepEqual(messages[2], { ...steps[0], role: 'tool', runId: item.agentRunId })
  assert.deepEqual(messages.at(-2), {
    id: 'delegation-1:ended',
    role: 'run',
    event: 'completed',
    runId: item.agentRunId,
    createdAt: completedAt,
    durationMs: 10000
  })
  assert.equal(messages.at(-1)?.role, 'assistant')
})

test('subagent tool step errors stay inside the tool call instead of emitting top-level Request failed errors', () => {
  const messages = subagentSessionMessages({
    ...item,
    status: 'running',
    steps: [
      {
        id: 'tool-err',
        toolName: 'bash',
        argsPreview: 'which python3; which conda',
        argsJson: '{"command":"which python3; which conda"}',
        output: '/usr/bin/python3',
        error: '/usr/bin/python3',
        status: 'error',
        createdAt: '2026-11-06T00:00:01Z',
        completedAt: '2026-11-06T00:00:02Z'
      },
      {
        id: 'tool-err-only',
        toolName: 'grep',
        argsPreview: 'pattern',
        argsJson: '{"pattern":"foo"}',
        output: '',
        error: 'Grep timed out after 30s',
        status: 'error',
        createdAt: '2026-11-06T00:00:03Z',
        completedAt: '2026-11-06T00:00:04Z'
      }
    ]
  })

  assert.equal(
    messages.some((message) => message.role === 'error'),
    false
  )
  const toolMessages = messages.filter((message) => message.role === 'tool')
  assert.equal(toolMessages.length, 2)
  assert.equal(toolMessages[0]?.status, 'error')
  assert.equal(toolMessages[0]?.output, '/usr/bin/python3')
  assert.equal(toolMessages[1]?.status, 'error')
  assert.equal(toolMessages[1]?.output, 'Grep timed out after 30s')
})

test('structured JSON final reports render with the JSON viewer instead of plain prose', () => {
  setUiLanguage('en')
  const html = render({
    agentName: 'ScientificAudit',
    status: 'done',
    finalReport: JSON.stringify({
      status: 'completed',
      answer: '430 intersecting DEGs',
      evidence: ['summary.tsv', 'genes.txt'],
      keyMetrics: [{ name: 'intersection', value: 430 }]
    })
  })
  assert.match(html, /data-phi-structured-json="true"/)
  assert.match(html, /4 keys/)
  assert.match(html, /430 intersecting DEGs/)
  assert.match(html, /summary\.tsv/)

  const proseHtml = render({
    agentName: 'ScientificAudit',
    status: 'done',
    finalReport: 'Plain markdown summary without JSON.'
  })
  assert.doesNotMatch(proseHtml, /data-phi-structured-json="true"/)

  const mixedHtml = render({
    agentName: 'ScientificAudit',
    status: 'done',
    finalReport:
      'Specialist outcome: partial.\n\n' +
      JSON.stringify({
        originalQuestion: 'Check differential expression',
        status: 'partial',
        counts: [10, 20]
      })
  })
  assert.match(mixedHtml, /Specialist outcome: partial\./)
  assert.match(mixedHtml, /data-phi-structured-json="true"/)

  // Restored / fallback report carrying rawFinalReport `<phi_agent_result>` renders StructuredJsonView
  // identically to the live transcript path without leaking raw `<phi_agent_result>` tags.
  const envelopeHtml = render({
    agentName: 'ScientificAudit',
    status: 'done',
    finalReport: 'Existing audit outputs verified against raw tables.',
    rawFinalReport:
      '<phi_agent_result>{"status":"completed","missingInputs":[],"evidence":["results/audit.md"]}</phi_agent_result>\n\n' +
      'Existing audit outputs verified against raw tables.'
  })
  assert.match(envelopeHtml, /data-phi-structured-json="true"/)
  assert.match(envelopeHtml, /JSON · Agent Result/)
  assert.match(envelopeHtml, /Existing audit outputs verified against raw tables\./)
  assert.doesNotMatch(envelopeHtml, /phi_agent_result/)
})

test('cancelled subagent with dangling running step renders interrupted without spinner (with and without completedAt)', () => {
  const baseCancelled: Partial<AgentExecutionItem> = {
    status: 'error',
    cancelled: true,
    createdAt: '2026-11-06T00:00:00Z',
    durationMs: 12_000,
    steps: [
      {
        id: 'step-dangling',
        toolName: 'bash',
        argsPreview: 'sleep 120',
        argsJson: '{"command":"sleep 120"}',
        output: '',
        status: 'running',
        createdAt: '2026-11-06T00:00:02Z'
      }
    ]
  }

  for (const completedAt of ['2026-11-06T00:00:12Z', undefined]) {
    const record: AgentExecutionItem = {
      ...item,
      ...baseCancelled,
      ...(completedAt ? { completedAt } : { completedAt: undefined })
    }
    const messages = subagentSessionMessages(record)
    const tool = messages.find((entry) => entry.role === 'tool' && entry.id === 'step-dangling')
    assert.ok(tool && tool.role === 'tool')
    assert.equal(tool.status, 'error')
    if (completedAt) {
      assert.equal(tool.completedAt, completedAt)
      assert.equal(tool.durationMs, 10_000)
    }
    const ended = messages.find((entry) => entry.role === 'run' && entry.id === `${item.id}:ended`)
    assert.ok(ended && ended.role === 'run')
    assert.equal(ended.event, 'interrupted')

    setUiLanguage('en')
    const enHtml = render({
      ...baseCancelled,
      ...(completedAt ? { completedAt } : { completedAt: undefined })
    })
    assert.match(enHtml, /Interrupted after 12 s/)
    assert.doesNotMatch(enHtml, /Processing, elapsed/)
    assert.doesNotMatch(
      enHtml,
      /MuiCircularProgress|aria-label="Executing"|data-phi-agent-run-loader=/
    )

    setUiLanguage('zh-CN')
    const zhHtml = render({
      ...baseCancelled,
      ...(completedAt ? { completedAt } : { completedAt: undefined })
    })
    assert.match(zhHtml, /已中断，总共用时 12 秒/)
    assert.doesNotMatch(zhHtml, /正在处理，已耗时/)
    assert.doesNotMatch(
      zhHtml,
      /MuiCircularProgress|aria-label="正在执行"|data-phi-agent-run-loader=/
    )
  }
  setUiLanguage('en')
})

test('AgentExecutionCard stops spinning for a dangling foreground execution in a settled turn but keeps spinning for background executions', () => {
  setUiLanguage('en')
  const renderCard = (overrides: Partial<AgentExecutionItem>, settled: boolean): string =>
    renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(AgentExecutionCard, {
          item: { ...item, ...overrides },
          settled,
          onOpen: () => undefined
        })
      )
    )

  const settledForeground = renderCard({ background: undefined, status: 'running' }, true)
  assert.match(settledForeground, /data-agent-status="lost"/)
  assert.match(settledForeground, /Interrupted/)
  assert.doesNotMatch(settledForeground, /data-phi-agent-run-loader=/)

  const unsettledForeground = renderCard({ background: undefined, status: 'running' }, false)
  assert.match(unsettledForeground, /data-agent-status="running"/)
  assert.match(unsettledForeground, /data-phi-agent-run-loader="true"/)

  const settledBackground = renderCard({ background: true, status: 'running' }, true)
  assert.match(settledBackground, /data-agent-status="running"/)
  assert.match(settledBackground, /data-phi-agent-run-loader="true"/)
  assert.match(settledBackground, /aria-label="Running in background"/)
})

test('SubagentSessionView mirrors settled foreground lost state and keeps background controls active', () => {
  setUiLanguage('en')
  const renderSession = (overrides: Partial<AgentExecutionItem>, settled: boolean): string =>
    renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(SubagentSessionView, {
          item: { ...item, ...overrides },
          settled,
          cwd: '/project'
        })
      )
    )

  const settledForeground = renderSession({ background: undefined, status: 'running' }, true)
  assert.match(settledForeground, /Interrupted/)
  assert.doesNotMatch(settledForeground, /data-phi-agent-run-loader=/)
  assert.doesNotMatch(settledForeground, /data-phi-composer-action="stop"/)

  const settledBackground = renderSession({ background: true, status: 'running' }, true)
  assert.match(settledBackground, /data-phi-agent-run-loader="true"/)
  assert.match(settledBackground, /data-phi-composer-action="stop"/)
})
