import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import type { MissingToolPrompt } from '../src/shared/agentInteractionTypes'
import {
  resolveAgentUserInteraction,
  waitForAgentUserInteraction
} from '../src/main/agent/user-interaction'

function fakeWindow(): { window: never; sent: unknown[] } {
  const sent: unknown[] = []
  const webContents = Object.assign(new EventEmitter(), {
    id: 7,
    isDestroyed: () => false,
    send: (_channel: string, payload: unknown) => sent.push(payload)
  })
  const window = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false })
  return { window: window as never, sent }
}

test('a missing-tool prompt reaches the window, so the dedicated card renders', async () => {
  const { window, sent } = fakeWindow()
  const missingTool: MissingToolPrompt = {
    runtimeSessionId: 'runtime-1',
    tool: { id: 'nextflow', label: 'Nextflow' },
    candidates: [{ path: '/data/envs/nextflow/bin/nextflow', source: 'conda' }]
  }
  const pending = waitForAgentUserInteraction(
    {
      requestId: 'r1',
      questions: [{ header: 'Tool', question: 'Nextflow is required', options: [] }],
      missingTool
    },
    window
  )
  assert.deepEqual((sent[0] as { missingTool?: unknown }).missingTool, missingTool)
  resolveAgentUserInteraction(
    'r1',
    {
      requestId: 'r1',
      answers: [],
      missingToolChoice: { action: 'candidate', path: '/data/envs/nextflow/bin/nextflow' }
    },
    false,
    7
  )
  const resolved = await pending
  assert.equal(resolved.cancelled, false)
  assert.deepEqual(resolved.missingToolChoice, {
    action: 'candidate',
    path: '/data/envs/nextflow/bin/nextflow'
  })
})

test('resolveAgentUserInteraction preserves missingToolChoice and mcpAuthChoice through IPC sanitization', async () => {
  const { window } = fakeWindow()

  const installPending = waitForAgentUserInteraction(
    {
      requestId: 'r-install',
      questions: [{ header: 'Tool', question: 'Nextflow is required', options: [] }]
    },
    window
  )
  resolveAgentUserInteraction(
    'r-install',
    {
      requestId: 'r-install',
      answers: [],
      missingToolChoice: { action: 'install', location: '/tmp/phi-envs' }
    },
    false,
    7
  )
  assert.deepEqual((await installPending).missingToolChoice, {
    action: 'install',
    location: '/tmp/phi-envs'
  })

  const mcpPending = waitForAgentUserInteraction(
    {
      requestId: 'r-mcp',
      questions: [{ header: 'Auth', question: 'Sign in', options: [] }]
    },
    window
  )
  resolveAgentUserInteraction(
    'r-mcp',
    {
      requestId: 'r-mcp',
      answers: [],
      mcpAuthChoice: { action: 'authenticated' }
    },
    false,
    7
  )
  assert.deepEqual((await mcpPending).mcpAuthChoice, { action: 'authenticated' })

  const injectedPathPending = waitForAgentUserInteraction(
    {
      requestId: 'r-bad-path',
      questions: [{ header: 'Tool', question: 'Nextflow is required', options: [] }]
    },
    window
  )
  resolveAgentUserInteraction(
    'r-bad-path',
    {
      requestId: 'r-bad-path',
      answers: [],
      missingToolChoice: { action: 'path', path: '/bad/path\nwhoami' }
    },
    false,
    7
  )
  assert.equal((await injectedPathPending).missingToolChoice, undefined)
})
