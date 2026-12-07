import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'

import {
  getCurrentContextUsage,
  type CurrentContextUsageOptions,
  type CurrentSessionPayload
} from '../src/main/agent/session/current-session-reads'

const execFileAsync = promisify(execFile)

const remoteSession: CurrentSessionPayload = {
  path: 'phi-session:remote',
  phiSessionId: 'remote',
  cwd: '/local/remote-anchor',
  displayCwd: '/remote/project',
  projectId: 'project',
  projectLocation: {
    kind: 'ssh',
    hostProfileId: 'host',
    remoteRoot: '/remote/project',
    canonicalRoot: '/remote/project'
  },
  sessionGeneration: 4,
  permissionMode: 'ask',
  workMode: 'direct',
  status: 'idle',
  unreadKind: null
}

function remoteUsageOptions(
  status: CurrentSessionPayload['status'],
  readUsage: () => Promise<{ tokens: number; contextWindow: number; percent: number } | null>,
  onResolve: () => void
): CurrentContextUsageOptions {
  const record = {
    promise: Promise.resolve({ session: { getContextUsage: readUsage } })
  }
  return {
    getCurrentPayload: () => ({ ...remoteSession, status }),
    getCurrentSessionKey: () => 'phi-session:remote',
    getCurrentSessionPath: () => 'phi-session:remote',
    getCurrentCwd: () => remoteSession.cwd,
    getCurrentPermissionMode: () => remoteSession.permissionMode,
    findPhiManifestForSession: () =>
      ({
        projectLocation: remoteSession.projectLocation,
        runtimeRef: {}
      }) as unknown as NonNullable<
        ReturnType<CurrentContextUsageOptions['findPhiManifestForSession']>
      >,
    runtimeSessionPathForSnapshot: () => undefined,
    getCurrentLifecycle: () => {
      onResolve()
      return { currentRecord: record, isCurrent: () => true } as unknown as ReturnType<
        CurrentContextUsageOptions['getCurrentLifecycle']
      >
    },
    getAgentSession: async () => {
      throw new Error('Remote usage must not create a runtime')
    }
  }
}

test('a running remote conversation reports unavailable usage without querying metadata', async () => {
  let resolutions = 0
  const options = remoteUsageOptions(
    'running',
    async () => {
      throw new Error('Metadata should not be queried during a run')
    },
    () => resolutions++
  )
  const result = await getCurrentContextUsage(options)
  assert.deepEqual(result, {
    sessionPath: remoteSession.path,
    phiSessionId: remoteSession.phiSessionId,
    sessionGeneration: remoteSession.sessionGeneration,
    usage: null
  })
  assert.equal(resolutions, 0)
})

test('remote context-usage failures surface to the caller', async () => {
  const broken = remoteUsageOptions(
    'idle',
    async () => {
      throw new Error('Remote metadata was corrupted')
    },
    () => undefined
  )
  await assert.rejects(getCurrentContextUsage(broken), /corrupted/)
})

test('a local kernel-backed session without runtimeSessionPath still queries context usage', async () => {
  const localPayload: CurrentSessionPayload = {
    path: 'phi-session:local-kernel',
    phiSessionId: 'local-kernel',
    cwd: '/tmp/workspace',
    displayCwd: '/tmp/workspace',
    sessionGeneration: 1,
    permissionMode: 'ask',
    workMode: 'auto',
    status: 'idle',
    unreadKind: null
  }
  const usage = { tokens: 12000, contextWindow: 128000, percent: 9.4 }
  const result = await getCurrentContextUsage({
    getCurrentPayload: () => localPayload,
    getCurrentSessionKey: () => 'phi-session:local-kernel',
    getCurrentSessionPath: () => 'phi-session:local-kernel',
    getCurrentCwd: () => localPayload.cwd,
    getCurrentPermissionMode: () => localPayload.permissionMode,
    findPhiManifestForSession: () =>
      ({
        kernelRuntimeRef: { host: { kind: 'local' }, sessionId: 'local-kernel' }
      }) as unknown as NonNullable<
        ReturnType<CurrentContextUsageOptions['findPhiManifestForSession']>
      >,
    runtimeSessionPathForSnapshot: () => undefined,
    getCurrentLifecycle: () =>
      ({ currentRecord: null, isCurrent: () => true }) as unknown as ReturnType<
        CurrentContextUsageOptions['getCurrentLifecycle']
      >,
    getAgentSession: async () =>
      ({
        session: { getContextUsage: async () => usage }
      }) as unknown as Awaited<ReturnType<CurrentContextUsageOptions['getAgentSession']>>
  })
  assert.deepEqual(result.usage, usage)
})

test('a busy kernel-backed SSH session returns live context usage during runs, approvals, and user input', async () => {
  const usage = { tokens: 185_400, contextWindow: 256_000, percent: 72.4 }
  for (const status of ['running', 'needs_approval', 'needs_input'] as const) {
    const record = {
      promise: Promise.resolve({ session: { getContextUsage: async () => usage } })
    }
    const result = await getCurrentContextUsage({
      getCurrentPayload: () => ({ ...remoteSession, status }),
      getCurrentSessionKey: () => 'phi-session:remote',
      getCurrentSessionPath: () => 'phi-session:remote',
      getCurrentCwd: () => remoteSession.cwd,
      getCurrentPermissionMode: () => remoteSession.permissionMode,
      findPhiManifestForSession: () =>
        ({
          projectLocation: remoteSession.projectLocation,
          kernelRuntimeRef: {
            kind: 'phi-kernel',
            version: 1,
            kernelSessionId: 'remote-kernel-session',
            host: { kind: 'ssh', hostProfileId: 'host', canonicalRoot: '/remote/project' }
          }
        }) as unknown as NonNullable<
          ReturnType<CurrentContextUsageOptions['findPhiManifestForSession']>
        >,
      runtimeSessionPathForSnapshot: () => undefined,
      getCurrentLifecycle: () =>
        ({ currentRecord: record, isCurrent: () => true }) as unknown as ReturnType<
          CurrentContextUsageOptions['getCurrentLifecycle']
        >,
      getAgentSession: async () => {
        throw new Error('Remote usage must not create a local runtime')
      }
    })
    assert.deepEqual(result.usage, usage, `expected live usage for status=${status}`)
  }
})

test('a disconnected kernel-backed SSH session returns null usage instead of rejecting', async () => {
  const record = {
    promise: Promise.resolve({
      session: {
        getContextUsage: async () => {
          throw new Error('SSH transport disconnected')
        }
      }
    })
  }
  const result = await getCurrentContextUsage({
    getCurrentPayload: () => ({ ...remoteSession, status: 'running' }),
    getCurrentSessionKey: () => 'phi-session:remote',
    getCurrentSessionPath: () => 'phi-session:remote',
    getCurrentCwd: () => remoteSession.cwd,
    getCurrentPermissionMode: () => remoteSession.permissionMode,
    findPhiManifestForSession: () =>
      ({
        projectLocation: remoteSession.projectLocation,
        kernelRuntimeRef: {
          kind: 'phi-kernel',
          version: 1,
          kernelSessionId: 'remote-kernel-session',
          host: { kind: 'ssh', hostProfileId: 'host', canonicalRoot: '/remote/project' }
        }
      }) as unknown as NonNullable<
        ReturnType<CurrentContextUsageOptions['findPhiManifestForSession']>
      >,
    runtimeSessionPathForSnapshot: () => undefined,
    getCurrentLifecycle: () =>
      ({ currentRecord: record, isCurrent: () => true }) as unknown as ReturnType<
        CurrentContextUsageOptions['getCurrentLifecycle']
      >,
    getAgentSession: async () => {
      throw new Error('Remote usage must not create a local runtime')
    }
  })
  assert.equal(result.usage, null)
})

test('a reopened kernel-backed SSH session restores persisted context usage before reconnecting', async () => {
  const savedUsage = {
    tokens: 91_000,
    contextWindow: 256_000,
    percent: 35.5,
    deferredMcpTokens: 0,
    categories: [
      { id: 'conversation' as const, tokens: 72_600 },
      { id: 'systemTools' as const, tokens: 10_200 },
      { id: 'systemContext' as const, tokens: 4_700 },
      { id: 'systemPrompt' as const, tokens: 3_254 },
      { id: 'skills' as const, tokens: 246 },
      { id: 'mcpTools' as const, tokens: 0 }
    ]
  }
  let storedUsage: typeof savedUsage | undefined
  let currentRecord: {
    promise: Promise<{ session: { getContextUsage: () => Promise<typeof savedUsage> } }>
  } | null = {
    promise: Promise.resolve({ session: { getContextUsage: async () => savedUsage } })
  }
  const options: CurrentContextUsageOptions = {
    getCurrentPayload: () => ({ ...remoteSession, status: 'idle' }),
    getCurrentSessionKey: () => 'phi-session:remote',
    getCurrentSessionPath: () => 'phi-session:remote',
    getCurrentCwd: () => remoteSession.cwd,
    getCurrentPermissionMode: () => remoteSession.permissionMode,
    findPhiManifestForSession: () =>
      ({
        sessionId: 'remote',
        projectLocation: remoteSession.projectLocation,
        kernelRuntimeRef: {
          kind: 'phi-kernel',
          version: 1,
          kernelSessionId: 'remote-kernel-session',
          host: { kind: 'ssh', hostProfileId: 'host', canonicalRoot: '/remote/project' }
        },
        ...(storedUsage ? { contextUsage: storedUsage } : {})
      }) as unknown as NonNullable<
        ReturnType<CurrentContextUsageOptions['findPhiManifestForSession']>
      >,
    runtimeSessionPathForSnapshot: () => undefined,
    getCurrentLifecycle: () =>
      ({ currentRecord, isCurrent: () => true }) as unknown as ReturnType<
        CurrentContextUsageOptions['getCurrentLifecycle']
      >,
    getAgentSession: async () => {
      throw new Error('Remote usage must not create a runtime')
    },
    persistContextUsage: (_phiSessionId, usage) => {
      storedUsage = usage as typeof savedUsage
    }
  }

  const live = await getCurrentContextUsage(options)
  assert.deepEqual(live.usage, savedUsage)
  assert.deepEqual(storedUsage, savedUsage)

  // Simulate app restart or reopening the conversation before the remote runtime attaches.
  currentRecord = null
  const reopened = await getCurrentContextUsage(options)
  assert.deepEqual(reopened.usage, savedUsage)
})

test('a local session falls back to persisted context usage when live query returns null or throws', async () => {
  const persistedUsage = {
    tokens: 45_000,
    contextWindow: 200_000,
    percent: 22.5,
    categories: [{ id: 'conversation' as const, tokens: 45_000 }]
  }
  const localPayload: CurrentSessionPayload = {
    path: 'phi-session:local-persisted',
    phiSessionId: 'local-persisted',
    cwd: '/tmp/workspace',
    displayCwd: '/tmp/workspace',
    sessionGeneration: 2,
    permissionMode: 'ask',
    workMode: 'auto',
    status: 'idle',
    unreadKind: null
  }
  const baseOptions = {
    getCurrentPayload: () => localPayload,
    getCurrentSessionKey: () => 'phi-session:local-persisted',
    getCurrentSessionPath: () => 'phi-session:local-persisted',
    getCurrentCwd: () => localPayload.cwd,
    getCurrentPermissionMode: () => localPayload.permissionMode,
    findPhiManifestForSession: () =>
      ({
        sessionId: 'local-persisted',
        kernelRuntimeRef: { host: { kind: 'local' }, sessionId: 'local-persisted' },
        contextUsage: persistedUsage
      }) as unknown as NonNullable<
        ReturnType<CurrentContextUsageOptions['findPhiManifestForSession']>
      >,
    runtimeSessionPathForSnapshot: () => undefined,
    getCurrentLifecycle: () =>
      ({ currentRecord: null, isCurrent: () => true }) as unknown as ReturnType<
        CurrentContextUsageOptions['getCurrentLifecycle']
      >
  }

  const whenNull = await getCurrentContextUsage({
    ...baseOptions,
    getAgentSession: async () =>
      ({
        session: { getContextUsage: async () => null }
      }) as unknown as Awaited<ReturnType<CurrentContextUsageOptions['getAgentSession']>>
  })
  assert.deepEqual(whenNull.usage, persistedUsage)

  const whenThrow = await getCurrentContextUsage({
    ...baseOptions,
    getAgentSession: async () => {
      throw new Error('Model provider temporarily unavailable')
    }
  })
  assert.deepEqual(whenThrow.usage, persistedUsage)
})

test('sessionContextUsage reflects in-flight streamMessage tokens and provider checkpoint usage mid-turn', async () => {
  const settingsUrl = pathToFileURL(
    join(process.cwd(), 'node_modules/@oh-my-pi/pi-coding-agent/src/config/settings.ts')
  ).href
  const runtimeUrl = pathToFileURL(
    join(process.cwd(), 'src/main/agent/engine/in-process/session-runtime.ts')
  ).href
  const stateUrl = pathToFileURL(
    join(process.cwd(), 'src/main/agent/engine/in-process/state.ts')
  ).href
  const marker = 'PHI_STREAM_USAGE_RESULT='
  const script = `
import ${JSON.stringify(settingsUrl)}
import { sessionContextUsage } from ${JSON.stringify(runtimeUrl)}
import { sessions } from ${JSON.stringify(stateUrl)}

const sessionId = 'live-stream-context-usage-session'
const streamMessage = {
  role: 'assistant',
  content: [{ type: 'text', text: 'streaming tool analysis...' }],
  usage: {
    input: 40000,
    output: 4200,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 44200,
    contextTokens: 185000
  }
}
let capturedPendingLength = 0
const fakeSession = {
  systemPrompt: ['Base prompt'],
  agent: {
    tokenizer: { countTokens: () => 500 },
    state: {
      tools: [],
      messages: [{ role: 'user', content: 'run analysis' }],
      streamMessage
    }
  },
  getSelectedMCPToolNames: () => [],
  getToolByName: () => undefined,
  getContextUsage: () => ({ tokens: 20000, contextWindow: 256000, percent: 7.8125 }),
  getContextBreakdown: (options) => {
    capturedPendingLength = options?.pendingMessages?.length ?? 0
    const pendingBonus = capturedPendingLength ? 2000 : 0
    return {
      contextWindow: 256000,
      anchored: false,
      usedTokens: 20000 + pendingBonus,
      systemPromptTokens: 2000,
      systemToolsTokens: 3000,
      systemContextTokens: 1000,
      skillsTokens: 500,
      messagesTokens: 13500 + pendingBonus
    }
  }
}
sessions.set(sessionId, { result: { session: fakeSession }, agentDir: '/tmp/agent' })
try {
  const snapshot = sessionContextUsage({ sessionId })
  console.log(${JSON.stringify(marker)} + JSON.stringify({ capturedPendingLength, snapshot }))
} finally {
  sessions.delete(sessionId)
}
`
  const { stdout } = await execFileAsync('bun', ['--eval', script], {
    cwd: process.cwd(),
    timeout: 30_000
  })
  const line = stdout.split('\n').find((item) => item.startsWith(marker))
  assert.ok(line, `Expected Bun scenario output, got:\n${stdout}`)
  const parsed = JSON.parse(line.slice(marker.length)) as {
    capturedPendingLength: number
    snapshot: {
      tokens: number
      contextWindow: number
      categories?: Array<{ id: string; tokens: number }>
    } | null
  }
  assert.equal(parsed.capturedPendingLength, 1)
  assert.ok(parsed.snapshot)
  assert.equal(parsed.snapshot.tokens, 185_000)
  assert.equal(parsed.snapshot.contextWindow, 256_000)
  assert.equal(
    parsed.snapshot.categories?.find((category) => category.id === 'conversation')?.tokens,
    178_500
  )
})
