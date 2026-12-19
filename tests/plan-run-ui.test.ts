import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import { GoCircleSlash, GoIssueDraft, GoPlay, GoRocket, GoSkip, GoUnverified } from 'react-icons/go'

import type { PlanRunTimelineSnapshot } from '../src/shared/planRunTypes'
import { PLAN_MAX_REPLANS } from '../src/shared/planRunTypes'
import { PlanRunPanel, PlanRunRecord } from '../src/renderer/src/features/plan/PlanRunPanel'
import { stopPlan } from '../src/renderer/src/features/plan/lib/stopPlan'
import { PlanReviewCard } from '../src/renderer/src/features/plan/components/PlanReviewCard'
import type { PlanRunsController } from '../src/renderer/src/features/plan/hooks/usePlanRuns'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'

const run: PlanRunTimelineSnapshot = {
  id: 'plan-1',
  specVersion: 2,
  status: 'paused',
  pause: { reason: 'step_failed', stepId: 'write' },
  replans: 0,
  createdAt: '2026-10-23T00:00:00.000Z',
  updatedAt: '2026-10-23T00:00:05.000Z',
  goal: 'Ship the renderer loop',
  steps: [
    {
      id: 'read',
      title: 'Inspect code',

      dependsOn: [],
      status: 'done',
      attempts: 1,
      missingInputs: []
    },
    {
      id: 'write',
      title: 'Implement panel',

      dependsOn: ['read'],
      status: 'failed',
      attempts: 2,
      missingInputs: [],
      error: 'Typecheck failed'
    }
  ]
}

function controller(): PlanRunsController {
  return {
    run,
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
}

test('approved review and active run show each step only in the run panel', () => {
  setUiLanguage('zh-CN')
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(
        'div',
        null,
        createElement(PlanReviewCard, {
          item: {
            id: 'review-1',
            role: 'plan_review',
            reviewId: 'review-1',
            title: run.goal,
            content: '# Plan\n\n- Inspect code\n- Implement panel',
            planFilePath: 'local://PLAN.md',
            status: 'approved'
          },
          cwd: '/workspace'
        }),
        createElement(PlanRunPanel, { controller: controller(), cwd: '/workspace' })
      )
    )
  )
  assert.match(markup, /计划 · Ship the renderer loop/)
  assert.match(markup, /已批准/)
  assert.match(markup, /<details[^>]*data-phi-plan-review-details="true"[^>]*>/)
  assert.doesNotMatch(
    markup,
    /<details[^>]*data-phi-plan-review-details="true"[^>]*\sopen(?:=|\s|>)/
  )
  assert.equal(markup.match(/>1\. Inspect code</g)?.length, 1)
  assert.equal(markup.match(/>2\. Implement panel</g)?.length, 1)
})

test('plan run panel renders progress and recovery actions without a hint banner', () => {
  setUiLanguage('zh-CN')
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, { controller: controller(), cwd: '/workspace' })
    )
  )
  assert.match(markup, /Ship the renderer loop/)
  assert.match(markup, /1\/2 完成/)
  assert.doesNotMatch(markup, /MuiAlert/)
  assert.match(markup, /Implement panel/)
  const titleAt = markup.indexOf('Implement panel')
  const attemptsAt = markup.indexOf('尝试 2 次', titleAt)
  assert.ok(titleAt >= 0 && attemptsAt > titleAt)
  assert.doesNotMatch(
    markup,
    /data-phi-plan-capability=/,
    'execution rows should not render read-only capability icon noise'
  )
  assert.match(markup, /尝试 2 次/)
  assert.match(markup, /data-phi-step-mark="failed"/)
  assert.match(markup, /aria-label="失败"/)
  assert.doesNotMatch(markup, />失败</)
  assert.match(markup, /aria-label="重试"/)
  assert.match(markup, /aria-label="跳过"/)
  assert.match(markup, /aria-label="停止整个计划"/)
  assert.doesNotMatch(markup, />已完成</)
})

test('a running plan uses the pause icon instead of a text label', () => {
  setUiLanguage('zh-CN')
  const running = {
    ...run,
    status: 'running' as const,
    pause: undefined,
    steps: run.steps.map((step) =>
      step.id === 'write' ? { ...step, status: 'running' as const } : step
    )
  }
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, {
        controller: { ...controller(), run: running },
        cwd: '/workspace'
      })
    )
  )
  assert.match(markup, /aria-label="暂停"/)
  assert.doesNotMatch(markup, />暂停</)
})

test('a step that has not started uses the draft icon', () => {
  setUiLanguage('zh-CN')
  const pending = {
    ...run,
    status: 'running' as const,
    pause: undefined,
    steps: run.steps.map((step) =>
      step.id === 'write' ? { ...step, status: 'pending' as const, attempts: 0 } : step
    )
  }
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, {
        controller: { ...controller(), run: pending },
        cwd: '/workspace'
      })
    )
  )
  const draftPath = renderToStaticMarkup(createElement(GoIssueDraft)).match(
    /<path d="([^"]+)"/
  )?.[1]
  assert.match(markup, /data-phi-step-mark="pending"/)
  assert.ok(draftPath && markup.includes(draftPath))
  assert.match(markup, /aria-label="待执行"/)
  assert.doesNotMatch(markup, />待执行</)
})

test('a user-paused plan resumes with the play icon', () => {
  setUiLanguage('zh-CN')
  const paused = {
    ...run,
    status: 'paused' as const,
    pause: { reason: 'user' as const },
    steps: run.steps.map((step) =>
      step.id === 'write' ? { ...step, status: 'pending' as const, attempts: 0 } : step
    )
  }
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, {
        controller: { ...controller(), run: paused },
        cwd: '/workspace'
      })
    )
  )
  const playPath = renderToStaticMarkup(createElement(GoPlay)).match(/<path d="([^"]+)"/)?.[1]
  assert.match(markup, /aria-label="继续"/)
  assert.doesNotMatch(markup, />继续</)
  assert.ok(playPath && markup.includes(playPath))
})

test('restart interruption shows recovery actions without hint text', () => {
  setUiLanguage('en')
  const interrupted = {
    ...run,
    pause: { reason: 'interrupted' as const, stepId: 'write' },
    steps: run.steps.map((step) =>
      step.id === 'write' ? { ...step, status: 'interrupted' as const } : step
    )
  }
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, { controller: { ...controller(), run: interrupted } })
    )
  )
  assert.doesNotMatch(markup, /MuiAlert/)
  assert.doesNotMatch(markup, /app restart/)
  assert.match(markup, /data-phi-step-mark="interrupted"/)
  assert.match(markup, /aria-label="Interrupted"/)
  assert.doesNotMatch(markup, />Interrupted</)
  assert.doesNotMatch(markup, /workspace changes/)
  assert.match(markup, /aria-label="Retry"/)
  assert.match(markup, /aria-label="Skip"/)
})

test('missing inputs stay visible on the step without a hint banner', () => {
  setUiLanguage('zh-CN')
  const needsInput = {
    ...run,
    pause: { reason: 'needs_input' as const, stepId: 'write' },
    steps: run.steps.map((step) =>
      step.id === 'write' ? { ...step, missingInputs: ['目标受众', '输出格式'] } : step
    )
  }
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, { controller: { ...controller(), run: needsInput } })
    )
  )
  assert.match(markup, /目标受众/)
  assert.match(markup, /输出格式/)
  assert.doesNotMatch(markup, /MuiAlert/)
})

test('unknown launch explains the safety hold in English and hides all recovery controls', () => {
  setUiLanguage('en')
  const unknown = {
    ...run,
    pause: { reason: 'unknown' as const, stepId: 'write' },
    steps: run.steps.map((step) =>
      step.id === 'write' ? { ...step, status: 'unknown' as const } : step
    )
  }
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, {
        controller: { ...controller(), run: unknown, replan: async () => undefined }
      })
    )
  )
  assert.match(markup, /Launch unconfirmed/)
  assert.match(markup, /Retry, skip, replan, and stop are unavailable/)
  assert.doesNotMatch(markup, /aria-label="Retry"/)
  assert.doesNotMatch(markup, /aria-label="Skip"/)
  assert.doesNotMatch(markup, /aria-label="Stop plan"/)
  assert.doesNotMatch(markup, /aria-label="Replan remaining steps"/)
})

test('launching and unknown have distinct Chinese statuses', () => {
  setUiLanguage('zh-CN')
  const launching = {
    ...run,
    status: 'running' as const,
    pause: undefined,
    steps: run.steps.map((step) =>
      step.id === 'write' ? { ...step, status: 'launching' as const } : step
    )
  }
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, { controller: { ...controller(), run: launching } })
    )
  )
  assert.match(markup, /aria-label="正在启动智能体"/)
  assert.doesNotMatch(markup, />正在启动智能体</)
  const rocketPath = renderToStaticMarkup(createElement(GoRocket)).match(/<path d="([^"]+)"/)?.[1]
  assert.ok(rocketPath && markup.includes(rocketPath))
  assert.doesNotMatch(markup, /aria-label="停止"/)
  const unknown = {
    ...run,
    pause: { reason: 'unknown' as const, stepId: 'write' },
    steps: run.steps.map((step) =>
      step.id === 'write' ? { ...step, status: 'unknown' as const } : step
    )
  }
  const unknownMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, { controller: { ...controller(), run: unknown } })
    )
  )
  assert.match(unknownMarkup, /aria-label="启动状态未确认"/)
  assert.doesNotMatch(unknownMarkup, />启动状态未确认</)
  const unverifiedPath = renderToStaticMarkup(createElement(GoUnverified)).match(
    /<path d="([^"]+)"/
  )?.[1]
  assert.ok(unverifiedPath && unknownMarkup.includes(unverifiedPath))
  assert.match(unknownMarkup, /确认安全前，不能重试、跳过、重新规划或停止/)
})

test('skipped and cancelled steps use different icons', () => {
  setUiLanguage('zh-CN')
  const mixed = {
    ...run,
    steps: [
      { ...run.steps[0]!, status: 'skipped' as const },
      { ...run.steps[1]!, status: 'cancelled' as const }
    ]
  }
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, {
        controller: { ...controller(), run: mixed },
        cwd: '/workspace'
      })
    )
  )
  const skipPath = renderToStaticMarkup(createElement(GoSkip)).match(/<path d="([^"]+)"/)?.[1]
  const cancelPath = renderToStaticMarkup(createElement(GoCircleSlash)).match(
    /<path d="([^"]+)"/
  )?.[1]
  assert.ok(skipPath && cancelPath && skipPath !== cancelPath)
  assert.ok(markup.includes(skipPath) && markup.includes(cancelPath))
  assert.match(markup, /aria-label="已跳过"/)
  assert.match(markup, /aria-label="已取消"/)
  assert.doesNotMatch(markup, />已跳过</)
  assert.doesNotMatch(markup, />已取消</)
})

test('an unknown parallel launch holds controls even when an earlier step failed', () => {
  setUiLanguage('en')
  const mixed = {
    ...run,
    steps: [
      ...run.steps,
      {
        ...run.steps[0]!,
        id: 'parallel',
        title: 'Parallel step',
        status: 'unknown' as const
      }
    ]
  }
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, {
        controller: { ...controller(), run: mixed, replan: async () => undefined }
      })
    )
  )
  assert.doesNotMatch(markup, /MuiAlert/)
  assert.doesNotMatch(markup, /aria-label="Retry"/)
  assert.doesNotMatch(markup, /aria-label="Skip"/)
  assert.doesNotMatch(markup, /aria-label="Stop plan"/)
  assert.doesNotMatch(markup, /aria-label="Replan remaining steps"/)
})

test('replan is offered for a paused problem only when supported and under the limit', () => {
  setUiLanguage('en')
  const render = (snapshot: PlanRunTimelineSnapshot, replan?: () => Promise<void>): string =>
    renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(PlanRunPanel, { controller: { ...controller(), run: snapshot, replan } })
      )
    )
  assert.match(
    render(run, async () => undefined),
    /aria-label="Replan remaining steps"/
  )
  assert.doesNotMatch(
    render(run, async () => undefined),
    /draft revised steps/
  )
  assert.doesNotMatch(render(run), /aria-label="Replan remaining steps"/)
  assert.doesNotMatch(
    render({ ...run, replans: PLAN_MAX_REPLANS }, async () => undefined),
    /aria-label="Replan remaining steps"/
  )
  const concurrentlyRunning = {
    ...run,
    steps: [...run.steps, { ...run.steps[0]!, id: 'parallel', status: 'running' as const }]
  }
  assert.match(
    render(concurrentlyRunning, async () => undefined),
    /aria-label="Replan remaining steps"/
  )
  const concurrentlyLaunching = {
    ...run,
    steps: [...run.steps, { ...run.steps[0]!, id: 'parallel', status: 'launching' as const }]
  }
  assert.doesNotMatch(
    render(concurrentlyLaunching, async () => undefined),
    /aria-label="Replan remaining steps"/
  )
  const cleanupPending = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, {
        controller: {
          ...controller(),
          replan: async () => undefined,
          rollbackPending: true,
          retryCancellation: async () => undefined
        }
      })
    )
  )
  assert.match(cleanupPending, /aria-label="Retry cancellation"/)
  assert.doesNotMatch(cleanupPending, /aria-label="Replan remaining steps"/)
})

test('a stopped replan turn leaves no stale review notice behind', () => {
  setUiLanguage('en')
  const render = (replanPending: boolean): string =>
    renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(PlanRunPanel, {
          controller: {
            ...controller(),
            replanPending,
            replan: async () => undefined
          }
        })
      )
    )
  // No pending-replan banner at all, so none can be left behind when the replan turn stops.
  assert.doesNotMatch(render(false), /MuiAlert/)
  assert.doesNotMatch(render(true), /MuiAlert/)
})

test('pending replan disables retry and skip but keeps stop usable', () => {
  setUiLanguage('en')
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, {
        controller: {
          ...controller(),
          pendingAction: 'replan:run-1',
          replanPending: true,
          replan: async () => undefined
        }
      })
    )
  )
  assert.match(markup, /Ship the renderer loop/)
  assert.doesNotMatch(markup, /draft revised steps/)
  assert.doesNotMatch(markup, /aria-label="Replan remaining steps"/)
  const button = (label: string): string => {
    const found = markup.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`, 'u'))?.[0]
    assert.ok(found, `${label} action remains visible`)
    return found
  }
  assert.match(button('Retry'), /\bdisabled\b/u)
  assert.match(button('Skip'), /\bdisabled\b/u)
  // pendingAction is the replan itself, so stopping is still allowed and ends that request.
  assert.doesNotMatch(button('Stop plan'), /\bdisabled\b/u)
})

test('a failed step offers step recovery while stopping the plan stays a single header control', () => {
  setUiLanguage('en')
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, { controller: controller() })
    )
  )
  assert.match(markup, /aria-label="Retry"/)
  assert.match(markup, /aria-label="Skip"/)
  assert.equal(markup.match(/<button[^>]*aria-label="Stop plan"/gu)?.length, 1)
  assert.doesNotMatch(markup, /aria-label="Stop"/)
})

test('finished plan has only its timeline record, without a second composer panel', () => {
  setUiLanguage('zh-CN')
  const completed = {
    ...run,
    status: 'completed' as const,
    pause: undefined,
    steps: run.steps.map((step) => ({ ...step, status: 'done' as const }))
  }
  const live = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, { controller: { ...controller(), run: completed } })
    )
  )
  assert.equal(live, '')
  const record = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunRecord, { run: completed })
    )
  )
  assert.match(record, /Ship the renderer loop/)
  assert.match(record, /2\/2 完成/)
  assert.match(record, />1\. Inspect code</)
  assert.match(record, />2\. Implement panel</)
})

test('a finished record shows each step report when the run details are loaded', () => {
  setUiLanguage('zh-CN')
  const completed = {
    ...run,
    status: 'completed' as const,
    pause: undefined,
    steps: run.steps.map((step) => ({
      ...step,
      status: 'done' as const,
      startedAt: '2026-10-23T00:00:00.000Z',
      finishedAt: '2026-10-23T00:00:05.000Z'
    }))
  }
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, {
        archived: true,
        cwd: '/workspace',
        controller: {
          ...controller(),
          run: completed,
          details: {
            id: completed.id,
            sessionId: 'session-1',
            spec: {
              version: 2,
              goal: completed.goal,
              steps: [
                {
                  id: 'read',
                  title: 'Inspect code',
                  instructions: 'Look around.',
                  acceptance: 'The path is known.',

                  dependsOn: []
                },
                {
                  id: 'write',
                  title: 'Implement panel',
                  instructions: 'List names.',
                  acceptance: 'Ten names are listed.',

                  dependsOn: ['read']
                }
              ]
            },
            status: 'completed',
            pause: undefined,
            replans: 0,
            createdAt: completed.createdAt,
            updatedAt: completed.updatedAt,
            steps: {
              read: {
                status: 'done',
                attempts: 1,
                report: {
                  status: 'completed',
                  text: 'Found the boundary',
                  missingInputs: []
                }
              },
              write: {
                status: 'done',
                attempts: 1,
                report: { status: 'completed', text: 'Listed ten names', missingInputs: [] }
              }
            }
          }
        }
      })
    )
  )
  assert.match(markup, /Found the boundary/)
  assert.match(markup, /Listed ten names/)
  assert.doesNotMatch(markup, /正在加载/)
  assert.doesNotMatch(markup, />已完成</)
})

test('plan scroll boxes hand wheel scrolling to the page at their edges', async () => {
  const { readFileSync } = await import('node:fs')
  for (const file of [
    'src/renderer/src/features/plan/PlanRunPanel.tsx',
    'src/renderer/src/features/plan/components/PlanStepRow.tsx'
  ]) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /overscrollBehavior/, file)
  }
})

test('a stopped or user-paused plan header shows its own symbol, not the thinking brain', async () => {
  const { PhiIcons } = await import('../src/renderer/src/icons')
  const svgPath = (icon: React.JSX.Element): string =>
    /<path[^>]*d="([^"]+)"/.exec(renderToStaticMarkup(icon))?.[1] ?? ''
  const brain = svgPath(createElement(PhiIcons.state.thinking, { size: 14 }))
  const render = (snapshot: PlanRunTimelineSnapshot): string =>
    renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(PlanRunPanel, {
          archived: true,
          controller: { ...controller(), run: snapshot }
        })
      )
    )
  const stopped = render({ ...run, status: 'stopped', pause: undefined })
  const paused = render({ ...run, status: 'paused', pause: { reason: 'user' } })
  assert.ok(brain)
  assert.doesNotMatch(
    stopped,
    new RegExp(brain.slice(0, 24).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  )
  assert.doesNotMatch(paused, new RegExp(brain.slice(0, 24).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.ok(stopped.includes(svgPath(createElement(PhiIcons.action.stop, { size: 13 }))))
  assert.ok(paused.includes(svgPath(createElement(PhiIcons.state.interrupted, { size: 14 }))))
})

test('stopping a plan during a replan does not abort the rest of the session', async () => {
  const calls: string[] = []
  const base = {
    ...controller(),
    stop: async () => {
      calls.push('plan')
    }
  }
  await stopPlan({ ...base, replanPending: true })
  assert.deepEqual(calls, ['plan'])
  calls.length = 0
  await stopPlan({ ...base, replanPending: false })
  assert.deepEqual(calls, ['plan'])
})

test('plan step rows render an Open step session button for running and settled agent runs across languages', () => {
  const snapshot: PlanRunTimelineSnapshot = {
    ...run,
    status: 'running',
    pause: undefined,
    steps: [
      {
        id: 'done-step',
        title: 'Inspect code',

        dependsOn: [],
        agent: 'PlanStep',
        status: 'done',
        attempts: 1,
        agentRunId: 'run_1',
        missingInputs: []
      },
      {
        id: 'running-step',
        title: 'Run benchmark',

        dependsOn: ['done-step'],
        agent: 'PlanStep',
        status: 'running',
        attempts: 1,
        agentRunId: 'run_2',
        missingInputs: []
      },
      {
        id: 'preflight-fail',
        title: 'Preflight blocked',

        dependsOn: [],
        status: 'failed',
        attempts: 1,
        agentRunId: 'plan-1:preflight-fail:launch-1',
        missingInputs: []
      },
      {
        id: 'pending-step',
        title: 'Summarize',

        dependsOn: ['running-step'],
        status: 'pending',
        attempts: 0,
        missingInputs: []
      }
    ]
  }
  setUiLanguage('zh-CN')
  const zhMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, {
        controller: { ...controller(), run: snapshot },
        onOpenStepSession: () => undefined
      })
    )
  )
  assert.match(zhMarkup, /data-phi-open-step-session="done-step"/)
  assert.match(zhMarkup, /data-phi-open-step-session="running-step"/)
  assert.doesNotMatch(zhMarkup, /data-phi-open-step-session="preflight-fail"/)
  assert.doesNotMatch(zhMarkup, /data-phi-open-step-session="pending-step"/)
  assert.match(zhMarkup, /aria-label="查看步骤会话"/)

  setUiLanguage('en')
  const enMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, {
        controller: { ...controller(), run: snapshot },
        onOpenStepSession: () => undefined
      })
    )
  )
  assert.match(enMarkup, /aria-label="Open step session"/)
})

test('plan run panel auto-collapses when an interactive overlay is active', () => {
  setUiLanguage('en')
  const expandedMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, { controller: controller(), cwd: '/workspace' })
    )
  )
  assert.match(expandedMarkup, /aria-label="Collapse plan summary"/)

  const collapsedMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, {
        controller: controller(),
        cwd: '/workspace',
        autoCollapsed: true
      })
    )
  )
  assert.match(collapsedMarkup, /aria-label="Expand plan summary"/)
})

test('legacy unfinished plan can only be stopped after reconciliation', () => {
  setUiLanguage('en')
  const legacy = {
    ...run,
    specVersion: 1 as const,
    pause: { reason: 'user' as const },
    steps: run.steps.map((step) => ({ ...step, access: 'write' as const }))
  }
  const markup = renderToStaticMarkup(
    createElement(PlanRunPanel, {
      controller: { ...controller(), run: legacy, replan: async () => undefined }
    })
  )
  assert.match(markup, /data-phi-legacy-plan/)
  assert.match(markup, /aria-label="Stop plan"/)
  assert.doesNotMatch(markup, /aria-label="(?:Resume|Retry|Skip|Replan remaining steps)"/)
  const unresolved = renderToStaticMarkup(
    createElement(PlanRunPanel, {
      controller: {
        ...controller(),
        run: {
          ...legacy,
          steps: legacy.steps.map((step) => ({ ...step, status: 'unknown' as const }))
        }
      }
    })
  )
  assert.doesNotMatch(unresolved, /aria-label="Stop plan"/)
})

test('plan header pause and stop actions reveal on header hover without sticking on toggle focus', () => {
  setUiLanguage('zh-CN')
  const running = {
    ...run,
    status: 'running' as const,
    pause: undefined,
    steps: run.steps.map((step) =>
      step.id === 'write' ? { ...step, status: 'running' as const } : step
    )
  }
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, {
        controller: { ...controller(), run: running },
        cwd: '/workspace'
      })
    )
  )
  assert.match(markup, /data-phi-plan-header-actions="true"/)
  assert.match(markup, /aria-label="暂停"/)
  assert.match(markup, /aria-label="停止整个计划"/)
  // Assert on the compiled Emotion CSS: hidden by default, revealed on header :hover
  // or actions-scoped :has(:focus-visible), and never header-wide :focus-within.
  assert.match(markup, /\[data-phi-plan-header-actions="true"\]\{opacity:0;pointer-events:none;/)
  assert.match(
    markup,
    /:hover \[data-phi-plan-header-actions="true"\],\.[^{]+ \[data-phi-plan-header-actions="true"\]:has\(:focus-visible\)\{opacity:1;pointer-events:auto;\}/
  )
  assert.doesNotMatch(markup, /:focus-within \[data-phi-plan-header-actions="true"\]/)

  // Completed/stopped archived records must not mount an empty header actions box.
  const completedRecord = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunRecord, {
        run: {
          ...run,
          status: 'completed',
          pause: undefined,
          steps: run.steps.map((step) => ({ ...step, status: 'done' as const }))
        }
      })
    )
  )
  assert.doesNotMatch(completedRecord, /data-phi-plan-header-actions="true"/)
})
