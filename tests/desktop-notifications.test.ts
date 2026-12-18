import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createDesktopNotificationController,
  type DesktopNotificationPayload
} from '../src/main/desktop-notifications'
import type { AgentRunFinishedEvent } from '../src/shared/agentRunNotice'
import type { WrapperRunFinishedEvent } from '../src/shared/wrapperRunNotice'
import type { StoredSessionEvent } from '../src/main/agent/session/session-store'
import type { UiLanguage } from '../src/shared/uiLanguage'

function createHarness(
  overrides: Partial<{
    focused: boolean
    language: UiLanguage
    runningSessions: Set<string>
    pendingApprovals: Set<string>
    pendingWakeups: Set<string>
    unfinishedPlans: Set<string>
    sessions: Record<string, { projectId: string | null; title?: string }>
    projects: Record<string, string>
  }> = {}
): {
  controller: ReturnType<typeof createDesktopNotificationController>
  notifications: DesktopNotificationPayload[]
  setFocused: (next: boolean) => void
  setLanguage: (next: UiLanguage) => void
  runningSessions: Set<string>
  pendingApprovals: Set<string>
  pendingWakeups: Set<string>
  unfinishedPlans: Set<string>
} {
  const notifications: DesktopNotificationPayload[] = []
  let focused = overrides.focused ?? false
  let language: UiLanguage = overrides.language ?? 'zh-CN'
  const runningSessions = overrides.runningSessions ?? new Set<string>()
  const pendingApprovals = overrides.pendingApprovals ?? new Set<string>()
  const pendingWakeups = overrides.pendingWakeups ?? new Set<string>()
  const unfinishedPlans = overrides.unfinishedPlans ?? new Set<string>()
  const sessions = overrides.sessions ?? {
    'session-1': { projectId: 'proj-1', title: 'Proteomics GAHT analysis' },
    'session-ordinary': { projectId: null, title: 'Quick question' }
  }
  const projects = overrides.projects ?? { 'proj-1': 'da-13-1' }

  const controller = createDesktopNotificationController({
    isAppFocused: () => focused,
    getUiLanguage: () => language,
    findSession: (id) => sessions[id] ?? null,
    getProjectName: (id) => projects[id],
    isSessionRunning: (id) => runningSessions.has(id),
    hasPendingApproval: (id) => pendingApprovals.has(id),
    hasPendingWakeup: (id) => pendingWakeups.has(id),
    hasUnfinishedPlan: (id) => unfinishedPlans.has(id),
    showOsNotification: (payload) => notifications.push(payload)
  })

  return {
    controller,
    notifications,
    setFocused: (next: boolean) => {
      focused = next
    },
    setLanguage: (next: UiLanguage) => {
      language = next
    },
    runningSessions,
    pendingApprovals,
    pendingWakeups,
    unfinishedPlans
  }
}

function event(type: string, extra: Record<string, unknown> = {}): StoredSessionEvent {
  return {
    eventId: 'evt-1',
    sessionId: 'session-1',
    type,
    createdAt: '2026-12-11T08:00:00.000Z',
    ...extra
  } as StoredSessionEvent
}

test('approval_requested notifies clearly with action details, no Run ID, and deduplicates approvalId', () => {
  const h = createHarness()
  const req = event('approval_requested', {
    approvalId: 'appr-1',
    toolName: 'bash',
    summary: 'rm -rf results/tmp && python run.py'
  })

  h.controller.notifySessionEvent('session-1', req)
  h.controller.notifySessionEvent('session-1', req)

  assert.equal(h.notifications.length, 1)
  assert.equal(h.notifications[0].title, 'da-13-1 · 需要批准')
  assert.equal(
    h.notifications[0].body,
    'bash: rm -rf results/tmp && python run.py\nProteomics GAHT analysis'
  )
  assert.equal(h.notifications[0].sessionId, 'session-1')
  assert.doesNotMatch(h.notifications[0].body, /Run ID|运行编号|appr-1/)
})

test('input_requested notifies in English and Chinese and follows live language', () => {
  const h = createHarness({ language: 'en' })
  h.controller.notifySessionEvent(
    'session-1',
    event('input_requested', {
      interactionId: 'int-1',
      message: 'Choose which statistical contrast to run'
    })
  )
  assert.equal(h.notifications.length, 1)
  assert.equal(h.notifications[0].title, 'da-13-1 · Input needed')
  assert.match(h.notifications[0].body, /Choose which statistical contrast to run/)

  h.setLanguage('zh-CN')
  h.controller.notifySessionEvent(
    'session-ordinary',
    event('input_requested', {
      interactionId: 'int-2',
      message: '是否继续安装依赖？'
    })
  )
  assert.equal(h.notifications.length, 2)
  assert.equal(h.notifications[1].title, 'Quick question · 需要确认')
  assert.equal(h.notifications[1].body, '是否继续安装依赖？')
})

test('run_completed notifies only when truly settled (not pending approval or wakeup) and omits Run ID', () => {
  const h = createHarness()

  // Suppressed while a background approval is still pending
  h.pendingApprovals.add('session-1')
  h.controller.notifySessionEvent('session-1', event('run_completed', { durationMs: 125_000 }))
  assert.equal(h.notifications.length, 0)

  // Suppressed while a continuation wakeup is already queued
  h.pendingApprovals.clear()
  h.pendingWakeups.add('session-1')
  h.controller.notifySessionEvent('session-1', event('run_completed', { durationMs: 125_000 }))
  assert.equal(h.notifications.length, 0)

  // Delivered when settled and app is unfocused
  h.pendingWakeups.clear()
  h.controller.notifySessionEvent('session-1', event('run_completed', { durationMs: 125_000 }))
  assert.equal(h.notifications.length, 1)
  assert.equal(h.notifications[0].title, 'da-13-1 · 执行完成')
  assert.equal(h.notifications[0].body, 'Proteomics GAHT analysis · 用时 2 分 5 秒')
  assert.equal(h.notifications[0].sessionId, 'session-1')
  assert.doesNotMatch(h.notifications[0].body, /Run ID|运行编号/)
})

test('run_failed includes concise failure reason and run_interrupted does not notify', () => {
  const h = createHarness({ language: 'en' })
  h.controller.notifySessionEvent(
    'session-1',
    event('run_failed', {
      durationMs: 42_000,
      errorMessage: 'API rate limit exceeded\nRetry after 60s'
    })
  )
  h.controller.notifySessionEvent('session-1', event('run_interrupted', { durationMs: 10_000 }))

  assert.equal(h.notifications.length, 1)
  assert.equal(h.notifications[0].title, 'da-13-1 · Failed')
  assert.equal(
    h.notifications[0].body,
    'API rate limit exceeded Retry after 60s\nProteomics GAHT analysis · Elapsed 42 s'
  )
})

test('focused app suppresses all desktop notifications', () => {
  const h = createHarness({ focused: true })
  h.controller.notifySessionEvent(
    'session-1',
    event('approval_requested', { approvalId: 'a1', toolName: 'bash', summary: 'ls' })
  )
  h.controller.notifySessionEvent('session-1', event('run_completed', { durationMs: 5_000 }))
  h.controller.notifySessionEvent(
    'session-1',
    event('run_failed', { durationMs: 5_000, errorMessage: 'boom' })
  )
  assert.equal(h.notifications.length, 0)
})

test('background subagent completion is suppressed while parent session is running or waking up', () => {
  const h = createHarness({ runningSessions: new Set(['session-1']) })
  const finished: AgentRunFinishedEvent = {
    type: 'agent_run_finished',
    agentRunId: 'run_2',
    agent: 'ScientificAudit',
    state: 'done',
    task: 'Read ./instruction.md in the current working directory ### ...',
    elapsedSeconds: 239
  }

  // Parent session still running -> do not mislead user with "completed"
  h.controller.notifyBackgroundAgentFinished(finished, {
    phiSessionId: 'session-1',
    cwd: '/repo'
  })
  assert.equal(h.notifications.length, 0)

  // Parent session idle, but wakeup is queued -> still suppress
  h.runningSessions.clear()
  h.pendingWakeups.add('session-1')
  h.controller.notifyBackgroundAgentFinished(finished, {
    phiSessionId: 'session-1',
    cwd: '/repo'
  })
  assert.equal(h.notifications.length, 0)

  // Truly standalone / unwoken failure -> notify cleanly with error reason and no Run ID
  h.pendingWakeups.clear()
  h.controller.notifyBackgroundAgentFinished(
    { ...finished, state: 'error', error: 'Model quota exhausted' },
    { phiSessionId: 'session-1', cwd: '/repo' }
  )
  assert.equal(h.notifications.length, 1)
  assert.equal(h.notifications[0].title, 'da-13-1 · ScientificAudit 执行失败')
  assert.match(h.notifications[0].body, /Model quota exhausted/)
  assert.doesNotMatch(h.notifications[0].body, /run_2|Run ID|运行编号/)
})

test('background wrapper completion is suppressed when parent session continues and omits Run ID otherwise', () => {
  const h = createHarness({ pendingWakeups: new Set(['session-1']) })
  const wrapperEvent: WrapperRunFinishedEvent = {
    type: 'wrapper_run_finished',
    wrapperRunId: 'wrun_123',
    wrapperId: 'nf-core/modules/fastqc',
    state: 'failed',
    exitCode: 137,
    outDir: '/tmp/out',
    elapsedSeconds: 95,
    failureSummary: 'Container killed (OOM)'
  }

  h.controller.notifyBackgroundWrapperFinished(wrapperEvent, {
    phiSessionId: 'session-1',
    cwd: '/repo'
  })
  assert.equal(h.notifications.length, 0)

  h.pendingWakeups.clear()
  h.controller.notifyBackgroundWrapperFinished(wrapperEvent, {
    phiSessionId: 'session-1',
    cwd: '/repo'
  })
  assert.equal(h.notifications.length, 1)
  assert.equal(h.notifications[0].title, 'da-13-1 · nf-core/modules/fastqc 执行失败')
  assert.match(h.notifications[0].body, /Container killed \(OOM\)/)
  assert.doesNotMatch(h.notifications[0].body, /wrun_123|Run ID|运行编号/)
})

test('unfinished plan suppresses premature completion notices while still alerting approvals and failures', () => {
  const h = createHarness({ unfinishedPlans: new Set(['session-1']) })

  h.controller.notifySessionEvent('session-1', event('run_completed', { durationMs: 60_000 }))
  h.controller.notifyBackgroundAgentFinished(
    {
      type: 'agent_run_finished',
      agentRunId: 'run_3',
      agent: 'ScientificAudit',
      state: 'done',
      task: 'audit results',
      elapsedSeconds: 120
    },
    { phiSessionId: 'session-1', cwd: '/repo' }
  )
  assert.equal(h.notifications.length, 0)

  h.controller.notifySessionEvent(
    'session-1',
    event('approval_requested', { approvalId: 'appr-plan', toolName: 'bash', summary: 'pytest' })
  )
  assert.equal(h.notifications.length, 1)
  assert.equal(h.notifications[0].title, 'da-13-1 · 需要批准')
})

test('dependency failures inside notification lookup never throw into session settlement', () => {
  const controller = createDesktopNotificationController({
    isAppFocused: () => false,
    getUiLanguage: () => {
      throw new Error('corrupted settings')
    },
    findSession: () => {
      throw new Error('disk unreadable')
    },
    getProjectName: () => undefined,
    isSessionRunning: () => false,
    hasPendingApproval: () => false,
    hasPendingWakeup: () => false,
    showOsNotification: () => undefined
  })

  assert.doesNotThrow(() => {
    controller.notifySessionEvent('session-1', event('run_completed', { durationMs: 5_000 }))
    controller.notifyBackgroundAgentFinished(
      {
        type: 'agent_run_finished',
        agentRunId: 'run_4',
        agent: 'Wrapper',
        state: 'done',
        task: 'task',
        elapsedSeconds: 5
      },
      { phiSessionId: 'session-1', cwd: '/repo' }
    )
  })
})

test('approval_requested notifications format capability_install and find_skills with module-specific labels', () => {
  const h = createHarness({ language: 'zh-CN' })
  h.controller.notifySessionEvent(
    'session-1',
    event('approval_requested', {
      approvalId: 'appr-cap-1',
      toolName: 'capability_install',
      summary: 'Install Plugin: mendelian-randomization @ 1.0.0',
      capabilityInstall: { kind: 'plugin', action: 'install' }
    })
  )
  assert.equal(h.notifications.length, 1)
  assert.match(h.notifications[0].body, /^安装插件: Install Plugin: mendelian-randomization/)
  assert.doesNotMatch(h.notifications[0].body, /capability_install/)

  h.setLanguage('en')
  h.controller.notifySessionEvent(
    'session-1',
    event('approval_requested', {
      approvalId: 'appr-cap-2',
      toolName: 'capability_install',
      summary: 'Enable Skill: scanpy @ 1.0.0',
      capabilityInstall: { kind: 'skill', action: 'enable' }
    })
  )
  assert.equal(h.notifications.length, 2)
  assert.match(h.notifications[1].body, /^Enable Skill: scanpy @ 1\.0\.0/)
  assert.doesNotMatch(h.notifications[1].body, /capability_install/)

  h.controller.notifySessionEvent(
    'session-1',
    event('approval_requested', {
      approvalId: 'appr-find-1',
      toolName: 'find_skills',
      summary: 'search query: scanpy'
    })
  )
  assert.equal(h.notifications.length, 3)
  assert.match(h.notifications[2].body, /^Search external skills \(unverified\): search query/)
  assert.doesNotMatch(h.notifications[2].body, /find_skills/)
})
