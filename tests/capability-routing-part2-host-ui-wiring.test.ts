import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { createPlanStepsExtension } from '../src/main/agent/engine/phi-extension/extensions/plan-steps'
import { createExecutionHarnessExtension } from '../src/main/agent/engine/phi-extension/extensions/execution-harness'
import { ExecutionEvidenceStore } from '../src/main/agent/engine/phi-extension/lib/execution-evidence'
import { extractToolResultReceipt, unwrapXdevToolArgs } from '../src/main/agent/engine/phi-extension/lib/tool-receipt-extractor'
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
import { PersistentProcessEnvGuard, type RuntimeEnvironmentIdentity } from '../src/main/agent/engine/phi-extension/lib/managed-env-identity'
import { buildControlledChildMcpTools } from '../src/main/agent/engine/in-process/child-mcp-proxy'
import { createCapabilityActivationController } from '../src/main/agent/engine/in-process/capability-activation'
import { buildSessionNotebookTools } from '../src/main/agent/engine/in-process/session-notebook-tools'
import { buildApprovedPreInstallBatch, type PreInstallItem } from '../src/main/agent/engine/phi-extension/lib/preinstall-approval'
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
    const rootProps = (registeredTool.parameters as { properties: Record<string, unknown> }).properties
    assert.ok(rootProps.methodIntents, 'methodIntents must be declared on propose_plan_steps schema')
    const stepsSchema = rootProps.steps as { items: { properties: Record<string, unknown> } }
    assert.ok(stepsSchema.items.properties.route, 'step.route must be declared on propose_plan_steps schema')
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
    assert.match(blockedForbidden?.additionalContext ?? '', /Method constraint verification blocked completion/)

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
      { name: 'mcp__local__a', server: 'local', locality: 'desktop_host_bound' as const, tool: makeTool('mcp__local__a') },
      { name: 'mcp__undeclared__b', server: 'undeclared', tool: makeTool('mcp__undeclared__b') },
      { name: 'mcp__pub__c', server: 'pub', locality: 'desktop_remote_safe' as const, tool: makeTool('mcp__pub__c') },
      { name: 'mcp__rem__d', server: 'rem', locality: 'remote_worker_supported' as const, tool: makeTool('mcp__rem__d') }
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
      service: { search: async () => ({ candidates: [], canFindExternal: false }), install: async () => ({ ok: true }) } as never,
      external: { findSkills: async () => ({}), install: async () => ({}), ownsCandidate: () => false },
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
    assert.match(
      Object.values(failA.progress.failedItems).join(','),
      /dependency_failed:pkg-a/
    )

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
      [{ name: 'mcp__s_t', server: 's', locality: 'remote_worker_supported', tool: makeMcp('mcp__s_t') }],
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
    await runCell.execute('c1', { path: 'nb_py.ipynb', code: 'x=1' } as never, undefined, {} as never, undefined)
    await runCell.execute('c2', { path: 'nb_r.ipynb', code: 'x<-1' } as never, undefined, {} as never, undefined)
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
    await nbExec.execute('n1', { path: 'nb.ipynb', code: 'x=1' } as never, undefined, {} as never, undefined)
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
            route: { capability: { kind: 'skill', id: 'foo', source: 'project' }, selection: 'required' }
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
        { name: 'mcp__loc_a', server: 'loc', locality: 'desktop_host_bound', tool: proxiedList[0]! },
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
})
