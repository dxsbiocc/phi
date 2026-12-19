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
  const first = beforeStart(
    { prompt: '继续', systemPrompt: ['BASE_SYSTEM'] },
    mainCtx
  ) as { systemPrompt: string[] }
  assert.ok(Array.isArray(first?.systemPrompt))
  assert.equal(first.systemPrompt.length, 2)
  assert.match(first.systemPrompt[1], /<phi_active_todo_state>/)
  assert.match(first.systemPrompt[1], /1 done, 2 open/)
  assert.match(first.systemPrompt[1], /Verify FASTQ integrity/)
  assert.match(first.systemPrompt[1], /Run STARsolo quantification/)

  // Calling again deduplicates prior <phi_active_todo_state> instead of stacking
  const second = beforeStart(
    { prompt: '继续', systemPrompt: first.systemPrompt },
    mainCtx
  ) as { systemPrompt: string[] }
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

test('before_agent_start injects active plan summary over todo state and suppresses both in plan mode', () => {
  let planMode = false
  const handlers = mountHarness({
    getTodoPhases: () => [{ name: 'Tasks', tasks: [{ content: 'Old todo', status: 'pending' }] }],
    getActivePlanSummary: () =>
      'Active/paused structured plan run: runId=plan-1, status=paused\nPause: reason=step_failed, stepId=qc',
    isPlanModeActive: () => planMode
  })
  const beforeStart = handlers.get('before_agent_start')!

  const active = beforeStart(
    { prompt: '继续', systemPrompt: ['BASE_SYSTEM'] },
    mainCtx
  ) as { systemPrompt: string[] }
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
