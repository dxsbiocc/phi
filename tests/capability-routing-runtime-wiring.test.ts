import assert from 'node:assert/strict'
import test from 'node:test'

import { scriptPathFromRun } from '../src/main/agent/content/skill-tool-types'
import { buildScriptTools, buildSkillRunTool } from '../src/main/agent/content/skill-tools'
import { descriptor as remoteScriptToolDescriptor } from '../src/main/agent/remote-runtime/skill-service-helpers'
import { createLiveResourcePromptExtension } from '../src/main/agent/engine/in-process/live-resource-prompt'
import { buildSessionNotebookTools } from '../src/main/agent/engine/in-process/session-notebook-tools'
import { sessionCapabilityCatalog } from '../src/main/agent/engine/in-process/session-resource-input'
import {
  PersistentProcessEnvGuard,
  type RuntimeEnvironmentIdentity
} from '../src/main/agent/engine/phi-extension'
import { createCapabilityDiagnosticsCollector } from '../src/main/agent/engine/phi-extension/lib/capability-diagnostics'
import { ExecutionEvidenceStore } from '../src/main/agent/engine/phi-extension/lib/execution-evidence'
import { createPlanExecutor } from '../src/main/agent/plan/execution/plan-executor'
import { collectStepMethodIntents } from '../src/main/agent/plan/execution/plan-executor-verification'
import { compilePlanProvenanceReport } from '../src/main/agent/plan/provenance-report'
import type { PlanRunState, PlanSpec } from '../src/shared/planRunTypes'

test('Part 2 P1 wiring: skill_run and ScriptTool resolve per-ecosystem bindings and never leak Python binding to R scripts', async () => {
  const sentBodies: Array<Record<string, unknown>> = []
  const hostReq = async (_method: string, params: unknown): Promise<unknown> => {
    sentBodies.push(params as Record<string, unknown>)
    return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1, envId: 'env-1' }
  }

  const skillRun = buildSkillRunTool(hostReq, {
    runtimeSessionId: 's-1',
    sessionEnvironments: { python: 'project:phi-python-x1', r: 'project:phi-r-x2' }
  })
  await skillRun.execute('tc-py', { skill: 'demo', script: 'run.py' }, undefined, {
    cwd: '/proj'
  } as never)
  await skillRun.execute('tc-r', { skill: 'demo', script: 'plot.R' }, undefined, {
    cwd: '/proj'
  } as never)

  assert.equal(sentBodies[0]?.sessionEnvironment, 'project:phi-python-x1')
  assert.equal(sentBodies[1]?.sessionEnvironment, 'project:phi-r-x2')

  // Single Python environmentBinding must NOT be blindly forwarded to an R ScriptTool
  sentBodies.length = 0
  const [rTool] = buildScriptTools(
    [
      {
        name: 'plot_r',
        skill: 'viz',
        script: 'plot.R',
        description: 'R plot',
        parameters: { type: 'object', properties: {} },
        approval: 'write',
        attachTo: ['main']
      }
    ],
    hostReq,
    { runtimeSessionId: 's-1', environmentBinding: { ref: 'project:phi-python-x1' } }
  )
  await rTool!.execute('tc-r-tool', {}, undefined, { cwd: '/proj' } as never)
  assert.equal(sentBodies[0]?.sessionEnvironment, undefined)
})

test('Part 2 P1 wiring: buildSessionNotebookTools enforces PersistentProcessEnvGuard before forwarding execution', async () => {
  const guard = new PersistentProcessEnvGuard()
  const idA: RuntimeEnvironmentIdentity = {
    ecosystem: 'python',
    host: 'local',
    source: 'managed',
    entryPath: '/envs/a/bin/python3',
    prefix: '/envs/a',
    envId: 'env-a',
    lockSha256: 'sha-a'
  }
  const idB: RuntimeEnvironmentIdentity = {
    ecosystem: 'python',
    host: 'local',
    source: 'managed',
    entryPath: '/envs/b/bin/python3',
    prefix: '/envs/b',
    envId: 'env-b',
    lockSha256: 'sha-b'
  }

  let requestedIdentity = idA
  let hostCalls = 0
  const tools = buildSessionNotebookTools(
    async () => {
      hostCalls += 1
      return { ok: true, outputs: [] }
    },
    'sess-nb',
    undefined,
    {
      envGuard: guard,
      resolveRequestedIdentity: () => requestedIdentity
    }
  )
  const runCellTool = tools.find((t) => t.name === 'notebook_run_cell') ?? tools[0]!

  // 1st cell executes in env A
  await runCellTool.execute('c1', { path: 'nb.ipynb', cellIndex: 0 }, undefined, {
    cwd: '/proj'
  } as never)
  assert.equal(hostCalls, 1)
  assert.equal(guard.getCellRecords().length, 1)

  // Switching to env B without explicit restart blocks before calling host
  requestedIdentity = idB
  const blockedResult = await runCellTool.execute(
    'c2',
    { path: 'nb.ipynb', cellIndex: 1 },
    undefined,
    { cwd: '/proj' } as never
  )
  assert.equal(hostCalls, 1, 'blocked env switch must not execute in stale kernel')
  assert.equal((blockedResult as { isError?: boolean }).isError, true)

  // Explicit switch succeeds and marks mixed environments
  guard.commitExplicitSwitch(idB)
  await runCellTool.execute('c3', { path: 'nb.ipynb', cellIndex: 1 }, undefined, {
    cwd: '/proj'
  } as never)
  assert.equal(hostCalls, 2)
  assert.equal(guard.hasMixedEnvironments(), true)
})

test('Part 2 P2 wiring: sessionCapabilityCatalog preserves metadata and live-resource-prompt runs shadow vs inject cleanly', async () => {
  const parsed = sessionCapabilityCatalog({
    generation: 'gen-42',
    installedWrappers: [
      {
        id: 'local/modules/zz-table-audit',
        title: 'Table Audit',
        summary: '检测重复行并统计缺失值',
        version: '1.2.0',
        source: 'project',
        platforms: ['darwin', 'linux'],
        executionLocality: 'worker_local',
        inputs: ['csv', 'tsv'],
        outputs: ['quality_report']
      }
    ],
    catalogPackages: []
  })
  assert.equal(parsed?.generation, 'gen-42')
  assert.equal(parsed?.installedWrappers[0]?.version, '1.2.0')
  assert.deepEqual(parsed?.installedWrappers[0]?.inputs, ['csv', 'tsv'])

  const fakeLoader = { getAgentsFiles: () => ({ agentsFiles: [] }) } as never
  const diagnostics = createCapabilityDiagnosticsCollector()
  const baseContext = (
    prompt: string
  ): {
    projectId: string
    taskGoal: string
    role: 'PlanStep'
    mode: 'plan_execute'
    executionHost: 'local'
    platform: 'darwin'
    catalogGeneration: string
    permissionVersion: number
    envFingerprint: string
  } => ({
    projectId: 'p1',
    taskGoal: prompt,
    role: 'PlanStep' as const,
    mode: 'plan_execute' as const,
    executionHost: 'local' as const,
    platform: 'darwin' as const,
    catalogGeneration: 'gen-42',
    permissionVersion: 1,
    envFingerprint: 'py:base'
  })

  // Shadow mode: records telemetry, zero prompt mutation
  let shadowHandler:
    | ((ev: { systemPrompt: string[]; prompt?: string }) => { systemPrompt: string[] } | undefined)
    | undefined
  const shadowExt = createLiveResourcePromptExtension({
    snapshot: { personaMarkdown: '', capabilityCatalog: parsed },
    loader: () => fakeLoader,
    includeSkills: false,
    diagnostics,
    dynamicDiscovery: { mode: 'shadow', getContext: baseContext }
  })
  shadowExt({
    on: (_ev: string, fn: typeof shadowHandler) => {
      shadowHandler = fn
    }
  } as never)
  const shadowRes = shadowHandler!({
    systemPrompt: ['base'],
    prompt: '表格里有多少空值和重复记录？'
  })
  assert.ok(shadowRes)
  assert.equal(
    shadowRes!.systemPrompt.some((b) => b.includes('<phi_task_candidates')),
    false,
    'shadow mode must not inject task candidates into systemPrompt'
  )
  assert.ok(
    diagnostics
      .snapshot()
      .some(
        (e) =>
          e.kind === 'task_discovery' && e.deliveredIds.includes('local/modules/zz-table-audit')
      )
  )

  // Inject mode: injects once after stable liveBlock, then at-most-once guard suppresses repeat
  let injectHandler: typeof shadowHandler
  const injectExt = createLiveResourcePromptExtension({
    snapshot: { personaMarkdown: '', capabilityCatalog: parsed },
    loader: () => fakeLoader,
    includeSkills: false,
    dynamicDiscovery: { mode: 'inject', getContext: baseContext }
  })
  injectExt({
    on: (_ev: string, fn: typeof shadowHandler) => {
      injectHandler = fn
    }
  } as never)
  const firstTurn = injectHandler!({
    systemPrompt: ['base'],
    prompt: '表格里有多少空值和重复记录？'
  })
  assert.equal(
    firstTurn!.systemPrompt.some((b) => b.includes('<phi_task_candidates')),
    true
  )
  const secondTurn = injectHandler!({
    systemPrompt: firstTurn!.systemPrompt,
    prompt: '表格里有多少空值和重复记录？'
  })
  assert.equal(
    secondTurn!.systemPrompt.some((b) => b.includes('<phi_task_candidates')),
    false,
    'at-most-once guard must not repeatedly inject the same capability'
  )
})

test('Part 2 P3/P4 wiring: PlanExecutor enforces required step.route even without checks and provenance-report records methodConstraints', async () => {
  const spec: PlanSpec = {
    version: 2,
    goal: 'Run required wrapper X',
    steps: [
      {
        id: 'step-x',
        title: 'Run X',
        instructions: 'Execute local/modules/x',
        acceptance: 'Output ready',
        dependsOn: [],
        route: {
          capability: { kind: 'wrapper', source: 'project', id: 'local/modules/x' },
          selection: 'required'
        }
      }
    ]
  }

  // 1. Only a script ran (missing required wrapper X) -> PlanExecutor fails step despite zero `checks`!
  const storeMissing = new ExecutionEvidenceStore()
  storeMissing.ingestReceipt({
    eventId: 'ev-script',
    executionId: 'exec-script',
    seq: 1,
    kind: 'terminal',
    timestamp: '2026-12-13T00:00:00Z',
    capability: { kind: 'script', id: 'hack.py' },
    status: 'succeeded'
  })

  let savedState: PlanRunState | undefined
  let resolvePaused: (() => void) | undefined
  const pausedDone = new Promise<void>((resolve) => {
    resolvePaused = resolve
  })
  let attemptCount = 0
  const executorFail = createPlanExecutor({
    runner: {
      start: async () => {
        attemptCount += 1
        return {
          runId: `r-${attemptCount}`,
          done: Promise.resolve({
            ok: true as const,
            report: { status: 'completed' as const, text: 'done', missingInputs: [] }
          })
        }
      },
      stop: async () => undefined
    },
    store: {
      write: (s) => {
        savedState = s
        if (s.status === 'paused' || s.status === 'completed') resolvePaused?.()
      }
    },
    events: { emit: () => undefined },
    clock: () => '2026-12-13T00:00:00.000Z',
    ids: () => 'run-fail',
    readStepExecutionEvidence: () => storeMissing.listExecutions()
  })

  await executorFail.start(spec, 'sess-1')
  await pausedDone
  assert.equal(
    savedState?.status,
    'paused',
    'required step.route must pause/fail on script-only evidence'
  )
  const failErr =
    savedState?.steps['step-x']?.error ?? savedState?.steps['step-x']?.previousAttempt?.error ?? ''
  assert.match(failErr, /Required capability "local\/modules\/x"/)

  // 2. Confirmed wrapper X execution -> succeeds and provenance-report records methodConstraints
  const storeOk = new ExecutionEvidenceStore()
  storeOk.ingestReceipt({
    eventId: 'ev-ok',
    executionId: 'exec-ok',
    stepId: 'step-x',
    seq: 1,
    kind: 'terminal',
    timestamp: '2026-12-13T00:00:00Z',
    capability: { kind: 'wrapper', source: 'project', id: 'local/modules/x' },
    status: 'succeeded'
  })

  let okState: PlanRunState | undefined
  let resolveCompleted: (() => void) | undefined
  const completedDone = new Promise<void>((resolve) => {
    resolveCompleted = resolve
  })
  const executorOk = createPlanExecutor({
    runner: {
      start: async () => ({
        runId: 'r-ok',
        done: Promise.resolve({
          ok: true as const,
          report: { status: 'completed' as const, text: 'done', missingInputs: [] }
        })
      }),
      stop: async () => undefined
    },
    store: {
      write: (s) => {
        okState = s
        if (s.status === 'completed' || s.status === 'paused') resolveCompleted?.()
      }
    },
    events: { emit: () => undefined },
    clock: () => '2026-12-13T00:00:00.000Z',
    ids: () => 'run-ok',
    readStepExecutionEvidence: () => storeOk.listExecutions()
  })

  await executorOk.start(spec, 'sess-1')
  await completedDone
  assert.equal(okState?.status, 'completed')

  const provenance = compilePlanProvenanceReport({
    state: okState!,
    includeWrapperStore: false,
    executionEvidence: storeOk.listExecutions()
  })
  assert.equal(provenance.methodConstraints?.completionCheck?.canComplete, true)
  assert.equal(provenance.methodConstraints?.executionsRecorded, 1)
})

test('regression: scriptPathFromRun and remote descriptor populate script for ecosystem parity', () => {
  assert.equal(
    scriptPathFromRun(['Rscript', '/skills/viz/scripts/plot.R', '--dpi', '300']),
    '/skills/viz/scripts/plot.R'
  )
  assert.equal(
    scriptPathFromRun(['python', '/skills/qc/scripts/check.py']),
    '/skills/qc/scripts/check.py'
  )
  assert.equal(scriptPathFromRun(['bash', '/skills/util/scripts/run.sh']), undefined)

  const remoteDesc = remoteScriptToolDescriptor(
    {
      name: 'viz_plot',
      description: 'Plot in R',
      run: ['Rscript', '/skills/viz/scripts/plot.R'],
      args: { type: 'object', properties: {}, additionalProperties: false },
      approval: 'write',
      attachTo: ['main']
    },
    'viz'
  )
  assert.equal(remoteDesc.script, '/skills/viz/scripts/plot.R')
})

test('regression: collectStepMethodIntents respects scope.stepIds and does not apply plan-wide required intents to every step in multi-step plans', () => {
  const step1 = {
    id: 'step-1',
    title: 'Prepare data',
    instructions: 'Prep',
    acceptance: 'Ready',
    dependsOn: []
  }
  const step2 = {
    id: 'step-2',
    title: 'Run tool',
    instructions: 'Run',
    acceptance: 'Done',
    dependsOn: ['step-1']
  }
  const state = {
    id: 'run-1',
    sessionId: 'sess-1',
    status: 'running',
    spec: {
      version: 2,
      goal: 'Multi-step',
      steps: [step1, step2],
      methodIntents: [
        {
          id: 'plan-required',
          mode: 'required',
          target: { kind: 'wrapper', id: 'local/modules/x' },
          source: 'approved_plan',
          sourceRef: 'plan'
        },
        {
          id: 'step2-forbidden',
          mode: 'forbidden',
          target: { kind: 'wrapper', id: 'local/modules/bad' },
          scope: { stepIds: ['step-2'] },
          source: 'approved_plan',
          sourceRef: 'step:step-2'
        },
        {
          id: 'plan-forbidden',
          mode: 'forbidden',
          target: { kind: 'wrapper', id: 'local/modules/never' },
          source: 'approved_plan',
          sourceRef: 'plan'
        }
      ]
    },
    steps: {},
    createdAt: '2026-12-13T00:00:00Z',
    updatedAt: '2026-12-13T00:00:00Z'
  } as unknown as PlanRunState

  const step1Ids = collectStepMethodIntents(state, step1).map((i) => i.id)
  const step2Ids = collectStepMethodIntents(state, step2).map((i) => i.id)
  assert.deepEqual(step1Ids, ['plan-forbidden'])
  assert.deepEqual(step2Ids, ['step2-forbidden', 'plan-forbidden'])
})

test('regression: live-resource-prompt resets recommendedKeys when discovery contextKey changes', () => {
  const parsed = sessionCapabilityCatalog({
    generation: 'gen-1',
    installedWrappers: [
      {
        id: 'local/modules/zz-table-audit',
        title: 'Table Audit',
        summary: '检测重复行并统计缺失值',
        source: 'project',
        platforms: ['darwin', 'linux'],
        executionLocality: 'worker_local',
        inputs: ['csv'],
        outputs: ['quality_report']
      }
    ],
    catalogPackages: []
  })
  let generation = 'gen-1'
  let handler:
    | ((ev: { systemPrompt: string[]; prompt?: string }) => { systemPrompt: string[] } | undefined)
    | undefined
  const ext = createLiveResourcePromptExtension({
    snapshot: { personaMarkdown: '', capabilityCatalog: parsed },
    loader: () => ({ getAgentsFiles: () => ({ agentsFiles: [] }) }) as never,
    includeSkills: false,
    dynamicDiscovery: {
      mode: 'inject',
      getContext: (prompt) => ({
        projectId: 'p1',
        taskGoal: prompt,
        role: 'PlanStep',
        mode: 'plan_execute',
        executionHost: 'local',
        platform: 'darwin',
        catalogGeneration: generation,
        permissionVersion: 1,
        envFingerprint: 'py:base'
      })
    }
  })
  ext({
    on: (_ev: string, fn: typeof handler) => {
      handler = fn
    }
  } as never)

  const turn1 = handler!({ systemPrompt: ['base'], prompt: '表格里有多少空值和重复记录？' })
  assert.equal(
    turn1!.systemPrompt.some((b) => b.includes('<phi_task_candidates')),
    true
  )
  // Same contextKey -> suppressed by at-most-once guard
  const turn2 = handler!({
    systemPrompt: turn1!.systemPrompt,
    prompt: '表格里有多少空值和重复记录？'
  })
  assert.equal(
    turn2!.systemPrompt.some((b) => b.includes('<phi_task_candidates')),
    false
  )
  // ContextKey changes (new catalogGeneration) -> recommendedKeys invalidated and re-injected
  generation = 'gen-2'
  const turn3 = handler!({
    systemPrompt: turn2!.systemPrompt,
    prompt: '表格里有多少空值和重复记录？'
  })
  assert.equal(
    turn3!.systemPrompt.some((b) => b.includes('<phi_task_candidates generation="gen-2">')),
    true
  )
})
