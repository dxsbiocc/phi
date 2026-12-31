import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'
import { extractInterruptedTurnDiscoveryPrompt } from '../src/main/agent/engine/in-process/interrupted-turn-discovery'
import { pluginVersionDir, writePluginRegistry } from '../src/main/agent/plugins/store'

const bunRuntime = 'Bun' in globalThis

test('extractInterruptedTurnDiscoveryPrompt recovers unanswered user prompt and interrupted tool calls', () => {
  const branch = [
    {
      type: 'message',
      message: { role: 'user', content: 'Earlier finished question' }
    },
    {
      type: 'message',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Finished answer.' }]
      }
    },
    {
      type: 'message',
      message: { role: 'user', content: 'Search PubMed literature on thyroid hormone and HCC' }
    },
    {
      type: 'message',
      message: {
        role: 'assistant',
        stopReason: 'aborted',
        content: [{ type: 'toolCall', name: 'LiteratureLibrary', arguments: {} }]
      }
    }
  ]

  const recovered = extractInterruptedTurnDiscoveryPrompt(branch, '继续')
  assert.ok(recovered)
  assert.match(recovered, /Search PubMed literature on thyroid hormone and HCC/)
  assert.match(recovered, /LiteratureLibrary/)
  assert.match(recovered, /继续/)
})

test('extractInterruptedTurnDiscoveryPrompt returns undefined after a completed assistant turn', () => {
  const branch = [
    {
      type: 'message',
      message: { role: 'user', content: 'Search PubMed literature on thyroid hormone and HCC' }
    },
    {
      type: 'message',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Here are the papers.' }]
      }
    }
  ]

  assert.equal(extractInterruptedTurnDiscoveryPrompt(branch, '继续'), undefined)
})

test('extractInterruptedTurnDiscoveryPrompt ignores already-appended current user message', () => {
  const branch = [
    {
      type: 'message',
      message: { role: 'user', content: 'Search PubMed literature on thyroid hormone and HCC' }
    },
    {
      type: 'message',
      message: { role: 'user', content: '继续' }
    }
  ]

  assert.equal(
    extractInterruptedTurnDiscoveryPrompt(branch, '继续'),
    'Search PubMed literature on thyroid hormone and HCC\n继续'
  )
})

if (!bunRuntime) {
  test('production-default Main session interrupted-turn discovery continuation (via Bun runtime)', () => {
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
      `Bun interrupted-turn E2E test failed (status=${result.status}):\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`
    )
  })
} else {
  const { createSession } = await import('../src/main/agent/engine/in-process/session-creation')
  const { sessions } = await import('../src/main/agent/engine/in-process/state')
  const { getContext } = await import('../src/main/agent/engine/in-process/runtime-context')

  test('production-default Main session injects LiteratureLibrary candidate when resuming an interrupted turn with "继续" and resets after completion', async (t) => {
    const workDir = mkdtempSync(join(tmpdir(), 'phi-interrupted-disc-work-'))
    const agentDir = mkdtempSync(join(tmpdir(), 'phi-interrupted-disc-agent-'))
    const sessionId = `prod-interrupted-disc-${Date.now()}`
    t.after(async () => {
      const entry = sessions.get(sessionId)
      await entry?.result.session.dispose().catch(() => undefined)
      sessions.delete(sessionId)
      rmSync(workDir, { recursive: true, force: true })
      rmSync(agentDir, { recursive: true, force: true })
    })

    const pluginDir = pluginVersionDir('literature-library', '1.0.0', agentDir)
    mkdirSync(join(pluginDir, 'agents'), { recursive: true })
    writeFileSync(
      join(pluginDir, 'agents', 'LiteratureLibrary.md'),
      [
        '---',
        'name: LiteratureLibrary',
        'description: Literature search and PubMed/EuropePMC bibliography specialist',
        'tools: read',
        '---',
        '',
        'You are the literature library specialist.'
      ].join('\n') + '\n',
      'utf8'
    )
    writeFileSync(
      join(pluginDir, 'phi-package.yaml'),
      [
        'schemaVersion: 1',
        'id: literature-library',
        'type: plugin',
        'version: 1.0.0',
        'title: Literature Library',
        'summary: PubMed and EuropePMC literature search and citation management plugin',
        'toolPrefix: lit',
        'components:',
        '  agents:',
        '    - agents/LiteratureLibrary.md'
      ].join('\n') + '\n',
      'utf8'
    )
    writePluginRegistry(
      {
        version: 1,
        plugins: {
          'literature-library': {
            version: '1.0.0',
            source: 'local',
            installedAt: new Date().toISOString()
          }
        }
      },
      agentDir
    )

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

    await createSession(
      {
        sessionId,
        cwd: workDir,
        agentDir,
        model: { provider: 'test-provider', id: 'test-model' }
      },
      {
        modelAccess: {
          authStorage: ctx.authStorage,
          modelRegistry: ctx.modelRegistry
        }
      }
    )

    const entry = sessions.get(sessionId)
    assert.ok(entry, 'session must be registered')

    // Simulate the exact persisted branch state left behind after an app_restarted interruption:
    // the user submitted a literature search request and no completed assistant turn followed.
    entry.result.session.sessionManager.appendMessage({
      role: 'user',
      content: 'Search PubMed literature on thyroid hormone and hepatocellular carcinoma',
      timestamp: Date.now()
    })

    const capturedPrompts: string[] = []
    const capturedTools: string[][] = []
    entry.result.session.agent.streamFn = ((
      _model: unknown,
      context: { systemPrompt?: string | string[]; tools?: Array<{ name?: string }> }
    ) => {
      capturedPrompts.push(
        Array.isArray(context.systemPrompt)
          ? context.systemPrompt.join('\n\n')
          : String(context.systemPrompt ?? '')
      )
      capturedTools.push(
        (context.tools ?? [])
          .map((item) => (typeof item?.name === 'string' ? item.name : ''))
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

    await entry.result.session.prompt('继续')
    assert.ok(capturedPrompts.length >= 1, 'LLM streamFn must be invoked for resume turn')
    assert.match(
      capturedPrompts[0]!,
      /<phi_task_candidates[\s\S]*LiteratureLibrary[\s\S]*<\/phi_task_candidates>/,
      'Resuming an interrupted turn with "继续" must recover LiteratureLibrary in <phi_task_candidates>'
    )
    assert.ok(
      (capturedTools[0] ?? []).includes('LiteratureLibrary'),
      'LiteratureLibrary delegation tool must be available in LLM tools'
    )

    // After the resumed turn completes normally (stopReason: 'stop'), a subsequent brief reply
    // must NOT re-trigger interrupted-turn continuation.
    await entry.result.session.prompt('好的')
    assert.ok(capturedPrompts.length >= 2, 'LLM streamFn must be invoked for follow-up turn')
    assert.doesNotMatch(
      capturedPrompts[1]!,
      /<phi_task_candidates\b[^>]*>[\s\S]*?<\/phi_task_candidates>/,
      'Completed turn must reset interrupted-turn continuation'
    )
  })
}
