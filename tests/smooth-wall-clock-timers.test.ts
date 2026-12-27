import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { createElement } from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import ts from 'typescript'

import type { BackgroundAgentJob, BackgroundShellJob } from '../src/shared/backgroundJobTypes'
import type { PlanRunTimelineStepSnapshot } from '../src/shared/planRunTypes'
import { BackgroundJobDetail } from '../src/renderer/src/features/jobs/components/BackgroundJobDetail'
import { BackgroundJobsStore } from '../src/renderer/src/features/jobs/hooks/useBackgroundJobsData'
import { jobDetailFields } from '../src/renderer/src/features/jobs/lib/backgroundJobLabels'
import { StepHeader } from '../src/renderer/src/features/plan/components/PlanStepRow'
import { formatAgentDuration } from '../src/renderer/src/lib/agentRunsOverview'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { planCopy } from '../src/renderer/src/features/plan/lib/planCopy'
import { planStepDurationMs } from '../src/renderer/src/features/plan/lib/planRunView'
import {
  createWallClockTicker,
  nextWallClockTickDelayMs,
  type WallClockTicker
} from '../src/renderer/src/lib/wallClockTicker'

type ScheduledTimer = {
  id: number
  dueMs: number
  delayMs: number
  callback: () => void
}

function createFakeTimerHarness(initialNowMs: number): {
  ticker: WallClockTicker
  getNowMs: () => number
  setNowMs: (nextNowMs: number) => void
  activeTimerCount: () => number
  lastScheduledDelayMs: () => number | undefined
  advanceToNextTimer: (lateDriftMs?: number) => boolean
} {
  let nowMs = initialNowMs
  let nextId = 1
  let lastDelay: number | undefined
  const timers = new Map<number, ScheduledTimer>()

  const ticker = createWallClockTicker({
    now: () => nowMs,
    setTimeout: (callback, delayMs) => {
      const id = nextId++
      lastDelay = delayMs
      timers.set(id, { id, dueMs: nowMs + delayMs, delayMs, callback })
      return id as unknown as ReturnType<typeof globalThis.setTimeout>
    },
    clearTimeout: (handle) => {
      timers.delete(handle as unknown as number)
    }
  })

  return {
    ticker,
    getNowMs: () => nowMs,
    setNowMs: (nextNowMs) => {
      nowMs = nextNowMs
    },
    activeTimerCount: () => timers.size,
    lastScheduledDelayMs: () => lastDelay,
    advanceToNextTimer: (lateDriftMs = 0) => {
      const next = [...timers.values()].sort((a, b) => a.dueMs - b.dueMs)[0]
      if (!next) return false
      timers.delete(next.id)
      nowMs = next.dueMs + lateDriftMs
      next.callback()
      return true
    }
  }
}

type HookEffectSlot = {
  deps: readonly unknown[]
  cleanup?: () => void
}

function createHookRunner<Props, Result>(
  renderFn: (
    props: Props,
    hooks: {
      useState: <T>(initial: T | (() => T)) => [T, (value: T | ((prev: T) => T)) => void]
      useEffect: (setup: () => void | (() => void), deps: readonly unknown[]) => void
    }
  ) => Result,
  initialProps: Props
): {
  read: () => Result
  rerender: (nextProps?: Props) => Result
  unmount: () => void
  renderCount: () => number
} {
  const stateSlots: unknown[] = []
  const effectSlots: Array<HookEffectSlot | undefined> = []
  let currentProps = initialProps
  let latestResult!: Result
  let renders = 0
  let mounted = true

  const executeRender = (): Result => {
    let stateCursor = 0
    let effectCursor = 0
    const pendingEffects: Array<() => void> = []
    renders += 1

    const hooks = {
      useState<T>(initial: T | (() => T)): [T, (value: T | ((prev: T) => T)) => void] {
        const idx = stateCursor++
        if (!(idx in stateSlots)) {
          stateSlots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
        }
        const setState = (next: T | ((prev: T) => T)): void => {
          if (!mounted) return
          const prev = stateSlots[idx] as T
          const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next
          if (Object.is(prev, resolved)) return
          stateSlots[idx] = resolved
          executeRender()
        }
        return [stateSlots[idx] as T, setState]
      },
      useEffect(setup: () => void | (() => void), deps: readonly unknown[]): void {
        const idx = effectCursor++
        const prev = effectSlots[idx]
        if (
          prev &&
          prev.deps.length === deps.length &&
          prev.deps.every((val, i) => Object.is(val, deps[i]))
        ) {
          return
        }
        pendingEffects.push(() => {
          prev?.cleanup?.()
          if (!mounted) return
          const cleanup = setup()
          effectSlots[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
        })
      }
    }

    latestResult = renderFn(currentProps, hooks)
    for (const runEffect of pendingEffects) runEffect()
    return latestResult
  }

  executeRender()

  return {
    read: () => latestResult,
    rerender(nextProps) {
      if (nextProps !== undefined) currentProps = nextProps
      return executeRender()
    },
    unmount() {
      mounted = false
      for (const slot of effectSlots) slot?.cleanup?.()
    },
    renderCount: () => renders
  }
}

test('nextWallClockTickDelayMs aligns ticks to the next second boundary plus 12ms padding', () => {
  assert.equal(nextWallClockTickDelayMs(10_000), 1_012)
  assert.equal(nextWallClockTickDelayMs(10_250), 762)
  assert.equal(nextWallClockTickDelayMs(11_012), 1_000)
  assert.equal(nextWallClockTickDelayMs(11_999), 13)
})

test('createWallClockTicker shares one timer across 10 subscribers in lockstep and self-corrects drift', () => {
  const harness = createFakeTimerHarness(10_350)
  const observed: number[][] = Array.from({ length: 10 }, () => [])
  const unsubscribes = observed.map((bucket, index) => {
    // Stagger subscriptions within the same second to verify they still share a single timer.
    harness.setNowMs(10_350 + index * 20)
    return harness.ticker.subscribe((nowMs) => bucket.push(nowMs))
  })

  assert.equal(harness.ticker.subscriberCount(), 10)
  assert.equal(
    harness.activeTimerCount(),
    1,
    '10 active subscribers must share a single setTimeout'
  )
  assert.equal(
    harness.lastScheduledDelayMs(),
    662,
    'first subscriber at 10_350 schedules for 11_012'
  )

  // Tick 1: fires on time at 11_012.
  assert.equal(harness.advanceToNextTimer(0), true)
  assert.equal(harness.getNowMs(), 11_012)
  for (const bucket of observed) {
    assert.equal(bucket.at(-1), 11_012, 'all 10 subscribers receive identical tick timestamp')
  }
  assert.equal(harness.lastScheduledDelayMs(), 1_000)

  // Tick 2: main thread stalls by 288ms (fires at 12_300 instead of 12_012).
  assert.equal(harness.advanceToNextTimer(288), true)
  assert.equal(harness.getNowMs(), 12_300)
  assert.equal(
    harness.lastScheduledDelayMs(),
    712,
    'drifted tick re-aligns next timeout back to 13_012 instead of drifting to 13_300'
  )

  // Tick 3: lands right back on 13_012 without skipping whole displayed seconds.
  assert.equal(harness.advanceToNextTimer(0), true)
  assert.equal(harness.getNowMs(), 13_012)
  for (const bucket of observed) {
    assert.deepEqual(bucket.slice(1), [11_012, 12_300, 13_012])
  }

  // Unsubscribing 9 of 10 keeps the shared timer alive; unsubscribing the 10th clears it immediately.
  for (let i = 0; i < 9; i++) unsubscribes[i]!()
  assert.equal(harness.ticker.subscriberCount(), 1)
  assert.equal(harness.activeTimerCount(), 1)

  unsubscribes[9]!()
  assert.equal(harness.ticker.subscriberCount(), 0)
  assert.equal(harness.activeTimerCount(), 0, 'no idle timer remains when last subscriber exits')
})

test('StepHeader ticks every second while launching/running and freezes when step finishes', () => {
  setUiLanguage('zh-CN')
  const baseMs = Date.parse('2026-12-03T10:00:00.000Z')
  const harness = createFakeTimerHarness(baseMs + 200)

  // Compile wallClockTicker + PlanStepRow StepHeader against controlled hooks so useEffect runs in Node.
  const tickerCode = ts.transpileModule(
    readFileSync(resolve('src/renderer/src/lib/wallClockTicker.ts'), 'utf8'),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }
  ).outputText
  const rowCode = ts.transpileModule(
    readFileSync(resolve('src/renderer/src/features/plan/components/PlanStepRow.tsx'), 'utf8'),
    {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX
      }
    }
  ).outputText

  const baseStep: PlanRunTimelineStepSnapshot = {
    id: 'step-1',
    title: 'Align reads',
    dependsOn: [],
    status: 'launching',
    attempts: 1,
    startedAt: '2026-12-03T10:00:00.000Z',
    missingInputs: []
  }

  const runner = createHookRunner((step: PlanRunTimelineStepSnapshot, hooks) => {
    const tickerModule: { exports: Record<string, unknown> } = { exports: {} }
    new Function('require', 'module', 'exports', tickerCode)(
      (specifier: string) => {
        if (specifier === 'react') return hooks
        throw new Error(`Unexpected import: ${specifier}`)
      },
      tickerModule,
      tickerModule.exports
    )
    const rowModule: { exports: Record<string, unknown> } = { exports: {} }
    new Function('require', 'module', 'exports', rowCode)(
      (specifier: string) => {
        if (specifier === 'react')
          return {
            ...hooks,
            memo: <T>(component: T): T => component,
            useRef: () => ({ current: null })
          }
        if (specifier === 'react/jsx-runtime') return jsxRuntime
        if (specifier === '@mui/material') {
          return {
            Box: 'div',
            Stack: 'div',
            Typography: ({ children }: { children?: unknown }) =>
              jsxRuntime.jsx('span', { children })
          }
        }
        if (specifier.endsWith('/wallClockTicker')) return tickerModule.exports
        if (specifier.endsWith('/agentRunsOverview')) return { formatAgentDuration }
        if (specifier.endsWith('/planCopy')) return { planCopy }
        if (specifier.endsWith('/planRunView')) {
          return {
            isPlanStepExpandable: () => false,
            planStepActions: () => [],
            planStepDurationMs
          }
        }
        return new Proxy({}, { get: () => () => null })
      },
      rowModule,
      rowModule.exports
    )
    const CompiledStepHeader = rowModule.exports.StepHeader as typeof StepHeader
    const element = CompiledStepHeader({ step, ticker: harness.ticker })
    return renderToStaticMarkup(element)
  }, baseStep)

  // At t = +200ms while launching: formatAgentDuration(200) => "1 秒"
  assert.match(runner.read(), /1 秒/)
  assert.equal(harness.ticker.subscriberCount(), 1)

  // Advance across 1s, 2s, 3s boundaries while launching -> running without re-rendering parent!
  harness.advanceToNextTimer() // +1_012ms
  assert.match(runner.read(), /1 秒/)
  harness.advanceToNextTimer() // +2_012ms
  assert.match(runner.read(), /2 秒/)

  // Transition launching -> running with same startedAt: continues smoothly to 3s, 4s!
  runner.rerender({ ...baseStep, status: 'running' })
  harness.advanceToNextTimer() // +3_012ms
  assert.match(runner.read(), /3 秒/)
  harness.advanceToNextTimer() // +4_012ms
  assert.match(runner.read(), /4 秒/)

  // Also verify real SSR renderToStaticMarkup on exported StepHeader directly:
  const ssrMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(StepHeader, {
        step: { ...baseStep, status: 'running' },
        ticker: harness.ticker
      })
    )
  )
  assert.match(ssrMarkup, /4 秒/)

  // Finish step at 4.0s: unsubscribes from ticker and freezes duration even as clock advances.
  runner.rerender({
    ...baseStep,
    status: 'done',
    finishedAt: '2026-12-03T10:00:04.000Z'
  })
  assert.equal(harness.ticker.subscriberCount(), 0)
  assert.equal(harness.activeTimerCount(), 0)
  assert.match(runner.read(), /4 秒/)

  harness.setNowMs(baseMs + 60_000)
  assert.match(runner.read(), /4 秒/)
  runner.unmount()
})

test('BackgroundJobsStore ticks nowMs every 1s even while slow IPC/SSH polling is in flight', async () => {
  setUiLanguage('zh-CN')
  const startedAt = '2026-12-03T10:00:00.000Z'
  const baseMs = Date.parse(startedAt)
  const harness = createFakeTimerHarness(baseMs + 100)

  let activeAgents: BackgroundAgentJob[] = [
    {
      agentSessionId: 'runtime-1',
      agentRunId: 'agent-1',
      sessionId: 'session-1',
      sessionPath: 'phi-session:session-1',
      sessionTitle: 'Remote RNA-seq',
      agentName: 'Wrapper',
      task: 'Run remote alignment',
      state: 'running',
      background: true,
      startedAt
    }
  ]

  const pendingShellPoll: { resolve?: (jobs: BackgroundShellJob[]) => void } = {}
  let stallShellPoll = false
  let pollCallback: (() => void) | undefined
  let pollCleared = false

  const fakeApi = {
    readBackgroundJobHistory: async () => null,
    writeBackgroundJobHistory: async () => undefined,
    listAgentJobs: async () => activeAgents,
    listShellJobs: () =>
      stallShellPoll
        ? new Promise<BackgroundShellJob[]>((resolvePromise) => {
            pendingShellPoll.resolve = resolvePromise
          })
        : Promise.resolve([]),
    listWrapperRuns: async () => []
  } as unknown as Window['api']

  const store = new BackgroundJobsStore({
    ticker: harness.ticker,
    getApi: () => fakeApi,
    setInterval: (cb) => {
      pollCallback = cb
      return 99 as unknown as ReturnType<typeof globalThis.setInterval>
    },
    clearInterval: () => {
      pollCleared = true
    }
  })

  const observedDurations: string[] = []
  const unsubscribe = store.subscribe(() => {
    const snap = store.getSnapshot()
    const item = snap.jobs.active[0]
    if (!item) return
    const durationField = jobDetailFields(item, snap.nowMs).find((f) => f.label === '耗时')
    if (durationField) observedDurations.push(durationField.value)
  })

  // Wait for initial refresh() to publish active job.
  await new Promise((resolvePromise) => setImmediate(resolvePromise))
  assert.equal(store.getSnapshot().jobs.active.length, 1)
  assert.equal(harness.ticker.subscriberCount(), 1, 'store subscribes to 1s ticker when active')

  // Simulate a slow 5-second remote SSH poll during the 2s interval refresh!
  stallShellPoll = true
  pollCallback?.()

  // While refresh() is blocked waiting on SSH, the 1s wall-clock ticker still advances smoothly!
  harness.advanceToNextTimer() // 1_012ms -> 1 秒
  harness.advanceToNextTimer() // 2_012ms -> 2 秒
  harness.advanceToNextTimer() // 3_012ms -> 3 秒
  harness.advanceToNextTimer() // 4_012ms -> 4 秒
  harness.advanceToNextTimer() // 5_012ms -> 5 秒

  assert.deepEqual(observedDurations.slice(-5), ['1 秒', '2 秒', '3 秒', '4 秒', '5 秒'])

  // Verify BackgroundJobDetail renders the live 5s duration cleanly from store snapshot.
  const activeItem = store.getSnapshot().jobs.active[0]!
  const detailMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(BackgroundJobDetail, {
        item: activeItem,
        nowMs: store.getSnapshot().nowMs,
        busy: false,
        onBack: () => undefined,
        onStop: () => undefined,
        onOpenSession: () => undefined
      })
    )
  )
  assert.match(detailMarkup, /5 秒/)

  // Finish the stalled SSH poll and mark the job done -> 1s ticker unsubscribes immediately!
  activeAgents = [
    {
      ...activeAgents[0]!,
      state: 'done',
      completedAt: '2026-12-03T10:00:05.000Z'
    }
  ]
  stallShellPoll = false
  pendingShellPoll.resolve?.([])
  await new Promise((resolvePromise) => setImmediate(resolvePromise))
  await store.refresh()

  assert.equal(store.getSnapshot().jobs.active.length, 0)
  assert.equal(
    harness.ticker.subscriberCount(),
    0,
    'store unsubscribes from 1s ticker as soon as active jobs finish'
  )
  assert.equal(harness.activeTimerCount(), 0)

  unsubscribe()
  assert.equal(pollCleared, true)
})

test('all live elapsed timers in renderer use shared useWallClockNow instead of unaligned 1s setInterval', () => {
  const files = [
    'src/renderer/src/features/plan/components/PlanStepRow.tsx',
    'src/renderer/src/features/chat/hooks/useAgentRunStatus.ts',
    'src/renderer/src/components/chat/AgentRunsOverview.tsx',
    'src/renderer/src/components/chat/ChatProcessingGroup.tsx',
    'src/renderer/src/features/jobs/components/ConnectorJobDetailDialog.tsx',
    'src/renderer/src/components/session-sidebar/SessionRow.tsx'
  ]
  for (const file of files) {
    const source = readFileSync(resolve(file), 'utf8')
    assert.match(source, /\buseWallClockNow\b/, `${file} should subscribe to useWallClockNow`)
    assert.doesNotMatch(
      source,
      /setInterval\([^)]*1000\)/,
      `${file} should not use unaligned 1000ms setInterval`
    )
  }
  const sidebarSource = readFileSync(
    resolve('src/renderer/src/components/SessionSidebar.tsx'),
    'utf8'
  )
  assert.doesNotMatch(
    sidebarSource,
    /\buseWallClockNow\b|setInterval\([^)]*1000\)/,
    'SessionSidebar should delegate 1Hz live elapsed ticks to hovered SessionRow tooltips instead of re-rendering the entire sidebar every second'
  )
})

test('BackgroundJobsStore.subscribeData stays idle on 1Hz ticks and starts no ticker until a clock-aware subscriber attaches', async () => {
  const startedAt = '2026-12-03T10:00:00.000Z'
  const harness = createFakeTimerHarness(Date.parse(startedAt) + 100)
  const activeAgents: BackgroundAgentJob[] = [
    {
      agentSessionId: 'runtime-1',
      agentRunId: 'agent-1',
      sessionId: 'session-1',
      sessionPath: 'phi-session:session-1',
      sessionTitle: 'Background job',
      agentName: 'Wrapper',
      task: 'Run job',
      state: 'running',
      background: true,
      startedAt
    }
  ]
  const fakeApi = {
    readBackgroundJobHistory: async () => null,
    writeBackgroundJobHistory: async () => undefined,
    listAgentJobs: async () => activeAgents,
    listShellJobs: async () => [],
    listWrapperRuns: async () => []
  } as unknown as Window['api']

  const store = new BackgroundJobsStore({
    ticker: harness.ticker,
    getApi: () => fakeApi,
    setInterval: () => 1 as unknown as ReturnType<typeof globalThis.setInterval>,
    clearInterval: () => undefined
  })

  let dataNotifications = 0
  const unsubData = store.subscribeData(() => {
    dataNotifications += 1
  })
  await new Promise((resolvePromise) => setImmediate(resolvePromise))

  assert.equal(store.getSnapshot().jobs.active.length, 1)
  assert.equal(harness.ticker.subscriberCount(), 0, 'data-only subscribers must not arm 1Hz ticker')
  assert.equal(harness.activeTimerCount(), 0)

  const notificationsBeforeTick = dataNotifications
  let clockNotifications = 0
  const unsubClock = store.subscribe(() => {
    clockNotifications += 1
  })
  assert.equal(harness.ticker.subscriberCount(), 1, 'clock-aware subscriber arms 1Hz ticker')

  harness.advanceToNextTimer()
  harness.advanceToNextTimer()
  assert.equal(clockNotifications, 2)
  assert.equal(
    dataNotifications,
    notificationsBeforeTick,
    '1Hz wall-clock ticks must not wake data-only subscribers'
  )

  unsubClock()
  assert.equal(harness.ticker.subscriberCount(), 0, 'closing panel stops 1Hz ticker immediately')
  unsubData()
})

test('SubagentSessionView and AgentExecutionCard isolate 1Hz elapsed ticks from parent status state', () => {
  const subagentView = readFileSync(
    resolve('src/renderer/src/features/chat/SubagentSessionView.tsx'),
    'utf8'
  )
  const agentCard = readFileSync(
    resolve('src/renderer/src/features/chat/components/AgentExecutionCard.tsx'),
    'utf8'
  )

  assert.match(subagentView, /\buseAgentRunState\b/)
  assert.match(subagentView, /\buseAgentRunElapsed\b/)
  assert.doesNotMatch(
    subagentView,
    /\buseAgentRunStatus\s*\(/,
    'SubagentSessionView must not subscribe to 1Hz useAgentRunStatus at the parent level'
  )
  assert.match(agentCard, /\buseAgentRunState\b/)
  assert.match(agentCard, /\buseAgentRunElapsed\b/)
  assert.doesNotMatch(
    agentCard,
    /\buseAgentRunStatus\s*\(/,
    'AgentExecutionCard must delegate 1Hz elapsed ticks to its leaf component'
  )
})

test('ChatProcessingGroup, AgentRunsOverview, and ConnectorJobDetailDialog isolate 1Hz ticks to leaf components', () => {
  const processingGroup = readFileSync(
    resolve('src/renderer/src/components/chat/ChatProcessingGroup.tsx'),
    'utf8'
  )
  const processingParentBody = processingGroup.slice(
    processingGroup.indexOf('export const ChatProcessingGroup')
  )
  assert.doesNotMatch(
    processingParentBody,
    /\buseWallClockNow\s*\(/,
    'ChatProcessingGroup must delegate 1Hz elapsed ticks to ProcessingGroupSummaryText'
  )
  assert.match(processingGroup, /const ProcessingGroupSummaryText = memo\(/)

  const agentRunsOverview = readFileSync(
    resolve('src/renderer/src/components/chat/AgentRunsOverview.tsx'),
    'utf8'
  )
  const listContentBody = agentRunsOverview.slice(
    agentRunsOverview.indexOf('export function AgentRunsListContent')
  )
  assert.doesNotMatch(
    listContentBody,
    /\buseWallClockNow\s*\(/,
    'AgentRunsListContent must delegate 1Hz elapsed ticks to AgentRunDetailLine'
  )
  assert.match(agentRunsOverview, /const AgentRunDetailLine = memo\(/)
  assert.match(agentRunsOverview, /\[open,\s*wrapperRunIdsKey\]/)

  const connectorDialog = readFileSync(
    resolve('src/renderer/src/features/jobs/components/ConnectorJobDetailDialog.tsx'),
    'utf8'
  )
  const dialogBody = connectorDialog.slice(
    connectorDialog.indexOf('export function ConnectorJobDetailDialog')
  )
  assert.doesNotMatch(
    dialogBody,
    /\buseWallClockNow\s*\(/,
    'ConnectorJobDetailDialog must delegate 1Hz elapsed ticks to ConnectorJobDurationField'
  )
  assert.match(connectorDialog, /const ConnectorJobDurationField = memo\(/)
})
