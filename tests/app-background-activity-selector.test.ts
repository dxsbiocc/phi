import assert from 'node:assert/strict'
import test from 'node:test'
import {
  getSessionHasBackgroundActivity,
  refreshBackgroundJobs
} from '../src/renderer/src/features/jobs/hooks/useBackgroundJobsData'
import type { BackgroundAgentJob } from '../src/shared/backgroundJobTypes'

function job(sessionId: string): BackgroundAgentJob {
  return {
    agentSessionId: `agent-session:${sessionId}`,
    agentRunId: `agent-run:${sessionId}`,
    sessionId,
    sessionPath: `phi-session:${sessionId}`,
    sessionTitle: sessionId,
    agentName: 'Researcher',
    task: 'Background work',
    state: 'running',
    background: true,
    startedAt: '2026-12-04T10:00:00.000Z'
  }
}

test('the shell background selector observes only the selected session across actual shared job refreshes', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  let jobs: BackgroundAgentJob[] = []
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { api: { listAgentJobs: async () => jobs } }
  })
  const active = { phiSessionId: 'active' }
  try {
    await refreshBackgroundJobs()
    assert.equal(getSessionHasBackgroundActivity(active), false)
    jobs = [job('other'), job('other-2')]
    await refreshBackgroundJobs()
    assert.equal(getSessionHasBackgroundActivity(active), false)
    jobs = [job('other'), job('active')]
    await refreshBackgroundJobs()
    assert.equal(getSessionHasBackgroundActivity(active), true)
    assert.equal(getSessionHasBackgroundActivity({ path: 'phi-session:active' }), true)
    jobs = [job('active'), job('other-3')]
    await refreshBackgroundJobs()
    assert.equal(getSessionHasBackgroundActivity(active), true)
    jobs = [{ ...job('active'), state: 'done' }, job('other-3')]
    await refreshBackgroundJobs()
    assert.equal(getSessionHasBackgroundActivity(active), false)
    assert.equal(getSessionHasBackgroundActivity({}), false)
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})
