import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'
import { decodeWorkBuddyApiKey } from '../src/main/agent/engine/providers/adapters/workbuddy-protocol'
import { createProjectToolBoundaryExtension } from '../src/main/agent/engine/phi-extension/extensions/project-boundary'
import { resolvePlanStepFailure } from '../src/main/agent/plan/model/failure-policy'
import { PLAN_SPEC_VERSION } from '../src/shared/planRunTypes'
import {
  createPlanRunState,
  reducePlanRun,
  validatePlanRunState
} from '../src/main/agent/plan/model/plan-run-state'
import { SessionRunnerRegistry } from '../src/main/agent/session/session-runner-registry'
import { createPhiSession, deletePhiSession } from '../src/main/agent/session/session-store'
import { readWrapperPlanArtifact, writeWrapperPlanArtifact } from '../src/main/agent/wrappers/store'
import { installPlugin, uninstallPlugin } from '../src/main/agent/plugins/loader'
import { listHomeSkillImportCandidates } from '../src/main/agent/packages/home-skill-import'

const BUN_CHILD_TEST_ENV = 'PHI_AUDIT_ROUND2_BUN_TEST'
const bunRuntime = 'Bun' in globalThis
const selectedBunTest = bunRuntime ? process.env[BUN_CHILD_TEST_ENV] : undefined

function testInBun(name: string, body: (context: TestContext) => void | Promise<void>): void {
  if (bunRuntime) {
    if (!selectedBunTest || selectedBunTest === name) test(name, body)
    return
  }
  test(name, () => {
    const bun = resolveBunExecutable()
    assert.ok(bun, 'Bun executable must be available for kernel model-access tests')
    execFileSync(bun, ['test', fileURLToPath(import.meta.url)], {
      env: { ...process.env, [BUN_CHILD_TEST_ENV]: name },
      stdio: 'pipe',
      timeout: 30_000
    })
  })
}

testInBun(
  'DesktopBrokerModelAccess dynamically picks up broker-backed custom providers added after startup',
  async () => {
    const { createDesktopBrokerModelAccess } =
      await import('../src/kernel/model-access/desktop-broker')
    const dir = mkdtempSync(join(tmpdir(), 'phi-broker-dynamic-'))
    try {
      const modelsPath = join(dir, 'models.yml')
      const access = await createDesktopBrokerModelAccess({
        modelsPath,
        cacheDbPath: ':memory:',
        requestCredentials: async () => ({
          credentials: [
            {
              id: 1,
              provider: 'custom-broker',
              credential: { type: 'api_key', key: 'sk-broker-secret', source: 'login' }
            }
          ]
        }),
        requestRefresh: async () => {
          throw new Error('unused')
        }
      })
      try {
        assert.equal(access.modelRegistry.find('custom-broker', 'my-model'), undefined)

        writeFileSync(
          modelsPath,
          [
            'providers:',
            '  custom-broker:',
            '    baseUrl: https://example.invalid/v1',
            '    api: openai-completions',
            '    authHeader: true',
            '    models:',
            '      - id: my-model',
            '        name: My Model'
          ].join('\n'),
          'utf8'
        )

        await access.refreshCatalog()
        const model = access.modelRegistry.find('custom-broker', 'my-model')
        assert.ok(model, 'custom-broker/my-model should be loaded after refreshCatalog()')
        assert.equal(access.modelRegistry.hasConfiguredAuth(model), true)
        assert.equal(access.modelRegistry.hasConcreteAuth('custom-broker'), true)
        const headers = await model.resolveHeaders?.()
        assert.equal(headers?.Authorization, 'Bearer sk-broker-secret')
      } finally {
        access.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
)

testInBun(
  'read-only authStorage keys.peek() preserves WorkBuddy subscription metadata and getApiKey() uses keys proxy',
  async () => {
    const { createReadOnlyAuthStorage } = await import('../src/kernel/model-access/auth-storage')
    const { MemoryAuthCredentialStore } =
      await import('../src/kernel/model-access/memory-credential-store')
    const { registerSubscriptionProviders } =
      await import('../src/main/agent/engine/providers/subscription-registry')
    // Ensure WorkBuddy subscription adapter is registered in the subscription registry.
    registerSubscriptionProviders({ registerProvider: () => undefined } as never)
    const store = new MemoryAuthCredentialStore()
    store.replaceSnapshot([
      {
        id: 42,
        provider: 'workbuddy',
        credential: {
          type: 'oauth',
          access: 'wb-access-token',
          refresh: 'redacted',
          expires: Date.now() + 3_600_000,
          accountId: 'user-99',
          orgId: 'ent-7',
          enterpriseUrl: 'custom.workbuddy.test'
        }
      }
    ])
    const { authStorage } = createReadOnlyAuthStorage(store, {
      sourceLabel: 'desktop model-access broker'
    })
    await authStorage.reload()

    const peeked = await authStorage.keys.peek('workbuddy')
    assert.ok(peeked?.startsWith('wbcred:v1:'))
    const decoded = decodeWorkBuddyApiKey(peeked!, 'workbuddy')
    assert.equal(decoded.accessToken, 'wb-access-token')
    assert.equal(decoded.uid, 'user-99')
    assert.equal(decoded.enterpriseId, 'ent-7')
    assert.equal(decoded.domain, 'custom.workbuddy.test')

    const viaTopLevel = await authStorage.getApiKey('workbuddy')
    assert.equal(viaTopLevel, peeked)
  }
)

testInBun(
  'MemoryAuthCredentialStore ref-counts shared OAuth refresh abort signals across sibling callers',
  async () => {
    const { MemoryAuthCredentialStore } =
      await import('../src/kernel/model-access/memory-credential-store')
    let underlyingAborted = false
    let resolveRefresh!: (entry: {
      id: number
      provider: string
      credential: { type: 'oauth'; access: string; refresh: string; expires: number }
    }) => void

    const store = new MemoryAuthCredentialStore({
      refreshCredential: (_provider, _id, _cred, signal) =>
        new Promise((resolve, reject) => {
          signal?.addEventListener('abort', () => {
            underlyingAborted = true
            reject(new Error('underlying aborted'))
          })
          resolveRefresh = resolve
        })
    })

    const cred = { type: 'oauth' as const, access: 'old', refresh: 'r', expires: 1 }
    const firstController = new AbortController()
    const secondController = new AbortController()

    const first = store.refreshOAuthCredential('openai', 1, cred, firstController.signal)
    const second = store.refreshOAuthCredential('openai', 1, cred, secondController.signal)

    firstController.abort(new Error('first cancelled'))
    await assert.rejects(first, /first cancelled/)
    assert.equal(underlyingAborted, false, 'aborting one waiter must not abort sibling waiter')

    resolveRefresh({
      id: 1,
      provider: 'openai',
      credential: {
        type: 'oauth',
        access: 'fresh-token',
        refresh: 'r2',
        expires: Date.now() + 60_000
      }
    })
    const result = await second
    assert.equal(result.access, 'fresh-token')
  }
)

testInBun(
  'installSpecialistToolCallExtensions attaches late extensions via runner.addExtensions',
  async () => {
    const { installSpecialistToolCallExtensions } =
      await import('../src/main/agent/engine/in-process/specialist-tool-call-extensions')
    const addedViaRunner: unknown[] = []
    let hasToolCall = false
    const session = {
      extensionRunner: {
        extensions: [] as unknown[],
        hasHandlers: (eventType: string) => eventType === 'tool_call' && hasToolCall,
        addExtensions: async (loaded: readonly unknown[]) => {
          addedViaRunner.push(...loaded)
          hasToolCall = true
        }
      },
      dispose: async () => undefined
    }
    await installSpecialistToolCallExtensions(
      session,
      [
        (pi) => {
          pi.on('tool_call', () => undefined)
        }
      ],
      tmpdir()
    )
    assert.equal(addedViaRunner.length, 1)
  }
)

if (!selectedBunTest) {
  test('resolvePlanStepFailure clears durable requestId on automatic retry so persisted state stays valid', () => {
    const retried = resolvePlanStepFailure({
      current: {
        status: 'running',
        attempts: 1,
        requestId: 'req-durable-1',
        agentRunId: 'run-1',
        startedAt: '2026-12-29T00:00:00.000Z',
        lastSeenAt: '2026-12-29T00:00:01.000Z'
      },
      error: 'transient failure',
      at: '2026-12-29T00:00:02.000Z'
    })
    assert.equal(retried.status, 'pending')
    assert.equal(retried.requestId, undefined)
    assert.equal(retried.agentRunId, undefined)

    let state = createPlanRunState({
      id: 'plan-1',
      sessionId: 'sess-1',
      spec: {
        version: PLAN_SPEC_VERSION,
        goal: 'test',
        steps: [
          {
            id: 's1',
            title: 'Step 1',
            instructions: 'Do it',
            acceptance: 'Verify it',
            dependsOn: []
          }
        ]
      },
      now: '2026-12-29T00:00:00.000Z'
    })
    state = reducePlanRun(state, {
      type: 'step_launch_requested',
      stepId: 's1',
      requestId: 'req-durable-1',
      at: '2026-12-29T00:00:00.200Z'
    })
    state = reducePlanRun(state, {
      type: 'step_launched',
      stepId: 's1',
      agentRunId: 'run-1',
      at: '2026-12-29T00:00:00.300Z'
    })
    state = reducePlanRun(state, {
      type: 'step_failed',
      stepId: 's1',
      error: 'transient failure',
      at: '2026-12-29T00:00:02.000Z'
    })
    assert.equal(state.steps.s1.status, 'pending')
    assert.equal(state.steps.s1.requestId, undefined)
    const validated = validatePlanRunState(state)
    assert.ok(validated, 'validatePlanRunState must accept retried pending step')
    assert.equal(validated.steps.s1.status, 'pending')
  })

  test('createProjectToolBoundaryExtension preserves explicit denial reason alongside boundary message', async () => {
    const project = mkdtempSync(join(tmpdir(), 'phi-boundary-reason-'))
    try {
      let handler: ((event: unknown) => Promise<unknown> | unknown) | undefined
      const ext = createProjectToolBoundaryExtension(project, async () => ({
        block: true,
        reason: 'User denied tool execution'
      }))
      ext({
        on: (_event: string, fn: (event: unknown) => Promise<unknown> | unknown) => {
          handler = fn
        }
      } as never)
      const denied = (await handler?.({
        toolCallId: 't1',
        toolName: 'read',
        input: { path: '/etc/hosts' }
      })) as { block: boolean; reason: string }
      assert.equal(denied.block, true)
      assert.match(denied.reason, /did not approve access outside the project/)
      assert.match(denied.reason, /User denied tool execution/)
    } finally {
      rmSync(project, { recursive: true, force: true })
    }
  })

  test('SessionRunnerRegistry stopAll cancels all queued and active runs even when manifest persistence throws', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'phi-runner-stopall-'))
    const activeManifest = createPhiSession({ cwd })
    const queuedManifest = createPhiSession({ cwd })
    try {
      const registry = new SessionRunnerRegistry({ maxActiveRuns: 1, maxQueuedRuns: 2 })
      let activeAborted = false
      let releaseActive!: () => void
      let activeStarted!: () => void
      const startedPromise = new Promise<void>((resolve) => {
        activeStarted = resolve
      })
      const activeRun = registry.startRun({
        sessionId: activeManifest.sessionId,
        cwd,
        prompt: 'hello',
        execute: ({ signal }) =>
          new Promise<void>((resolve) => {
            activeStarted()
            signal.addEventListener('abort', () => {
              activeAborted = true
              resolve()
            })
            releaseActive = resolve
          })
      })
      await startedPromise
      const queuedRun = registry.startRun({
        sessionId: queuedManifest.sessionId,
        cwd,
        prompt: 'queued',
        execute: async () => undefined
      })

      // Delete queued session manifest on disk before stopAll() so settleRunError throws.
      deletePhiSession(queuedManifest.sessionId)

      assert.doesNotThrow(() => registry.stopAll())
      await Promise.all([activeRun.done, queuedRun.done])
      assert.equal(activeAborted, true)
      assert.equal(queuedRun.signal.aborted, true)
      releaseActive?.()
    } finally {
      deletePhiSession(activeManifest.sessionId)
      deletePhiSession(queuedManifest.sessionId)
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  test('wrapper plan artifact helpers reject path traversal in planId and fileName', () => {
    const agentDir = mkdtempSync(join(tmpdir(), 'phi-wrapper-store-'))
    try {
      assert.throws(() => readWrapperPlanArtifact('../etc', 'passwd', agentDir), /Invalid planId/)
      assert.throws(
        () => readWrapperPlanArtifact('plan-1', '../../secret.txt', agentDir),
        /Invalid fileName/
      )
      assert.throws(
        () => writeWrapperPlanArtifact('plan-1', '../escape.csv', 'a,b', agentDir),
        /Invalid fileName/
      )
      writeWrapperPlanArtifact('plan-1', 'samplesheet.csv', 'sample,path\ns1,/tmp/a', agentDir)
      assert.equal(
        readWrapperPlanArtifact('plan-1', 'samplesheet.csv', agentDir),
        'sample,path\ns1,/tmp/a'
      )
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  test('uninstallPlugin cleans up registry even when installed plugin directory is missing on disk', () => {
    const root = mkdtempSync(join(tmpdir(), 'phi-plugin-corrupt-'))
    try {
      const agentDir = join(root, 'agent')
      const runtimeRoot = join(root, 'runtime')
      const sourceDir = join(root, 'src-plugin')
      mkdirSync(sourceDir, { recursive: true })
      mkdirSync(join(sourceDir, 'skills', 'demo-skill'), { recursive: true })
      writeFileSync(
        join(sourceDir, 'skills', 'demo-skill', 'SKILL.md'),
        '---\nname: demo-skill\ndescription: Demo skill\n---\nInstructions\n',
        'utf8'
      )
      writeFileSync(
        join(sourceDir, 'phi-package.yaml'),
        [
          'schemaVersion: 1',
          'id: corrupt-demo',
          'type: plugin',
          'version: 1.0.0',
          'title: Corrupt Demo',
          'summary: test plugin',
          'toolPrefix: demo',
          'components:',
          '  skills:',
          '    - skills/demo-skill'
        ].join('\n'),
        'utf8'
      )
      const installed = installPlugin(sourceDir, { agentDir, runtimeRoot })
      assert.equal(installed.ok, true)
      assert.ok(installed.plugin)

      rmSync(installed.plugin.dir, { recursive: true, force: true })

      const uninstalled = uninstallPlugin('corrupt-demo', { agentDir, runtimeRoot })
      assert.equal(uninstalled.ok, true)

      const reinstalled = installPlugin(sourceDir, { agentDir, runtimeRoot })
      assert.equal(reinstalled.ok, true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('listHomeSkillCandidates uses frontmatter name as id and enforces canonical skill ID regex', () => {
    const home = mkdtempSync(join(tmpdir(), 'phi-home-skill-'))
    try {
      const skillsRoot = join(home, '.claude', 'skills')
      mkdirSync(join(skillsRoot, 'outer-dir'), { recursive: true })
      writeFileSync(
        join(skillsRoot, 'outer-dir', 'SKILL.md'),
        '---\nname: valid-skill\ndescription: A valid skill\n---\nBody\n',
        'utf8'
      )
      mkdirSync(join(skillsRoot, '3d-bad'), { recursive: true })
      writeFileSync(
        join(skillsRoot, '3d-bad', 'SKILL.md'),
        '---\nname: 3d-bad\ndescription: Invalid leading digit\n---\nBody\n',
        'utf8'
      )
      mkdirSync(join(skillsRoot, 'r'), { recursive: true })
      writeFileSync(
        join(skillsRoot, 'r', 'SKILL.md'),
        '---\nname: r\ndescription: Too short\n---\nBody\n',
        'utf8'
      )

      const result = listHomeSkillImportCandidates({ homeDir: home, agentDir: join(home, '.phi') })
      assert.deepEqual(
        result.candidates.map((s) => s.id),
        ['valid-skill']
      )
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
}
