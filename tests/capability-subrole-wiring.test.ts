import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'

const bunRuntime = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'

function mockDoneStream(capturedSystemPrompts: string[], capturedToolNames: string[][]): never {
  return ((
    _model: unknown,
    context: { systemPrompt?: string | string[]; tools?: Array<{ name?: string }> }
  ) => {
    const promptText = Array.isArray(context.systemPrompt)
      ? context.systemPrompt.join('\n\n')
      : String(context.systemPrompt ?? '')
    capturedSystemPrompts.push(promptText)
    capturedToolNames.push(
      (context.tools ?? [])
        .map((t) => (typeof t?.name === 'string' ? t.name : ''))
        .filter(Boolean)
    )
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
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'start', partial: doneMessage }
        yield { type: 'done', reason: 'stop', message: doneMessage }
      },
      result: async () => doneMessage
    }
  }) as never
}

if (!bunRuntime) {
  test('production-default sub-role wiring E2E: Wrapper, Plugin Agent, PlanInspect (via Bun runtime)', () => {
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
      `Bun sub-role E2E test failed (status=${result.status}):\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`
    )
  })
} else {
  const { getContext } = await import('../src/main/agent/engine/in-process/runtime-context')
  const { createPhiAgentSession } = await import('../src/main/agent/engine/in-process/subagents')
  const { discoverPhiAgents } = await import('../src/main/agent/agents/discovery')
  const { pluginVersionDir, writePluginRegistry } = await import('../src/main/agent/plugins/store')

  test('production-default Wrapper, Plugin Agent, and PlanInspect sub-roles enforce scoped tools and omit Main <phi_capabilities>', async (t) => {
    const workDir = mkdtempSync(join(tmpdir(), 'phi-subrole-work-'))
    const agentDir = mkdtempSync(join(tmpdir(), 'phi-subrole-agent-'))
    t.after(() => {
      rmSync(workDir, { recursive: true, force: true })
      rmSync(agentDir, { recursive: true, force: true })
    })

    // Seed a real installed plugin agent via pluginVersionDir + writePluginRegistry
    const pluginDir = pluginVersionDir('demo-omics', '1.0.0', agentDir)
    mkdirSync(join(pluginDir, 'agents'), { recursive: true })
    writeFileSync(
      join(pluginDir, 'phi-package.yaml'),
      [
        'schemaVersion: 1',
        'id: demo-omics',
        'type: plugin',
        'version: 1.0.0',
        'title: DemoOmics',
        'summary: Demo omics specialist plugin',
        'toolPrefix: demoomics',
        'components:',
        '  agents:',
        '    - agents/DemoOmics.md'
      ].join('\n') + '\n',
      'utf8'
    )
    writeFileSync(
      join(pluginDir, 'agents', 'DemoOmics.md'),
      [
        '---',
        'name: DemoOmics',
        'description: Specialized demo omics analysis agent',
        'tools: read, grep, find, bash',
        '---',
        '',
        'You are the DemoOmics specialist.'
      ].join('\n') + '\n',
      'utf8'
    )
    writePluginRegistry(
      {
        version: 1,
        plugins: {
          'demo-omics': {
            version: '1.0.0',
            source: 'local',
            installedAt: new Date().toISOString()
          }
        }
      },
      agentDir
    )

    const runtimeCtx = await getContext(agentDir)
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
    runtimeCtx.modelRegistry.registerProvider('test-provider', {
      baseUrl: 'http://127.0.0.1:1',
      apiKey: 'test-key',
      api: 'openai-completions',
      models: [fakeModel]
    })
    const model = runtimeCtx.modelRegistry.find('test-provider', 'test-model') ?? fakeModel

    const discovered = discoverPhiAgents({
      cwd: workDir,
      agentDir,
      bundledDir: join(process.cwd(), 'resources', 'agents')
    })

    // 1. Wrapper specialist
    const wrapperDef = discovered.agents.find((a) => a.name === 'Wrapper')
    assert.ok(wrapperDef, 'Wrapper.md must be discovered')
    const wrapperPrompts: string[] = []
    const wrapperTools: string[][] = []
    const wrapperSession = await createPhiAgentSession(wrapperDef, {
      sessionId: `subrole-wrapper-${Date.now()}`,
      cwd: workDir,
      agentDir,
      ctx: runtimeCtx,
      resourceOptions: { cwd: workDir, agentDir },
      enableToolApproval: false,
      projectBound: true,
      parent: () => ({ session: { model } }) as never
    })
    ;(wrapperSession as unknown as { agent: { streamFn: unknown } }).agent.streamFn =
      mockDoneStream(wrapperPrompts, wrapperTools)
    await wrapperSession.prompt('Inspect samtools sort wrapper contract.')
    await wrapperSession.dispose()
    assert.equal(
      (wrapperPrompts[0] ?? '').includes('<phi_capabilities>'),
      false,
      'Wrapper sub-role must not copy Main <phi_capabilities>'
    )
    assert.equal(
      (wrapperTools[0] ?? []).includes('capability_install'),
      false,
      'Wrapper sub-role must not expose capability_install'
    )

    // 2. PlanInspect read-only sub-role
    const inspectDef = discovered.agents.find((a) => a.name === 'PlanInspect')
    assert.ok(inspectDef, 'PlanInspect.md must be discovered')
    const inspectPrompts: string[] = []
    const inspectTools: string[][] = []
    const inspectSession = await createPhiAgentSession(inspectDef, {
      sessionId: `subrole-inspect-${Date.now()}`,
      cwd: workDir,
      agentDir,
      ctx: runtimeCtx,
      resourceOptions: { cwd: workDir, agentDir },
      enableToolApproval: false,
      projectBound: true,
      parent: () => ({ session: { model } }) as never
    })
    ;(inspectSession as unknown as { agent: { streamFn: unknown } }).agent.streamFn =
      mockDoneStream(inspectPrompts, inspectTools)
    await inspectSession.prompt('Inspect workspace files read-only.')
    await inspectSession.dispose()
    const iTools = inspectTools[0] ?? []
    assert.ok(iTools.includes('read'), 'PlanInspect must expose read')
    for (const forbidden of ['bash', 'write', 'edit', 'capability_install']) {
      assert.equal(
        iTools.includes(forbidden),
        false,
        `PlanInspect must stay strictly read-only (forbid ${forbidden})`
      )
    }
    assert.equal(
      (inspectPrompts[0] ?? '').includes('<phi_capabilities>'),
      false,
      'PlanInspect must not copy Main <phi_capabilities>'
    )

    // 3. Plugin Agent (DemoOmics)
    const pluginDef = discovered.agents.find((a) => a.name === 'DemoOmics')
    assert.ok(pluginDef, 'Plugin agent DemoOmics must be discovered')
    const pluginPrompts: string[] = []
    const pluginTools: string[][] = []
    const pluginSession = await createPhiAgentSession(pluginDef, {
      sessionId: `subrole-plugin-${Date.now()}`,
      cwd: workDir,
      agentDir,
      ctx: runtimeCtx,
      resourceOptions: { cwd: workDir, agentDir },
      enableToolApproval: false,
      projectBound: true,
      parent: () => ({ session: { model } }) as never
    })
    ;(pluginSession as unknown as { agent: { streamFn: unknown } }).agent.streamFn = mockDoneStream(
      pluginPrompts,
      pluginTools
    )
    await pluginSession.prompt('Run demo omics inspection.')
    await pluginSession.dispose()
    assert.ok(
      (pluginPrompts[0] ?? '').includes('DemoOmics'),
      'Plugin agent must receive its own specialist prompt'
    )
    assert.equal(
      (pluginPrompts[0] ?? '').includes('<phi_capabilities>'),
      false,
      'Plugin agent must not copy Main <phi_capabilities>'
    )
    assert.equal(
      (pluginTools[0] ?? []).includes('capability_install'),
      false,
      'Plugin agent must not expose capability_install'
    )
  })
}
