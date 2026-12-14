import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { discoverPhiAgents } from '../src/main/agent/agents/discovery'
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

async function createMinimalModelAccess(agentDir: string) {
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

function mockDoneStream(
  capturedSystemPrompts: string[],
  capturedToolNames?: string[][]
) {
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
    const result = spawnSync(bunExe, ['test', selfPath], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 60_000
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
      }
    ])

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

    const capturedPrompts: string[] = []
    const capturedTools: string[][] = []
    entry.result.session.agent.streamFn = mockDoneStream(capturedPrompts, capturedTools)

    await entry.result.session.prompt(
      'Please run single-cell RNA-seq quality control and Visium spatial transcriptomics deconvolution on my dataset.'
    )

    assert.ok(capturedPrompts.length >= 1, 'LLM streamFn must be invoked')
    const finalPrompt = capturedPrompts[0]!
    const toolNames = capturedTools[0] ?? []
    assert.ok(
      toolNames.includes('read') &&
        toolNames.includes('capability_search') &&
        toolNames.includes('capability_install'),
      `Main session must expose read, capability_search, and capability_install to LLM; got: ${toolNames.join(', ')}`
    )
    assert.ok(
      finalPrompt.includes('<phi_task_candidates'),
      `production default Main session must inject <phi_task_candidates> without any hidden flag; got tail:\n${finalPrompt.slice(-800)}`
    )
    assert.ok(
      finalPrompt.includes('single-cell-qc'),
      'injected candidates must include matching installed skill single-cell-qc'
    )
    assert.ok(
      finalPrompt.includes('spatial-transcriptomics'),
      'injected candidates must include matching catalog plugin spatial-transcriptomics'
    )
    assert.ok(
      finalPrompt.includes('"tool": "capability_search"') &&
        finalPrompt.includes('"type": "plugin"'),
      'installable plugin candidate must instruct capability_search (never raw capability_install without opaque candidateId)'
    )
    assert.ok(
      finalPrompt.includes('<phi_capabilities>') && finalPrompt.includes('single-cell-qc'),
      'stable <phi_capabilities> block must also list installed skill'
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
      }
    ])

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
      parentAllowedSkills: () => ['single-cell-qc'],
      // Intentionally omit BOTH dynamicDiscoveryMode AND capabilityCatalog!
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
    await child.dispose()

    assert.ok(capturedPrompts.length >= 1, 'PlanStep LLM streamFn must be invoked')
    const planStepPrompt = capturedPrompts[0]!
    const planStepToolNames = capturedTools[0] ?? []
    assert.ok(
      planStepToolNames.includes('read') &&
        planStepToolNames.includes('capability_search') &&
        planStepToolNames.includes('capability_install'),
      `PlanStep must expose read, capability_search, and capability_install to LLM; got: ${planStepToolNames.join(', ')}`
    )
    assert.ok(
      planStepPrompt.includes('<phi_task_candidates'),
      `production default PlanStep must inject <phi_task_candidates> without any hidden flag; got tail:\n${planStepPrompt.slice(-800)}`
    )
    assert.ok(
      planStepPrompt.includes('single-cell-qc'),
      'PlanStep injected candidates must include matching skill single-cell-qc'
    )
    assert.ok(
      planStepPrompt.includes('spatial-transcriptomics'),
      'PlanStep injected candidates must include matching catalog plugin spatial-transcriptomics'
    )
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
      }
    ])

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
    | { catalogPackages?: Array<{ type: string; id: string }> }
    | undefined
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
  assert.equal(invalidPluginStep.success, false, 'plugin ref without id must fail schema validation')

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
