import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import { createExecutionHarnessExtension } from '../src/main/agent/engine/phi-extension'
import {
  clearDesktopPlanSnapshot,
  readDesktopPlanSnapshot,
  saveDesktopPlanSnapshot
} from '../src/main/agent/plan/persistence/desktop-plan-snapshot-cache'
import { registerPlanRunIpc } from '../src/main/ipc/plan-run-ipc'
import { IPC } from '../src/shared/ipcChannels'
import type { PlanRunTimelineSnapshot } from '../src/shared/planRunTypes'
import { PlanRunPanel } from '../src/renderer/src/features/plan/PlanRunPanel'
import { planRunSnapshot } from '../src/renderer/src/features/plan/lib/planRunView'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'

type Handler = (event: unknown, ctx?: unknown) => unknown

function mountHarness(
  options: Parameters<typeof createExecutionHarnessExtension>[0]
): Map<string, Handler> {
  const handlers = new Map<string, Handler>()
  const pi = {
    on(event: string, handler: Handler) {
      handlers.set(event, handler)
    },
    getActiveTools: () => ['read', 'bash', 'todo', 'retry_plan_step']
  }
  createExecutionHarnessExtension(options)(pi as never)
  return handlers
}

const mainCtx = { agent: { kind: 'main' } }

test('before_agent_start injects active todo state on continue after restart and clears when settled', () => {
  let phases: unknown = [
    {
      name: 'Upstream quantification',
      tasks: [
        { content: 'Verify FASTQ integrity', status: 'in_progress' },
        { content: 'Run STARsolo quantification', status: 'pending' }
      ]
    },
    {
      name: 'Done phase',
      tasks: [{ content: 'Check workspace', status: 'completed' }]
    }
  ]

  const handlers = mountHarness({
    getTodoPhases: () => phases,
    isPlanModeActive: () => false
  })
  const beforeStart = handlers.get('before_agent_start')!

  // Simulate user typing "继续" after abnormal termination / kernel restart
  const first = beforeStart({ prompt: '继续', systemPrompt: ['BASE_SYSTEM'] }, mainCtx) as {
    systemPrompt: string[]
  }
  assert.ok(Array.isArray(first?.systemPrompt))
  assert.equal(first.systemPrompt.length, 2)
  assert.match(first.systemPrompt[1], /<phi_active_todo_state>/)
  assert.match(first.systemPrompt[1], /1 done, 2 open/)
  assert.match(first.systemPrompt[1], /Verify FASTQ integrity/)
  assert.match(first.systemPrompt[1], /Run STARsolo quantification/)

  // Calling again deduplicates prior <phi_active_todo_state> instead of stacking
  const second = beforeStart({ prompt: '继续', systemPrompt: first.systemPrompt }, mainCtx) as {
    systemPrompt: string[]
  }
  assert.equal(second.systemPrompt.length, 2)

  // Once all tasks are completed, stale block is stripped cleanly
  phases = [
    {
      name: 'Upstream quantification',
      tasks: [
        { content: 'Verify FASTQ integrity', status: 'completed' },
        { content: 'Run STARsolo quantification', status: 'completed' }
      ]
    }
  ]
  const settled = beforeStart(
    { prompt: '总结结果', systemPrompt: second.systemPrompt },
    mainCtx
  ) as { systemPrompt: string[] }
  assert.deepEqual(settled.systemPrompt, ['BASE_SYSTEM'])
})

test('background wakeup injects direct todo reconciliation guidance and nudges once after stale tool stretch', () => {
  const phases = [
    {
      name: 'Setup',
      tasks: [{ content: 'Provision GATK environment', status: 'in_progress' }]
    },
    {
      name: 'Analysis',
      tasks: [{ content: 'Count SNPs from VCF', status: 'pending' }]
    }
  ]

  const handlers = mountHarness({
    getTodoPhases: () => phases,
    isPlanModeActive: () => false
  })
  const beforeStart = handlers.get('before_agent_start')!
  const toolResult = handlers.get('tool_result')!

  // Run 1 initializes todo in the active user turn
  beforeStart(
    { prompt: 'Run GATK HaplotypeCaller and count SNPs', systemPrompt: ['BASE_SYSTEM'] },
    mainCtx
  )
  toolResult(
    {
      toolCallId: 'call_init',
      toolName: 'todo',
      input: { op: 'init', list: [] },
      content: [{ type: 'text', text: 'Overall: 0/2 done, 2 open.' }],
      details: { phases },
      isError: false
    },
    mainCtx
  )

  // Background wakeup should instruct direct checklist reconciliation without unrelated-question hedging
  const wakeup = beforeStart(
    {
      prompt: '<phi_agent_run_finished>Wrapper finished and produced VCF.</phi_agent_run_finished>',
      systemPrompt: ['BASE_SYSTEM']
    },
    mainCtx
  ) as { systemPrompt: string[] }
  assert.equal(wakeup.systemPrompt.length, 2)
  assert.match(wakeup.systemPrompt[1], /<phi_active_todo_state>/)
  assert.match(wakeup.systemPrompt[1], /background task or system continuation just resumed/i)
  assert.doesNotMatch(wakeup.systemPrompt[1], /unrelated quick question/i)

  const runBash = (n: number): { additionalContext?: string } | undefined =>
    toolResult(
      {
        toolCallId: `call_${n}`,
        toolName: 'bash',
        input: { command: `echo step ${n}` },
        content: [{ type: 'text', text: `step ${n}` }],
        isError: false
      },
      mainCtx
    ) as { additionalContext?: string } | undefined

  for (let i = 1; i <= 5; i += 1) {
    assert.equal(runBash(i), undefined)
  }
  const sixth = runBash(6)
  assert.match(sixth?.additionalContext ?? '', /Active `todo` checklist has 2 open item\(s\)/)
  assert.match(sixth?.additionalContext ?? '', /Batch a `todo` update/)

  // One-shot: 7th call does not repeat the reminder
  assert.equal(runBash(7), undefined)

  // Updating todo resets the stale counter
  toolResult(
    {
      toolCallId: 'call_todo',
      toolName: 'todo',
      input: { op: 'done', task: 'Provision GATK environment' },
      content: [{ type: 'text', text: 'ok' }],
      details: {
        phases: [
          { name: 'Analysis', tasks: [{ content: 'Count SNPs from VCF', status: 'in_progress' }] }
        ]
      },
      isError: false
    },
    mainCtx
  )
  for (let i = 8; i <= 12; i += 1) {
    assert.equal(runBash(i), undefined)
  }
  const thirteenth = runBash(13)
  assert.match(thirteenth?.additionalContext ?? '', /has not been updated in 6 tool calls/)

  // A new unrelated user prompt that never touches todo must NOT trigger stale-todo nudges
  beforeStart({ prompt: 'Quick question: what is 2+2?', systemPrompt: ['BASE_SYSTEM'] }, mainCtx)
  for (let i = 14; i <= 20; i += 1) {
    assert.equal(runBash(i), undefined)
  }
})

test('before_agent_start injects active plan summary over todo state and suppresses both in plan mode', () => {
  let planMode = false
  const handlers = mountHarness({
    getTodoPhases: () => [{ name: 'Tasks', tasks: [{ content: 'Old todo', status: 'pending' }] }],
    getActivePlanSummary: () =>
      'Active/paused structured plan run: runId=plan-1, status=paused\nPause: reason=step_failed, stepId=qc',
    isPlanModeActive: () => planMode
  })
  const beforeStart = handlers.get('before_agent_start')!

  const active = beforeStart({ prompt: '继续', systemPrompt: ['BASE_SYSTEM'] }, mainCtx) as {
    systemPrompt: string[]
  }
  assert.equal(active.systemPrompt.length, 2)
  assert.match(active.systemPrompt[1], /<phi_active_plan_state>/)
  assert.match(active.systemPrompt[1], /runId=plan-1/)
  assert.doesNotMatch(active.systemPrompt[1], /<phi_active_todo_state>/)

  // During plan drafting/replan, continuity blocks are stripped
  planMode = true
  const inPlanMode = beforeStart(
    { prompt: 'replan', systemPrompt: active.systemPrompt },
    mainCtx
  ) as { systemPrompt: string[] }
  assert.deepEqual(inPlanMode.systemPrompt, ['BASE_SYSTEM'])
})

test('desktop plan snapshot cache preserves paused remote plan across restarts and reconnects on explicit retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-plan-cache-'))
  try {
    const sessionId = 'sess-remote-fig2b'
    const snapshot: PlanRunTimelineSnapshot = {
      id: 'plan-run-42',
      specVersion: 2,
      status: 'paused',
      pause: { reason: 'step_failed', stepId: 'qc-preprocessing' },
      replans: 0,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T01:57:19.000Z',
      goal: 'Explore liver regeneration regulators',
      steps: [
        {
          id: 'data-acquisition',
          title: 'Data acquisition',
          dependsOn: [],
          status: 'done',
          attempts: 1,
          missingInputs: []
        },
        {
          id: 'qc-preprocessing',
          title: 'QC preprocessing',
          dependsOn: ['data-acquisition'],
          status: 'failed',
          attempts: 3,
          missingInputs: [],
          error: 'Runtime permission error'
        }
      ]
    }

    saveDesktopPlanSnapshot(sessionId, snapshot, dir)
    const cached = readDesktopPlanSnapshot(sessionId, dir)
    assert.deepEqual(cached, snapshot)
    assert.deepEqual(planRunSnapshot(cached!), snapshot)

    // Register IPC with an initially unloaded remote session
    const ipcHandlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>()
    let sessionLoaded = false
    const retried: Array<{ runId: string; stepId: string }> = []
    registerPlanRunIpc({
      ipcMain: {
        handle(channel: string, listener: (...args: unknown[]) => unknown) {
          ipcHandlers.set(channel, listener)
        }
      },
      kernelPlanRuns: (id) =>
        id === sessionId && sessionLoaded
          ? ({
              list: async () => [],
              get: async () => null,
              stop: async () => ({}),
              retryStep: async (runId: string, stepId: string) => {
                retried.push({ runId, stepId })
                return {}
              },
              skipStep: async () => ({}),
              requestReplan: async () => ({}),
              cancelReplan: async () => true
            } as never)
          : undefined,
      readCachedPlanSnapshots: (id) => {
        const s = readDesktopPlanSnapshot(id, dir)
        return s ? [s] : []
      },
      ensurePlanSessionLoaded: async (id) => {
        if (id !== sessionId) return false
        sessionLoaded = true
        return true
      }
    })

    // 1. Listing while remote session is unloaded returns the cached snapshot so UI never vanishes
    const listed = (await ipcHandlers.get(IPC.planRuns.list)!(
      {},
      { phiSessionId: sessionId }
    )) as PlanRunTimelineSnapshot[]
    assert.equal(listed.length, 1)
    assert.equal(listed[0].id, 'plan-run-42')
    assert.equal(listed[0].status, 'paused')

    // 1b. Real PlanRunPanel UI renders the cached paused run with progress & recovery actions
    setUiLanguage('zh-CN')
    const restoredRun = planRunSnapshot(listed[0])
    const markup = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(PlanRunPanel, {
          cwd: '/cluster/facility/yzhang/WorkSpace/phi-study/Fig2B',
          controller: {
            run: restoredRun,
            details: null,
            loading: false,
            pendingAction: null,
            error: null,
            loadDetails: async () => null,
            pause: async () => undefined,
            resume: async () => undefined,
            stop: async () => undefined,
            retryStep: async () => undefined,
            skipStep: async () => undefined
          }
        })
      )
    )
    assert.match(markup, /Explore liver regeneration regulators/)
    assert.match(markup, /1\/2/)
    assert.match(markup, /已暂停/)
    assert.match(markup, /QC preprocessing/)
    assert.match(markup, /重试|Retry/)

    // 2. Clicking Retry on the cached panel reconnects the session and runs retryStep
    await ipcHandlers.get(IPC.planRuns.retryStep)!(
      {},
      { phiSessionId: sessionId, runId: 'plan-run-42', stepId: 'qc-preprocessing' }
    )
    assert.equal(sessionLoaded, true)
    assert.deepEqual(retried, [{ runId: 'plan-run-42', stepId: 'qc-preprocessing' }])

    // 3. Finishing/clearing removes the cached snapshot
    clearDesktopPlanSnapshot(sessionId, 'plan-run-42', dir)
    assert.equal(readDesktopPlanSnapshot(sessionId, dir), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
