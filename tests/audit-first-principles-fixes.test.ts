import assert from 'node:assert/strict'
import test from 'node:test'

import { allowScopedAgentTool } from '../src/main/agent/agents/tool-resolution'
import {
  isCapabilityCompatibleWithProfile,
  resolveExecutionProfile
} from '../src/main/agent/engine/phi-extension/lib/execution-profile'
import { projectCatalogPackagesForGroupedBlock } from '../src/main/agent/engine/phi-extension/lib/capabilities-block'
import { toCatalogEntriesFromSnapshot } from '../src/main/agent/engine/in-process/live-resource-prompt'
import { createRemoteNotebookBackendDisposal } from '../src/main/agent/notebook/remote-notebook-backend-disposal'
import { containsSourcePackages } from '../src/main/agent/remote-runtime/source-packages'
import { isCompatibleSupersetRecord } from '../src/main/agent/remote-runtime/superset-reuse'
import { recordDigest, type EnvironmentRecord } from '../src/main/agent/remote-runtime/environment-record'
import { KernelRoutedSessionDriver } from '../src/main/agent/engine/kernel-routed-session-driver'

test('KernelRoutedSessionDriver decouples clientRunKey across automatic model fallback retries and routes followUp to active attempt', async () => {
  const sentPrompts: Array<Record<string, unknown>> = []
  const sentFollowUps: Array<Record<string, unknown>> = []
  const sentThinking: Array<Record<string, unknown>> = []
  let runCounter = 0

  const client = {
    request: async (method: string, params: Record<string, unknown>) => {
      if (method === 'session.prompt') {
        sentPrompts.push(params)
        runCounter += 1
        return { runId: `kernel-run-${runCounter}` }
      }
      if (method === 'session.followUp') {
        sentFollowUps.push(params)
        return { accepted: true }
      }
      if (method === 'session.setThinkingLevel') {
        sentThinking.push(params)
        return { state: {} }
      }
      if (method === 'session.snapshot') {
        return { state: {} }
      }
      return {}
    }
  }

  const host = {
    client: async () => client,
    ensureConnected: async () => ({
      client,
      greeting: { kernelInstanceId: 'k-1', protocol: { major: 1, minor: 0 } }
    }),
    currentConnection: () => ({
      client,
      greeting: { kernelInstanceId: 'k-1', protocol: { major: 1, minor: 0 } }
    }),
    isCurrent: () => true,
    isSuperseded: false,
    currentWaiterSeq: () => 0,
    activeKernelInstanceId: () => 'k-1',
    settleRunFromSnapshot: () => undefined,
    waitForRun: async () => ({ status: 'completed' as const })
  }

  const binding = {
    logicalSessionId: 'logical-1',
    kernelSessionId: 'kernel-1',
    hostKey: 'local',
    params: {
      sessionId: 'logical-1',
      cwd: '/tmp',
      agentDir: '/tmp',
      sessionManager: { kind: 'memory', cwd: '/tmp' }
    },
    state: { messages: [] },
    sink: { event: () => undefined, state: () => undefined },
    runIdMap: new Map<string, string>(),
    disposed: false
  }

  const driver = new KernelRoutedSessionDriver(
    { requestOptions: () => undefined, rpcTimeoutMs: () => 5000 } as never,
    host as never,
    binding as never
  )

  await driver.prompt('first attempt', { hostRunId: 'run-abc' })
  await driver.prompt('fallback attempt', { hostRunId: 'run-abc' })
  await driver.followUp('more context', { hostRunId: 'run-abc' })
  await driver.setThinkingLevel(undefined)
  await driver.setThinkingLevel('high')

  assert.equal(sentPrompts.length, 2)
  assert.equal(sentPrompts[0]?.clientRunKey, 'run-abc')
  assert.equal(sentPrompts[1]?.clientRunKey, 'run-abc:attempt-1')
  assert.equal(sentFollowUps.length, 1)
  assert.equal(sentFollowUps[0]?.clientRunKey, 'run-abc:attempt-1')
  assert.deepEqual(sentThinking, [{}, { level: 'high' }])
})

test('isCapabilityCompatibleWithProfile fails closed on SSH for undeclared and unauthorized desktop_remote_safe MCPs', () => {
  const sshDefault = resolveExecutionProfile({ platform: 'linux', hostKind: 'ssh' })
  const sshAuthorized = resolveExecutionProfile({
    platform: 'linux',
    hostKind: 'ssh',
    egressAuthorized: true
  })

  assert.equal(isCapabilityCompatibleWithProfile({ type: 'mcp' }, sshDefault), false)
  assert.equal(
    isCapabilityCompatibleWithProfile(
      { type: 'mcp', executionLocality: 'desktop_remote_safe' },
      sshDefault
    ),
    false
  )
  assert.equal(
    isCapabilityCompatibleWithProfile(
      { type: 'mcp', executionLocality: 'desktop_remote_safe' },
      sshAuthorized
    ),
    true
  )
  assert.equal(
    isCapabilityCompatibleWithProfile(
      { type: 'mcp', executionLocality: 'desktop_host_bound' },
      sshAuthorized
    ),
    false
  )
  assert.equal(
    isCapabilityCompatibleWithProfile(
      { type: 'mcp', executionLocality: 'remote_worker_supported' },
      sshDefault
    ),
    true
  )
})

test('projectCatalogPackagesForGroupedBlock preserves attachTo on installable skills', () => {
  const projected = projectCatalogPackagesForGroupedBlock([
    {
      type: 'skill',
      id: 'viz-only-skill',
      title: 'Viz Skill',
      installed: false,
      attachTo: ['Visualization']
    }
  ])
  assert.deepEqual(projected.installableSkills?.[0]?.attachTo, ['Visualization'])
})

test('toCatalogEntriesFromSnapshot preserves executable skill metadata', () => {
  const entries = toCatalogEntriesFromSnapshot(
    {
      skills: [],
      phiAgents: [],
      mcpServers: [],
      mcpTools: [],
      wrappers: []
    } as never,
    undefined,
    [
      {
        name: 'my-exec-skill',
        description: 'Runs a script',
        hasScripts: true,
        scripts: [{ name: 'run.py' }],
        platforms: ['darwin', 'linux']
      }
    ]
  )
  const skillEntry = entries.find((e) => e.ref.kind === 'skill' && e.ref.id === 'my-exec-skill')
  assert.ok(skillEntry)
  assert.equal(skillEntry.guidanceOnly, false)
})

test('allowScopedAgentTool aligns General and specialist env tools while keeping read-only agents locked down', () => {
  assert.equal(allowScopedAgentTool('General', 'env_diagnose'), true)
  assert.equal(allowScopedAgentTool('General', 'env_request', { environmentBound: false }), true)
  assert.equal(allowScopedAgentTool('Visualization', 'env_diagnose'), true)
  assert.equal(allowScopedAgentTool('PlanInspect', 'env_diagnose'), false)
  assert.equal(allowScopedAgentTool('PlanInspect', 'env_request'), false)
  assert.equal(allowScopedAgentTool('ScientificAudit', 'env_diagnose'), false)
  assert.equal(allowScopedAgentTool('ScientificAudit', 'env_request'), false)
})

test('remote superset reuse uses order-independent set containment for sourcePackages', () => {
  const pkgA = {
    language: 'r' as const,
    name: 'dadjoke',
    source: 'cran' as const,
    ref: '1.0',
    sha256: 'a'.repeat(64)
  }
  const pkgB = {
    language: 'r' as const,
    name: 'omicwas',
    source: 'cran' as const,
    ref: '0.8.0',
    sha256: 'b'.repeat(64)
  }

  assert.equal(containsSourcePackages([pkgA, pkgB], [pkgA]), true)
  assert.equal(containsSourcePackages([pkgB, pkgA], [pkgA, pkgB]), true)
  assert.equal(containsSourcePackages([pkgA], [pkgA, pkgB]), false)

  const makeRecord = (
    name: string,
    sourcePackages: (typeof pkgA)[]
  ): EnvironmentRecord => {
    const base: EnvironmentRecord = {
      backend: 'conda',
      ref: `project:${name}`,
      baseRef: 'phi:r@1',
      envId: '',
      name,
      prefix: `/opt/phi/envs/${name}`,
      packages: ['r-base'],
      channels: ['conda-forge'],
      added: sourcePackages.map((p) => `r-${p.name}`),
      sourcePackages
    }
    return { ...base, envId: recordDigest(base) }
  }

  const candidate = makeRecord('ab', [pkgB, pkgA])
  const target = makeRecord('a', [pkgA])
  assert.equal(isCompatibleSupersetRecord(candidate, target), true)
})

test('disposeRemoteNotebookBackend clears cache even on dispose failure and does not evict a replacement', async () => {
  const backends = new Map<string, { dispose: () => Promise<void> }>()
  const sessionIds = new Map<string, string>()
  const { disposeRemoteNotebookBackend } = createRemoteNotebookBackendDisposal({
    remoteNotebookBackends: backends,
    remoteNotebookSessionIds: sessionIds
  })

  // Case 1: dispose() rejects -> still removed from maps
  backends.set('p1', { dispose: async () => { throw new Error('ssh down') } })
  sessionIds.set('p1', 's1')
  await assert.rejects(() => disposeRemoteNotebookBackend('p1'), /ssh down/)
  assert.equal(backends.has('p1'), false)
  assert.equal(sessionIds.has('p1'), false)

  // Case 2: replacement registered during dispose() -> replacement preserved
  const replacement = { dispose: async () => undefined }
  backends.set('p2', {
    dispose: async () => {
      backends.set('p2', replacement)
      sessionIds.set('p2', 's2-new')
    }
  })
  sessionIds.set('p2', 's2-old')
  await disposeRemoteNotebookBackend('p2')
  assert.equal(backends.get('p2'), replacement)
  assert.equal(sessionIds.get('p2'), 's2-new')
})
