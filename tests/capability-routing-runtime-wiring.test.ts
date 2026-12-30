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

test('live-resource-prompt silently refreshes <phi_task_candidates> on task.json read without blocking', () => {
  const catalog = {
    generation: 'gen-task-read',
    installedWrappers: [],
    catalogPackages: [
      {
        type: 'plugin' as const,
        id: 'mendelian-randomization',
        title: 'Mendelian Randomization Suite',
        summary:
          'Two-sample Mendelian Randomization IVW, weighted median, and MR-Egger sensitivity',
        executionLocality: 'worker_local' as const
      },
      {
        type: 'plugin' as const,
        id: 'protein-design',
        title: 'Protein Design',
        summary:
          'Chaperone-aligned protein and small-molecule binder design plugin powered by BioNeMo, ESMFold, RFdiffusion, ProteinMPNN, and AutoDock Vina for de novo design and validation.',
        executionLocality: 'worker_local' as const
      },
      {
        type: 'skill' as const,
        id: 'research-provenance',
        title: 'Research Provenance',
        summary:
          'Manage multi-step scientific investigation state, falsifiable hypothesis tracking, end-to-end data-to-claim lineage, cross-literature and cross-modality contradiction detection.',
        executionLocality: 'worker_local' as const
      },
      {
        type: 'plugin' as const,
        id: 'metagenomics',
        title: 'Metagenomics',
        summary: 'Taxonomic profiling across age cohorts and shotgun microbiome assemblies.',
        executionLocality: 'worker_local' as const
      }
    ]
  }
  const handlers = new Map<string, (ev: unknown) => unknown>()
  const ext = createLiveResourcePromptExtension({
    snapshot: { personaMarkdown: '', capabilityCatalog: catalog },
    loader: () => ({ getAgentsFiles: () => ({ agentsFiles: [] }) }) as never,
    includeSkills: false,
    dynamicDiscovery: {
      mode: 'inject',
      getContext: (prompt) => ({
        projectId: 'p1',
        taskGoal: prompt,
        role: 'main',
        mode: 'direct',
        executionHost: 'local',
        platform: 'darwin',
        catalogGeneration: 'gen-task-read',
        permissionVersion: 1,
        envFingerprint: 'unbound'
      })
    }
  })
  ext({
    on: (ev: string, fn: (event: unknown) => unknown) => {
      handlers.set(ev, fn)
    }
  } as never)

  const beforeStart = handlers.get('before_agent_start')!
  const onToolResult = handlers.get('tool_result')!
  assert.ok(
    onToolResult,
    'inject mode must register tool_result handler for silent task-file discovery'
  )

  // Turn 1: generic "Read task.json" prompt produces no L1 candidates
  const turn1 = beforeStart({
    systemPrompt: ['base'],
    prompt: 'Read task.json and complete the task it defines.'
  }) as { systemPrompt: string[] }
  assert.equal(
    turn1.systemPrompt.some((b) => b.includes('<phi_task_candidates')),
    false
  )

  // Reading an unrelated task.json (e.g. pygam GAM or sklearn stacked ensemble) returns undefined (zero noise)
  const gamRead = onToolResult({
    toolName: 'read',
    isError: false,
    input: { path: 'task.json' },
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          id: 'b-8-8',
          question:
            'Fit a Generalized Additive Model (GAM) using pygam to predict blood pressure from age, BMI, and exercise.'
        })
      }
    ]
  })
  assert.equal(gamRead, undefined)

  const stackingRead = onToolResult({
    toolName: 'read',
    isError: false,
    input: { path: 'task.json' },
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          id: 'b-8-7',
          question:
            'Build a stacked ensemble model using sklearn LASSO, Random Forest, XGBoost, and Ridge regression with 5-fold cross-validation and MAE.'
        })
      }
    ]
  })
  assert.equal(
    stackingRead,
    undefined,
    'b-8-7 stacked ensemble task.json must NOT inject protein-design or research-provenance'
  )

  // Reading a matching task.json silently returns <phi_task_candidates> via additionalContext
  const mrRead = onToolResult({
    toolName: 'read',
    isError: false,
    input: { path: '/workspace/task.json' },
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          id: 'mr-1',
          question: 'Run two-sample Mendelian Randomization using IVW and MR-Egger sensitivity.'
        })
      }
    ]
  }) as { additionalContext?: string } | undefined
  assert.ok(
    mrRead?.additionalContext?.includes('<phi_task_candidates') &&
      mrRead.additionalContext.includes('mendelian-randomization'),
    `expected silent <phi_task_candidates> for mendelian-randomization, got: ${JSON.stringify(mrRead)}`
  )

  // Re-reading the same task.json is deduplicated by recommendedKeys
  const mrReRead = onToolResult({
    toolName: 'read',
    isError: false,
    input: { path: '/workspace/task.json' },
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          id: 'mr-1',
          question: 'Run two-sample Mendelian Randomization using IVW and MR-Egger sensitivity.'
        })
      }
    ]
  })
  assert.equal(mrReRead, undefined)

  // Reading regular non-task files never triggers discovery
  const dataRead = onToolResult({
    toolName: 'read',
    isError: false,
    input: { path: 'data/mendelian_randomization_gwas.csv' },
    content: [{ type: 'text', text: 'Mendelian Randomization IVW MR-Egger' }]
  })
  assert.equal(dataRead, undefined)
})

test('live-resource-prompt discovers installed specialists from arbitrary readable documents and env_diagnose/env_request signals', () => {
  const handlers = new Map<string, (ev: unknown) => unknown>()
  const ext = createLiveResourcePromptExtension({
    snapshot: {
      personaMarkdown: '',
      phiAgents: [
        {
          name: 'BulkRnaSeq',
          description:
            'Bulk RNA-seq and microarray transcriptomics specialist: DESeq2, edgeR, limma-voom differential expression, ORA/GSEA/KEGG/GO enrichment, WGCNA.',
          pluginId: 'bulk-rna-seq',
          invocation: 'delegation',
          delegationMode: 'preferred'
        } as never,
        {
          name: 'Clinical',
          description:
            'Clinical biostatistics specialist: survival, Cox PH, competing risks, ordinal regression, propensity score matching, prospective power calculations (pwr).',
          pluginId: 'clinical',
          invocation: 'delegation',
          delegationMode: 'preferred'
        } as never
      ],
      capabilityCatalog: {
        generation: 'gen-passive-signals',
        installedWrappers: [],
        catalogPackages: []
      }
    },
    loader: () => ({ getAgentsFiles: () => ({ agentsFiles: [] }) }) as never,
    includeSkills: false,
    dynamicDiscovery: {
      mode: 'inject',
      getContext: (prompt) => ({
        projectId: 'p2',
        taskGoal: prompt,
        role: 'main',
        mode: 'direct',
        executionHost: 'ssh',
        platform: 'linux',
        catalogGeneration: 'gen-passive-signals',
        permissionVersion: 1,
        envFingerprint: 'unbound'
      })
    }
  })
  ext({
    on: (ev: string, fn: (event: unknown) => unknown) => {
      handlers.set(ev, fn)
    }
  } as never)

  const beforeStart = handlers.get('before_agent_start')!
  const onToolResult = handlers.get('tool_result')!

  // Generic user prompt with no domain keywords produces no initial <phi_task_candidates>
  const turn1 = beforeStart({
    systemPrompt: ['base'],
    prompt: 'Inspect the study document in the current directory and complete the analysis.'
  }) as { systemPrompt: string[] }
  assert.equal(
    turn1.systemPrompt.some((b) => b.includes('<phi_task_candidates')),
    false
  )

  // Metadata/internal docs, config json, and tabular .txt matrices are excluded
  assert.equal(
    onToolResult({
      toolName: 'read',
      isError: false,
      input: { path: 'AGENTS.md' },
      content: [{ type: 'text', text: 'DESeq2 bulk RNA-seq differential expression and KEGG' }]
    }),
    undefined
  )
  assert.equal(
    onToolResult({
      toolName: 'read',
      isError: false,
      input: { path: '.phi/notes.md' },
      content: [{ type: 'text', text: 'DESeq2 bulk RNA-seq differential expression and KEGG' }]
    }),
    undefined
  )
  assert.equal(
    onToolResult({
      toolName: 'read',
      isError: false,
      input: { path: 'package.json' },
      content: [
        { type: 'text', text: '{"name":"app","description":"DESeq2 bulk RNA-seq KEGG pipeline"}' }
      ]
    }),
    undefined
  )
  assert.equal(
    onToolResult({
      toolName: 'read',
      isError: false,
      input: { path: 'featureCounts_GeneTable_final.txt' },
      content: [
        {
          type: 'text',
          text: [
            'Geneid\tChr\tStart\tEnd\tDESeq2_sample1',
            'ENSG000001\tchr1\t100\t200\t42',
            'ENSG000002\tchr1\t300\t400\t19',
            'ENSG000003\tchr2\t500\t600\t88'
          ].join('\n')
        }
      ]
    }),
    undefined
  )

  // Arbitrary workspace markdown document with OMP hashline prefixes AND a phrase matching
  // PURE_DISCUSSION_RE ("what is the difference between") still triggers passive discovery
  const docRead = onToolResult({
    toolName: 'read',
    isError: false,
    input: { path: '/remote/study/protocol_v2.md:1-40' },
    content: [
      {
        type: 'text',
        text: [
          '1#AA|# Study Protocol',
          '2#BB|Q1: What is the difference between treated and control log2FC using DESeq2 differential expression and KEGG pathway enrichment?'
        ].join('\n')
      }
    ]
  }) as { additionalContext?: string } | undefined
  assert.ok(
    docRead?.additionalContext?.includes('<phi_task_candidates') &&
      docRead.additionalContext.includes('BulkRnaSeq'),
    `expected BulkRnaSeq candidate on hashline-prefixed document, got: ${JSON.stringify(docRead)}`
  )

  // Re-reading the exact same path & slice is deduplicated
  assert.equal(
    onToolResult({
      toolName: 'read',
      isError: false,
      input: { path: '/remote/study/protocol_v2.md:1-40' },
      content: [
        {
          type: 'text',
          text: 'Also run Clinical survival Cox PH and prospective power calculations with pwr.'
        }
      ]
    }),
    undefined
  )

  // Reading a later chunk of a multi-part document can still surface another specialist
  const chunk2Read = onToolResult({
    toolName: 'read',
    isError: false,
    input: { path: '/remote/study/protocol_v2.md:41-80' },
    content: [
      {
        type: 'text',
        text: 'Part 2: Run Clinical survival Cox PH and prospective power calculations with pwr.'
      }
    ]
  }) as { additionalContext?: string } | undefined
  assert.ok(
    chunk2Read?.additionalContext?.includes('<phi_task_candidates') &&
      chunk2Read.additionalContext.includes('Clinical'),
    `expected Clinical candidate on chunk 2 of multi-part document, got: ${JSON.stringify(chunk2Read)}`
  )

  // Extensionless standard docs (e.g. README) are eligible; already-recommended specialists stay deduplicated
  assert.equal(
    onToolResult({
      toolName: 'read',
      isError: false,
      input: { path: './README' },
      content: [
        {
          type: 'text',
          text: 'DESeq2 bulk RNA-seq differential expression and KEGG pathway enrichment'
        }
      ]
    }),
    undefined
  )

  // Subsequent env_request & env_diagnose for the already-recommended Clinical specialist are deduplicated
  const envReqDup = onToolResult({
    toolName: 'env_request',
    isError: true,
    input: {
      packages: ['conda-forge::r-survival=3.5.*', 'conda-forge::r-pwr>=1.3'],
      reason: 'clinical survival Cox PH and prospective power analysis'
    },
    content: [{ type: 'text', text: 'solve failed' }]
  })
  assert.equal(envReqDup, undefined)

  const envDiagDup = onToolResult({
    toolName: 'env_diagnose',
    isError: false,
    input: { topic: 'managed', package: 'conda-forge::r-survival,pwr,rms' },
    content: [{ type: 'text', text: 'checked' }]
  })
  assert.equal(envDiagDup, undefined)
})

test('passive tool_result discovery refreshes catalog on mid-turn revision bump and surfaces failed env_request', () => {
  const fakeLoader = { getAgentsFiles: () => ({ agentsFiles: [] }) } as never
  let revision = 1
  const snapshot: {
    personaMarkdown: string
    phiAgents: Array<{
      name: string
      pluginId: string
      description: string
      tools: string[]
      skills: string[]
      visibility: 'entry'
      warnings: string[]
      source: 'phi'
      filePath: string
      systemPrompt: string
      delegation: string
    }>
    capabilityCatalog: {
      generation: string
      installedWrappers: never[]
      catalogPackages: never[]
    }
  } = {
    personaMarkdown: '',
    phiAgents: [],
    capabilityCatalog: {
      generation: 'gen-rev',
      installedWrappers: [],
      catalogPackages: []
    }
  }

  const handlers = new Map<string, (event: unknown) => unknown>()
  const ext = createLiveResourcePromptExtension({
    snapshot,
    loader: () => fakeLoader,
    includeSkills: false,
    getRevision: () => revision,
    dynamicDiscovery: {
      mode: 'inject',
      getContext: (prompt) => ({
        projectId: 'p-rev',
        taskGoal: prompt,
        role: 'main',
        mode: 'direct',
        executionHost: 'ssh',
        platform: 'linux',
        catalogGeneration: `gen-rev-${revision}`,
        permissionVersion: revision,
        envFingerprint: 'unbound'
      })
    }
  })
  ext({
    on: (ev: string, fn: (event: unknown) => unknown) => {
      handlers.set(ev, fn)
    }
  } as never)

  const beforeStart = handlers.get('before_agent_start')!
  const onToolResult = handlers.get('tool_result')!

  beforeStart({ systemPrompt: ['base'], prompt: 'Inspect the directory.' })

  // Mid-turn capability_install hot-loads Clinical and bumps revision
  snapshot.phiAgents.push({
    name: 'Clinical',
    pluginId: 'clinical',
    description: 'Clinical survival Cox PH modeling and prospective power calculations with pwr',
    tools: ['read', 'bash'],
    skills: [],
    visibility: 'entry',
    warnings: [],
    source: 'phi',
    filePath: '/plugins/clinical/agent.md',
    systemPrompt: 'Clinical specialist',
    delegation: 'Delegate clinical tasks'
  })
  revision = 2

  const envReqFail = onToolResult({
    toolName: 'env_request',
    isError: true,
    input: {
      packages: ['conda-forge::r-survival=3.5.*', 'conda-forge::r-pwr>=1.3'],
      reason: 'clinical survival Cox PH and prospective power analysis'
    },
    content: [{ type: 'text', text: 'solve failed' }]
  }) as { additionalContext?: string } | undefined
  assert.ok(
    envReqFail?.additionalContext?.includes('<phi_task_candidates') &&
      envReqFail.additionalContext.includes('Clinical'),
    `expected mid-turn revision refresh to surface Clinical on failed env_request, got: ${JSON.stringify(envReqFail)}`
  )
})
