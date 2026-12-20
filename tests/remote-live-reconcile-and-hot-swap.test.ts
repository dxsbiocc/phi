import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'

import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'
import { createRemoteResourceReconciler } from '../src/main/session-runtime/remote-resource-reconciler'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('AC-1.1 & AC-1.3: monotonic epoch reconciler coalesces rapid changes with single-flight <= 1 per SSH session', async () => {
  let inFlight = 0
  let maxConcurrent = 0
  let reloadCalls = 0
  const syncedEpochs: number[] = []

  const reconciler = createRemoteResourceReconciler({
    debounceMs: 25,
    timeoutMs: 2000,
    listActiveRemoteSessions: () => [{ sessionKey: 'ssh-1', phiSessionId: 'phi-1' }],
    resolveRemoteSession: (key) =>
      key === 'ssh-1' ? { sessionKey: 'ssh-1', phiSessionId: 'phi-1' } : undefined,
    isSessionBusy: () => false,
    reloadSessionResourcesInPlace: async () => {
      reloadCalls += 1
      inFlight += 1
      maxConcurrent = Math.max(maxConcurrent, inFlight)
      await sleep(40)
      inFlight -= 1
      return { appliedInPlace: true }
    },
    onSessionSynced: (_target, epoch) => {
      syncedEpochs.push(epoch)
    }
  })

  try {
    // 5 rapid sidebar toggles within debounce window
    reconciler.notifyResourceChange()
    reconciler.notifyResourceChange()
    reconciler.notifyResourceChange()
    await sleep(5)
    reconciler.notifyResourceChange()
    const finalEpoch = reconciler.notifyResourceChange()
    assert.equal(finalEpoch, 5)

    // Wait for debounce + first reload to start, then fire one more change mid-flight
    await sleep(40)
    const trailingEpoch = reconciler.notifyResourceChange()
    assert.equal(trailingEpoch, 6)

    await sleep(160)
    assert.equal(maxConcurrent, 1, 'must never run concurrent reloads on the same SSH session')
    assert.ok(reloadCalls <= 2, `expected coalesced <= 2 reloads, got ${reloadCalls}`)
    assert.equal(syncedEpochs.at(-1), 6, 'must converge to latest monotonic epoch')
  } finally {
    reconciler.dispose()
  }
})

test('AC-1.2: busy/approval-blocked SSH session defers reload until idle or pre-prompt flush', async () => {
  let busy = true
  let reloadCalls = 0
  const syncedEpochs: number[] = []

  const reconciler = createRemoteResourceReconciler({
    debounceMs: 10,
    timeoutMs: 2000,
    listActiveRemoteSessions: () => [{ sessionKey: 'ssh-busy', phiSessionId: 'phi-busy' }],
    resolveRemoteSession: (key) =>
      key === 'ssh-busy' ? { sessionKey: 'ssh-busy', phiSessionId: 'phi-busy' } : undefined,
    isSessionBusy: () => busy,
    reloadSessionResourcesInPlace: async () => {
      reloadCalls += 1
      return { appliedInPlace: true }
    },
    onSessionSynced: (_target, epoch) => {
      syncedEpochs.push(epoch)
    }
  })

  try {
    reconciler.notifyResourceChange()
    await sleep(40)
    assert.equal(reloadCalls, 0, 'must not interrupt busy SSH turn')

    // Turn ends -> onSessionIdle triggers immediate convergence
    busy = false
    reconciler.onSessionIdle('ssh-busy')
    await sleep(30)
    assert.equal(reloadCalls, 1)
    assert.deepEqual(syncedEpochs, [1])

    // Another change arrives while busy; prompt starts via ensureSyncedBeforePrompt
    busy = true
    reconciler.scheduleSessionReconcile('ssh-busy')
    reconciler.notifyResourceChange()
    await reconciler.ensureSyncedBeforePrompt('ssh-busy')
    assert.equal(reloadCalls, 2)
    assert.equal(syncedEpochs.at(-1), 2)
  } finally {
    reconciler.dispose()
  }
})

test('AC-1.4: unhealthy SSH session timeout/failure is isolated and never blocks IPC or healthy SSH sessions', async () => {
  let unhealthyFailing = true
  const synced: string[] = []
  const failed: Array<{ key: string; reason: string }> = []

  const targets = [
    { sessionKey: 'ssh-healthy', phiSessionId: 'phi-a' },
    { sessionKey: 'ssh-timeout', phiSessionId: 'phi-b' }
  ]

  const reconciler = createRemoteResourceReconciler({
    debounceMs: 5,
    timeoutMs: 60,
    listActiveRemoteSessions: () => targets,
    resolveRemoteSession: (key) => targets.find((item) => item.sessionKey === key),
    isSessionBusy: () => false,
    reloadSessionResourcesInPlace: async (sessionKey) => {
      if (sessionKey === 'ssh-timeout' && unhealthyFailing) {
        await sleep(250)
      }
      return { appliedInPlace: true }
    },
    onSessionSynced: (target) => {
      synced.push(target.sessionKey)
    },
    onSessionNeedsRefresh: (target, _epoch, reason) => {
      failed.push({ key: target.sessionKey, reason })
    }
  })

  try {
    const start = Date.now()
    const epoch = reconciler.notifyResourceChange()
    const elapsed = Date.now() - start
    assert.equal(epoch, 1)
    assert.ok(elapsed < 50, `notifyResourceChange must be non-blocking, took ${elapsed}ms`)

    await sleep(120)
    assert.deepEqual(synced, ['ssh-healthy'])
    assert.equal(failed.length, 1)
    assert.equal(failed[0]?.key, 'ssh-timeout')
    assert.match(failed[0]?.reason ?? '', /timed out/)

    // Unhealthy host recovers -> pendingEpoch is still retained and converges on next idle/flush
    unhealthyFailing = false
    reconciler.onSessionIdle('ssh-timeout')
    await sleep(30)
    assert.deepEqual(synced, ['ssh-healthy', 'ssh-timeout'])
  } finally {
    reconciler.dispose()
  }
})

test('AC-2.1–2.5: Bun runtime reloadAgents hot-swaps updated/removed/re-enabled specialists with in-flight isolation and conflict rollback', () => {
  const bun = resolveBunExecutable()
  assert.ok(bun, 'Bun executable must be available for kernel runtime verification')

  const script = `
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Settings } from './node_modules/@oh-my-pi/pi-coding-agent/src/index.ts'
import { createSessionToolRegistry } from './src/main/agent/engine/in-process/tool-registry.ts'
import { setWorkerOutbound } from './src/main/agent/engine/in-process/ipc.ts'

const root = mkdtempSync(join(tmpdir(), 'phi-hot-swap-'))
const cwd = join(root, 'workspace')
const agentDir = join(root, 'agent')
const skillDir = join(root, 'staged-skills', 'clinical-survival')
const skillFile = join(skillDir, 'SKILL.md')
mkdirSync(cwd, { recursive: true })
mkdirSync(agentDir, { recursive: true })
mkdirSync(skillDir, { recursive: true })
writeFileSync(skillFile, '---\\nname: clinical-survival\\ndescription: Survival analysis\\n---\\n# Clinical\\n')

try {
  // Minimal live tool registry mock implementing the OMP AgentSession tool mutation surface
  const toolMap = new Map([
    ['bash', { name: 'bash', description: 'Built-in shell', execute: async () => ({ content: [] }) }],
    ['read', { name: 'read', description: 'Built-in read', execute: async () => ({ content: [] }) }]
  ])
  let enabledNames = new Set(['bash', 'read'])

  const fakeSession = {
    getAllToolInfos: () => [...toolMap.values()].map((t) => ({ name: t.name, description: t.description })),
    getEnabledToolNames: () => [...enabledNames],
    runToolRegistryMutation: async (fn) => { await fn() },
    setActiveToolsByName: async (names) => { enabledNames = new Set(names) }
  }

  const makeAgent = (name, version) => ({
    name,
    description: \`\${name} specialist \${version}\`,
    systemPrompt: \`You are \${name} \${version}.\`,
    skills: [],
    tools: ['read'],
    invocation: 'delegate',
    source: 'plugin'
  })

  const phiAgents = [makeAgent('Clinical', 'v2.0.0')]
  const parentRef = { current: { session: fakeSession } }
  let onAgentsChangedCalls = 0

  let scriptToolFixtures = [
    {
      name: 'clin_v1_tool',
      skill: 'clinical-survival',
      script: 'scripts/v1.py',
      description: 'v1 main script tool',
      approval: 'read',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      attachTo: ['main']
    }
  ]
  setWorkerOutbound({
    sendEvent: () => undefined,
    hostRequest: async (method) => {
      if (method === 'skills.scriptTools') return { tools: scriptToolFixtures }
      return {}
    }
  })
  const settings = Settings.isolated()
  const ctx = { authStorage: {}, modelRegistry: { getAll: () => [] } }

  const registry = await createSessionToolRegistry({
    record: {
      executionHost: 'ssh',
      enableToolApproval: false,
      projectBound: true,
      resourceOptions: { additionalSkillFiles: [skillFile] }
    },
    sessionId: 'hot-swap-session-1',
    cwd,
    agentDir,
    settingsCwd: cwd,
    settings,
    resourceSnapshot: { personaMarkdown: '', phiAgents },
    phiAgents,
    agentRuns: {
      register: () => undefined,
      list: () => [],
      get: () => undefined,
      subscribe: () => () => undefined,
      writeLeases: { acquire: () => ({ release: () => undefined }) }
    },
    ctx,
    parentRef,
    memoryPolicy: { enabled: false, learn: false },
    browserTextVault: { take: () => undefined },
    extensionFactories: [],
    onAgentsChanged: () => { onAgentsChangedCalls += 1 }
  })

  // Mirror OMP createAgentSession: seed initial customTools and hook DefaultResourceLoader's registered tools
  const extTools = () =>
    registry.resources?.getExtensions().extensions.flatMap((ext) => [...ext.tools.values()]) ?? []
  for (const tool of registry.customTools) {
    toolMap.set(tool.name, { name: tool.name, description: tool.description })
    enabledNames.add(tool.name)
  }
  const syncFromExtensionTools = () => {
    for (const entry of extTools()) {
      const def = entry.definition ?? entry
      if (def?.name) {
        toolMap.set(def.name, { name: def.name, description: def.description ?? '' })
      }
    }
  }
  fakeSession.runToolRegistryMutation = async (fn) => {
    syncFromExtensionTools()
    await fn()
    syncFromExtensionTools()
  }
  assert.equal(enabledNames.has('Clinical'), true)
  assert.match(toolMap.get('Clinical')?.description ?? '', /v2\\.0\\.0/)

  // Capture old runner reference to simulate an in-flight child run before upgrade
  const oldRunner = registry.agentRunners.get('Clinical')
  assert.ok(oldRunner)

  // AC-2.1: Upgrade Clinical v2.0.0 -> v2.1.0 in-place
  const upgradeAck = await registry.reloadAgents([makeAgent('Clinical', 'v2.1.0')])
  assert.deepEqual(upgradeAck, { applied: true, added: [], updated: ['Clinical'] })
  assert.match(toolMap.get('Clinical')?.description ?? '', /v2\\.1\\.0/)
  assert.notEqual(registry.agentRunners.get('Clinical'), oldRunner, 'future calls must route to new runner')
  assert.equal(onAgentsChangedCalls, 1)

  // AC-2.2: Remove Clinical -> retired from active tools without error
  const removeAck = await registry.reloadAgents([])
  assert.deepEqual(removeAck, { applied: true, added: [], removed: ['Clinical'] })
  assert.equal(enabledNames.has('Clinical'), false)
  assert.equal(registry.agentRunners.has('Clinical'), false)

  // AC-2.2: Re-enable Clinical -> re-registered and re-enabled cleanly
  const reenableAck = await registry.reloadAgents([makeAgent('Clinical', 'v2.1.0')])
  assert.deepEqual(reenableAck, { applied: true, added: ['Clinical'] })
  assert.equal(enabledNames.has('Clinical'), true)
  assert.equal(registry.agentRunners.has('Clinical'), true)

  // AC-2.4: Conflict with non-owned built-in tool ('bash') -> honest requires_session_refresh, existing Clinical preserved
  const conflictAck = await registry.reloadAgents([
    makeAgent('Clinical', 'v2.2.0'),
    makeAgent('bash', 'v1.0.0')
  ])
  assert.deepEqual(conflictAck, {
    applied: false,
    reason: 'requires_session_refresh',
    changed: ['bash']
  })
  assert.equal(enabledNames.has('Clinical'), true)
  assert.match(toolMap.get('Clinical')?.description ?? '', /v2\\.1\\.0/, 'must not partially mutate on conflict')

  // Verify reloadScriptTools adds new main script tools and retires removed ones on resources.reload
  assert.equal(enabledNames.has('clin_v1_tool'), true)
  scriptToolFixtures = [
    {
      name: 'clin_v2_tool',
      skill: 'clinical-survival',
      script: 'scripts/v2.py',
      description: 'v2 main script tool',
      approval: 'read',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      attachTo: ['main']
    }
  ]
  await registry.reloadScriptTools()
  assert.equal(enabledNames.has('clin_v1_tool'), false, 'removed main script tool must be retired')
  assert.equal(enabledNames.has('clin_v2_tool'), true, 'added main script tool must be enabled')

  // Idempotent no-op: repeating reloadScriptTools with identical descriptors must not mutate OMP tool registry
  let registryMutations = 0
  const prevMutation = fakeSession.runToolRegistryMutation
  fakeSession.runToolRegistryMutation = async (fn) => {
    registryMutations += 1
    await prevMutation(fn)
  }
  await registry.reloadScriptTools()
  assert.equal(registryMutations, 0, 'unchanged script tools must not trigger redundant OMP mutations')

  registry.stopAgentRunNotices()
  console.log('HOT_SWAP_VERIFIED_OK')
} finally {
  setWorkerOutbound(undefined)
  rmSync(root, { recursive: true, force: true })
}
`

  const out = execFileSync(bun, ['-e', script], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 30_000
  })
  assert.match(out, /HOT_SWAP_VERIFIED_OK/)
})

test('Adversarial: brand-new SSH session after notifyResourceChange skips redundant pre-prompt sync, and canonical key aliases converge cleanly', async () => {
  const activeSessions = new Map<string, { sessionKey: string; phiSessionId: string }>([
    ['raw-ssh-1', { sessionKey: 'raw-ssh-1', phiSessionId: 'phi-1' }]
  ])
  let busy = true
  const reloaded: string[] = []

  const reconciler = createRemoteResourceReconciler({
    debounceMs: 50,
    timeoutMs: 2000,
    canonicalizeKey: (key) => (key === 'alias-ssh-1' || key === 'raw-ssh-1' ? 'canon-1' : key),
    listActiveRemoteSessions: () => [...activeSessions.values()],
    resolveRemoteSession: (key) =>
      key === 'alias-ssh-1' || key === 'raw-ssh-1'
        ? activeSessions.get('raw-ssh-1')
        : activeSessions.get(key),
    isSessionBusy: () => busy,
    reloadSessionResourcesInPlace: async (sessionKey) => {
      reloaded.push(sessionKey)
      return { appliedInPlace: true }
    }
  })

  try {
    // Sidebar change happens while raw-ssh-1 is busy; stamped synchronously before debounce
    reconciler.notifyResourceChange()

    // Brand-new SSH session opens AFTER notifyResourceChange -> must NOT trigger redundant pre-prompt reload
    activeSessions.set('ssh-brand-new', { sessionKey: 'ssh-brand-new', phiSessionId: 'phi-new' })
    await reconciler.ensureSyncedBeforePrompt('ssh-brand-new')
    assert.deepEqual(reloaded, [], 'brand-new SSH session must not run redundant pre-prompt sync')

    // Existing session becomes idle via alias key -> converges cleanly using canonical key state
    busy = false
    reconciler.onSessionIdle('alias-ssh-1')
    await sleep(30)
    assert.deepEqual(reloaded, ['raw-ssh-1'])
  } finally {
    reconciler.dispose()
  }
})

test('Adversarial R2: persistent requires_session_refresh suppresses redundant retries until next epoch, while transient errors retry and scheduleSessionReconcile avoids double reload', async () => {
  const target = { sessionKey: 'ssh-conflict', phiSessionId: 'phi-conflict' }
  let reloadCalls = 0
  let mode: 'conflict' | 'transient' | 'ok' = 'conflict'
  const needsRefreshReasons: string[] = []

  const reconciler = createRemoteResourceReconciler({
    debounceMs: 25,
    timeoutMs: 2000,
    listActiveRemoteSessions: () => [target],
    resolveRemoteSession: (key) => (key === target.sessionKey ? target : undefined),
    isSessionBusy: () => false,
    reloadSessionResourcesInPlace: async () => {
      reloadCalls += 1
      if (mode === 'conflict') {
        return { appliedInPlace: false, requiresSessionRefresh: true }
      }
      if (mode === 'transient') {
        throw new Error('temporary ssh glitch')
      }
      return { appliedInPlace: true }
    },
    onSessionNeedsRefresh: (_target, _epoch, reason) => {
      needsRefreshReasons.push(reason)
    }
  })

  try {
    // 1. Single resource change + scheduleSessionReconcile must coalesce into 1 reload
    reconciler.notifyResourceChange()
    assert.equal(reconciler.scheduleSessionReconcile(target.sessionKey), true)
    await sleep(60)
    assert.equal(reloadCalls, 1)
    assert.deepEqual(needsRefreshReasons, ['requires_session_refresh'])

    // 2. Repeated pre-prompt checks on the same conflicted epoch must NOT waste SSH reloads
    await reconciler.ensureSyncedBeforePrompt(target.sessionKey)
    await reconciler.ensureSyncedBeforePrompt(target.sessionKey)
    assert.equal(reloadCalls, 1)

    // 3. New epoch with transient failure DOES retry on ensureSyncedBeforePrompt
    mode = 'transient'
    reconciler.notifyResourceChange()
    await sleep(60)
    assert.equal(reloadCalls, 2)

    mode = 'ok'
    await reconciler.ensureSyncedBeforePrompt(target.sessionKey)
    assert.equal(reloadCalls, 3)

    // 4. Already synced -> no extra reload
    await reconciler.ensureSyncedBeforePrompt(target.sessionKey)
    assert.equal(reloadCalls, 3)
  } finally {
    reconciler.dispose()
  }
})
