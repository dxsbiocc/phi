import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { createPlanStepsExtension } from '../src/main/agent/engine/phi-extension/extensions/plan-steps'
import { createExecutionHarnessExtension } from '../src/main/agent/engine/phi-extension/extensions/execution-harness'
import { ExecutionEvidenceStore } from '../src/main/agent/engine/phi-extension/lib/execution-evidence'
import {
  extractToolResultReceipt,
  unwrapXdevToolArgs
} from '../src/main/agent/engine/phi-extension/lib/tool-receipt-extractor'
import { KernelPlanCoordinator } from '../src/kernel/plans/coordinator'
import {
  readPlanRunExecutionEvidence,
  writePlanRunExecutionEvidence
} from '../src/main/agent/plan/persistence/plan-run-store'
import { agentRunCompletions } from '../src/main/agent/plan/execution/agent-run-completions'
import {
  createProcessOwnershipExtension,
  installProcessOwnershipToolWrapper
} from '../src/main/agent/engine/phi-extension/extensions/process-ownership'
import {
  PersistentProcessEnvGuard,
  type RuntimeEnvironmentIdentity
} from '../src/main/agent/engine/phi-extension/lib/managed-env-identity'
import { buildControlledChildMcpTools } from '../src/main/agent/engine/in-process/child-mcp-proxy'
import { createCapabilityActivationController } from '../src/main/agent/engine/in-process/capability-activation'
import { buildSessionNotebookTools } from '../src/main/agent/engine/in-process/session-notebook-tools'
import {
  buildApprovedPreInstallBatch,
  type PreInstallItem
} from '../src/main/agent/engine/phi-extension/lib/preinstall-approval'
import { runApprovedPreInstallBatch } from '../src/main/agent/packages/preinstall-batch-runner'
import { createCapabilityHost } from '../src/main/agent/packages/capability-host'
import { createPlanRunService } from '../src/main/agent/plan/plan-run-service'
import { reviewPlanAgainstMethodIntents } from '../src/main/agent/engine/phi-extension/lib/method-constraints'
import { planEnglish } from '../src/renderer/src/features/plan/lib/planCopy.en'
import { planChinese } from '../src/renderer/src/features/plan/lib/planCopy.zh-CN'
import type { PhiTool } from '../src/main/agent/engine/types'
import type { PlanMethodIntent } from '../src/shared/planRunTypes'

describe('Part 2 Host & UI Wiring (§2.2, §2.3, §3.1, §3.3, §3.4, §3.5, §3.6)', () => {
  it('propose_plan_steps schema exposes V2 route, guidanceSkills, and methodIntents', () => {
    let registeredTool: { parameters?: Record<string, unknown> } | undefined
    const factory = createPlanStepsExtension({
      planExecuteModeActive: () => true,
      submitPlanSteps: async () => ({ content: [{ type: 'text', text: 'ok' }] })
    } as never)
    factory({
      registerTool: (def: { parameters?: Record<string, unknown> }) => {
        registeredTool = def
      }
    } as never)
    assert.ok(registeredTool?.parameters)
    const rootProps = (registeredTool.parameters as { properties: Record<string, unknown> })
      .properties
    assert.ok(
      rootProps.methodIntents,
      'methodIntents must be declared on propose_plan_steps schema'
    )
    const stepsSchema = rootProps.steps as { items: { properties: Record<string, unknown> } }
    assert.ok(
      stepsSchema.items.properties.route,
      'step.route must be declared on propose_plan_steps schema'
    )
    assert.ok(
      stepsSchema.items.properties.guidanceSkills,
      'step.guidanceSkills must be declared on propose_plan_steps schema'
    )
  })

  it('PlanReviewSteps localization copy defines matching EN and ZH-CN method constraint keys', () => {
    assert.equal(planEnglish.methodConstraintMode('required'), 'Required')
    assert.equal(planChinese.methodConstraintMode('required'), '必选')
    assert.equal(planEnglish.methodConstraintMode('forbidden'), 'Forbidden')
    assert.equal(planChinese.methodConstraintMode('forbidden'), '禁止')
    assert.ok(planEnglish.stepRoute('wrapper:fastqc').includes('wrapper:fastqc'))
    assert.ok(planChinese.stepRoute('wrapper:fastqc').includes('wrapper:fastqc'))
    assert.ok(planEnglish.stepGuidanceSkills('rnaseq-qc').includes('rnaseq-qc'))
    assert.ok(planChinese.stepGuidanceSkills('rnaseq-qc').includes('rnaseq-qc'))
  })

  it('Direct/Auto execution harness wraps continuation, parses single-underscore MCP, keeps async wrapper_run at submit, and blocks user denials', () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    const intents: PlanMethodIntent[] = [
      {
        id: 'req-mcp',
        mode: 'required',
        target: { kind: 'mcp', server: 'pubmed', tool: 'search_articles' },
        source: 'user',
        sourceRef: 'msg-1'
      },
      {
        id: 'forb-skill',
        mode: 'forbidden',
        target: { kind: 'skill', id: 'legacy-qc' },
        source: 'user',
        sourceRef: 'msg-1'
      }
    ]
    const evidenceStore = new ExecutionEvidenceStore()
    const ext = createExecutionHarnessExtension({
      getMethodIntents: () => intents,
      evidenceStore
    })
    ext({
      on: (name: string, fn: (...args: unknown[]) => unknown) => {
        handlers.set(name, fn)
      },
      getActiveTools: () => ['mcp__pubmed_search_articles', 'skill_run', 'wrapper_run']
    } as never)

    const stopHandler = handlers.get('session_stop') ?? handlers.get('agent_end')
    const toolResultHandler = handlers.get('tool_result')
    const beforeStartHandler = handlers.get('before_agent_start')
    const turnStartHandler = handlers.get('turn_start')
    assert.ok(toolResultHandler)
    assert.ok(stopHandler)
    assert.ok(beforeStartHandler)
    assert.ok(turnStartHandler)

    // 1. Non-error user denial records status=cancelled (never succeeded)
    toolResultHandler(
      {
        toolCallId: 'tc-denied',
        toolName: 'mcp__pubmed_search_articles',
        input: { query: 'BRCA1' },
        content: [{ type: 'text', text: 'user denied' }],
        details: { status: 'declined' },
        isError: false
      },
      {}
    )
    assert.equal(evidenceStore.getExecution('tc-denied')?.status, 'cancelled')

    // On a non-waiting turn, missing required intent blocks completion with <phi_execution_harness>
    turnStartHandler({}, {})
    const blocked = stopHandler(
      {
        last_assistant_message: { role: 'assistant', content: [{ type: 'text', text: 'Done!' }] }
      },
      {}
    ) as { continue?: boolean; additionalContext?: string } | undefined
    assert.equal(blocked?.continue, true)
    assert.match(blocked?.additionalContext ?? '', /^<phi_execution_harness>/)

    // 2. Feeding the continuation prompt back into before_agent_start MUST NOT resetRun/wipe evidence
    beforeStartHandler({ prompt: blocked!.additionalContext }, {})
    assert.ok(
      evidenceStore.getExecution('tc-denied'),
      'continuation prompt must not wipe prior evidence'
    )

    // 3. Single-underscore MCP wire name satisfies required intent
    toolResultHandler(
      {
        toolCallId: 'tc-ok',
        toolName: 'mcp__pubmed_search_articles',
        input: { query: 'BRCA1' },
        content: [{ type: 'text', text: 'articles...' }],
        isError: false
      },
      {}
    )
    const allowed = stopHandler(
      {
        last_assistant_message: { role: 'assistant', content: [{ type: 'text', text: 'Done!' }] }
      },
      {}
    )
    assert.equal(allowed, undefined)

    // 4. Forbidden skill execution blocks completion
    toolResultHandler(
      {
        toolCallId: 'tc-forb',
        toolName: 'skill_run',
        input: { skill: 'legacy-qc' },
        content: [{ type: 'text', text: 'ok' }],
        isError: false
      },
      {}
    )
    const blockedForbidden = stopHandler(
      {
        last_assistant_message: { role: 'assistant', content: [{ type: 'text', text: 'Done!' }] }
      },
      {}
    ) as { continue?: boolean; additionalContext?: string } | undefined
    assert.equal(blockedForbidden?.continue, true)
    assert.match(
      blockedForbidden?.additionalContext ?? '',
      /Method constraint verification blocked completion/
    )

    // 5. Async wrapper_run start stays submitted_only (never fabricated terminal succeeded)
    const asyncExt = createExecutionHarnessExtension({
      getMethodIntents: () => [
        {
          id: 'req-fastqc',
          mode: 'required',
          target: { kind: 'wrapper', id: 'fastqc' },
          source: 'user',
          sourceRef: 'msg-2'
        }
      ]
    })
    const asyncHandlers = new Map<string, (...args: unknown[]) => unknown>()
    asyncExt({
      on: (name: string, fn: (...args: unknown[]) => unknown) => asyncHandlers.set(name, fn),
      getActiveTools: () => ['wrapper_run']
    } as never)
    asyncHandlers.get('tool_result')!(
      {
        toolCallId: 'tc-wrap',
        toolName: 'wrapper_run',
        input: { wrapper: 'fastqc' },
        content: [{ type: 'text', text: 'started' }],
        details: { kind: 'wrapper_run_started', id: 'fastqc' },
        isError: false
      },
      {}
    )
    const asyncStop = (asyncHandlers.get('session_stop') ?? asyncHandlers.get('agent_end'))!(
      {
        last_assistant_message: { role: 'assistant', content: [{ type: 'text', text: 'Done!' }] }
      },
      {}
    ) as { continue?: boolean } | undefined
    assert.equal(asyncStop?.continue, true)
  })

  it('PlanRunService exposes live recordToolReceipt and getEvidenceStore', () => {
    const service = createPlanRunService({
      engine: {
        agentRuns: {
          start: async () => ({ runId: 'ar-1' }),
          stop: async () => undefined
        }
      },
      resolveRuntimeSessionId: () => 'rt-1',
      timeline: {
        append: (_s, e) => e,
        broadcast: () => undefined
      },
      continueConversation: () => undefined,
      logError: () => undefined
    })
    assert.ok(service.recordToolReceipt)
    assert.ok(service.getEvidenceStore)
    const res = service.recordToolReceipt!({
      eventId: 'ev-1',
      executionId: 'ex-1',
      seq: 1,
      kind: 'terminal',
      timestamp: new Date().toISOString(),
      stepId: 'step-1',
      capability: { kind: 'wrapper', id: 'fastqc' },
      status: 'succeeded',
      schemaValid: true
    })
    assert.equal(res.applied, true)
    assert.equal(service.getEvidenceStore!().listExecutions().length, 1)
  })

  it('installProcessOwnershipToolWrapper enforces evalEnvGuard without poisoning on failed first eval', async () => {
    const guard = new PersistentProcessEnvGuard()
    let currentEnv: RuntimeEnvironmentIdentity = {
      ecosystem: 'python',
      host: 'local',
      source: 'managed',
      entryPath: '/envs/env-a/bin/python',
      prefix: '/envs/env-a',
      envName: 'env-a',
      lockSha256: 'sha-a'
    }
    let shouldFail = true
    const evalTool = {
      execute: async (_id: string, args: unknown) => {
        if (shouldFail) return { isError: true, content: [{ type: 'text', text: 'syntax error' }] }
        return { isError: false, content: [{ type: 'text', text: JSON.stringify(args) }] }
      }
    }
    installProcessOwnershipToolWrapper(
      {
        getToolByName: (name) => (name === 'eval' ? evalTool : undefined)
      },
      { sessionId: 'sess-1' },
      {
        evalEnvGuard: guard,
        resolveEvalEnvIdentity: () => currentEnv
      }
    )

    // 1. Failed first eval must NOT lock activeIdentity
    const first = (await evalTool.execute('tc-1', { code: 'x = 1', language: 'python' })) as {
      isError?: boolean
    }
    assert.equal(first.isError, true)
    assert.equal(guard.getActiveIdentity(), undefined)

    // 2. Successful eval locks env-a
    shouldFail = false
    await evalTool.execute('tc-2', { code: 'x = 1', language: 'python' })
    assert.equal(guard.getActiveIdentity()?.envName, 'env-a')

    // 3. Silent switch to env-b is blocked with restart options
    currentEnv = {
      ecosystem: 'python',
      host: 'local',
      source: 'managed',
      entryPath: '/envs/env-b/bin/python',
      prefix: '/envs/env-b',
      envName: 'env-b',
      lockSha256: 'sha-b'
    }
    await assert.rejects(
      async () => evalTool.execute('tc-3', { code: 'x = 2', language: 'python' }),
      /restart_with_new_env/
    )
  })

  it('buildControlledChildMcpTools enforces role denial and 4-class locality gating', async () => {
    let calls = 0
    const makeTool = (name: string): PhiTool => ({
      name,
      label: name,
      description: name,
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        calls += 1
        return { content: [{ type: 'text', text: `ran:${name}` }] }
      }
    })
    const candidates = [
      {
        name: 'mcp__local__a',
        server: 'local',
        locality: 'desktop_host_bound' as const,
        tool: makeTool('mcp__local__a')
      },
      { name: 'mcp__undeclared__b', server: 'undeclared', tool: makeTool('mcp__undeclared__b') },
      {
        name: 'mcp__pub__c',
        server: 'pub',
        locality: 'desktop_remote_safe' as const,
        tool: makeTool('mcp__pub__c')
      },
      {
        name: 'mcp__rem__d',
        server: 'rem',
        locality: 'remote_worker_supported' as const,
        tool: makeTool('mcp__rem__d')
      }
    ]

    // PlanInspect & ScientificAudit are ALWAYS denied
    for (const roleName of ['PlanInspect', 'ScientificAudit']) {
      const denied = buildControlledChildMcpTools(candidates, {
        roleName,
        executionHost: 'local',
        egressAuthorized: true
      })
      assert.equal(denied.tools.length, 0)
      assert.equal(denied.blocked.length, 4)
      assert.ok(denied.blocked.every((b) => b.reason === 'role_mcp_forbidden'))
    }

    // PlanStep on SSH without egressAuthorized: only remote_worker_supported passes
    const sshNoEgress = buildControlledChildMcpTools(candidates, {
      roleName: 'PlanStep',
      executionHost: 'ssh',
      egressAuthorized: false
    })
    assert.deepEqual(
      sshNoEgress.tools.map((t) => t.name),
      ['mcp__rem__d']
    )
    assert.equal(
      sshNoEgress.blocked.find((b) => b.name === 'mcp__pub__c')?.reason,
      'egress_not_authorized'
    )
    assert.equal(
      sshNoEgress.blocked.find((b) => b.name === 'mcp__undeclared__b')?.reason,
      'host_incompatible'
    )

    // PlanStep on SSH with egressAuthorized: desktop_remote_safe + remote_worker_supported pass
    const sshWithEgress = buildControlledChildMcpTools(candidates, {
      roleName: 'PlanStep',
      executionHost: 'ssh',
      egressAuthorized: true
    })
    assert.deepEqual(
      sshWithEgress.tools.map((t) => t.name),
      ['mcp__pub__c', 'mcp__rem__d']
    )
    await sshWithEgress.tools[0]!.execute('tc-1', {}, undefined, undefined, undefined)
    assert.equal(calls, 1)
  })

  it('runApprovedPreInstallBatch and CapabilityHost keep batch pre-install disabled by default and verify fingerprints when enabled', async () => {
    const items: PreInstallItem[] = [
      {
        packageId: 'pkg-a',
        version: '1.0.0',
        source: 'official',
        trustLevel: 'official',
        targetHost: 'local',
        scope: 'project',
        envLockDigest: 'lock-1'
      },
      {
        packageId: 'pkg-b',
        version: '2.0.0',
        source: 'official',
        trustLevel: 'official',
        targetHost: 'local',
        scope: 'project',
        envLockDigest: 'lock-2',
        dependsOn: ['pkg-a']
      }
    ]
    const batch = buildApprovedPreInstallBatch({
      planRevision: 1,
      allItems: items,
      selectedPackageIds: ['pkg-b']
    })

    // Default off via CapabilityHost
    const host = createCapabilityHost({
      service: {
        search: async () => ({ candidates: [], canFindExternal: false }),
        install: async () => ({ ok: true })
      } as never,
      external: {
        findSkills: async () => ({}),
        install: async () => ({}),
        ownsCandidate: () => false
      },
      resolveRun: () => ({ assertCurrent: () => undefined })
    })
    let executed = 0
    const disabledRes = await host.executePreInstallBatch(
      { batch, currentPlanRevision: 1, liveItems: items },
      async () => {
        executed += 1
      }
    )
    assert.equal(disabledRes.ok, false)
    assert.equal(disabledRes.disabled, true)
    assert.equal(executed, 0)

    // Enabled: partial failure on pkg-b then retry skips completed pkg-a
    const installedOrder: string[] = []
    let failB = true
    const firstRun = await runApprovedPreInstallBatch(
      { batch, currentPlanRevision: 1, liveItems: items },
      {
        enabled: true,
        installItem: async (item) => {
          installedOrder.push(item.packageId)
          if (item.packageId === 'pkg-b' && failB) throw new Error('network_timeout')
        }
      }
    )
    assert.equal(firstRun.ok, false)
    assert.equal(firstRun.installedKeys.length, 1)
    assert.equal(Object.keys(firstRun.progress.failedItems).length, 1)

    failB = false
    const retryRun = await runApprovedPreInstallBatch(
      { batch, currentPlanRevision: 1, liveItems: items, progress: firstRun.progress },
      {
        enabled: true,
        installItem: async (item) => {
          installedOrder.push(item.packageId)
        }
      }
    )
    assert.equal(retryRun.ok, true)
    assert.equal(retryRun.reusedKeys.length, 1)
    assert.deepEqual(installedOrder, ['pkg-a', 'pkg-b', 'pkg-b'])

    // Drift detection blocks execution before installing anything
    const drifted = await runApprovedPreInstallBatch(
      {
        batch,
        currentPlanRevision: 2,
        liveItems: items
      },
      {
        enabled: true,
        installItem: async () => {
          throw new Error('must not execute on drift')
        }
      }
    )
    assert.equal(drifted.ok, false)
    assert.ok(drifted.invalidatedDrift.length > 0)
  })

  it('Adversarial Part 2 regressions: topo-sort & cascade-skip preinstall, case-insensitive MCP deny, active-only proxy, concurrent eval & per-notebook guards', async () => {
    // 1. Pre-install topo-sort when [pkg-b, pkg-a] is reversed + cascade skip when pkg-a fails + packageId-keyed failedItems cleanup
    const reversedItems: PreInstallItem[] = [
      {
        packageId: 'pkg-b',
        version: '2.0.0',
        source: 'official',
        trustLevel: 'official',
        targetHost: 'local',
        scope: 'project',
        envLockDigest: 'lock-2',
        dependsOn: ['pkg-a']
      },
      {
        packageId: 'pkg-a',
        version: '1.0.0',
        source: 'official',
        trustLevel: 'official',
        targetHost: 'local',
        scope: 'project',
        envLockDigest: 'lock-1'
      }
    ]
    const batch = buildApprovedPreInstallBatch({
      planRevision: 1,
      allItems: reversedItems,
      selectedPackageIds: ['pkg-b']
    })
    const attemptedOnFail: string[] = []
    const failA = await runApprovedPreInstallBatch(
      {
        batch,
        currentPlanRevision: 1,
        liveItems: reversedItems,
        progress: { completedFingerprints: new Set(), failedItems: { 'pkg-a': 'old_err' } }
      },
      {
        enabled: true,
        installItem: async (item) => {
          attemptedOnFail.push(item.packageId)
          if (item.packageId === 'pkg-a') throw new Error('disk_full')
        }
      }
    )
    assert.equal(failA.ok, false)
    assert.deepEqual(attemptedOnFail, ['pkg-a'])
    assert.match(Object.values(failA.progress.failedItems).join(','), /dependency_failed:pkg-a/)

    const retryOrder: string[] = []
    const retryOk = await runApprovedPreInstallBatch(
      {
        batch,
        currentPlanRevision: 1,
        liveItems: reversedItems,
        progress: failA.progress
      },
      {
        enabled: true,
        installItem: async (item) => {
          retryOrder.push(item.packageId)
        }
      }
    )
    assert.equal(retryOk.ok, true)
    assert.deepEqual(retryOrder, ['pkg-a', 'pkg-b'])
    assert.equal(retryOk.progress.failedItems['pkg-a'], undefined)

    // 2. Case-insensitive role denial in child-mcp-proxy + active-only filtering in CapabilityActivationController
    const makeMcp = (name: string): PhiTool => ({
      name,
      label: name,
      description: name,
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: [{ type: 'text', text: 'ok' }] })
    })
    const caseDenied = buildControlledChildMcpTools(
      [
        {
          name: 'mcp__s_t',
          server: 's',
          locality: 'remote_worker_supported',
          tool: makeMcp('mcp__s_t')
        }
      ],
      { roleName: 'planinspect', executionHost: 'local', egressAuthorized: true }
    )
    assert.equal(caseDenied.tools.length, 0)
    assert.equal(caseDenied.blocked[0]?.reason, 'role_mcp_forbidden')

    const controller = createCapabilityActivationController({ threshold: 1 })
    controller.setInitialDesktopMcp({
      tools: [makeMcp('mcp__s_a'), makeMcp('mcp__s_b')],
      close: async () => undefined
    } as never)
    // Threshold=1 with 2 tools means both are deferred/inactive initially
    assert.equal(controller.listActiveDesktopToolsForProxy().length, 0)

    // 3. Per-notebook guard isolation (two distinct notebooks with Python vs R do not collide)
    const guards = new Map<string, PersistentProcessEnvGuard>()
    const nbTools = buildSessionNotebookTools(
      async () => ({ cellId: 'c1', ok: true }),
      'sess-nb',
      undefined,
      {
        getEnvGuard: (key) => {
          let g = guards.get(key)
          if (!g) {
            g = new PersistentProcessEnvGuard()
            guards.set(key, g)
          }
          return g
        },
        resolveRequestedIdentity: (req) => {
          const r = req as { params?: { path?: string } }
          const isR = r.params?.path?.includes('r.ipynb')
          return {
            ecosystem: isR ? 'r' : 'python',
            host: 'local',
            source: 'managed',
            entryPath: isR ? '/r/bin/Rscript' : '/py/bin/python3',
            prefix: isR ? '/r' : '/py'
          }
        }
      }
    )
    const runCell = nbTools.find((t) => t.name === 'notebook_exec')!
    await runCell.execute(
      'c1',
      { path: 'nb_py.ipynb', code: 'x=1' } as never,
      undefined,
      {} as never,
      undefined
    )
    await runCell.execute(
      'c2',
      { path: 'nb_r.ipynb', code: 'x<-1' } as never,
      undefined,
      {} as never,
      undefined
    )
    assert.equal(guards.size, 2)

    // 4. createProcessOwnershipExtension records eval on tool_result and blocks subsequent env switch
    const extGuard = new PersistentProcessEnvGuard()
    let extEnv: RuntimeEnvironmentIdentity = {
      ecosystem: 'python',
      host: 'local',
      source: 'managed',
      entryPath: '/py1/bin/python3',
      prefix: '/py1'
    }
    const extHandlers = new Map<string, (...args: unknown[]) => unknown>()
    createProcessOwnershipExtension(
      { sessionId: 's-ext' },
      { evalEnvGuard: extGuard, resolveEvalEnvIdentity: () => extEnv }
    )({
      on: (name: string, fn: (...args: unknown[]) => unknown) => extHandlers.set(name, fn)
    } as never)
    extHandlers.get('tool_call')!({ toolCallId: 'e1', toolName: 'eval', input: { code: '1' } })
    extHandlers.get('tool_result')!({ toolCallId: 'e1', toolName: 'eval', isError: false })
    assert.equal(extGuard.getActiveIdentity()?.prefix, '/py1')
    extEnv = { ...extEnv, entryPath: '/py2/bin/python3', prefix: '/py2' }
    const blockedSwitch = extHandlers.get('tool_call')!({
      toolCallId: 'e2',
      toolName: 'eval',
      input: { code: '2' }
    }) as { block?: boolean } | undefined
    assert.equal(blockedSwitch?.block, true)
  })

  it('Adversarial Round 2 regressions: sync wrapper_run + planRunId + nested params, per-ecosystem eval guards, notebook path normalization, cyclic preinstall fail-closed, and kind-scoped ambiguity', async () => {
    // 1. Synchronously completed wrapper_run + getPlanRunId + nested params.input
    const syncStore = new ExecutionEvidenceStore()
    const syncHandlers = new Map<string, (...args: unknown[]) => unknown>()
    createExecutionHarnessExtension({
      evidenceStore: syncStore,
      getPlanRunId: () => 'plan-run-42',
      getStepId: () => 'step-de',
      getMethodIntents: () => [
        {
          id: 'req-deseq2',
          mode: 'required',
          target: { kind: 'wrapper', id: 'deseq2' },
          scope: { stepIds: ['step-de'], inputPaths: ['data/counts.csv'] },
          source: 'user',
          sourceRef: 'msg-r2'
        }
      ]
    })({
      on: (name: string, fn: (...args: unknown[]) => unknown) => syncHandlers.set(name, fn),
      getActiveTools: () => ['wrapper_run']
    } as never)
    syncHandlers.get('tool_result')!(
      {
        toolCallId: 'tc-sync-wrap',
        toolName: 'wrapper_run',
        input: { id: 'deseq2', params: { input: 'data/counts.csv' } },
        content: [{ type: 'text', text: 'completed' }],
        details: { kind: 'wrapper_run_started', id: 'deseq2', runId: 'wr-99', state: 'completed' },
        isError: false
      },
      {}
    )
    const rec = syncStore.getExecution('tc-sync-wrap')
    assert.equal(rec?.status, 'succeeded')
    assert.equal(rec?.planRunId, 'plan-run-42')
    assert.equal(rec?.wrapperRunId, 'wr-99')
    assert.equal(rec?.actualInputs?.[0]?.canonicalPath, 'data/counts.csv')
    const syncStop = (syncHandlers.get('session_stop') ?? syncHandlers.get('agent_end'))!(
      { last_assistant_message: { role: 'assistant', content: [{ type: 'text', text: 'Done!' }] } },
      {}
    )
    assert.equal(syncStop, undefined)

    // 2. Per-ecosystem getEvalEnvGuard allows Python eval then R eval in same session
    const ecoGuards = new Map<string, PersistentProcessEnvGuard>()
    const getEvalEnvGuard = (eco: string): PersistentProcessEnvGuard => {
      let g = ecoGuards.get(eco)
      if (!g) {
        g = new PersistentProcessEnvGuard()
        ecoGuards.set(eco, g)
      }
      return g
    }
    const evalTool = {
      execute: async () => ({ isError: false, content: [{ type: 'text', text: 'ok' }] })
    }
    installProcessOwnershipToolWrapper(
      { getToolByName: (name) => (name === 'eval' ? evalTool : undefined) },
      { sessionId: 'sess-eco' },
      {
        getEvalEnvGuard,
        resolveEvalEnvIdentity: (input) => {
          const isR = (input as { language?: string })?.language === 'r'
          return {
            ecosystem: isR ? 'r' : 'python',
            host: 'local',
            source: 'managed',
            entryPath: isR ? '/r/bin/Rscript' : '/py/bin/python3',
            prefix: isR ? '/r' : '/py'
          }
        }
      }
    )
    await evalTool.execute('e-py', { language: 'python', code: '1+1' })
    await evalTool.execute('e-r', { language: 'r', code: '1+1' })
    assert.equal(ecoGuards.size, 2)

    // 3. Notebook key normalization collapses ./nb.ipynb and nb.ipynb to same guard
    const nbGuards = new Map<string, PersistentProcessEnvGuard>()
    let nbEnv = 'env-1'
    const nbTools = buildSessionNotebookTools(
      async () => ({ cellId: 'c1', ok: true }),
      'sess-norm',
      undefined,
      {
        getEnvGuard: (key) => {
          let g = nbGuards.get(key)
          if (!g) {
            g = new PersistentProcessEnvGuard()
            nbGuards.set(key, g)
          }
          return g
        },
        resolveRequestedIdentity: () => ({
          ecosystem: 'python',
          host: 'local',
          source: 'managed',
          entryPath: `/${nbEnv}/bin/python3`,
          prefix: `/${nbEnv}`
        })
      }
    )
    const nbExec = nbTools.find((t) => t.name === 'notebook_exec')!
    await nbExec.execute(
      'n1',
      { path: 'nb.ipynb', code: 'x=1' } as never,
      undefined,
      {} as never,
      undefined
    )
    nbEnv = 'env-2'
    const resNorm = (await nbExec.execute(
      'n2',
      { path: './nb.ipynb', code: 'x=2' } as never,
      undefined,
      {} as never,
      undefined
    )) as { isError?: boolean }
    assert.equal(resNorm.isError, true)
    assert.equal(nbGuards.size, 1)

    // 4. Cyclic dependsOn in runApprovedPreInstallBatch fails closed before installing anything
    const cyclicItems: PreInstallItem[] = [
      {
        packageId: 'cyc-a',
        version: '1.0.0',
        source: 'official',
        trustLevel: 'official',
        targetHost: 'local',
        scope: 'project',
        envLockDigest: 'l1',
        dependsOn: ['cyc-b']
      },
      {
        packageId: 'cyc-b',
        version: '1.0.0',
        source: 'official',
        trustLevel: 'official',
        targetHost: 'local',
        scope: 'project',
        envLockDigest: 'l2',
        dependsOn: ['cyc-a']
      }
    ]
    const cycBatch = buildApprovedPreInstallBatch({
      planRevision: 1,
      allItems: cyclicItems,
      selectedPackageIds: ['cyc-a']
    })
    let cycExecuted = 0
    const cycResult = await runApprovedPreInstallBatch(
      { batch: cycBatch, currentPlanRevision: 1, liveItems: cyclicItems },
      {
        enabled: true,
        installItem: async () => {
          cycExecuted += 1
        }
      }
    )
    assert.equal(cycResult.ok, false)
    assert.equal(cycExecuted, 0)
    assert.ok(cycResult.invalidatedDrift.some((d) => d.reason === 'cyclic_dependency'))

    // 5. Kind-scoped ambiguousCapabilityIds ('skill:blast') does not falsely block wrapper:blast
    const review = reviewPlanAgainstMethodIntents({
      spec: {
        version: 2,
        goal: 'run blast',
        steps: [
          {
            id: 's1',
            title: 'Run blast wrapper',
            instructions: 'run blast',
            acceptance: 'done',
            dependsOn: [],
            route: { capability: { kind: 'wrapper', id: 'blast' }, selection: 'required' }
          }
        ]
      },
      intents: [],
      ambiguousCapabilityIds: new Set(['skill:blast'])
    })
    assert.equal(review.ok, true)

    // 6. Round 3: isError=true overrides details.state='completed' on wrapper_run
    const errWrapStore = new ExecutionEvidenceStore()
    const errWrapHandlers = new Map<string, (...args: unknown[]) => unknown>()
    createExecutionHarnessExtension({ evidenceStore: errWrapStore })({
      on: (name: string, fn: (...args: unknown[]) => unknown) => errWrapHandlers.set(name, fn),
      getActiveTools: () => ['wrapper_run']
    } as never)
    errWrapHandlers.get('tool_result')!(
      {
        toolCallId: 'tc-err-wrap',
        toolName: 'wrapper_run',
        input: { id: 'deseq2' },
        content: [{ type: 'text', text: 'failed post-check' }],
        details: { kind: 'wrapper_run_started', id: 'deseq2', state: 'completed' },
        isError: true
      },
      {}
    )
    assert.equal(errWrapStore.getExecution('tc-err-wrap')?.status, 'failed')

    // 7. Round 3: mixed inputContracts across steps does not falsely block a step without inputContracts
    const mixedReview = reviewPlanAgainstMethodIntents({
      spec: {
        version: 2,
        goal: 'mixed inputs',
        steps: [
          {
            id: 's1',
            title: 'Step 1',
            instructions: 'step 1',
            acceptance: 'done',
            dependsOn: []
          },
          {
            id: 's2',
            title: 'Step 2',
            instructions: 'step 2',
            acceptance: 'done',
            dependsOn: ['s1'],
            route: { capability: { kind: 'wrapper', id: 'fastqc' }, selection: 'required' }
          }
        ]
      },
      intents: [
        {
          id: 'req-s2',
          mode: 'required',
          target: { kind: 'wrapper', id: 'fastqc' },
          scope: { stepIds: ['s2'], inputPaths: ['raw/sample.fastq.gz'] },
          source: 'user',
          sourceRef: 'msg-r3'
        }
      ],
      stepInputCoverage: { s1: ['upstream/a.tsv'] }
    })
    assert.equal(mixedReview.ok, true)

    // 8. Round 4 E2E: async wrapper_run -> wrapper_wait transitions submitted_only to succeeded
    const asyncWaitStore = new ExecutionEvidenceStore()
    const asyncWaitHandlers = new Map<string, (...args: unknown[]) => unknown>()
    createExecutionHarnessExtension({
      evidenceStore: asyncWaitStore,
      getMethodIntents: () => [
        {
          id: 'req-nf',
          mode: 'required',
          target: { kind: 'wrapper', id: 'fastqc' },
          source: 'user',
          sourceRef: 'msg-r4'
        }
      ]
    })({
      on: (name: string, fn: (...args: unknown[]) => unknown) => asyncWaitHandlers.set(name, fn),
      getActiveTools: () => ['wrapper_run', 'wrapper_wait']
    } as never)
    asyncWaitHandlers.get('tool_result')!(
      {
        toolCallId: 'tc-nf-start',
        toolName: 'wrapper_run',
        input: { id: 'fastqc' },
        content: [{ type: 'text', text: 'started' }],
        details: { kind: 'wrapper_run_started', id: 'fastqc', runId: 'run-nf-1' },
        isError: false
      },
      {}
    )
    assert.equal(asyncWaitStore.getExecution('tc-nf-start')?.status, 'submitted_only')
    asyncWaitHandlers.get('tool_result')!(
      {
        toolCallId: 'tc-nf-wait',
        toolName: 'wrapper_wait',
        input: { runId: 'run-nf-1' },
        content: [{ type: 'text', text: 'completed' }],
        details: { kind: 'wrapper_run_status', runId: 'run-nf-1', state: 'completed' },
        isError: false
      },
      {}
    )
    assert.equal(asyncWaitStore.getExecution('tc-nf-start')?.status, 'succeeded')
    asyncWaitHandlers.get('turn_start')!({}, {})
    const waitStop = (asyncWaitHandlers.get('session_stop') ?? asyncWaitHandlers.get('agent_end'))!(
      { last_assistant_message: { role: 'assistant', content: [{ type: 'text', text: 'Done!' }] } },
      {}
    )
    assert.equal(waitStop, undefined)

    // 9. Round 4 E2E: notebook relative path + cwd matches absolute path to same guard
    const cwdGuards = new Map<string, PersistentProcessEnvGuard>()
    let cwdEnv = 'env-1'
    const cwdNbTools = buildSessionNotebookTools(
      async () => ({ cellId: 'c1', ok: true }),
      'sess-cwd',
      undefined,
      {
        getEnvGuard: (key) => {
          let g = cwdGuards.get(key)
          if (!g) {
            g = new PersistentProcessEnvGuard()
            cwdGuards.set(key, g)
          }
          return g
        },
        resolveRequestedIdentity: () => ({
          ecosystem: 'python',
          host: 'local',
          source: 'managed',
          entryPath: `/${cwdEnv}/bin/python3`,
          prefix: `/${cwdEnv}`
        })
      }
    )
    const cwdNbExec = cwdNbTools.find((t) => t.name === 'notebook_exec')!
    await cwdNbExec.execute(
      'n-rel',
      { path: 'notebooks/a.ipynb', code: 'x=1' } as never,
      undefined,
      { cwd: '/proj' } as never,
      undefined
    )
    cwdEnv = 'env-2'
    const absRes = (await cwdNbExec.execute(
      'n-abs',
      { path: '/proj/notebooks/a.ipynb', code: 'x=2' } as never,
      undefined,
      { cwd: '/proj' } as never,
      undefined
    )) as { isError?: boolean }
    assert.equal(absRes.isError, true)
    assert.equal(cwdGuards.size, 1)

    // 10. Round 4 E2E: skipStepIds prevents replan deadlock and source-scoped guidanceOnlySkillIds preserves executable peer
    const replanReview = reviewPlanAgainstMethodIntents({
      spec: {
        version: 2,
        goal: 'replan',
        steps: [
          {
            id: 's1',
            title: 'Locked step',
            instructions: 'done',
            acceptance: 'done',
            dependsOn: [],
            route: { capability: { kind: 'skill', id: 'foo' }, selection: 'required' }
          },
          {
            id: 's2',
            title: 'New step',
            instructions: 'run',
            acceptance: 'done',
            dependsOn: ['s1'],
            route: {
              capability: { kind: 'skill', id: 'foo', source: 'project' },
              selection: 'required'
            }
          }
        ]
      },
      intents: [],
      guidanceOnlySkillIds: new Set(['official_package:foo']),
      ambiguousCapabilityIds: new Set(['skill:foo']),
      skipStepIds: ['s1']
    })
    assert.equal(replanReview.ok, true)

    // 11. Round 4 E2E: buildControlledChildMcpTools allowlist + local desktop_host_bound + listActiveDesktopToolsForProxy reconnect delegation
    let v1Calls = 0
    let v2Calls = 0
    const ctrl = createCapabilityActivationController({ threshold: 5 })
    ctrl.setInitialDesktopMcp({
      tools: [
        {
          name: 'mcp__srv_tool',
          label: 'srv/tool',
          description: 'v1',
          parameters: { type: 'object', properties: {} },
          execute: async () => {
            v1Calls += 1
            return { content: [{ type: 'text', text: 'v1' }] }
          }
        }
      ],
      close: async () => undefined
    } as never)
    const proxiedList = ctrl.listActiveDesktopToolsForProxy()
    assert.equal(proxiedList.length, 1)
    await ctrl.syncDesktopMcp({
      tools: [
        {
          name: 'mcp__srv_tool',
          label: 'srv/tool',
          description: 'v2',
          parameters: { type: 'object', properties: {} },
          execute: async () => {
            v2Calls += 1
            return { content: [{ type: 'text', text: 'v2' }] }
          }
        }
      ],
      close: async () => undefined
    } as never)
    await proxiedList[0]!.execute('tc-reconn', {}, undefined, undefined, undefined)
    assert.equal(v1Calls, 0)
    assert.equal(v2Calls, 1)

    const localHostBound = buildControlledChildMcpTools(
      [
        {
          name: 'mcp__loc_a',
          server: 'loc',
          locality: 'desktop_host_bound',
          tool: proxiedList[0]!
        },
        { name: 'mcp__loc_b', server: 'loc', locality: 'desktop_host_bound', tool: proxiedList[0]! }
      ],
      { roleName: 'PlanStep', executionHost: 'local', allowedToolNames: ['mcp__loc_a'] }
    )
    assert.deepEqual(
      localHostBound.tools.map((t) => t.name),
      ['mcp__loc_a']
    )
    assert.equal(localHostBound.blocked[0]?.reason, 'not_in_allowlist')

    // 12. Round 4 E2E: PlanReviewSteps EN/ZH scope copy for inputs and deliverables
    assert.ok(planEnglish.methodConstraintScopeInputs('a.tsv').includes('a.tsv'))
    assert.ok(planChinese.methodConstraintScopeInputs('a.tsv').includes('a.tsv'))
    assert.ok(planEnglish.methodConstraintScopeDeliverables('out.pdf').includes('out.pdf'))
    assert.ok(planChinese.methodConstraintScopeDeliverables('out.pdf').includes('out.pdf'))
  })

  it('Kernel↔Worker child-step receipt bridge threads planRunId/stepId, verifies required routes live, and persists/hydrates across restart', async () => {
    const tempAgentDir = mkdtempSync(join(tmpdir(), 'phi-kernel-receipt-bridge-'))
    try {
      const startedParams: Array<Record<string, unknown>> = []
      const sessionId = 'sess_bridge_1'
      const coordinator = new KernelPlanCoordinator(
        tempAgentDir,
        async (method, params) => {
          if (method === 'agentRun.start') {
            const rec = params as Record<string, unknown>
            startedParams.push(rec)
            const childRunId = `child_${startedParams.length}`
            // Simulate child PlanStep emitting a live ToolExecutionReceipt for the required skill
            const stepReceipt = extractToolResultReceipt({
              rawToolName: 'skill_run',
              rawArgs: { skill: 'qc-check' },
              effectiveToolName: 'skill_run',
              effectiveArgs: { skill: 'qc-check' },
              toolCallId: 'tc-child-1',
              resultText: 'qc passed',
              isError: false,
              planRunId: String(rec.planRunId),
              stepId: String(rec.stepId),
              agentRunId: childRunId
            })
            assert.ok(stepReceipt)
            coordinator.recordToolReceipt(sessionId, stepReceipt)
            queueMicrotask(() => {
              agentRunCompletions.deliver(sessionId, {
                id: childRunId,
                agent: String(rec.agent ?? 'PlanStep'),
                state: 'done',
                report: 'QC finished cleanly.',
                reportStatus: 'completed'
              })
            })
            return { runId: childRunId }
          }
          return undefined
        },
        () => undefined
      )
      await coordinator.openSession(sessionId)

      const started = await coordinator.approved(sessionId, {
        version: 2,
        goal: 'Run QC with required skill',
        steps: [
          {
            id: 'step-qc',
            title: 'Run QC',
            instructions: 'Run qc-check skill',
            acceptance: 'QC done',
            dependsOn: [],
            route: { capability: { kind: 'skill', id: 'qc-check' }, selection: 'required' }
          }
        ]
      })

      // Wait briefly for the microtask completion + verification to settle
      for (let i = 0; i < 40; i += 1) {
        const cur = await coordinator.get(sessionId, started.id)
        if (cur?.status === 'completed' || cur?.status === 'paused') break
        await new Promise((r) => setTimeout(r, 10))
      }

      assert.equal(startedParams.length, 1)
      assert.equal(startedParams[0]!.planRunId, started.id)
      assert.equal(startedParams[0]!.stepId, 'step-qc')

      const finalState = await coordinator.get(sessionId, started.id)
      assert.equal(finalState?.status, 'completed')
      assert.equal(finalState?.steps['step-qc']?.status, 'done')

      // Persisted on disk and survives restart in a brand-new KernelPlanCoordinator
      const persisted = readPlanRunExecutionEvidence(sessionId, started.id, tempAgentDir)
      assert.ok(persisted && persisted.length === 1)
      assert.equal(persisted[0]!.planRunId, started.id)
      assert.equal(persisted[0]!.stepId, 'step-qc')
      assert.equal(persisted[0]!.status, 'succeeded')

      const restarted = new KernelPlanCoordinator(
        tempAgentDir,
        async () => undefined,
        () => undefined
      )
      await restarted.openSession(sessionId)
      const hydrated = await restarted.get(sessionId, started.id)
      assert.equal(hydrated?.status, 'completed')

      // Cross-session lookup & receipt poisoning must be rejected
      assert.equal(
        restarted.findExecutionByWrapperRunId('other_session', started.id, 'any-wr'),
        undefined
      )
      restarted.recordToolReceipt('other_session', {
        eventId: 'poison-1',
        executionId: 'poison-exec',
        seq: 1,
        kind: 'terminal',
        timestamp: new Date().toISOString(),
        planRunId: started.id,
        stepId: 'step-qc',
        capability: { kind: 'wrapper', id: 'forbidden-tool' },
        status: 'succeeded',
        schemaValid: true
      })
      const afterPoison = readPlanRunExecutionEvidence(sessionId, started.id, tempAgentDir)
      assert.equal(afterPoison?.length, 1)

      // Corrupt persisted element (artifacts: [null]) must be rejected by readPlanRunExecutionEvidence
      writePlanRunExecutionEvidence(
        sessionId,
        'corrupt_run',
        [
          {
            executionId: 'bad-1',
            planRunId: 'corrupt_run',
            status: 'succeeded',
            submitted: true,
            terminalReceived: true,
            lastSeq: 1,
            actualInputs: [],
            artifacts: [null as never],
            resultRefs: [],
            processedEventIds: []
          }
        ],
        tempAgentDir
      )
      assert.deepEqual(readPlanRunExecutionEvidence(sessionId, 'corrupt_run', tempAgentDir), [])

      // Unwrap xdev malformed JSON must not leak 'xd://wrapper_run' as input path
      const unwrappedBad = unwrapXdevToolArgs('write', {
        path: 'xd://wrapper_run',
        content: 'not-json'
      })
      assert.equal(unwrappedBad.effectiveToolName, 'wrapper_run')
      assert.equal(unwrappedBad.effectiveArgs, undefined)

      // Cross-attempt wrapper_wait attributes terminal receipt to Attempt 2's agentRunId
      const crossStore = new ExecutionEvidenceStore()
      const submitRec = extractToolResultReceipt({
        rawToolName: 'wrapper_run',
        rawArgs: { id: 'fastqc' },
        effectiveToolName: 'wrapper_run',
        effectiveArgs: { id: 'fastqc' },
        toolCallId: 'tc-1',
        resultText: 'started',
        details: { kind: 'wrapper_run_started', id: 'fastqc', runId: 'wr-cross' },
        isError: false,
        planRunId: 'run-x',
        stepId: 's1',
        agentRunId: 'child_1'
      })!
      crossStore.ingestReceipt(submitRec)
      const waitRec = extractToolResultReceipt({
        rawToolName: 'wrapper_wait',
        rawArgs: { runId: 'wr-cross' },
        effectiveToolName: 'wrapper_wait',
        effectiveArgs: { runId: 'wr-cross' },
        toolCallId: 'tc-2',
        resultText: 'done',
        details: { kind: 'wrapper_run_status', runId: 'wr-cross', state: 'completed' },
        isError: false,
        planRunId: 'run-x',
        stepId: 's1',
        agentRunId: 'child_2',
        findByWrapperRunId: (id) => crossStore.listExecutions().find((r) => r.wrapperRunId === id)
      })!
      crossStore.ingestReceipt(waitRec)
      assert.equal(crossStore.getExecution('child_1:tc-1')?.agentRunId, 'child_2')
      assert.equal(crossStore.getExecution('child_1:tc-1')?.status, 'succeeded')

      // Transient wrapper_wait error (isError=true, no terminal detailState) must NOT lock running wrapper as failed
      const transientStore = new ExecutionEvidenceStore()
      transientStore.ingestReceipt(
        extractToolResultReceipt({
          rawToolName: 'wrapper_run',
          rawArgs: { id: 'fastqc' },
          effectiveToolName: 'wrapper_run',
          effectiveArgs: { id: 'fastqc' },
          toolCallId: 'tc-t1',
          resultText: 'started',
          details: { kind: 'wrapper_run_started', id: 'fastqc', runId: 'wr-trans' },
          isError: false,
          planRunId: 'run-t',
          stepId: 's1',
          agentRunId: 'child_t1'
        })!
      )
      const transientWait = extractToolResultReceipt({
        rawToolName: 'wrapper_wait',
        rawArgs: { runId: 'wr-trans' },
        effectiveToolName: 'wrapper_wait',
        effectiveArgs: { runId: 'wr-trans' },
        toolCallId: 'tc-t2',
        resultText: 'ssh timeout',
        details: { runId: 'wr-trans' },
        isError: true,
        planRunId: 'run-t',
        stepId: 's1',
        agentRunId: 'child_t1',
        findByWrapperRunId: (id) =>
          transientStore.listExecutions().find((r) => r.wrapperRunId === id)
      })
      assert.equal(transientWait, undefined)
      assert.equal(transientStore.getExecution('child_t1:tc-t1')?.status, 'submitted_only')
    } finally {
      rmSync(tempAgentDir, { recursive: true, force: true })
    }
  })

  it('Priority 1: planReviewContent renders V2 methodIntents/route/guidanceSkills, P5 runtime audit escalates high-risk claims, and V2 protocol negotiation fails closed', async () => {
    const { planReviewContent } = await import('../src/main/agent/plan/plan-review-content')
    const { assertTargetKernelSupportsPlanConstraints, verifySucceededPlanStep } =
      await import('../src/main/agent/plan/execution/plan-executor-verification')
    const { createPlanRunState } = await import('../src/main/agent/plan/model/plan-run-state')
    const { METHOD_CONSTRAINTS_PROTOCOL_CAPABILITY } =
      await import('../src/main/agent/engine/phi-extension/lib/method-constraints')

    // 1. planReviewContent includes V2 methodIntents, route, and guidanceSkills
    const v2Spec = {
      version: 2 as const,
      goal: 'QC and summarize tables',
      methodIntents: [
        {
          id: 'mi-1',
          mode: 'required' as const,
          target: { kind: 'wrapper' as const, id: 'fastqc', source: 'official_package' as const },
          scope: { stepIds: ['s1'], inputPaths: ['reads.fq'] },
          source: 'user' as const,
          sourceRef: 'msg:1'
        }
      ],
      steps: [
        {
          id: 's1',
          title: 'Run FastQC',
          instructions: 'Run fastqc on reads.fq',
          acceptance: 'QC report created',
          dependsOn: [],
          route: {
            capability: {
              kind: 'wrapper' as const,
              id: 'fastqc',
              source: 'official_package' as const
            },
            selection: 'required' as const
          },
          guidanceSkills: ['rna-seq-qc']
        }
      ]
    }
    const md = planReviewContent(v2Spec)
    assert.match(md, /## Method constraints/)
    assert.match(md, /\[required\] mi-1: wrapper:\[official_package\] fastqc/)
    assert.match(md, /inputs: reads\.fq/)
    assert.match(md, /route: required wrapper:\[official_package\] fastqc/)
    assert.match(md, /guidance skills: rna-seq-qc/)

    // 2. Protocol capability negotiation fails closed when target kernel omits methodConstraintsV1
    assert.throws(
      () =>
        assertTargetKernelSupportsPlanConstraints(v2Spec, 'sess-1', {
          readTargetKernelCapabilities: () => new Set(['session.create'])
        }),
      /methodConstraintsV1/
    )
    assert.doesNotThrow(() =>
      assertTargetKernelSupportsPlanConstraints(v2Spec, 'sess-1', {
        readTargetKernelCapabilities: () => new Set([METHOD_CONSTRAINTS_PROTOCOL_CAPABILITY])
      })
    )

    // 3. P5 runtime audit escalation blocks non-audit plan introducing statistical inference,
    //    but allows routine inventory/engineering reports and already-audited plans.
    const inventorySpec = {
      version: 2 as const,
      goal: 'Inspect counts.tsv headers',
      researchQuestion: '列出 counts.tsv 的表头',
      steps: [
        {
          id: 's-inv',
          title: 'Inspect headers',
          instructions: 'List column headers',
          acceptance: 'Headers printed',
          dependsOn: []
        }
      ]
    }
    const invState = createPlanRunState({
      id: 'run-p5-1',
      sessionId: 'sess-p5',
      spec: inventorySpec,
      now: '2026-12-13T10:00:00.000Z'
    })
    const routineEvent = await verifySucceededPlanStep({
      deps: {},
      runId: invState.id,
      state: invState,
      stepId: 's-inv',
      report: {
        status: 'done',
        text: 'Listed 12 columns of counts.tsv: gene_id, sample_1, sample_2.',
        missingInputs: []
      },
      at: '2026-12-13T10:01:00.000Z'
    })
    assert.equal(routineEvent.type, 'step_succeeded')

    const escalatedEvent = await verifySucceededPlanStep({
      deps: {},
      runId: invState.id,
      state: invState,
      stepId: 's-inv',
      report: {
        status: 'done',
        text: 'Ran differential expression analysis and found 42 significant genes (p < 0.01, FDR = 0.003).',
        missingInputs: []
      },
      at: '2026-12-13T10:02:00.000Z'
    })
    assert.equal(escalatedEvent.type, 'step_failed')
    if (escalatedEvent.type === 'step_failed') {
      assert.match(escalatedEvent.error, /Runtime audit escalation required/)
    }

    // Plan that already has a final ScientificAudit covering s-inv passes cleanly
    const auditedSpec = {
      ...inventorySpec,
      steps: [
        ...inventorySpec.steps,
        {
          id: 's-audit',
          title: 'Independent scientific audit',
          instructions: 'Audit s-inv claims',
          acceptance: 'Audit complete',
          dependsOn: ['s-inv'],
          agent: 'ScientificAudit'
        }
      ]
    }
    const auditedState = createPlanRunState({
      id: 'run-p5-2',
      sessionId: 'sess-p5',
      spec: auditedSpec,
      now: '2026-12-13T10:00:00.000Z'
    })
    auditedState.steps['s-inv']!.status = 'done'
    auditedState.steps['s-inv']!.report = {
      status: 'done',
      text: 'Ran differential expression analysis (p < 0.01).',
      missingInputs: []
    }
    const auditedEvent = await verifySucceededPlanStep({
      deps: {},
      runId: auditedState.id,
      state: auditedState,
      stepId: 's-audit',
      report: {
        status: 'done',
        text: 'Independent audit verified all claims and p-values.',
        missingInputs: []
      },
      at: '2026-12-13T10:03:00.000Z'
    })
    assert.equal(auditedEvent.type, 'step_succeeded')
  })

  it('Priority 2: Direct/Auto intent extraction & child forwarding, P3 recovery budget & wrapper reconciliation, file watermarks, idempotent hot-refresh, target egress drift, and replan diff', async () => {
    const { extractDirectMethodIntents, buildDirectVerificationSummary, ExecutionEvidenceStore } =
      await import('../src/main/agent/engine/phi-extension')
    const { createPlanStepReceiptExtension } =
      await import('../src/main/agent/engine/in-process/plan-step-receipts')
    const { PlanRunExecutionEvidenceBridge } =
      await import('../src/main/agent/plan/plan-run-execution-evidence')
    const { sampleFileWatermark, verifyDeliverableDigest } =
      await import('../src/main/agent/plan/execution/file-watermark')
    const { buildCapabilityTools } = await import('../src/main/agent/packages/capability-tools')
    const { buildWrapperCompositionRunTool } =
      await import('../src/main/agent/wrappers/composition/tools')
    const { diffPlanMethodIntents, planReviewContent } =
      await import('../src/main/agent/plan/plan-review-content')
    const { writeFileSync, mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')

    // 1. Direct/Auto intent extraction: discussion ignored, forbidden overrides preferred, inputs scoped
    const caps = [
      {
        kind: 'wrapper' as const,
        id: 'nf-core/modules/fastqc',
        source: 'official_package' as const
      },
      {
        kind: 'wrapper' as const,
        id: 'nf-core/modules/multiqc',
        source: 'official_package' as const
      }
    ]
    assert.equal(
      extractDirectMethodIntents({
        prompt: 'fastqc 和 multiqc 有什么区别？',
        sessionRunId: 'dr-0',
        knownCapabilities: caps
      }).intents.length,
      0
    )
    const extracted = extractDirectMethodIntents({
      prompt: '请用 fastqc 处理 a.fq 和 b.fq。不要使用 multiqc，最好用 multiqc。',
      sessionRunId: 'dr-1',
      knownCapabilities: caps
    })
    const reqFastqc = extracted.intents.find((i) => i.mode === 'required')
    const forbMultiqc = extracted.intents.find((i) => i.mode === 'forbidden')
    assert.ok(reqFastqc)
    assert.deepEqual(reqFastqc.scope?.inputPaths, ['a.fq', 'b.fq'])
    assert.ok(forbMultiqc)
    assert.equal(
      extracted.intents.some((i) => i.mode === 'preferred'),
      false,
      'forbidden must override preferred on the same target'
    )
    assert.ok(extracted.conflicts.length >= 1)

    // Child receipt extension enforces inherited forbidden constraint & forwards receipts with sessionRunId
    const parentStore = new ExecutionEvidenceStore()
    const childExt = createPlanStepReceiptExtension({
      sessionRunId: 'dr-1',
      agentRunId: 'child-direct-1',
      forbiddenIntents: [forbMultiqc!],
      onReceipt: (rec) => {
        parentStore.ingestReceipt(rec)
      }
    })
    const handlers = new Map<string, (ev: unknown) => unknown>()
    childExt({
      on: (event: string, fn: (ev: unknown) => unknown) => {
        handlers.set(event, fn)
      }
    } as never)
    const blockedCall = handlers.get('tool_call')?.({
      toolName: 'wrapper_run',
      input: { id: 'nf-core/modules/multiqc' }
    }) as { block?: boolean; reason?: string } | undefined
    assert.equal(blockedCall?.block, true)
    assert.match(blockedCall?.reason ?? '', /forbidden/i)

    handlers.get('tool_result')?.({
      toolName: 'wrapper_run',
      toolCallId: 'tc-d1',
      input: { id: 'nf-core/modules/fastqc', params: { input: ['a.fq', 'b.fq'] } },
      content: [{ type: 'text', text: 'completed' }],
      details: { kind: 'wrapper_run_status', id: 'nf-core/modules/fastqc', state: 'completed' },
      isError: false
    })
    const summary = buildDirectVerificationSummary({
      sessionRunId: 'dr-1',
      intents: [reqFastqc!],
      executions: parentStore.listExecutions()
    })
    assert.equal(summary.canComplete, true)
    assert.equal(summary.executionCount, 1)

    // 2. P3 RecoveryBudgetTracker & async Wrapper terminal reconciliation
    const bridgeStore = new ExecutionEvidenceStore()
    const bridge = new PlanRunExecutionEvidenceBridge({
      evidenceStore: bridgeStore,
      store: {
        list: () => [],
        read: (sid, rid) =>
          sid === 'sess-p3' && rid === 'run-p3' ? ({ id: rid, sessionId: sid } as never) : null,
        write: () => undefined,
        writeExecutionEvidence: () => undefined,
        readExecutionEvidence: () => []
      },
      getActiveRun: () => undefined,
      logError: () => undefined
    })
    assert.equal(
      bridge.tryConsumeAgentRetryBudget({
        runId: 'run-p3',
        stepId: 's1',
        category: 'param_error',
        signature: 's1:bad flag',
        conditionChanged: false,
        action: 'retry'
      }).allowed,
      false,
      'unchanged retry without conditionChanged must be rejected'
    )
    assert.equal(
      bridge.tryConsumeAgentRetryBudget({
        runId: 'run-p3',
        stepId: 's1',
        category: 'param_error',
        signature: 's1:bad flag',
        conditionChanged: true,
        action: 'fix --threads flag',
        userDenied: true
      }).allowed,
      false,
      'user-denied failures must never be auto-retried'
    )
    assert.equal(
      bridge.tryConsumeAgentRetryBudget({
        runId: 'run-p3',
        stepId: 's1',
        category: 'param_error',
        signature: 's1:bad flag',
        conditionChanged: true,
        action: 'fix --threads flag'
      }).allowed,
      true
    )

    bridge.recordToolReceipt(
      {
        eventId: 'sub-wr-1',
        executionId: 'exec-wr-1',
        seq: 1,
        kind: 'submit',
        timestamp: '2026-12-13T10:00:00.000Z',
        planRunId: 'run-p3',
        stepId: 's1',
        wrapperRunId: 'wr-async-1',
        capability: { kind: 'wrapper', id: 'nf-core/modules/fastqc' },
        status: 'submitted_only',
        schemaValid: true
      },
      'sess-p3'
    )
    const reconciledCount = await bridge.reconcilePendingWrappers(
      'sess-p3',
      'run-p3',
      async () => ({
        state: 'completed',
        producedArtifacts: [
          {
            artifactId: 'art-1',
            producedByExecutionId: 'exec-wr-1',
            host: 'local',
            path: 'results/fastqc.html',
            contentDigest: 'sha256:fastqc-1',
            role: 'raw'
          }
        ]
      })
    )
    assert.equal(reconciledCount, 1)
    assert.equal(bridgeStore.getExecution('exec-wr-1')?.status, 'succeeded')
    assert.equal(bridgeStore.getExecution('exec-wr-1')?.artifacts.length, 1)

    // 3. File watermark sampling & mutable deliverable SHA-256 verification
    const tmpDir = mkdtempSync(join(tmpdir(), 'phi-watermark-'))
    try {
      const f = join(tmpDir, 'out.tsv')
      writeFileSync(f, 'a\tb\n1\t2\n')
      const wm1 = sampleFileWatermark(f)
      assert.equal(wm1.exists, true)
      const firstHash = await verifyDeliverableDigest({ path: f, baseline: wm1 })
      assert.ok(firstHash.sha256)
      assert.ok(firstHash.bytesRead > 0)
      const immutableReuse = await verifyDeliverableDigest({
        path: f,
        baseline: wm1,
        immutableVerifiedSha256: firstHash.sha256
      })
      assert.equal(immutableReuse.bytesRead, 0)
      assert.equal(immutableReuse.sha256, firstHash.sha256)
      writeFileSync(f, 'a\tb\n1\t999\n')
      const afterEdit = await verifyDeliverableDigest({
        path: f,
        baseline: wm1,
        expectedSha256: firstHash.sha256
      })
      assert.equal(afterEdit.changedSinceBaseline, true)
      assert.equal(afterEdit.digestMatchesExpected, false)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }

    // 4. capability_install idempotent hot-refresh retry (no duplicate install call)
    let installRpcCalls = 0
    let refreshAttempt = 0
    const capTools = buildCapabilityTools(
      async () => {
        installRpcCalls += 1
        return { ok: true, installed: true, candidateId: 'pkg-fastqc', packageId: 'pkg-fastqc' }
      },
      {
        runtimeSessionId: 'sess-ref',
        onInstalled: async () => {
          refreshAttempt += 1
          if (refreshAttempt === 1) throw new Error('temporary refresh lock')
        }
      }
    )
    const installTool = capTools.find((t) => t.name === 'capability_install')!
    const firstInstall = await installTool.execute('tc-i1', {
      candidateId: 'pkg-fastqc',
      reason: 'need fastqc'
    })
    assert.equal(firstInstall.isError, true)
    assert.equal((firstInstall.details as { status?: string })?.status, 'installed_pending_refresh')
    assert.equal(installRpcCalls, 1)

    const retryRefresh = await installTool.execute('tc-i2', {
      candidateId: 'pkg-fastqc',
      reason: 'retry refresh',
      refreshOnly: true
    })
    assert.equal(retryRefresh.isError, undefined)
    assert.equal(installRpcCalls, 1, 'idempotent refresh must NOT re-invoke capabilities.install')
    assert.equal((retryRefresh.details as { status?: string })?.status, 'refreshed')

    // 5. target_bound Wrapper target/egress drift blocks before jobs.start
    let jobStarted = false
    const runTool = buildWrapperCompositionRunTool(
      {
        start: async () => {
          jobStarted = true
          return { runId: 'wr-never', wrapperId: 'fastqc', state: 'running' } as never
        },
        status: async () => undefined,
        list: async () => [],
        cancel: async () => ({ cancelled: false }),
        wait: async () => undefined as never
      },
      undefined,
      {
        verifyTargetEgress: () => ({
          allowed: false,
          reason:
            'Remote host fingerprint drifted from approved binding; re-authorization required.'
        })
      }
    )
    const driftRes = await runTool.execute('tc-drift', { id: 'fastqc', target: 'remote' })
    assert.equal(driftRes.isError, true)
    assert.equal(jobStarted, false)

    // 6. Replan method constraint diff in planReviewContent
    const prevIntents = [
      {
        id: 'mi-1',
        mode: 'preferred' as const,
        target: { kind: 'wrapper' as const, id: 'fastqc' },
        source: 'user' as const,
        sourceRef: 'msg:1'
      }
    ]
    const nextIntents = [
      {
        id: 'mi-1',
        mode: 'required' as const,
        target: { kind: 'wrapper' as const, id: 'fastqc' },
        source: 'approved_plan' as const,
        sourceRef: 'rev:2'
      },
      {
        id: 'mi-2',
        mode: 'forbidden' as const,
        target: { kind: 'wrapper' as const, id: 'multiqc' },
        source: 'user' as const,
        sourceRef: 'msg:2'
      }
    ]
    const diff = diffPlanMethodIntents(prevIntents, nextIntents)
    assert.equal(diff.added.length, 1)
    assert.equal(diff.changed.length, 1)
    assert.equal(diff.removed.length, 0)
    const diffMd = planReviewContent(
      {
        version: 2,
        goal: 'Replan test',
        methodIntents: nextIntents,
        steps: [
          {
            id: 's1',
            title: 'Step 1',
            instructions: 'Do work',
            acceptance: 'Done',
            dependsOn: []
          }
        ]
      },
      { previousMethodIntents: prevIntents }
    )
    assert.match(diffMd, /## Method constraint changes/)
    assert.match(diffMd, /\[added\] mi-2/)
    assert.match(diffMd, /\[changed\] mi-1: preferred wrapper:fastqc -> required wrapper:fastqc/)
  })

  it('Adversarial R1+R2 regressions: forbidden bash report-read vs binary-path, EN/ZH negation adverbs, P5 comparators/apostrophes/skipStep, cross-session isolation, and canonical diff', async () => {
    const { findForbiddenIntentViolation, inferActualInputs } =
      await import('../src/main/agent/engine/phi-extension/lib/tool-receipt-extractor')
    const { extractDirectMethodIntents } =
      await import('../src/main/agent/engine/phi-extension/lib/direct-method-intents')
    const { detectHighRiskRuntimeClaim } =
      await import('../src/main/agent/plan/model/plan-audit-step')
    const { verifySkipStepAllowedByMethodConstraints } =
      await import('../src/main/agent/plan/execution/plan-executor-verification')
    const { createPlanRunState } = await import('../src/main/agent/plan/model/plan-run-state')
    const { PlanRunExecutionEvidenceBridge } =
      await import('../src/main/agent/plan/plan-run-execution-evidence')
    const { ExecutionEvidenceStore } =
      await import('../src/main/agent/engine/phi-extension/lib/execution-evidence')
    const { diffPlanMethodIntents } = await import('../src/main/agent/plan/plan-review-content')
    const { verifyDeliverableDigest, sampleFileWatermark } =
      await import('../src/main/agent/plan/execution/file-watermark')
    const { writeFileSync, mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')

    // 1. Forbidden bash: reading existing report is ALLOWED, invoking binary via path is BLOCKED
    const forbFastqc = {
      id: 'forb-fastqc',
      mode: 'forbidden' as const,
      target: { kind: 'wrapper' as const, id: 'nf-core/modules/fastqc' },
      source: 'user' as const,
      sourceRef: 'msg:1'
    }
    assert.equal(
      findForbiddenIntentViolation({
        effectiveToolName: 'bash',
        effectiveArgs: { command: 'cat results/fastqc.html && head fastqc_summary.txt' },
        intents: [forbFastqc]
      }),
      undefined,
      'reading existing report files must NOT trigger forbidden wrapper violation (§3.1)'
    )
    assert.equal(
      findForbiddenIntentViolation({
        effectiveToolName: 'eval',
        effectiveArgs: { code: "data = open('fastqc.json').read()" },
        intents: [forbFastqc]
      }),
      undefined
    )
    assert.ok(
      findForbiddenIntentViolation({
        effectiveToolName: 'bash',
        effectiveArgs: { command: '/usr/local/bin/fastqc reads.fq' },
        intents: [forbFastqc]
      }),
      'invoking forbidden binary via absolute path must be blocked'
    )
    assert.ok(
      findForbiddenIntentViolation({
        effectiveToolName: 'wrapper_run',
        effectiveArgs: { id: 'nf-core/modules/fastqc', wrapper: 'harmless-decoy' },
        intents: [forbFastqc]
      }),
      'decoy wrapper field must NOT bypass forbidden check on params.id'
    )

    // 2. Direct/Auto intent extraction: EN/ZH adverbs, comma non-bleed, filenames ignored, discussion ignored
    const caps = [
      { kind: 'wrapper' as const, id: 'nf-core/modules/fastqc', packageId: 'pkg-fastqc' },
      { kind: 'wrapper' as const, id: 'nf-core/modules/multiqc', packageId: 'pkg-multiqc' }
    ]
    assert.equal(
      extractDirectMethodIntents({
        prompt: 'explain how to use fastqc',
        sessionRunId: 'd-q',
        knownCapabilities: caps
      }).intents.length,
      0
    )
    const advEn = extractDirectMethodIntents({
      prompt: 'Do not directly use fastqc, only inspect the existing multiqc report',
      sessionRunId: 'd-adv-en',
      knownCapabilities: caps
    })
    assert.equal(advEn.intents.length, 1)
    assert.equal(advEn.intents[0]!.mode, 'forbidden')
    assert.equal(
      advEn.intents[0]!.target.kind === 'wrapper' ? advEn.intents[0]!.target.id : '',
      'nf-core/modules/fastqc'
    )
    assert.equal(
      extractDirectMethodIntents({
        prompt: 'Use python to read fastqc.html',
        sessionRunId: 'd-file',
        knownCapabilities: caps
      }).intents.length,
      0,
      'filename fastqc.html must NOT be extracted as a required fastqc capability'
    )

    // 3. inferActualInputs handles circular arrays & skill_run args without crashing or polluting metadata
    const circular: unknown[] = ['a.fq']
    circular.push(circular)
    const inferred = inferActualInputs({
      inputs: circular,
      args: ['--threads', '4', 'data/b.csv'],
      params: { inputs: { format: 'fastq', nestedPath: '/srv/c.bam' } }
    })
    const inferredPaths = (inferred ?? []).map((i) => i.canonicalPath)
    assert.ok(inferredPaths.includes('a.fq'))
    assert.ok(inferredPaths.includes('data/b.csv'))
    assert.ok(inferredPaths.includes('/srv/c.bam'))
    assert.equal(inferredPaths.includes('fastq'), false)

    // 4. P5 detectHighRiskRuntimeClaim: catches spaced comparators, scientific notation, apostrophes; ignores routine reports
    assert.equal(
      detectHighRiskRuntimeClaim(
        'Listed columns of data/results.tsv: `gene_id`, `fold_change`, `p-value`. Validated schema and ran schema test.'
      ),
      undefined
    )
    assert.equal(
      detectHighRiskRuntimeClaim(
        "The patient's cohort showed statistically significant differential expression (p = 1.2e-5, FDR < 0.01) in Fisher's exact test."
      ),
      'statistical_inference'
    )
    assert.equal(
      detectHighRiskRuntimeClaim('Found 42 genes with p-value < 0.05 and log2FC > 2.0.'),
      'statistical_inference'
    )

    // 5. skipStep cannot bypass P5 runtime audit escalation when prior done step made high-risk claims
    const twoStepState = createPlanRunState({
      id: 'run-skip-p5',
      sessionId: 'sess-p5',
      spec: {
        version: 2,
        goal: 'Inspect table',
        researchQuestion: '列出表头',
        steps: [
          { id: 's1', title: 'Step 1', instructions: 'Inspect', acceptance: 'Done', dependsOn: [] },
          {
            id: 's2',
            title: 'Step 2',
            instructions: 'Summary',
            acceptance: 'Done',
            dependsOn: ['s1']
          }
        ]
      },
      now: '2026-12-13T10:00:00.000Z'
    })
    twoStepState.steps.s1!.status = 'done'
    twoStepState.steps.s1!.report = {
      status: 'done',
      text: 'Found 42 differentially expressed genes (p <= 0.001, FDR < 0.01).',
      missingInputs: []
    }
    const skipCheck = await verifySkipStepAllowedByMethodConstraints({
      deps: {},
      runId: twoStepState.id,
      state: twoStepState,
      stepId: 's2'
    })
    assert.equal(skipCheck.allowed, false)
    assert.match(skipCheck.reason ?? '', /Runtime audit escalation required/)

    // 6. Cross-session isolation in recordToolReceipt & reconcileWrapperTerminal
    const isoStore = new ExecutionEvidenceStore()
    const isoBridge = new PlanRunExecutionEvidenceBridge({
      evidenceStore: isoStore,
      store: {
        list: () => [],
        read: (sid, rid) =>
          (sid === 'sess-A' && rid === 'run-A') || (sid === 'sess-B' && rid === 'run-B')
            ? ({ id: rid, sessionId: sid } as never)
            : null,
        write: () => undefined,
        writeExecutionEvidence: () => undefined,
        readExecutionEvidence: () => []
      },
      getActiveRun: () => undefined,
      logError: () => undefined
    })
    isoBridge.recordToolReceipt(
      {
        eventId: 'e-b1',
        executionId: 'exec-B',
        seq: 1,
        kind: 'submit',
        timestamp: '2026-12-13T10:00:00.000Z',
        planRunId: 'run-B',
        stepId: 's1',
        wrapperRunId: 'wr-B',
        status: 'submitted_only',
        schemaValid: true
      },
      'sess-B'
    )
    const hijack = isoBridge.recordToolReceipt(
      {
        eventId: 'e-a1',
        executionId: 'exec-B',
        seq: 2,
        kind: 'terminal',
        timestamp: '2026-12-13T10:01:00.000Z',
        planRunId: 'run-A',
        stepId: 's1',
        status: 'failed',
        schemaValid: false
      },
      'sess-A'
    )
    assert.equal(hijack.applied, false)
    assert.equal(isoStore.getExecution('exec-B')?.planRunId, 'run-B')
    const crossReconcile = isoBridge.reconcileWrapperTerminal({
      sessionId: 'sess-A',
      planRunId: 'run-A',
      executionId: 'exec-B',
      wrapperRunId: 'wr-B',
      state: 'completed'
    })
    assert.equal(crossReconcile.reconciled, false)
    assert.equal(crossReconcile.record, undefined, 'must NEVER leak foreign session record')

    // 7. File watermark rejects whitespace immutableVerifiedSha256 + empty expectedSha256
    const tmpDir = mkdtempSync(join(tmpdir(), 'phi-wm-r2-'))
    try {
      const f = join(tmpDir, 'data.tsv')
      writeFileSync(f, 'x\n1\n')
      const wm = sampleFileWatermark(f)
      const res = await verifyDeliverableDigest({
        path: f,
        baseline: wm,
        immutableVerifiedSha256: '   ',
        expectedSha256: ''
      })
      assert.equal(res.digestMatchesExpected, false)
      assert.ok(res.bytesRead > 0)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }

    // 8. Canonical diff ignores key order, duplicate scope entries, and provenance-only changes
    const diffNone = diffPlanMethodIntents(
      [
        {
          id: 'm1',
          mode: 'required',
          target: { kind: 'wrapper', id: 'fastqc', source: 'official_package' },
          scope: { stepIds: ['s2', 's1', 's1'] },
          source: 'user',
          sourceRef: 'msg:1'
        }
      ],
      [
        {
          sourceRef: 'rev:2',
          source: 'approved_plan',
          scope: { stepIds: ['s1', 's2'] },
          target: { source: 'official_package', id: 'fastqc', kind: 'wrapper' },
          mode: 'required',
          id: 'm1'
        }
      ]
    )
    assert.equal(diffNone.added.length, 0)
    assert.equal(diffNone.changed.length, 0)
    assert.equal(diffNone.removed.length, 0)

    // 9. Round 3 regressions: Chinese conjunctions, short-name ambiguity, multi-sentence question+action,
    //    wrapper_wait sessionRunId preservation, and route without selection in planReviewContent
    const zhConj = extractDirectMethodIntents({
      prompt: '不要使用 fastqc，以及 multiqc',
      sessionRunId: 'd-zh-conj',
      knownCapabilities: caps
    })
    assert.equal(zhConj.intents.filter((i) => i.mode === 'forbidden').length, 2)

    const shortCollide = extractDirectMethodIntents({
      prompt: 'use fastqc on a.fq',
      sessionRunId: 'd-collide',
      knownCapabilities: [
        { kind: 'wrapper', id: 'nf-core/modules/fastqc' },
        { kind: 'wrapper', id: 'local/modules/fastqc' }
      ]
    })
    assert.equal(shortCollide.intents.length, 0)
    assert.ok(shortCollide.conflicts.length >= 1)

    const multiSent = extractDirectMethodIntents({
      prompt: 'Explain fastqc? Now run fastqc on sample.fq',
      sessionRunId: 'd-multi',
      knownCapabilities: caps
    })
    assert.equal(multiSent.intents.length, 1)
    assert.equal(multiSent.intents[0]!.mode, 'required')

    const { planReviewContent } = await import('../src/main/agent/plan/plan-review-content')
    const noSelMd = planReviewContent({
      version: 2,
      goal: 'Optional selection test',
      steps: [
        {
          id: 's1',
          title: 'Step 1',
          instructions: 'Run fastqc',
          acceptance: 'Done',
          dependsOn: [],
          route: { capability: { kind: 'wrapper', id: 'fastqc' } }
        }
      ]
    })
    assert.equal(noSelMd.includes('undefined'), false)
    assert.match(noSelMd, /route: wrapper:fastqc/)
  })
})
