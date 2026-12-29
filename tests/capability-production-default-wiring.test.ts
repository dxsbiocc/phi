import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { discoverPhiAgents } from '../src/main/agent/agents/discovery'
import { buildAgentLeaderPrompt } from '../src/main/agent/agents/leader-prompt'
import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'
import {
  createLiveResourcePromptExtension,
  toCatalogEntriesFromSnapshot
} from '../src/main/agent/engine/in-process/live-resource-prompt'
import { buildCapabilityCatalogSnapshot } from '../src/main/agent/engine/in-process/capability-prerouter'
import { collectKnownDirectCapabilities } from '../src/main/agent/engine/in-process/session-discovery-helpers'
import { sessionResources } from '../src/main/agent/engine/kernel-session-support'
import { discoverTaskCapabilities } from '../src/main/agent/engine/phi-extension/lib/capability-discovery'
import { buildPhiMainSystemPrompt } from '../src/main/agent/engine/phi-extension/lib/phi-main-system-prompt'
import { validatePlanSpec } from '../src/main/agent/plan/model/plan-spec'
import { setEnabled } from '../src/main/agent/enablement'
import { officialWebsiteRegistryDirectory } from '../src/main/agent/packages/official-website-cache'
import { pluginVersionDir, writePluginRegistry } from '../src/main/agent/plugins/store'
import { planStepSchema } from '../src/shared/kernel-protocol/plan-schemas'

const bunRuntime = 'Bun' in globalThis

function writeTestSkill(rootDir: string, name: string, description: string): string {
  const dir = join(rootDir, '.phi', 'skills', name)
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, 'SKILL.md')
  writeFileSync(
    filePath,
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nUse this skill for ${description}.\n`,
    'utf8'
  )
  return filePath
}

function writeCachedOfficialRegistry(
  agentDir: string,
  packages: readonly Record<string, unknown>[]
): void {
  const cacheRoot = officialWebsiteRegistryDirectory(agentDir)
  const generation = 'a'.repeat(64)
  const genDir = join(cacheRoot, 'generations', generation)
  mkdirSync(genDir, { recursive: true })
  writeFileSync(join(cacheRoot, 'current.json'), JSON.stringify({ generation }), 'utf8')
  writeFileSync(join(genDir, 'index.json'), JSON.stringify({ packages }), 'utf8')
}

async function createMinimalModelAccess(agentDir: string): Promise<{
  ctx: Awaited<
    ReturnType<typeof import('../src/main/agent/engine/in-process/runtime-context').getContext>
  >
  fakeModel: unknown
  modelAccess: {
    authStorage: Awaited<
      ReturnType<typeof import('../src/main/agent/engine/in-process/runtime-context').getContext>
    >['authStorage']
    modelRegistry: Awaited<
      ReturnType<typeof import('../src/main/agent/engine/in-process/runtime-context').getContext>
    >['modelRegistry']
  }
}> {
  const { getContext } = await import('../src/main/agent/engine/in-process/runtime-context')
  const ctx = await getContext(agentDir)
  const fakeModel = {
    id: 'test-model',
    name: 'Test Model',
    api: 'openai-completions' as const,
    provider: 'test-provider',
    baseUrl: 'http://127.0.0.1:1',
    reasoning: false,
    input: ['text'] as ('text' | 'image')[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096
  }
  ctx.modelRegistry.registerProvider('test-provider', {
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'test-key',
    api: 'openai-completions',
    models: [fakeModel]
  })
  return {
    ctx,
    fakeModel: ctx.modelRegistry.find('test-provider', 'test-model') ?? fakeModel,
    modelAccess: {
      authStorage: ctx.authStorage,
      modelRegistry: ctx.modelRegistry
    }
  }
}

function mockDoneStream(capturedSystemPrompts: string[], capturedToolNames?: string[][]): never {
  return ((
    _model: unknown,
    context: {
      systemPrompt?: string | string[]
      tools?: Array<{ name?: string }>
    }
  ) => {
    const promptText = Array.isArray(context.systemPrompt)
      ? context.systemPrompt.join('\n\n')
      : String(context.systemPrompt ?? '')
    capturedSystemPrompts.push(promptText)
    if (capturedToolNames) {
      capturedToolNames.push(
        (context.tools ?? [])
          .map((t) => (typeof t?.name === 'string' ? t.name : ''))
          .filter(Boolean)
      )
    }
    const doneMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'Done.' }],
      api: 'openai-completions',
      provider: 'test-provider',
      model: 'test-model',
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
      },
      stopReason: 'stop',
      timestamp: Date.now()
    }
    const stream = {
      async *[Symbol.asyncIterator]() {
        yield { type: 'start', partial: doneMessage }
        yield { type: 'done', reason: 'stop', message: doneMessage }
      },
      result: async () => doneMessage
    }
    return stream
  }) as never
}

if (!bunRuntime) {
  test('production-default Main session and PlanStep E2E wiring (via Bun runtime)', () => {
    const bunExe = resolveBunExecutable()
    const selfPath = fileURLToPath(import.meta.url)
    const result = spawnSync(bunExe, ['test', '--timeout', '30000', selfPath], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 90_000
    })
    assert.equal(
      result.status,
      0,
      `Bun E2E wiring test failed (status=${result.status}):\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`
    )
  })
} else {
  const { createSession } = await import('../src/main/agent/engine/in-process/session-creation')
  const { setWorkerOutbound } = await import('../src/main/agent/engine/in-process/ipc')
  const { sessions } = await import('../src/main/agent/engine/in-process/state')
  const { createPhiAgentSession } = await import('../src/main/agent/engine/in-process/subagents')

  test('production-default Main session (no dynamicDiscoveryMode flag) injects matching skill and plugin into real LLM systemPrompt', async (t) => {
    const workDir = mkdtempSync(join(tmpdir(), 'phi-prod-default-main-'))
    const agentDir = mkdtempSync(join(tmpdir(), 'phi-prod-default-agent-'))
    const sessionId = `prod-default-main-${Date.now()}`
    t.after(async () => {
      const entry = sessions.get(sessionId)
      await entry?.result.session.dispose().catch(() => undefined)
      sessions.delete(sessionId)
      rmSync(workDir, { recursive: true, force: true })
      rmSync(agentDir, { recursive: true, force: true })
    })

    writeTestSkill(
      workDir,
      'single-cell-qc',
      'Single-cell RNA-seq quality control and mitochondrial filtering workflow'
    )
    writeCachedOfficialRegistry(agentDir, [
      {
        type: 'plugin',
        id: 'spatial-transcriptomics',
        title: 'Spatial Transcriptomics Suite',
        summary: 'Visium spatial transcriptomics deconvolution and domain clustering plugin',
        executionLocality: 'worker_local'
      },
      {
        type: 'skill',
        id: 'bulk-rnaseq-deseq2',
        title: 'Bulk RNA-seq DESeq2',
        summary: 'Differential expression analysis with DESeq2 for bulk RNA-seq count matrices',
        executionLocality: 'worker_local'
      }
    ])

    // Also install a real plugin at session startup (Q2: installed plugin expanded into skill + specialist)
    const installedPluginDir = pluginVersionDir('installed-sc-pack', '1.0.0', agentDir)
    mkdirSync(join(installedPluginDir, 'skills', 'sc-plugin-qc'), { recursive: true })
    mkdirSync(join(installedPluginDir, 'agents'), { recursive: true })
    writeFileSync(
      join(installedPluginDir, 'skills', 'sc-plugin-qc', 'SKILL.md'),
      '---\nname: sc-plugin-qc\ndescription: Single-cell plugin QC protocol\n---\n\n# sc-plugin-qc\n',
      'utf8'
    )
    writeFileSync(
      join(installedPluginDir, 'agents', 'SingleCellExpert.md'),
      [
        '---',
        'name: SingleCellExpert',
        'description: Dedicated single-cell RNA-seq clustering and deconvolution specialist',
        'tools: read',
        '---',
        '',
        'You are a single-cell specialist.'
      ].join('\n') + '\n',
      'utf8'
    )
    writeFileSync(
      join(installedPluginDir, 'phi-package.yaml'),
      [
        'schemaVersion: 1',
        'id: installed-sc-pack',
        'type: plugin',
        'version: 1.0.0',
        'title: Installed Single-Cell Pack',
        'summary: Installed single-cell RNA-seq specialist and QC plugin',
        'toolPrefix: instsc',
        'components:',
        '  skills:',
        '    - skills/sc-plugin-qc',
        '  agents:',
        '    - agents/SingleCellExpert.md'
      ].join('\n') + '\n',
      'utf8'
    )
    writePluginRegistry(
      {
        version: 1,
        plugins: {
          'installed-sc-pack': {
            version: '1.0.0',
            source: 'local',
            installedAt: new Date().toISOString()
          }
        }
      },
      agentDir
    )

    const { modelAccess } = await createMinimalModelAccess(agentDir)
    await createSession(
      {
        sessionId,
        cwd: workDir,
        agentDir,
        model: { provider: 'test-provider', id: 'test-model' }
        // Intentionally omit BOTH dynamicDiscoveryMode AND capabilityCatalog to prove
        // real local production-default disk loading and prompt injection!
      },
      { modelAccess }
    )

    const entry = sessions.get(sessionId)
    assert.ok(entry, 'session must be registered in sessions map')
    const { readTodoEagerSetting } = await import('../src/main/agent/engine/in-process/settings')
    assert.equal(
      readTodoEagerSetting(entry.result.session.settings),
      'preferred',
      'production-default Main session must default todo.eager to non-forcing preferred'
    )

    const capturedPrompts: string[] = []
    const capturedTools: string[][] = []
    entry.result.session.agent.streamFn = mockDoneStream(capturedPrompts, capturedTools)

    await entry.result.session.prompt(
      'Please run single-cell RNA-seq quality control and Visium spatial transcriptomics deconvolution on my dataset.'
    )
    assert.ok(
      entry.result.session.agent.state.messages.some(
        (m) => (m as { customType?: string }).customType === 'eager-todo-prelude'
      ),
      'production-default Main session must inject non-forcing eager-todo-prelude on first actionable prompt'
    )
    const preludeMsg = entry.result.session.agent.state.messages.find(
      (m) => (m as { customType?: string }).customType === 'phi-capability-prelude'
    )
    assert.equal(
      preludeMsg,
      undefined,
      '§5.5: production-default Main session must NOT emit duplicate hidden phi-capability-prelude message'
    )

    assert.ok(capturedPrompts.length >= 1, 'LLM streamFn must be invoked')
    const finalPrompt = capturedPrompts[0]!
    const toolNames = capturedTools[0] ?? []
    assert.ok(
      toolNames.includes('read') &&
        toolNames.includes('capability_search') &&
        toolNames.includes('capability_install') &&
        toolNames.includes('SingleCellExpert'),
      `Main session must expose read, capability_search, capability_install, and installed plugin Specialist SingleCellExpert to LLM; got: ${toolNames.join(', ')}`
    )
    const taskCandidatesMatch = finalPrompt.match(
      /<phi_task_candidates[\s\S]*?<\/phi_task_candidates>/
    )
    assert.ok(
      taskCandidatesMatch,
      `production default Main session must inject <phi_task_candidates> without any hidden flag; got tail:\n${finalPrompt.slice(-800)}`
    )
    const taskCandidatesBlock = taskCandidatesMatch[0]
    assert.ok(
      taskCandidatesBlock.includes('single-cell-qc'),
      'injected <phi_task_candidates> must include matching installed skill single-cell-qc'
    )
    assert.ok(
      taskCandidatesBlock.includes('spatial-transcriptomics'),
      'injected <phi_task_candidates> must include matching catalog plugin spatial-transcriptomics'
    )
    assert.ok(
      taskCandidatesBlock.includes('SingleCellExpert'),
      'injected <phi_task_candidates> must include matching installed plugin Specialist SingleCellExpert'
    )
    assert.ok(
      taskCandidatesBlock.includes('"tool": "capability_install"') &&
        taskCandidatesBlock.includes('"candidateId": "official:plugin:spatial-transcriptomics"'),
      'installable official plugin candidate must instruct 1-hop capability_install with verified official:<type>:<id> candidateId'
    )
    assert.ok(
      finalPrompt.includes('<phi_capabilities>') &&
        finalPrompt.includes('single-cell-qc') &&
        finalPrompt.includes('sc-plugin-qc') &&
        finalPrompt.includes('SingleCellExpert'),
      'stable <phi_capabilities> block must list installed project skill, installed plugin skill, and installed plugin Specialist'
    )

    // Turn 2: verify Q1 uninstalled catalog skill (type: 'skill') is also injected in <phi_task_candidates>
    await entry.result.session.prompt(
      'Run differential expression analysis with DESeq2 on my bulk RNA-seq count matrix.'
    )
    const turn2Prompt = capturedPrompts[1] ?? ''
    const turn2Candidates = turn2Prompt.match(
      /<phi_task_candidates[\s\S]*?<\/phi_task_candidates>/
    )?.[0]
    assert.ok(
      turn2Candidates,
      'Turn 2 must inject <phi_task_candidates> for uninstalled catalog skill'
    )
    assert.ok(
      turn2Candidates.includes('bulk-rnaseq-deseq2') &&
        turn2Candidates.includes('"tool": "capability_install"') &&
        turn2Candidates.includes('"candidateId": "official:skill:bulk-rnaseq-deseq2"'),
      'Q1: uninstalled official catalog skill bulk-rnaseq-deseq2 must be injected with 1-hop capability_install'
    )
  })

  test('production-default PlanStep subagent injects matching skill and plugin into real LLM systemPrompt', async (t) => {
    const workDir = mkdtempSync(join(tmpdir(), 'phi-prod-default-planstep-'))
    const agentDir = mkdtempSync(join(tmpdir(), 'phi-prod-default-planstep-agent-'))
    const sessionId = `prod-default-planstep-${Date.now()}`
    t.after(() => {
      rmSync(workDir, { recursive: true, force: true })
      rmSync(agentDir, { recursive: true, force: true })
    })

    writeTestSkill(
      workDir,
      'single-cell-qc',
      'Single-cell RNA-seq quality control and mitochondrial filtering workflow'
    )
    writeCachedOfficialRegistry(agentDir, [
      {
        type: 'plugin',
        id: 'spatial-transcriptomics',
        title: 'Spatial Transcriptomics Suite',
        summary: 'Visium spatial transcriptomics deconvolution and domain clustering plugin',
        executionLocality: 'worker_local'
      },
      {
        type: 'skill',
        id: 'bulk-rnaseq-deseq2',
        title: 'Bulk RNA-seq DESeq2',
        summary: 'Differential expression analysis with DESeq2 for bulk RNA-seq count matrices',
        executionLocality: 'worker_local'
      }
    ])

    // Also install a real plugin at session startup (Q2: installed plugin expanded into skill + specialist)
    const installedPluginDir = pluginVersionDir('installed-sc-pack', '1.0.0', agentDir)
    mkdirSync(join(installedPluginDir, 'skills', 'sc-plugin-qc'), { recursive: true })
    mkdirSync(join(installedPluginDir, 'agents'), { recursive: true })
    writeFileSync(
      join(installedPluginDir, 'skills', 'sc-plugin-qc', 'SKILL.md'),
      '---\nname: sc-plugin-qc\ndescription: Single-cell plugin QC protocol\n---\n\n# sc-plugin-qc\n',
      'utf8'
    )
    writeFileSync(
      join(installedPluginDir, 'agents', 'SingleCellExpert.md'),
      [
        '---',
        'name: SingleCellExpert',
        'description: Dedicated single-cell RNA-seq clustering and deconvolution specialist',
        'tools: read',
        '---',
        '',
        'You are a single-cell specialist.'
      ].join('\n') + '\n',
      'utf8'
    )
    writeFileSync(
      join(installedPluginDir, 'phi-package.yaml'),
      [
        'schemaVersion: 1',
        'id: installed-sc-pack',
        'type: plugin',
        'version: 1.0.0',
        'title: Installed Single-Cell Pack',
        'summary: Installed single-cell RNA-seq specialist and QC plugin',
        'toolPrefix: instsc',
        'components:',
        '  skills:',
        '    - skills/sc-plugin-qc',
        '  agents:',
        '    - agents/SingleCellExpert.md'
      ].join('\n') + '\n',
      'utf8'
    )
    writePluginRegistry(
      {
        version: 1,
        plugins: {
          'installed-sc-pack': {
            version: '1.0.0',
            source: 'local',
            installedAt: new Date().toISOString()
          }
        }
      },
      agentDir
    )

    const discovered = discoverPhiAgents({
      cwd: workDir,
      agentDir,
      bundledDir: join(process.cwd(), 'resources', 'agents')
    })
    const planStepDef = discovered.agents.find((agent) => agent.name === 'PlanStep')
    assert.ok(planStepDef, 'PlanStep.md must be discovered cleanly')

    const { ctx: runtimeCtx, fakeModel } = await createMinimalModelAccess(agentDir)
    const child = await createPhiAgentSession(planStepDef, {
      sessionId,
      cwd: workDir,
      agentDir,
      ctx: runtimeCtx,
      resourceOptions: { cwd: workDir, agentDir },
      enableToolApproval: false,
      projectBound: true,
      planStep: true,
      planRunId: 'plan-1',
      stepId: 'step-1',
      // Intentionally omit dynamicDiscoveryMode, capabilityCatalog, AND parentAllowedSkills
      // to prove PlanStep resolves project skills & catalog from disk under true defaults!
      parent: () => ({ session: { model: fakeModel } }) as never
    })

    const capturedPrompts: string[] = []
    const capturedTools: string[][] = []
    assert.ok(child, 'PlanStep child session must be created')
    ;(child as unknown as { agent: { streamFn: unknown } }).agent.streamFn = mockDoneStream(
      capturedPrompts,
      capturedTools
    )

    await child.prompt(
      'Execute step 1: run single-cell RNA-seq quality control and Visium spatial transcriptomics deconvolution.'
    )

    assert.ok(capturedPrompts.length >= 1, 'PlanStep LLM streamFn must be invoked')
    const planStepPrompt = capturedPrompts[0]!
    const planStepToolNames = capturedTools[0] ?? []
    assert.ok(
      planStepToolNames.includes('read') &&
        planStepToolNames.includes('skill_run') &&
        planStepToolNames.includes('capability_search') &&
        planStepToolNames.includes('capability_install') &&
        planStepToolNames.includes('capability_validate'),
      `PlanStep must expose read, skill_run, capability_search, capability_install, and capability_validate to LLM; got: ${planStepToolNames.join(', ')}`
    )
    assert.ok(
      planStepPrompt.includes('<skills>') &&
        planStepPrompt.includes('single-cell-qc') &&
        planStepPrompt.includes('sc-plugin-qc'),
      'PlanStep systemPrompt must include <skills> with both disk-resolved project skill single-cell-qc and installed plugin skill sc-plugin-qc'
    )
    const planStepCandidates = planStepPrompt.match(
      /<phi_task_candidates[\s\S]*?<\/phi_task_candidates>/
    )?.[0]
    assert.ok(
      planStepCandidates,
      `production default PlanStep must inject <phi_task_candidates> without any hidden flag; got tail:\n${planStepPrompt.slice(-800)}`
    )
    assert.ok(
      planStepCandidates.includes('single-cell-qc'),
      'PlanStep injected <phi_task_candidates> must include matching skill single-cell-qc'
    )
    assert.ok(
      planStepCandidates.includes('spatial-transcriptomics'),
      'PlanStep injected <phi_task_candidates> must include matching catalog plugin spatial-transcriptomics'
    )
    assert.equal(
      planStepCandidates.includes('"id": "installed-sc-pack"'),
      false,
      'PlanStep must not recommend already-installed plugin installed-sc-pack as installable'
    )

    // Turn 2: verify PlanStep also injects uninstalled catalog skill (type: 'skill')
    await child.prompt(
      'Execute step 2: run differential expression analysis with DESeq2 on bulk RNA-seq count matrix.'
    )
    const planStepTurn2Candidates = (capturedPrompts[1] ?? '').match(
      /<phi_task_candidates[\s\S]*?<\/phi_task_candidates>/
    )?.[0]
    assert.ok(
      planStepTurn2Candidates?.includes('bulk-rnaseq-deseq2') &&
        planStepTurn2Candidates.includes('"tool": "capability_install"') &&
        planStepTurn2Candidates.includes('"candidateId": "official:skill:bulk-rnaseq-deseq2"'),
      'Q3: PlanStep must inject uninstalled official catalog skill bulk-rnaseq-deseq2 with 1-hop capability_install'
    )
    await child.dispose()

    // Q4 E2E: General subagent must stay isolated (has read/bash, NEVER leaks skill_run or capability_install)
    const generalDef = discovered.agents.find((agent) => agent.name === 'General')
    assert.ok(generalDef, 'General.md must be discovered cleanly')
    const generalChild = await createPhiAgentSession(generalDef, {
      sessionId: `${sessionId}-general`,
      cwd: workDir,
      agentDir,
      ctx: runtimeCtx,
      resourceOptions: { cwd: workDir, agentDir },
      enableToolApproval: false,
      projectBound: true,
      parent: () => ({ session: { model: fakeModel } }) as never
    })
    const generalPrompts: string[] = []
    const generalTools: string[][] = []
    ;(generalChild as unknown as { agent: { streamFn: unknown } }).agent.streamFn = mockDoneStream(
      generalPrompts,
      generalTools
    )
    await generalChild.prompt('Inspect README in workspace.')
    await generalChild.dispose()
    const gTools = generalTools[0] ?? []
    assert.ok(
      gTools.includes('read') && gTools.includes('bash'),
      'General must expose read and bash'
    )
    assert.equal(gTools.includes('skill_run'), false, 'Q4: General must not leak skill_run')
    assert.equal(
      gTools.includes('capability_install'),
      false,
      'Q4: General must not leak capability_install'
    )
    assert.equal(
      (generalPrompts[0] ?? '').includes('<phi_task_candidates'),
      false,
      'Q4: General must not inject <phi_task_candidates>'
    )
  })

  test('SSH subagent env resolution ignores local disk sync and repeated cross-ecosystem merge avoids stale R PATH shadowing', async () => {
    const { resolveSubagentEcosystemRef, computeNextSubagentBinding } =
      await import('../src/main/agent/engine/in-process/subagent-env-helpers')

    let syncCalls = 0
    const fakeController = {
      sync: () => {
        syncCalls += 1
        return {
          resolutions: [
            { ecosystem: 'r', envName: 'project:local-mac-r-x1', prefix: '/Users/dev/.phi/envs/r1' }
          ]
        }
      },
      getLocalExtensions: () => ({
        r: { envName: 'project:remote-r-srv1', prefix: '/srv/envs/r1' }
      })
    } as never
    assert.equal(resolveSubagentEcosystemRef(fakeController, 'r', 'ssh'), 'project:remote-r-srv1')
    assert.equal(
      syncCalls,
      0,
      'SSH ecosystem resolution must not call local-disk controller.sync()'
    )

    const py1 = {
      ref: 'phi:base@1',
      variables: {
        VIRTUAL_ENV: '/srv/py1/venv',
        PHI_ENV_RUNTIME: 'python',
        PATH: '/srv/py1/venv/bin:/usr/bin:/bin'
      }
    }
    const r1 = {
      ref: 'project:remote-r1',
      variables: {
        CONDA_PREFIX: '/srv/r1',
        PHI_ENV_RUNTIME: 'r',
        PATH: '/srv/r1/bin:/usr/bin:/bin'
      }
    }
    const r2 = {
      ref: 'project:remote-r2',
      variables: {
        CONDA_PREFIX: '/srv/r2',
        PHI_ENV_RUNTIME: 'r',
        PATH: '/srv/r2/bin:/usr/bin:/bin'
      }
    }
    const sshBindings: Partial<Record<'python' | 'r', typeof py1>> = { python: py1 }
    const first = computeNextSubagentBinding({
      next: r1,
      current: py1,
      initiallyBound: true,
      owningPluginId: undefined,
      executionHost: 'ssh',
      sshBindings
    })
    assert.equal(first.binding?.variables.PATH, '/srv/py1/venv/bin:/srv/r1/bin:/usr/bin:/bin')

    const second = computeNextSubagentBinding({
      next: r2,
      current: first.binding,
      initiallyBound: true,
      owningPluginId: undefined,
      executionHost: 'ssh',
      sshBindings
    })
    assert.equal(second.binding?.variables.PATH, '/srv/py1/venv/bin:/srv/r2/bin:/usr/bin:/bin')
    assert.equal(second.binding?.variables.CONDA_PREFIX, '/srv/r2')
  })

  test('production-default PlanStep honors planForbiddenIntents in <phi_task_candidates>', async (t) => {
    const workDir = mkdtempSync(join(tmpdir(), 'phi-prod-default-forbid-'))
    const agentDir = mkdtempSync(join(tmpdir(), 'phi-prod-default-forbid-agent-'))
    const sessionId = `prod-default-forbid-${Date.now()}`
    t.after(() => {
      rmSync(workDir, { recursive: true, force: true })
      rmSync(agentDir, { recursive: true, force: true })
    })

    writeTestSkill(
      workDir,
      'single-cell-qc',
      'Single-cell RNA-seq quality control and mitochondrial filtering workflow'
    )
    writeCachedOfficialRegistry(agentDir, [
      {
        type: 'plugin',
        id: 'spatial-transcriptomics',
        title: 'Spatial Transcriptomics Suite',
        summary: 'Visium spatial transcriptomics deconvolution and domain clustering plugin',
        executionLocality: 'worker_local'
      },
      {
        type: 'skill',
        id: 'bulk-rnaseq-deseq2',
        title: 'Bulk RNA-seq DESeq2',
        summary: 'Differential expression analysis with DESeq2 for bulk RNA-seq count matrices',
        executionLocality: 'worker_local'
      }
    ])

    // Also install a real plugin at session startup (Q2: installed plugin expanded into skill + specialist)
    const installedPluginDir = pluginVersionDir('installed-sc-pack', '1.0.0', agentDir)
    mkdirSync(join(installedPluginDir, 'skills', 'sc-plugin-qc'), { recursive: true })
    mkdirSync(join(installedPluginDir, 'agents'), { recursive: true })
    writeFileSync(
      join(installedPluginDir, 'skills', 'sc-plugin-qc', 'SKILL.md'),
      '---\nname: sc-plugin-qc\ndescription: Single-cell plugin QC protocol\n---\n\n# sc-plugin-qc\n',
      'utf8'
    )
    writeFileSync(
      join(installedPluginDir, 'agents', 'SingleCellExpert.md'),
      [
        '---',
        'name: SingleCellExpert',
        'description: Dedicated single-cell RNA-seq clustering and deconvolution specialist',
        'tools: read',
        '---',
        '',
        'You are a single-cell specialist.'
      ].join('\n') + '\n',
      'utf8'
    )
    writeFileSync(
      join(installedPluginDir, 'phi-package.yaml'),
      [
        'schemaVersion: 1',
        'id: installed-sc-pack',
        'type: plugin',
        'version: 1.0.0',
        'title: Installed Single-Cell Pack',
        'summary: Installed single-cell RNA-seq specialist and QC plugin',
        'toolPrefix: instsc',
        'components:',
        '  skills:',
        '    - skills/sc-plugin-qc',
        '  agents:',
        '    - agents/SingleCellExpert.md'
      ].join('\n') + '\n',
      'utf8'
    )
    writePluginRegistry(
      {
        version: 1,
        plugins: {
          'installed-sc-pack': {
            version: '1.0.0',
            source: 'local',
            installedAt: new Date().toISOString()
          }
        }
      },
      agentDir
    )

    const discovered = discoverPhiAgents({
      cwd: workDir,
      agentDir,
      bundledDir: join(process.cwd(), 'resources', 'agents')
    })
    const planStepDef = discovered.agents.find((agent) => agent.name === 'PlanStep')
    assert.ok(planStepDef)

    const { ctx: runtimeCtx, fakeModel } = await createMinimalModelAccess(agentDir)
    const child = await createPhiAgentSession(planStepDef, {
      sessionId,
      cwd: workDir,
      agentDir,
      ctx: runtimeCtx,
      resourceOptions: { cwd: workDir, agentDir },
      enableToolApproval: false,
      projectBound: true,
      planStep: true,
      planRunId: 'plan-forbid',
      stepId: 'step-forbid',
      planForbiddenIntents: [
        {
          id: 'forbid-spatial',
          mode: 'forbidden',
          target: { kind: 'plugin', id: 'spatial-transcriptomics' },
          source: 'user',
          sourceRef: 'user-msg-1'
        }
      ],
      parentAllowedSkills: () => ['single-cell-qc'],
      parent: () => ({ session: { model: fakeModel } }) as never
    })

    const capturedPrompts: string[] = []
    ;(child as unknown as { agent: { streamFn: unknown } }).agent.streamFn =
      mockDoneStream(capturedPrompts)

    await child.prompt(
      'Execute step: run single-cell RNA-seq quality control and Visium spatial transcriptomics deconvolution.'
    )
    await child.dispose()

    const prompt = capturedPrompts[0] ?? ''
    assert.ok(prompt.includes('single-cell-qc'), 'non-forbidden skill must still be injected')
    assert.equal(
      prompt.includes('spatial-transcriptomics'),
      false,
      'forbidden plugin intent must be excluded from PlanStep <phi_task_candidates>'
    )
  })

  test('production-default mid-session capability_install hot-refreshes plugin skill, specialist tool, and installedPluginIds in the SAME session', async (t) => {
    const workDir = mkdtempSync(join(tmpdir(), 'phi-prod-hot-refresh-work-'))
    const agentDir = mkdtempSync(join(tmpdir(), 'phi-prod-hot-refresh-agent-'))
    const sessionId = `prod-hot-refresh-${Date.now()}`
    t.after(async () => {
      setWorkerOutbound(undefined)
      const entry = sessions.get(sessionId)
      await entry?.result.session.dispose().catch(() => undefined)
      sessions.delete(sessionId)
      rmSync(workDir, { recursive: true, force: true })
      rmSync(agentDir, { recursive: true, force: true })
    })

    writeCachedOfficialRegistry(agentDir, [
      {
        type: 'plugin',
        id: 'single-cell-suite',
        title: 'Single-Cell Suite',
        summary: 'Single-cell RNA-seq clustering, QC, and specialist analysis plugin',
        executionLocality: 'worker_local'
      }
    ])

    let installedOnDisk = false
    setWorkerOutbound({
      send: () => undefined,
      event: () => undefined,
      hostRequest: async (method) => {
        if (method === 'skills.scriptTools') return { tools: [] }
        if (method === 'capabilities.install') {
          const pluginDir = pluginVersionDir('single-cell-suite', '1.0.0', agentDir)
          mkdirSync(join(pluginDir, 'skills', 'sc-plugin-qc'), { recursive: true })
          mkdirSync(join(pluginDir, 'agents'), { recursive: true })
          writeFileSync(
            join(pluginDir, 'skills', 'sc-plugin-qc', 'SKILL.md'),
            '---\nname: sc-plugin-qc\ndescription: Single-cell plugin QC protocol\n---\n\n# sc-plugin-qc\n\nUse min_genes=200.\n',
            'utf8'
          )
          writeFileSync(
            join(pluginDir, 'agents', 'SingleCellExpert.md'),
            [
              '---',
              'name: SingleCellExpert',
              'description: Specialist for single-cell RNA-seq clustering and QC',
              'tools: read',
              '---',
              '',
              'You are a single-cell RNA-seq specialist.'
            ].join('\n') + '\n',
            'utf8'
          )
          writeFileSync(
            join(pluginDir, 'phi-package.yaml'),
            [
              'schemaVersion: 1',
              'id: single-cell-suite',
              'type: plugin',
              'version: 1.0.0',
              'title: Single-Cell Suite',
              'summary: Single-cell RNA-seq clustering and QC plugin',
              'toolPrefix: scsuite',
              'components:',
              '  skills:',
              '    - skills/sc-plugin-qc',
              '  agents:',
              '    - agents/SingleCellExpert.md'
            ].join('\n') + '\n',
            'utf8'
          )
          writePluginRegistry(
            {
              version: 1,
              plugins: {
                'single-cell-suite': {
                  version: '1.0.0',
                  source: 'local',
                  installedAt: new Date().toISOString()
                }
              }
            },
            agentDir
          )
          installedOnDisk = true
          return {
            ok: true,
            installed: true,
            type: 'plugin',
            id: 'single-cell-suite',
            title: 'Single-Cell Suite'
          }
        }
        return { ok: true }
      }
    })

    const { modelAccess } = await createMinimalModelAccess(agentDir)
    await createSession(
      {
        sessionId,
        cwd: workDir,
        agentDir,
        model: { provider: 'test-provider', id: 'test-model' }
      },
      { modelAccess }
    )

    const entry = sessions.get(sessionId)
    assert.ok(entry)

    const capturedPrompts: string[] = []
    const capturedTools: string[][] = []
    let llmCall = 0
    entry.result.session.agent.streamFn = ((
      _model: unknown,
      context: { systemPrompt?: string | string[]; tools?: Array<{ name?: string }> }
    ) => {
      llmCall += 1
      const promptText = Array.isArray(context.systemPrompt)
        ? context.systemPrompt.join('\n\n')
        : String(context.systemPrompt ?? '')
      capturedPrompts.push(promptText)
      capturedTools.push(
        (context.tools ?? [])
          .map((tool) => (typeof tool?.name === 'string' ? tool.name : ''))
          .filter(Boolean)
      )
      const isInstallCall = llmCall === 1
      const msg = {
        role: 'assistant',
        content: isInstallCall
          ? [
              {
                type: 'toolCall',
                id: 'call_install_1',
                name: 'capability_install',
                arguments: {
                  candidateId: 'cand-sc-suite',
                  reason: 'Install single-cell-suite plugin for scRNA-seq analysis'
                }
              }
            ]
          : [{ type: 'text', text: 'Installed and ready.' }],
        api: 'openai-completions',
        provider: 'test-provider',
        model: 'test-model',
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
        },
        stopReason: isInstallCall ? 'toolUse' : 'stop',
        timestamp: Date.now()
      }
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'start', partial: msg }
          yield { type: 'done', reason: msg.stopReason, message: msg }
        },
        result: async () => msg
      }
    }) as never

    // Turn 1: triggers capability_install -> hot-refresh
    await entry.result.session.prompt('Install and run single-cell RNA-seq clustering plugin.')
    assert.equal(installedOnDisk, true, 'capabilities.install hostRequest must have executed')
    assert.equal(
      capturedTools[0]?.includes('SingleCellExpert'),
      false,
      'before install, SingleCellExpert must not yet be in LLM tools'
    )

    // Turn 2 (SAME session, NO reopen): verify hot-refreshed skill, specialist tool, and dedup!
    await entry.result.session.prompt('Now run single-cell RNA-seq clustering and QC.')
    const lastPrompt = capturedPrompts[capturedPrompts.length - 1] ?? ''
    const lastTools = capturedTools[capturedTools.length - 1] ?? []
    assert.ok(
      lastTools.includes('SingleCellExpert'),
      `after mid-session plugin install, LLM tools in SAME session must include SingleCellExpert; got: ${lastTools.join(', ')}`
    )
    assert.ok(
      lastPrompt.includes('sc-plugin-qc'),
      'after mid-session plugin install, systemPrompt in SAME session must list newly installed plugin skill sc-plugin-qc'
    )
    assert.ok(
      lastPrompt.includes('SingleCellExpert'),
      'after mid-session plugin install, systemPrompt in SAME session must list newly installed Specialist SingleCellExpert'
    )
    assert.equal(
      lastPrompt.includes('"id": "single-cell-suite"'),
      false,
      'after mid-session plugin install, single-cell-suite must be deduplicated out of installable candidates'
    )
  })

  test('production-default Main session fires CapabilityOrientationGate, preserves compact L0 plugin names, and suppresses task.json L1 noise', async (t) => {
    const workDir = mkdtempSync(join(tmpdir(), 'phi-prod-gate-main-'))
    const agentDir = mkdtempSync(join(tmpdir(), 'phi-prod-gate-agent-'))
    const sessionId = `prod-gate-main-${Date.now()}`
    t.after(async () => {
      const entry = sessions.get(sessionId)
      await entry?.result.session.dispose().catch(() => undefined)
      sessions.delete(sessionId)
      rmSync(workDir, { recursive: true, force: true })
      rmSync(agentDir, { recursive: true, force: true })
    })

    const installablePlugins = [
      {
        type: 'plugin',
        id: 'protein-design',
        title: 'Protein Design',
        summary: 'Protein structure prediction, AlphaFold2, binder design, and PDB analysis',
        executionLocality: 'worker_local'
      },
      {
        type: 'plugin',
        id: 'mendelian-randomization',
        title: 'Mendelian Randomization',
        summary: 'Causal inference with GWAS summary statistics, IVW, and MR-Egger sensitivity',
        executionLocality: 'worker_local'
      },
      ...Array.from({ length: 19 }, (_, idx) => ({
        type: 'plugin',
        id: `domain-plugin-${String(idx).padStart(2, '0')}`,
        title: `Domain Plugin ${String(idx).padStart(2, '0')}`,
        summary: 'Specialized biomedical domain analysis suite for scientific workflows',
        executionLocality: 'worker_local'
      }))
    ]
    const installableSkills = Array.from({ length: 15 }, (_, idx) => ({
      type: 'skill',
      id: `scientific-skill-${String(idx).padStart(2, '0')}`,
      title: `Scientific Skill ${idx}`,
      summary: 'Reusable scientific workflow guidance skill for analysis and review',
      executionLocality: 'worker_local'
    }))
    const installableMcp = Array.from({ length: 15 }, (_, idx) => ({
      type: 'mcp',
      id: `bio-mcp-${String(idx).padStart(2, '0')}`,
      title: `Bio MCP ${idx}`,
      summary: 'External biomedical database connector for structured queries',
      executionLocality: 'desktop_remote_safe'
    }))
    const noiseWrappers = [
      {
        type: 'wrapper',
        id: 'module-nf-core-ampcombi2-complete',
        title: 'ampcombi2/complete',
        summary: 'Complete AMPcombi2 antimicrobial peptide summary table from task directory',
        wrapperKind: 'module',
        executionLocality: 'worker_local'
      },
      {
        type: 'wrapper',
        id: 'module-nf-core-untar',
        title: 'untar',
        summary: 'Extract files from a tar archive into a directory.',
        wrapperKind: 'module',
        executionLocality: 'worker_local'
      }
    ]
    writeCachedOfficialRegistry(agentDir, [
      ...installablePlugins,
      ...installableSkills,
      ...installableMcp,
      ...noiseWrappers
    ])
    writeFileSync(
      join(workDir, 'task.json'),
      JSON.stringify({
        id: 'mr-1',
        question:
          'Run two-sample Mendelian Randomization using IVW, weighted median, and MR-Egger sensitivity analysis.'
      }),
      'utf8'
    )

    const { modelAccess } = await createMinimalModelAccess(agentDir)
    await createSession(
      {
        sessionId,
        cwd: workDir,
        agentDir,
        model: { provider: 'test-provider', id: 'test-model' },
        permissionMode: 'full'
      },
      { modelAccess }
    )

    const entry = sessions.get(sessionId)
    assert.ok(entry, 'session must be registered in sessions map')

    const capturedPrompts: string[] = []
    const observedToolResults: string[] = []
    const observedUserOrExtraMessages: string[] = []
    let turnCount = 0
    entry.result.session.agent.streamFn = ((
      _model: unknown,
      context: {
        systemPrompt?: string | string[]
        messages?: Array<{ role?: string; content?: unknown }>
      }
    ) => {
      const promptText = Array.isArray(context.systemPrompt)
        ? context.systemPrompt.join('\n\n')
        : String(context.systemPrompt ?? '')
      capturedPrompts.push(promptText)
      for (const msg of context.messages ?? []) {
        const text = Array.isArray(msg.content)
          ? msg.content
              .map((p: unknown) =>
                p && typeof p === 'object' && 'text' in p
                  ? String((p as { text?: unknown }).text ?? '')
                  : ''
              )
              .join('\n')
          : String(msg.content ?? '')
        if (msg.role === 'toolResult') {
          observedToolResults.push(text)
        } else if (msg.role === 'user' || msg.role === 'developer' || msg.role === 'custom') {
          observedUserOrExtraMessages.push(text)
        }
      }
      turnCount += 1
      const toolCallForTurn =
        turnCount === 1
          ? {
              type: 'toolCall',
              id: 'call_read_1',
              name: 'read',
              arguments: { path: 'task.json' }
            }
          : turnCount === 2
            ? {
                type: 'toolCall',
                id: 'call_bash_2',
                name: 'bash',
                arguments: { command: 'python3 -c "print(42)"' }
              }
            : null
      const message = {
        role: 'assistant',
        content: toolCallForTurn ? [toolCallForTurn] : [{ type: 'text', text: 'Done.' }],
        api: 'openai-completions',
        provider: 'test-provider',
        model: 'test-model',
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
        },
        stopReason: toolCallForTurn ? 'toolUse' : 'stop',
        timestamp: Date.now()
      }
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'start', partial: message }
          yield { type: 'done', reason: toolCallForTurn ? 'toolUse' : 'stop', message }
        },
        result: async () => message
      }
    }) as never

    await entry.result.session.prompt(
      'Read task.json and complete the task it defines: treat the paths in input_files as your only inputs, do the analysis, and write the deliverable named in expected_output into this directory.'
    )

    const firstPrompt = capturedPrompts[0] ?? ''
    assert.ok(
      firstPrompt.includes('Protein Design') && firstPrompt.includes('Mendelian Randomization'),
      `L0 <phi_capabilities> must preserve compact installable plugin names instead of blind (+N installable); got:\n${firstPrompt.slice(firstPrompt.indexOf('<phi_capabilities>'), firstPrompt.indexOf('</phi_capabilities>') + 20)}`
    )
    assert.equal(
      firstPrompt.includes('<phi_task_candidates>\n'),
      false,
      'generic task.json instruction prompt must not inject noisy L1 <phi_task_candidates> block'
    )
    assert.equal(
      firstPrompt.includes('module-nf-core-ampcombi2-complete') ||
        firstPrompt.includes('module-nf-core-untar'),
      false,
      'generic task.json instruction prompt must not match noise wrappers'
    )
    const allContextTexts = [...observedToolResults, ...observedUserOrExtraMessages]
    assert.ok(
      allContextTexts.some(
        (text) => text.includes('<phi_task_candidates') && text.includes('mendelian-randomization')
      ),
      `reading task.json must silently deliver matching <phi_task_candidates> without blocking; observed contexts: ${JSON.stringify(allContextTexts)}`
    )
    const gateBlockResults = observedToolResults.filter((text) =>
      text.includes('Capability-first check required before')
    )
    assert.equal(
      gateBlockResults.length,
      0,
      `production-default Main session must NOT unconditionally block bash before capability_search; observed tool results: ${JSON.stringify(observedToolResults)}`
    )
    assert.ok(
      observedToolResults.some((text) => text.includes('42')),
      `bash call must execute immediately on first attempt; observed tool results: ${JSON.stringify(observedToolResults)}`
    )
    assert.equal(
      turnCount,
      3,
      `expected 3 turns (read task.json -> bash -> done) with zero blocked turns, got turnCount=${turnCount}`
    )
  })
}

test('plugin catalog entries are preserved by toCatalogEntriesFromSnapshot and discoverTaskCapabilities', () => {
  const entries = toCatalogEntriesFromSnapshot(
    {
      personaMarkdown: '',
      capabilityCatalog: {
        generation: 'gen-plugin',
        installedWrappers: [],
        catalogPackages: [
          {
            type: 'plugin',
            id: 'spatial-transcriptomics',
            title: 'Spatial Transcriptomics Suite',
            summary: 'Visium spatial transcriptomics deconvolution and domain clustering',
            executionLocality: 'worker_local'
          }
        ]
      }
    },
    [],
    []
  )
  const pluginEntry = entries.find((e) => e.ref.id === 'spatial-transcriptomics')
  assert.ok(pluginEntry, 'plugin package must not be dropped by toCatalogEntriesFromSnapshot')
  assert.equal(pluginEntry.ref.kind, 'plugin')

  const delivery = discoverTaskCapabilities({
    catalog: entries,
    context: {
      projectId: 'p1',
      taskGoal: 'Run Visium spatial transcriptomics deconvolution',
      role: 'main',
      mode: 'direct',
      executionHost: 'local',
      platform: 'darwin',
      catalogGeneration: 'gen-plugin',
      permissionVersion: 1,
      envFingerprint: 'unbound',
      registeredTools: ['capability_search', 'capability_install', 'read', 'bash']
    },
    mode: 'inject'
  })
  assert.ok(
    delivery.delivered.some((d) => d.capability.id === 'spatial-transcriptomics'),
    'discoverTaskCapabilities must deliver matching plugin candidate'
  )
  assert.ok(delivery.injectedBlock?.includes('spatial-transcriptomics'))
})

test('explicit shadow mode remains supported as opt-out and main prompt instructs using matched capabilities', () => {
  const fakeLoader = { getAgentsFiles: () => ({ agentsFiles: [] }) } as never
  let handler:
    | ((ev: { systemPrompt: string[]; prompt?: string }) => { systemPrompt: string[] } | undefined)
    | undefined
  const ext = createLiveResourcePromptExtension({
    snapshot: {
      personaMarkdown: '',
      capabilityCatalog: {
        generation: 'gen-1',
        installedWrappers: [],
        catalogPackages: [
          {
            type: 'plugin',
            id: 'spatial-transcriptomics',
            title: 'Spatial Transcriptomics',
            summary: 'Visium spatial transcriptomics deconvolution',
            executionLocality: 'worker_local'
          }
        ]
      }
    },
    loader: () => fakeLoader,
    includeSkills: true,
    dynamicDiscovery: {
      mode: 'shadow',
      getContext: (prompt) => ({
        projectId: 'p1',
        taskGoal: prompt,
        role: 'main',
        mode: 'direct',
        executionHost: 'local',
        platform: 'darwin',
        catalogGeneration: 'gen-1',
        permissionVersion: 1,
        envFingerprint: 'unbound'
      })
    }
  })
  ext({
    on: (_ev: string, fn: typeof handler) => {
      handler = fn
    }
  } as never)
  const res = handler!({
    systemPrompt: ['base'],
    prompt: 'Run Visium spatial transcriptomics deconvolution'
  })
  assert.equal(
    res!.systemPrompt.some((b) => b.includes('<phi_task_candidates')),
    false
  )

  const mainPrompt = buildPhiMainSystemPrompt(['base']).join('\n')
  assert.ok(
    mainPrompt.includes('<phi_task_candidates>'),
    'main system prompt must instruct the model to inspect and use <phi_task_candidates>'
  )

  // Q4: General must NEVER be emitted into <phi_task_candidates>, and General.md + leader-prompt
  // + phi-main-system-prompt must consistently forbid delegating capability-matched tasks to General.
  const specialistEntries = toCatalogEntriesFromSnapshot(
    {
      personaMarkdown: '',
      phiAgents: [
        {
          name: 'General',
          description: 'General-purpose agent for delegated work',
          tools: ['read', 'bash'],
          skills: [],
          systemPrompt: 'General',
          source: 'phi',
          visibility: 'entry',
          warnings: [],
          filePath: '/tmp/General.md'
        },
        {
          name: 'SingleCellExpert',
          description: 'Single-cell specialist',
          tools: ['read'],
          skills: [],
          systemPrompt: 'Specialist',
          source: 'phi',
          visibility: 'entry',
          warnings: [],
          pluginId: 'sc-pack',
          filePath: '/tmp/SingleCellExpert.md'
        }
      ]
    },
    [],
    []
  )
  assert.equal(
    specialistEntries.some((e) => e.ref.id === 'General'),
    false,
    'Q4: General must never be emitted into discovery catalog entries'
  )
  const scEntry = specialistEntries.find((e) => e.ref.id === 'SingleCellExpert')
  assert.equal(scEntry?.ref.source, 'plugin', 'plugin specialist must preserve source="plugin"')
  assert.equal(scEntry?.ref.packageId, 'sc-pack', 'plugin specialist must preserve packageId')

  const leaderPrompt = buildAgentLeaderPrompt([
    {
      name: 'General',
      description: 'General-purpose agent',
      tools: ['read'],
      skills: [],
      systemPrompt: 'General',
      source: 'phi',
      visibility: 'entry',
      warnings: [],
      filePath: '/tmp/General.md'
    }
  ])
  assert.ok(
    leaderPrompt.includes(
      'Do not delegate tasks matched by a Skill, Plugin, Wrapper, or Specialist to `General`'
    ),
    'Q4: leader-prompt must forbid delegating capability-matched tasks to General'
  )
  const generalMd = readFileSync(join(process.cwd(), 'resources', 'agents', 'General.md'), 'utf8')
  assert.ok(
    generalMd.includes('Skill/Plugin/Wrapper/Specialist'),
    'Q4: General.md must explicitly exclude tasks matched by Skill/Plugin/Wrapper/Specialist'
  )
})

test('local sessionResources builds capabilityCatalog, installedPluginIds deduplicates agent-less plugins, and plugins do not create unsatisfiable direct completion constraints', (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'phi-local-resources-work-'))
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-local-resources-agent-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(agentDir, { recursive: true, force: true })
  })

  writeCachedOfficialRegistry(agentDir, [
    {
      type: 'plugin',
      id: 'spatial-transcriptomics',
      title: 'Spatial Transcriptomics Suite',
      summary: 'Visium spatial transcriptomics deconvolution and domain clustering plugin',
      executionLocality: 'worker_local'
    }
  ])

  const resources = sessionResources({
    sessionId: 'local-res-test',
    cwd: workDir,
    agentDir,
    sessionManager: { kind: 'memory', cwd: workDir },
    workMode: 'direct',
    enableToolApproval: false
  }) as Record<string, unknown>

  const catalog = resources.capabilityCatalog as
    { catalogPackages?: Array<{ type: string; id: string }> } | undefined
  assert.ok(catalog, 'local sessionResources must populate capabilityCatalog without remoteProject')
  assert.ok(
    catalog.catalogPackages?.some(
      (pkg) => pkg.type === 'plugin' && pkg.id === 'spatial-transcriptomics'
    ),
    'local sessionResources capabilityCatalog must contain cached official plugins'
  )

  // Agent-less installed plugin must be deduplicated out of installable catalog entries
  const dedupedEntries = toCatalogEntriesFromSnapshot(
    {
      personaMarkdown: '',
      phiAgents: [],
      capabilityCatalog: {
        generation: 'g-dedup',
        installedWrappers: [],
        installedPluginIds: ['spatial-transcriptomics'],
        catalogPackages: [
          {
            type: 'plugin',
            id: 'spatial-transcriptomics',
            title: 'Spatial Transcriptomics Suite',
            summary: 'Visium spatial transcriptomics plugin'
          }
        ]
      }
    },
    [],
    []
  )
  assert.equal(
    dedupedEntries.some((e) => e.ref.kind === 'plugin' && e.ref.id === 'spatial-transcriptomics'),
    false,
    'already-installed plugin without custom agents must not be recommended as installable'
  )

  // Plugins must NOT be added to collectKnownDirectCapabilities (unsatisfiable completion constraint)
  const known = collectKnownDirectCapabilities({
    snapshot: {
      personaMarkdown: '',
      capabilityCatalog: {
        generation: 'g1',
        installedWrappers: [],
        catalogPackages: [
          {
            type: 'plugin',
            id: 'spatial-transcriptomics',
            title: 'Spatial Transcriptomics Suite',
            summary: 'Visium spatial transcriptomics plugin'
          }
        ]
      }
    },
    mcpSummaries: []
  })
  assert.equal(
    known.some((cap) => cap.id === 'spatial-transcriptomics'),
    false,
    'plugin bundle IDs must not become hard direct-intent completion constraints'
  )

  // Plan schemas & plan-spec must require non-empty id for plugin capability refs
  const invalidPluginStep = planStepSchema.safeParse({
    id: 'step-1',
    title: 'Bad plugin ref',
    instructions: 'Check validation',
    acceptance: 'Validation rejects missing id',
    dependsOn: [],
    route: {
      capability: { kind: 'plugin' }
    }
  })
  assert.equal(
    invalidPluginStep.success,
    false,
    'plugin ref without id must fail schema validation'
  )

  const validPluginStep = planStepSchema.safeParse({
    id: 'step-1',
    title: 'Good plugin ref',
    instructions: 'Check validation',
    acceptance: 'Validation accepts plugin ref with id',
    dependsOn: [],
    route: {
      capability: { kind: 'plugin', id: 'spatial-transcriptomics' }
    }
  })
  assert.equal(validPluginStep.success, true, 'plugin ref with id must pass schema validation')

  const specInvalid = validatePlanSpec({
    version: 2,
    goal: 'Test plugin ref validation',
    steps: [
      {
        id: 'step-1',
        title: 'Bad plugin ref',
        instructions: 'Check validation',
        acceptance: 'Done',
        dependsOn: [],
        route: { capability: { kind: 'plugin' } }
      }
    ]
  })
  assert.equal(specInvalid.ok, false, 'validatePlanSpec must reject plugin ref without id')

  const specValid = validatePlanSpec({
    version: 2,
    goal: 'Test plugin ref validation',
    steps: [
      {
        id: 'step-1',
        title: 'Good plugin ref',
        instructions: 'Check validation',
        acceptance: 'Done',
        dependsOn: [],
        route: { capability: { kind: 'plugin', id: 'spatial-transcriptomics' } }
      }
    ]
  })
  assert.equal(specValid.ok, true, 'validatePlanSpec must accept plugin ref with id')

  // Project-scoped plugin disablement must be respected by buildCapabilityCatalogSnapshot
  const pluginDir = pluginVersionDir('project-scoped-plugin', '1.0.0', agentDir)
  mkdirSync(join(pluginDir, 'skills', 'demo-skill'), { recursive: true })
  writeFileSync(
    join(pluginDir, 'skills', 'demo-skill', 'SKILL.md'),
    '---\nname: demo-skill\ndescription: Demo plugin skill\n---\n\n# Demo\n',
    'utf8'
  )
  writeFileSync(
    join(pluginDir, 'phi-package.yaml'),
    [
      'schemaVersion: 1',
      'id: project-scoped-plugin',
      'type: plugin',
      'version: 1.0.0',
      'title: Project Scoped Plugin',
      'summary: Project scoped test plugin',
      'toolPrefix: projdemo',
      'components:',
      '  skills:',
      '    - skills/demo-skill'
    ].join('\n') + '\n',
    'utf8'
  )
  writePluginRegistry(
    {
      version: 1,
      plugins: {
        'project-scoped-plugin': {
          version: '1.0.0',
          source: 'local',
          installedAt: new Date().toISOString()
        }
      }
    },
    agentDir
  )
  const snapEnabled = buildCapabilityCatalogSnapshot(agentDir, workDir)
  assert.ok(
    snapEnabled.installedPluginIds?.includes('project-scoped-plugin'),
    'enabled installed plugin must appear in installedPluginIds'
  )
  setEnabled('plugin:project-scoped-plugin', false, { agentDir, projectDir: workDir })
  const snapDisabledInProject = buildCapabilityCatalogSnapshot(agentDir, workDir)
  assert.equal(
    snapDisabledInProject.installedPluginIds?.includes('project-scoped-plugin') ?? false,
    false,
    'project-disabled plugin must not be listed in installedPluginIds'
  )
})

test('specialist-only skills (attachTo without main) route to their specialist instead of leaking as main skills', async () => {
  const { toCatalogEntriesFromSnapshot, liveResourceBlock } =
    await import('../src/main/agent/engine/in-process/live-resource-prompt')
  const { discoverTaskCapabilities } =
    await import('../src/main/agent/engine/phi-extension/lib/capability-discovery')
  const snapshot = {
    personaMarkdown: '',
    skills: [
      {
        name: 'omics-visualization',
        description: 'Render publication-ready omics figures. Trigger: 火山图、科研配图',
        attachTo: ['Visualization']
      },
      {
        name: 'general-guide',
        description: 'General analysis guide',
        attachTo: ['main']
      }
    ],
    phiAgents: [
      {
        name: 'Visualization',
        description: 'Specialist for scientific figure design',
        tools: ['viz_catalog', 'viz_prepare', 'viz_render'],
        skills: ['omics-visualization'],
        pluginId: 'visualization',
        delegationMode: 'required-first' as const,
        visibility: 'entry' as const,
        warnings: [],
        systemPrompt: 'Plot figures',
        source: 'phi' as const,
        filePath: '/tmp/Visualization.md'
      }
    ]
  }
  const fakeLoader = {
    getAgentsFiles: () => ({ agentsFiles: [] })
  } as unknown as import('../src/main/agent/engine/in-process/session-factory').DefaultResourceLoader
  const block = liveResourceBlock(fakeLoader, snapshot, true)
  assert.ok(
    !block.includes('omics-visualization'),
    'specialist-only skill must not be listed in main Skills'
  )
  assert.ok(block.includes('general-guide'), 'main-attached skill must remain listed')

  const entries = toCatalogEntriesFromSnapshot(
    snapshot,
    [],
    [
      {
        name: 'omics-visualization',
        description: 'Render publication-ready omics figures. Trigger: 火山图、科研配图',
        attachTo: ['Visualization']
      }
    ]
  )
  assert.equal(
    entries.some((e) => e.ref.kind === 'skill' && e.ref.id === 'omics-visualization'),
    false,
    'specialist-only skill must not appear as a direct skill candidate for main'
  )
  const discovery = discoverTaskCapabilities({
    catalog: entries,
    context: {
      projectId: 'p1',
      taskGoal: '请帮我画一张发表级别的火山图',
      role: 'main',
      mode: 'direct',
      executionHost: 'local',
      platform: 'darwin',
      catalogGeneration: 'g1',
      permissionVersion: 1,
      envFingerprint: 'e1'
    },
    mode: 'inject'
  })
  assert.equal(discovery.delivered[0]?.capability.kind, 'specialist')
  assert.equal(discovery.delivered[0]?.capability.id, 'Visualization')
  assert.equal(discovery.delivered[0]?.nextAction?.tool, 'Visualization')
})

test('kernel-protocol strict schema and encodeFrame/parseFrame accept buildCapabilityCatalogSnapshot with wrapper tools and catalog tags/aliases/tools', async (t) => {
  const { buildCapabilityCatalogSnapshot } =
    await import('../src/main/agent/engine/in-process/capability-prerouter')
  const { resetWrapperCompositionCatalogCache } =
    await import('../src/main/agent/wrappers/composition/discovery')
  const {
    capabilityCatalogSnapshotSchema,
    resourcesReloadParamsSchema,
    sessionCreateParamsSchema
  } = await import('../src/shared/kernel-protocol/methods')
  const { encodeFrame, parseFrame } = await import('../src/shared/kernel-protocol/codec')

  const workDir = mkdtempSync(join(tmpdir(), 'phi-kernel-proto-cap-work-'))
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-kernel-proto-cap-agent-'))
  t.after(() => {
    resetWrapperCompositionCatalogCache()
    rmSync(workDir, { recursive: true, force: true })
    rmSync(agentDir, { recursive: true, force: true })
  })

  // Realistic nf-core/scrnaseq wrapper where aligner enum & starsolo_options live in sibling nextflow_schema.json
  const componentDir = join(agentDir, 'wrappers', 'custom', 'workflows', 'nf-core', 'scrnaseq')
  const wrapperDir = join(componentDir, 'wrapper')
  mkdirSync(wrapperDir, { recursive: true })
  writeFileSync(
    join(wrapperDir, 'wrapper.yaml'),
    [
      'id: nf-core/workflows/scrnaseq',
      'name: nf-core/scrnaseq',
      'summary: Single-cell RNA-seq quantification pipeline supporting multiple aligners',
      'params:',
      '  aligner:',
      '    kind: option',
      '    type: string',
      'outputs:',
      '  counts:',
      '    type: path',
      '    path: results/star',
      '    primary: true'
    ].join('\n') + '\n',
    'utf8'
  )
  writeFileSync(
    join(componentDir, 'nextflow_schema.json'),
    JSON.stringify({
      $defs: {
        mandatory_arguments: {
          properties: {
            aligner: {
              type: 'string',
              enum: ['kallisto', 'star', 'simpleaf', 'cellranger']
            }
          }
        },
        starsolo_options: {
          title: 'STARsolo options',
          properties: { star_index: { type: 'string' } }
        }
      }
    }),
    'utf8'
  )

  // Cached official registry with tags, aliases, and tools on catalogPackages
  const cacheRoot = join(agentDir, 'cache', 'registries', 'phi-packages-website')
  const gen = 'c'.repeat(64)
  const genDir = join(cacheRoot, 'generations', gen)
  mkdirSync(genDir, { recursive: true })
  writeFileSync(join(cacheRoot, 'current.json'), JSON.stringify({ generation: gen }), 'utf8')
  writeFileSync(
    join(genDir, 'index.json'),
    JSON.stringify({
      packages: [
        {
          type: 'wrapper',
          id: 'module-nf-core-star-starsolo',
          title: 'STARsolo',
          summary: 'Single-cell RNA-seq alignment with STARsolo',
          tags: ['scrnaseq', 'alignment'],
          aliases: ['star-solo'],
          tools: ['starsolo', 'star'],
          executionLocality: 'worker_local'
        }
      ]
    }),
    'utf8'
  )

  resetWrapperCompositionCatalogCache()
  const snapshot = buildCapabilityCatalogSnapshot(agentDir, workDir)
  assert.equal(snapshot.installedWrappers.length, 1)
  assert.ok(
    snapshot.installedWrappers[0]?.tools?.includes('starsolo'),
    `expected starsolo in installedWrappers[0].tools, got ${JSON.stringify(snapshot.installedWrappers[0]?.tools)}`
  )
  assert.ok(
    snapshot.catalogPackages[0]?.tags?.includes('scrnaseq') &&
      snapshot.catalogPackages[0]?.aliases?.includes('star-solo') &&
      snapshot.catalogPackages[0]?.tools?.includes('starsolo'),
    'expected tags, aliases, and tools on catalogPackages[0]'
  )

  // 1. Strict Zod validation on capabilityCatalogSnapshotSchema
  const parsedCatalog = capabilityCatalogSnapshotSchema.parse(snapshot)
  assert.ok(parsedCatalog.installedWrappers[0]?.tools?.includes('starsolo'))

  // 2. Strict Zod validation + wire frame round-trip (encodeFrame -> parseFrame) on session.create
  const createParams = sessionCreateParamsSchema.parse({
    cwd: workDir,
    model: { provider: 'test-provider', id: 'test-model' },
    sessionManager: { kind: 'memory' },
    executionHost: 'ssh',
    capabilityCatalog: parsedCatalog
  })
  const createLine = encodeFrame({
    kind: 'request',
    id: 'req-create-1',
    method: 'session.create',
    generation: 1,
    params: createParams
  })
  const parsedCreateFrame = parseFrame(createLine)
  assert.equal(
    'kind' in parsedCreateFrame && parsedCreateFrame.kind === 'request',
    true,
    `session.create parseFrame failed: ${JSON.stringify(parsedCreateFrame)}`
  )

  // 3. Strict Zod validation + wire frame round-trip on resources.reload
  const reloadParams = resourcesReloadParamsSchema.parse({
    cwd: workDir,
    capabilityCatalog: parsedCatalog
  })
  const reloadLine = encodeFrame({
    kind: 'request',
    id: 'req-reload-1',
    method: 'resources.reload',
    generation: 1,
    sessionId: 'proto-cap-session-1',
    params: reloadParams
  })
  const parsedReloadFrame = parseFrame(reloadLine)
  assert.equal(
    'kind' in parsedReloadFrame && parsedReloadFrame.kind === 'request',
    true,
    `resources.reload parseFrame failed: ${JSON.stringify(parsedReloadFrame)}`
  )

  // 4. In Bun runtime, also round-trip through real createSession (remote SSH mode)
  // and verify intercepted LLM systemPrompt preserves [tools: ...starsolo...] and <phi_task_candidates>.
  if (typeof Bun !== 'undefined') {
    const { createSession } = await import('../src/main/agent/engine/in-process/session-creation')
    const { sessions } = await import('../src/main/agent/engine/in-process/state')

    mkdirSync(join(workDir, 'data', 'fastq', 'SRR11858774'), { recursive: true })
    writeFileSync(join(workDir, 'data', 'fastq', 'SRR11858774', 'SRR11858774_1.fastq.gz'), '')
    const sessionId = `proto-cap-e2e-${Date.now()}`
    const { modelAccess } = await createMinimalModelAccess(agentDir)
    t.after(async () => {
      const existing = sessions.get(sessionId)
      await existing?.result.session.dispose().catch(() => undefined)
      sessions.delete(sessionId)
    })
    await createSession(
      {
        sessionId,
        cwd: workDir,
        agentDir,
        model: { provider: 'test-provider', id: 'test-model' },
        executionHost: 'ssh',
        capabilityCatalog: parsedCatalog
      },
      { modelAccess }
    )

    const entry = sessions.get(sessionId)
    assert.ok(entry, 'session must be registered in sessions map')
    const capturedPrompts: string[] = []
    entry.result.session.agent.streamFn = mockDoneStream(capturedPrompts)

    await entry.result.session.prompt(
      'Quantify raw 10x single-cell RNA-seq FASTQ files with STARsolo for mouse mm10.'
    )
    const finalPrompt = capturedPrompts[0] ?? ''
    assert.ok(
      finalPrompt.includes('[tools:') && finalPrompt.includes('starsolo'),
      'intercepted LLM systemPrompt must preserve [tools: ...starsolo...] after kernel-protocol round-trip'
    )
    const taskCandidatesBlock = finalPrompt.match(
      /<phi_task_candidates[\s\S]*?<\/phi_task_candidates>/
    )?.[0]
    assert.ok(taskCandidatesBlock, 'intercepted LLM systemPrompt must inject <phi_task_candidates>')
    assert.ok(
      taskCandidatesBlock.includes('nf-core/workflows/scrnaseq'),
      'intercepted <phi_task_candidates> must include nf-core/workflows/scrnaseq'
    )
  }
})

test('remote SSH desktopMcp authorizes desktop_remote_safe egress and preserves single-underscore MCP tools', async () => {
  const { sessionResources } = await import('../src/main/agent/engine/kernel-session-support')
  const { filterDesktopMcpToolsForHost } =
    await import('../src/main/agent/engine/in-process/session-discovery-helpers')

  const remoteResources = sessionResources({
    cwd: '/local/anchor',
    agentDir: '/tmp/agent',
    sessionManager: { kind: 'memory' },
    desktopMcp: { bindingId: 'sess-ssh-1' },
    remoteProject: {
      projectId: 'proj-1',
      phiSessionId: 'sess-ssh-1',
      hostProfileId: 'ssh-config:yzhang',
      location: {
        kind: 'ssh',
        hostProfileId: 'ssh-config:yzhang',
        remoteRoot: '/cluster/work',
        canonicalRoot: '/cluster/work'
      }
    }
  } as Parameters<typeof sessionResources>[0]) as Record<string, unknown>
  assert.equal(remoteResources.executionHost, 'ssh')
  assert.equal(remoteResources.mcpEgressAuthorized, true)

  const localResources = sessionResources({
    cwd: '/local/work',
    agentDir: '/tmp/agent',
    sessionManager: { kind: 'memory' },
    desktopMcp: { bindingId: 'sess-local-1' }
  } as Parameters<typeof sessionResources>[0]) as Record<string, unknown>
  assert.equal(localResources.mcpEgressAuthorized, undefined)

  const tools = [
    {
      name: 'mcp__omics_sniffer_search_datasets',
      label: 'MCP: omics-sniffer / search_datasets',
      executionLocality: 'desktop_remote_safe' as const
    },
    {
      name: 'mcp__local_fs_read_file',
      label: 'MCP: local-fs / read_file',
      executionLocality: 'desktop_host_bound' as const
    }
  ]
  filterDesktopMcpToolsForHost(tools, remoteResources)
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['mcp__omics_sniffer_search_datasets']
  )

  const unauthorizedTools = [
    {
      name: 'mcp__omics_sniffer_search_datasets',
      label: 'MCP: omics-sniffer / search_datasets',
      executionLocality: 'desktop_remote_safe' as const
    }
  ]
  filterDesktopMcpToolsForHost(unauthorizedTools, { executionHost: 'ssh' })
  assert.deepEqual(unauthorizedTools, [])
})
