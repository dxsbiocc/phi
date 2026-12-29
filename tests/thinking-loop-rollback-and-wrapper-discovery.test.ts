import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'
import { createExecutionHarnessExtension } from '../src/main/agent/engine/phi-extension/extensions/execution-harness'
import { renderGroupedCapabilitiesBlock } from '../src/main/agent/engine/phi-extension/lib/capabilities-block'
import { discoverTaskCapabilities } from '../src/main/agent/engine/phi-extension/lib/capability-discovery'
import type {
  CatalogCapabilityEntry,
  DiscoveryContext
} from '../src/main/agent/engine/phi-extension/lib/capability-discovery-types'
import {
  MAX_PROMPT_HARNESS_CONTINUATIONS,
  MAX_RUN_THINKING_RECOVERY_CONTINUATIONS,
  MAX_THINKING_LOOP_CONSECUTIVE_CONTINUATIONS,
  inspectPrematureStop,
  inspectToolPreflight
} from '../src/main/agent/engine/phi-extension/lib/execution-harness'
import { buildPhiMainSystemPrompt } from '../src/main/agent/engine/phi-extension/lib/phi-main-system-prompt'
import {
  PHI_THINKING_CHECKPOINT_CLOSE_TAG,
  PHI_THINKING_CHECKPOINT_OPEN_TAG,
  PHI_THINKING_RECOVERY_STAGE1_TAG,
  distillPreLoopThinkingInsights,
  pruneThinkingLoopContextMessages
} from '../src/main/agent/engine/phi-extension/lib/thinking-loop-distill'
import {
  PHI_THINKING_LOOP_INTERRUPTED_FIELD,
  PHI_THINKING_RECOVERY_CLAMP_TAG,
  RECOVERY_CLAMP_THINKING_LOOP_OPTIONS,
  ThinkingLoopDetector,
  recordThinkingLoopInterruption
} from '../src/main/agent/engine/phi-extension/lib/thinking-loop-guard'
import {
  invalidateCapabilityIndex,
  loadOrBuildCapabilityIndex,
  readPersistedCapabilityIndex
} from '../src/main/agent/packages/capability-index-store'
import { createCapabilityService } from '../src/main/agent/packages/capability-service'
import { buildCapabilityTools } from '../src/main/agent/packages/capability-tools'

const BUN_CHILD_TEST_ENV = 'PHI_ROLLBACK_WRAPPER_BUN_TEST'
const bunRuntime = 'Bun' in globalThis
const selectedBunTest = bunRuntime ? process.env[BUN_CHILD_TEST_ENV] : undefined

function bunTest(name: string, body: () => void | Promise<void>): void {
  if (bunRuntime) {
    if (!selectedBunTest || selectedBunTest === name) test(name, body)
    return
  }
  const escapedPattern = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  test(name, () => {
    execFileSync(
      resolveBunExecutable(),
      [
        'test',
        '--timeout',
        '60000',
        fileURLToPath(import.meta.url),
        '--test-name-pattern',
        escapedPattern
      ],
      {
        cwd: resolve('.'),
        env: { ...process.env, [BUN_CHILD_TEST_ENV]: name },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    )
  })
}

function extractMessagesText(items: readonly Record<string, unknown>[]): string {
  return items
    .map((item) => {
      if (typeof item.content === 'string') return item.content
      if (!Array.isArray(item.content)) return ''
      return item.content
        .map((p) => {
          if (!p || typeof p !== 'object') return ''
          const rec = p as { text?: unknown; thinking?: unknown }
          return String(rec.text ?? rec.thinking ?? '')
        })
        .join('\n')
    })
    .join('\n')
}

test('Stage 1 pre-loop insight distillation strips degenerate repetition tails (a-7-7) and Stage 2 escalates to clean /no_think tie-breaker', () => {
  assert.equal(RECOVERY_CLAMP_THINKING_LOOP_OPTIONS.maxPureThinkingChars, 20_000)
  assert.equal(RECOVERY_CLAMP_THINKING_LOOP_OPTIONS.maxPureThinkingMs, 60_000)

  const detector = new ThinkingLoopDetector({
    minCharsForRepetitionCheck: 800,
    checkIntervalChars: 200,
    windowChars: 2_400,
    minSegmentsInWindow: 6,
    maxSegmentRepeats: 4,
    minTailBytesForCompressionCheck: 100_000
  })

  const preLoopFindings = [
    'Confirmed 16422 MS2 spectra in sample_01.mzML and 48 UPS1 + 4314 E. coli K12 entries in ref.fasta.',
    'Wait, hold on...',
    'Canonical join key: spectrum_id = mzML spectrum id attribute matched to Comet rows via (charge, precursor_neutral_mass) in /tmp/comet-work/build_psm.py.'
  ].join('\n')
  assert.equal(detector.feed(`${preLoopFindings}\n`), undefined)

  const degenerateTail =
    'OK — calling bash right now to execute the script and inspect the generated TSV output.\n'
  let detected: ReturnType<ThinkingLoopDetector['feed']>
  for (let i = 0; i < 40; i += 1) {
    detected = detector.feed(degenerateTail)
    if (detected) break
  }
  assert.ok(detected)
  assert.equal(detected.reason, 'repetitive_loop')

  const preLoopPrefix = detector.extractPreLoopPrefix()
  const compacted = detector.buildCompactedExcerpt(detected)
  const distilled = distillPreLoopThinkingInsights(preLoopPrefix)
  assert.ok(distilled && distilled.length <= 600)
  assert.match(distilled, /16422 MS2 spectra/)
  assert.match(distilled, /\/tmp\/comet-work\/build_psm\.py/)
  assert.doesNotMatch(distilled, /OK — calling bash|Wait, hold on/i)

  const shortTailDistilled = distillPreLoopThinkingInsights(
    `${preLoopFindings}\nOK — calling bash. I'll run it. GO.\n\n[... truncated after 53062 chars (repetitive reasoning loop) ...]\n\nOK — calling bash. I'll run it. GO.`
  )
  assert.doesNotMatch(shortTailDistilled ?? '', /OK — calling bash|I'll run it/i)

  const baseInput = {
    text: '',
    stopReason: 'stop',
    hasToolCalls: false,
    thinkingLoopInterrupted: true,
    thinkingLoopExcerpt: compacted,
    thinkingLoopPreLoopPrefix: preLoopPrefix,
    toolCallsInRun: 3,
    awaitingUserOrBackground: false,
    backgroundJobStarted: false,
    totalContinuations: 0,
    signalAborted: false
  }
  const stage1 = inspectPrematureStop({ ...baseInput, consecutiveContinuations: 0 })
  assert.equal(stage1.continue, true)
  if (stage1.continue) {
    assert.ok(stage1.additionalContext.includes(PHI_THINKING_RECOVERY_STAGE1_TAG))
    assert.ok(stage1.additionalContext.includes(PHI_THINKING_CHECKPOINT_OPEN_TAG))
    assert.ok(stage1.additionalContext.includes(PHI_THINKING_CHECKPOINT_CLOSE_TAG))
    assert.doesNotMatch(stage1.additionalContext, /OK — calling bash/)
  }

  const stage2 = inspectPrematureStop({
    ...baseInput,
    consecutiveContinuations: 1,
    consecutiveThinkingFailures: 1,
    thinkingContinuationsInRun: 1
  })
  assert.equal(stage2.continue, true)
  if (stage2.continue) {
    assert.ok(stage2.additionalContext.includes(PHI_THINKING_RECOVERY_CLAMP_TAG))
    assert.ok(!stage2.additionalContext.includes(PHI_THINKING_CHECKPOINT_OPEN_TAG))
    assert.doesNotMatch(stage2.additionalContext, /build_psm\.py|OK — calling bash/)
    assert.match(stage2.additionalContext, /\/no_think/)
  }
})

test('pruneThinkingLoopContextMessages rolls back aborted thinking turns and prunes superseded/resolved recovery prompts', () => {
  const stage1Prompt = `<phi_execution_harness>\n${PHI_THINKING_RECOVERY_STAGE1_TAG}\nThe previous turn was interrupted because internal reasoning entered a repetitive or excessively long thinking loop.\n</phi_execution_harness>`
  const stage2Prompt = `<phi_execution_harness>\n${PHI_THINKING_RECOVERY_CLAMP_TAG}\nThis is the second consecutive turn that ended in pure internal reasoning.\n</phi_execution_harness>`
  const methodConstraintPrompt =
    '<phi_execution_harness>\nMethod constraint verification blocked completion:\n- Run module:diann\n</phi_execution_harness>'

  const stage2Context: Array<Record<string, unknown>> = [
    { role: 'user', content: 'Run DIA-NN quantification' },
    {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'thinking', thinking: '50KB aborted loop #1' }],
      [PHI_THINKING_LOOP_INTERRUPTED_FIELD]: true
    },
    { role: 'developer', content: [{ type: 'text', text: stage1Prompt }] },
    {
      role: 'assistant',
      stopReason: 'length',
      content: [{ type: 'thinking', thinking: '32KB max_tokens pure thinking #2' }]
    },
    { role: 'developer', content: [{ type: 'text', text: stage2Prompt }] }
  ]
  assert.equal(pruneThinkingLoopContextMessages(stage2Context), true)
  assert.equal(stage2Context.length, 2)
  assert.ok(extractMessagesText([stage2Context[1]!]).includes(PHI_THINKING_RECOVERY_CLAMP_TAG))
  assert.equal(extractMessagesText(stage2Context).includes(PHI_THINKING_RECOVERY_STAGE1_TAG), false)

  const postProgressContext: Array<Record<string, unknown>> = [
    { role: 'user', content: 'Run DIA-NN quantification' },
    {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'thinking', thinking: '50KB aborted loop #1' }],
      [PHI_THINKING_LOOP_INTERRUPTED_FIELD]: true
    },
    {
      role: 'developer',
      content: [{ type: 'text', text: `${methodConstraintPrompt}\n\n${stage2Prompt}` }]
    },
    {
      role: 'assistant',
      stopReason: 'toolUse',
      content: [
        { type: 'thinking', thinking: 'Valid concise reasoning' },
        {
          type: 'toolCall',
          id: 'tc-1',
          name: 'Wrapper',
          arguments: { id: 'nf-core/modules/diann' }
        }
      ]
    },
    { role: 'toolResult', toolCallId: 'tc-1', content: [{ type: 'text', text: 'ok' }] }
  ]
  assert.equal(pruneThinkingLoopContextMessages(postProgressContext), true)
  assert.equal(postProgressContext.length, 4)
  const postProgressText = extractMessagesText(postProgressContext)
  assert.equal(postProgressText.includes('50KB aborted loop #1'), false)
  assert.equal(postProgressText.includes(PHI_THINKING_RECOVERY_CLAMP_TAG), false)
  assert.equal(postProgressText.includes('Method constraint verification blocked completion'), true)
})

test('execution-harness decouples run-scoped thinking recovery quota (a-7-8: 8 isolated thinking loops recover cleanly while non-thinking continuations cap at 6)', () => {
  assert.equal(MAX_PROMPT_HARNESS_CONTINUATIONS, 6)
  assert.equal(MAX_RUN_THINKING_RECOVERY_CONTINUATIONS, 24)
  assert.equal(MAX_THINKING_LOOP_CONSECUTIVE_CONTINUATIONS, 2)

  type Handler = (ev: Record<string, unknown>, ctx?: Record<string, unknown>) => unknown
  const handlers = new Map<string, Handler>()
  createExecutionHarnessExtension()({
    on: (name: string, fn: Handler): void => {
      handlers.set(name, fn)
    },
    getActiveTools: (): string[] => ['bash', 'Wrapper']
  } as unknown as Parameters<ReturnType<typeof createExecutionHarnessExtension>>[0])

  const mainCtx = { agent: { kind: 'main' } }
  const simulateToolProgressTurn = (continuationPrompt: unknown, id: string): void => {
    handlers.get('before_agent_start')?.({ prompt: continuationPrompt }, mainCtx)
    handlers.get('turn_start')?.({}, mainCtx)
    handlers.get('tool_execution_start')?.(
      { toolCallId: id, toolName: 'bash', args: { command: 'ls -la' } },
      mainCtx
    )
    handlers.get('tool_result')?.(
      {
        toolCallId: id,
        toolName: 'bash',
        input: { command: 'ls -la' },
        content: [{ type: 'text', text: 'sample.mzML' }],
        isError: false
      },
      mainCtx
    )
    handlers.get('turn_end')?.({}, mainCtx)
  }

  handlers.get('before_agent_start')?.({ prompt: 'Read task.json and run DIA-NN' }, mainCtx)

  for (let episode = 1; episode <= 8; episode += 1) {
    const loopMsg = {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'thinking', thinking: `Episode ${episode} pre-loop check` }]
    }
    recordThinkingLoopInterruption(loopMsg, {
      detection: { reason: 'repetitive_loop', totalChars: 22_000 },
      excerpt: `Episode ${episode} compacted`,
      preLoopPrefix: `Episode ${episode}: verified sample_${episode}.mzML isolation windows.`
    })
    const stopDecision = handlers.get('session_stop')?.(
      { last_assistant_message: loopMsg },
      mainCtx
    ) as { continue?: boolean; additionalContext?: string } | undefined
    assert.equal(stopDecision?.continue, true)
    assert.ok(stopDecision?.additionalContext?.includes(PHI_THINKING_RECOVERY_STAGE1_TAG))
    simulateToolProgressTurn(stopDecision?.additionalContext, `tc-${episode}`)
  }

  for (let t = 1; t <= MAX_PROMPT_HARNESS_CONTINUATIONS; t += 1) {
    const truncDecision = handlers.get('session_stop')?.(
      {
        last_assistant_message: {
          role: 'assistant',
          stopReason: 'length',
          content: [{ type: 'text', text: `Partial report chunk ${t}` }]
        }
      },
      mainCtx
    ) as { continue?: boolean; additionalContext?: string } | undefined
    assert.equal(truncDecision?.continue, true)
    simulateToolProgressTurn(truncDecision?.additionalContext, `tc-tr-${t}`)
  }

  const seventhNonThinking = handlers.get('session_stop')?.(
    {
      last_assistant_message: {
        role: 'assistant',
        stopReason: 'length',
        content: [{ type: 'text', text: 'Partial report chunk 7' }]
      }
    },
    mainCtx
  )
  assert.equal(seventhNonThinking, undefined)
})

bunTest(
  'real AgentSession E2E rolls back aborted thinking turns and prunes recovery prompts with zero net permanent context bloat',
  async () => {
    const { createAgentSession, DefaultResourceLoader, SettingsManager, makeSessionManager } =
      await import('../src/main/agent/engine/in-process/session-factory')
    const { createReadOnlyAuthStorage } = await import('../src/kernel/model-access/auth-storage')
    const { MemoryAuthCredentialStore } =
      await import('../src/kernel/model-access/memory-credential-store')
    const { ModelRegistry } = await import('../src/kernel/omp/model-access')
    const { configureSessionModelStreams } =
      await import('../src/main/agent/engine/in-process/session-stream-setup')

    const tempDir = mkdtempSync(join(tmpdir(), 'phi-virtual-rollback-e2e-'))
    try {
      const settings = SettingsManager.inMemory()
      const store = new MemoryAuthCredentialStore()
      store.replaceSnapshot([
        {
          id: 1,
          provider: 'local-mlx',
          credential: { type: 'api_key', key: 'test-key' },
          identityKey: null
        }
      ])
      const { authStorage } = createReadOnlyAuthStorage(store, { sourceLabel: 'test' })
      const reg = new ModelRegistry(authStorage, undefined, {
        ignoreLocalModelConfig: true,
        settings
      })
      reg.registerProvider('local-mlx', {
        baseUrl: 'http://127.0.0.1:19999/v1',
        api: 'openai-completions',
        apiKey: 'test-key',
        models: [
          {
            id: 'Qwen4-35B-A3B-MLX',
            name: 'Qwen4 35B A3B MLX',
            reasoning: true,
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 8_192
          }
        ]
      })
      const model = reg.find('local-mlx', 'Qwen4-35B-A3B-MLX')!
      const loader = new DefaultResourceLoader({
        cwd: tempDir,
        agentDir: tempDir,
        settingsManager: settings,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [createExecutionHarnessExtension()]
      })
      await loader.reload()

      const sessionManager = await makeSessionManager({ kind: 'memory' }, tempDir, tempDir)
      const { session } = await createAgentSession({
        cwd: tempDir,
        agentDir: tempDir,
        settings,
        authStorage,
        modelRegistry: reg,
        model,
        thinkingLevel: 'high',
        sessionManager,
        resourceLoader: loader,
        enableMCP: false,
        enableLsp: false,
        toolNames: []
      })

      const runPrompt = async (promptText: string): Promise<void> => {
        const settled = new Promise<void>((resolveDone) => {
          const unsub = session.subscribe((ev) => {
            if (ev.type === 'agent_end') {
              unsub()
              resolveDone()
            }
          })
        })
        await session.prompt(promptText)
        await settled
      }

      try {
        type SessionStreamFn = typeof session.agent.streamFn
        const capturedWireSnapshots: Array<Array<{ role: string; text: string }>> = []
        let callIdx = 0

        session.agent.streamFn = ((m, ctx) => {
          const turn = ++callIdx
          capturedWireSnapshots.push(
            ctx.messages.map((msg) => ({
              role: msg.role,
              text: extractMessagesText([msg as unknown as Record<string, unknown>])
            }))
          )
          const usage = {
            input: 100,
            output: 80,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 180,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
          }
          if (turn === 1) {
            const partial = {
              role: 'assistant' as const,
              content: [{ type: 'thinking' as const, thinking: '' }],
              api: m.api,
              provider: m.provider,
              model: m.id,
              usage,
              stopReason: 'stop' as const,
              timestamp: Date.now()
            }
            const rep = "OK — calling bash right now. I'll run it immediately and check output.\n"
            return {
              async *[Symbol.asyncIterator]() {
                yield { type: 'thinking_start', contentIndex: 0, partial }
                yield {
                  type: 'thinking_delta',
                  contentIndex: 0,
                  delta: 'Found 48 UPS1 human spike-in proteins in /work/ref.fasta.\n',
                  partial
                }
                for (let i = 0; i < 240; i += 1) {
                  yield { type: 'thinking_delta', contentIndex: 0, delta: rep, partial }
                }
              },
              async result() {
                return partial
              }
            } as unknown as ReturnType<SessionStreamFn>
          }

          const answer = turn === 2 ? 'Delegating to Wrapper for DIA-NN.' : 'QC verified.'
          const msg = {
            role: 'assistant' as const,
            content: [{ type: 'text' as const, text: answer }],
            api: m.api,
            provider: m.provider,
            model: m.id,
            usage,
            stopReason: 'stop' as const,
            timestamp: Date.now()
          }
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'text_start', contentIndex: 0, partial: msg }
              yield { type: 'text_delta', contentIndex: 0, delta: answer, partial: msg }
              yield { type: 'text_end', contentIndex: 0, content: answer, partial: msg }
              yield { type: 'done', reason: 'stop', message: msg }
            },
            async result() {
              return msg
            }
          } as unknown as ReturnType<SessionStreamFn>
        }) as SessionStreamFn
        configureSessionModelStreams({ session, agentDir: tempDir })

        await runPrompt('Quantify DIA proteomics with DIA-NN')
        await runPrompt('Verify downstream FDR summary')

        assert.equal(capturedWireSnapshots.length, 3)
        const turn2Wire = capturedWireSnapshots[1]!
        assert.equal(
          turn2Wire.some((m) => m.role === 'assistant'),
          false
        )
        const turn2Joined = turn2Wire.map((m) => m.text).join('\n')
        assert.ok(turn2Joined.includes('48 UPS1 human spike-in proteins'))
        assert.equal(turn2Joined.includes('OK — calling bash right now'), false)

        const turn3Wire = capturedWireSnapshots[2]!
        const turn3Joined = turn3Wire.map((m) => m.text).join('\n')
        assert.deepEqual(
          turn3Wire.map((m) => m.role),
          ['user', 'assistant', 'user']
        )
        assert.equal(turn3Joined.includes('<phi_execution_harness>'), false)
        assert.equal(turn3Joined.includes('<phi_thinking_checkpoint>'), false)
      } finally {
        await session.dispose()
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }
)

test('L0 installed module wrappers, Nextflow auto-provisioning prompt clause, and cap: preflight guard', () => {
  const macL0 = renderGroupedCapabilitiesBlock({
    executionProfile: { platform: 'darwin', hostKind: 'local', wrapperSupported: true },
    installedWorkflows: [
      {
        id: 'workflow-nf-core-rnaseq',
        title: 'nf-core/rnaseq',
        summary: 'Bulk RNA-seq pipeline',
        wrapperKind: 'workflow'
      }
    ],
    installedWrappers: [
      {
        id: 'module-nf-core-diann',
        title: 'DIA-NN',
        summary: 'Library-free DIA proteomics quantification',
        wrapperKind: 'module'
      },
      {
        id: 'module-nf-core-comet',
        title: 'Comet',
        summary: 'Tandem MS database search engine',
        wrapperKind: 'module'
      }
    ]
  })
  assert.match(macL0, /\[Workflows · installed\]/)
  assert.match(macL0, /\[Wrappers · installed — delegate via Wrapper\]/)
  assert.match(macL0, /module-nf-core-diann — Library-free DIA proteomics quantification/)
  assert.match(macL0, /module-nf-core-comet — Tandem MS database search engine/)

  const winL0 = renderGroupedCapabilitiesBlock({
    executionProfile: { platform: 'win32', hostKind: 'local', wrapperSupported: false },
    installedWrappers: [{ id: 'module-nf-core-diann', wrapperKind: 'module' }]
  })
  assert.equal(winL0, '')

  const mainPrompt = buildPhiMainSystemPrompt(['§ Runtime\nTools active.'], {
    executionProfile: {
      platform: 'darwin',
      hostKind: 'local',
      wrapperSupported: true,
      activeTools: new Set(['bash', 'read', 'Wrapper', 'capability_search'])
    }
  }).join('\n\n')
  assert.match(
    mainPrompt,
    /Phi provisions and runs Nextflow\/containers inside `Wrapper` automatically even when `nextflow` is not on the interactive `bash` `PATH`/
  )

  const exactA78Ref = 'cap:b3301a7e7c9092e7:wrapper:module-nf-core-diann@Phi_Packages'
  for (const [toolName, args] of [
    ['read', { path: exactA78Ref }],
    ['write', { path: exactA78Ref, content: 'x' }],
    ['edit', { path: exactA78Ref, oldText: 'a', newText: 'b' }],
    ['glob', { path: exactA78Ref, pattern: '*' }],
    ['grep', { paths: ['src', exactA78Ref], pattern: 'diann' }]
  ] as const) {
    const blocked = inspectToolPreflight(toolName, args)
    assert.equal(blocked?.kind, 'cap_detail_ref_uri')
    assert.match(blocked?.reason ?? '', /capability_search\(\{ detail:/)
    assert.match(blocked?.reason ?? '', /Wrapper/)
  }

  assert.equal(inspectToolPreflight('read', { path: 'cap.txt' }), undefined)
  assert.equal(inspectToolPreflight('read', { path: 'cap/module-diann.tsv' }), undefined)
  assert.equal(inspectToolPreflight('read', { path: 'results/cap:summary.tsv' }), undefined)
})

test('L1 persisted module inputs/outputs + DIA-NN de-hyphenated recall and L2 ready wrapper invokeHint + pagination budget', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'phi-wrapper-l1-l2-'))
  try {
    const gen = 'd'.repeat(64)
    const websiteRoot = join(tmpDir, 'cache', 'registries', 'phi-packages-website')
    mkdirSync(join(websiteRoot, 'generations', gen), { recursive: true })
    writeFileSync(
      join(websiteRoot, 'current.json'),
      JSON.stringify({ version: 2, generation: gen })
    )
    const totalModules = 20
    const registryPackages = [
      {
        id: 'module-nf-core-diann',
        type: 'wrapper',
        title: 'diann',
        summary: 'Data-independent acquisition mass spectrometry proteomics quantification',
        category: 'modules',
        version: '1.8.1',
        wrapperKind: 'module',
        inputs: ['mzml', 'fasta', 'speclib', 'tsv', 'cfg', 'raw', 'extra_dropped'],
        outputs: ['tsv', 'parquet', 'speclib', 'pdf', 'log', 'gg', 'extra_dropped']
      },
      ...Array.from({ length: totalModules - 1 }, (_, i) => {
        const idx = String(i + 1).padStart(2, '0')
        return {
          id: `module-nf-core-proteomics-step-${idx}`,
          type: 'wrapper',
          title: `Proteomics Quantification Step ${idx}`,
          summary: `Mass spectrometry proteomics quantification helper module ${idx}`,
          category: 'modules',
          version: '1.0.0',
          wrapperKind: 'module'
        }
      })
    ]
    writeFileSync(
      join(websiteRoot, 'generations', gen, 'index.json'),
      JSON.stringify({ schemaVersion: 1, packages: registryPackages })
    )

    const installedList = (): Array<{
      type: 'wrapper'
      id: string
      version: string
      enabled: boolean
    }> =>
      registryPackages.map((pkg) => ({
        type: 'wrapper' as const,
        id: pkg.id,
        version: pkg.version,
        enabled: true
      }))

    invalidateCapabilityIndex(tmpDir)
    loadOrBuildCapabilityIndex(tmpDir, { forceRebuild: true })

    const persistedFile = readPersistedCapabilityIndex(tmpDir)
    const persistedDiann = persistedFile?.entries.find((e) => e.id === 'module-nf-core-diann')
    assert.ok(persistedDiann)
    assert.deepEqual(persistedDiann.inputs, ['mzml', 'fasta', 'speclib', 'tsv', 'cfg', 'raw'])
    assert.deepEqual(persistedDiann.outputs, ['tsv', 'parquet', 'speclib', 'pdf', 'log', 'gg'])

    const l1Catalog: CatalogCapabilityEntry[] = [
      {
        ref: { kind: 'wrapper', id: 'module-nf-core-diann', source: 'official_package' },
        title: 'diann',
        summary: persistedDiann.summary ?? '',
        wrapperKind: 'module',
        inputs: persistedDiann.inputs,
        outputs: persistedDiann.outputs,
        generation: 'g1',
        executionLocality: 'target_bound',
        installed: true
      }
    ]
    const l1Ctx: DiscoveryContext = {
      projectId: 'a-7-8',
      taskGoal: 'Run DIA-NN library-free proteomics quantification on sample.mzML and UPS1.fasta',
      workspaceFileExtensions: ['mzml', 'fasta'],
      role: 'main',
      mode: 'direct',
      executionHost: 'local',
      platform: 'darwin',
      catalogGeneration: 'g1',
      permissionVersion: 1,
      envFingerprint: 'e1',
      registeredTools: ['Wrapper', 'capability_search']
    }
    const l1Delivery = discoverTaskCapabilities({
      catalog: l1Catalog,
      context: l1Ctx,
      mode: 'inject'
    })
    assert.equal(l1Delivery.delivered[0]?.capability.id, 'module-nf-core-diann')

    const svc = createCapabilityService({
      agentDir: tmpDir,
      appVersion: '0.5.0',
      listInstalled: installedList,
      loadRegistries: async () => ({ registries: [], errors: [] }),
      confirm: async () => true
    })
    const tools = buildCapabilityTools(
      async (_method, params) =>
        svc.search(params as Record<string, unknown>, {
          originSessionId: 'sess-a78',
          toolCallId: 'tc-a78'
        }),
      { runtimeSessionId: 'sess-a78' }
    )
    const searchTool = tools.find((t) => t.name === 'capability_search')!

    const diannRes = await searchTool.execute('tc-diann-1', { type: 'wrapper', query: 'DIA-NN' })
    const diannParsed = JSON.parse(
      diannRes.content[0]?.type === 'text' ? diannRes.content[0].text : '{}'
    ) as { candidates: Array<{ name: string; detailRef: string; invokeHint?: string }> }
    assert.equal(diannParsed.candidates[0]?.name, 'module:diann')
    assert.match(
      diannParsed.candidates[0]?.invokeHint ?? '',
      /Delegate.*`Wrapper`.*nf-core\/modules\/diann/i
    )

    const detailOut = await searchTool.execute('tc-diann-2', {
      detail: diannParsed.candidates[0]!.detailRef
    })
    const detailParsed = JSON.parse(
      detailOut.content[0]?.type === 'text' ? detailOut.content[0].text : '{}'
    ) as { invoke?: string }
    assert.match(
      detailParsed.invoke ?? '',
      /Delegate execution to Wrapper for "nf-core\/modules\/diann"/
    )
    assert.match(detailParsed.invoke ?? '', /provisions Nextflow\/containers automatically/)

    const seenReadyWrappers: string[] = []
    let cursor: string | undefined
    for (let pages = 0; pages < 10 && (pages === 0 || cursor); pages += 1) {
      const pageRes = await searchTool.execute(
        `tc-wrap-page-${pages}`,
        cursor ? { cursor } : { type: 'wrapper', query: 'proteomics quantification', limit: 20 }
      )
      const pageText = pageRes.content[0]?.type === 'text' ? pageRes.content[0].text : '{}'
      assert.ok(Array.from(pageText).length <= 4_000)
      const pageJson = JSON.parse(pageText) as {
        candidates: Array<{ name: string; invokeHint?: string }>
        nextCursor?: string
      }
      assert.equal(
        pageJson.candidates.length,
        (pageRes.details as { candidates: unknown[] }).candidates.length
      )
      for (const c of pageJson.candidates) {
        assert.ok(c.invokeHint)
        seenReadyWrappers.push(c.name)
      }
      cursor = pageJson.nextCursor
    }
    assert.equal(seenReadyWrappers.length, totalModules)
  } finally {
    invalidateCapabilityIndex(tmpDir)
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

bunTest(
  'installed official wrapper.yaml IO port extraction, schemaVersion 3 upgrade, kernel Zod protocol & RPC projection parity, and persistent-reload pure-thinking rollback',
  async () => {
    const { buildCapabilityCatalogSnapshot } =
      await import('../src/main/agent/engine/in-process/capability-prerouter')
    const { sessionCapabilityCatalog } =
      await import('../src/main/agent/engine/in-process/session-resource-input')
    const { capabilityCatalogSnapshotSchema } =
      await import('../src/shared/kernel-protocol/methods')
    const { rpcPromptPolicy } =
      await import('../src/main/agent/engine/phi-extension/lib/rpc-prompt-policy')
    const { buildRemoteCatalogEntriesFromProjection } =
      await import('../src/main/agent/engine/phi-extension/lib/catalog-projection')
    const { createThinkingLoopGuardStreamFn } =
      await import('../src/main/agent/engine/phi-extension/lib/thinking-loop-stream')

    const tmpDir = mkdtempSync(join(tmpdir(), 'phi-wrapper-yaml-io-'))
    try {
      // 1. Seed stale schemaVersion 2 disk cache + installed official module-nf-core-diann (entry: nf-core/modules/diann)
      const capCacheDir = join(tmpDir, 'cache', 'capabilities')
      mkdirSync(capCacheDir, { recursive: true })
      writeFileSync(
        join(capCacheDir, 'metadata.json'),
        JSON.stringify({
          schemaVersion: 2,
          indexGeneration: 'stale-v2',
          status: 'ready',
          entryCount: 0,
          builtAt: '2026-01-01T00:00:00.000Z'
        })
      )
      writeFileSync(
        join(capCacheDir, 'index.json'),
        JSON.stringify({ schemaVersion: 2, entries: [] })
      )

      const gen = 'e'.repeat(64)
      const websiteRoot = join(tmpDir, 'cache', 'registries', 'phi-packages-website')
      mkdirSync(join(websiteRoot, 'generations', gen), { recursive: true })
      writeFileSync(
        join(websiteRoot, 'current.json'),
        JSON.stringify({ version: 2, generation: gen })
      )
      writeFileSync(
        join(websiteRoot, 'generations', gen, 'index.json'),
        JSON.stringify({
          schemaVersion: 1,
          packages: [
            {
              id: 'module-nf-core-diann',
              type: 'wrapper',
              title: 'DIA-NN',
              summary: 'Quantify DIA proteomics runs with DIA-NN',
              category: 'modules',
              version: '1.1.5'
            }
          ]
        })
      )

      const relDir = 'modules/nf-core/diann/wrapper'
      mkdirSync(join(tmpDir, 'wrappers', 'tree', relDir), { recursive: true })
      writeFileSync(
        join(tmpDir, 'wrappers', 'tree', `${relDir}/wrapper.yaml`),
        [
          'id: nf-core/modules/diann',
          'name: DIA-NN',
          'summary: Quantify DIA proteomics runs with DIA-NN.',
          'params:',
          '  ms_files:',
          '    kind: input',
          '    type: string',
          '    required: true',
          '    assetKind: mzml_files',
          '  fasta:',
          '    kind: input',
          '    type: string',
          '    required: true',
          '    assetKind: protein_fasta',
          'outputs:',
          '  pg_matrix:',
          '    type: file',
          '    path: report.pg_matrix.tsv',
          '    primary: true',
          ''
        ].join('\n')
      )
      writeFileSync(join(tmpDir, 'wrappers', 'tree', `${relDir}/main.nf`), '// diann\n')
      writeFileSync(
        join(tmpDir, 'wrappers', 'tree.json'),
        JSON.stringify({
          version: 1,
          packages: {
            'module-nf-core-diann': {
              version: '1.1.5',
              title: 'DIA-NN',
              summary: 'Quantify DIA proteomics runs with DIA-NN.',
              manifest: {
                schemaVersion: 1,
                id: 'module-nf-core-diann',
                type: 'wrapper',
                version: '1.1.5',
                title: 'DIA-NN',
                summary: 'Quantify DIA proteomics runs with DIA-NN.',
                dependsOn: []
              },
              source: {
                id: 'module-nf-core-diann',
                type: 'wrapper',
                version: '1.1.5',
                installedAt: '2026-12-28T00:00:00.000Z',
                installedBy: 'user',
                registry: 'phi-packages-website',
                sha256: 'a'.repeat(64),
                trust: 'official'
              },
              paths: [`${relDir}/main.nf`, `${relDir}/wrapper.yaml`]
            }
          }
        })
      )

      invalidateCapabilityIndex(tmpDir)
      const snapshot = buildCapabilityCatalogSnapshot(tmpDir, tmpDir)
      const persisted = readPersistedCapabilityIndex(tmpDir)
      assert.equal(persisted?.metadata.schemaVersion, 3)

      // Installed official wrapper must appear in installedWrappers with canonical entry + wrapper.yaml IO ports
      const diann = snapshot.installedWrappers.find((w) => w.id === 'module-nf-core-diann')
      assert.ok(diann)
      assert.equal(diann.entry, 'nf-core/modules/diann')
      assert.deepEqual(diann.inputs, ['ms_files (mzml_files)', 'fasta (protein_fasta)'])
      assert.deepEqual(diann.outputs, ['pg_matrix (report.pg_matrix.tsv)'])
      assert.equal(
        snapshot.catalogPackages.some((p) => p.id === 'module-nf-core-diann'),
        false
      )

      // Strict kernel protocol Zod schema + kernel deserialization must preserve entry & aliases
      const parsedProtocol = capabilityCatalogSnapshotSchema.parse(snapshot)
      assert.equal(parsedProtocol.installedWrappers[0]?.entry, 'nf-core/modules/diann')
      const clonedInKernel = sessionCapabilityCatalog(parsedProtocol)
      assert.equal(clonedInKernel?.installedWrappers[0]?.entry, 'nf-core/modules/diann')

      // L0 block displays canonical entry alongside package ID
      const l0 = renderGroupedCapabilitiesBlock({
        executionProfile: { platform: 'darwin', hostKind: 'local', wrapperSupported: true },
        installedWrappers: clonedInKernel?.installedWrappers
      })
      assert.match(l0, /nf-core\/modules\/diann \(module-nf-core-diann\)/)

      // Remote SSH RPC policy & projection parity
      const policy = rpcPromptPolicy({
        schema: 1,
        nonce: 'nonce-1',
        phiSessionId: 'sess-1',
        projectId: 'proj-1',
        projectRoot: '/workspace/a-7-8',
        contextRoot: '/workspace/a-7-8',
        hostAlias: 'gpu',
        generation: 1,
        contextFiles: [],
        capabilities: {
          wrappers: [
            {
              id: diann.id,
              entry: diann.entry,
              title: diann.title,
              summary: diann.summary,
              wrapperKind: 'module',
              inputs: diann.inputs,
              outputs: diann.outputs
            }
          ],
          catalogPackages: []
        }
      })
      const remoteProjected = buildRemoteCatalogEntriesFromProjection(
        policy.capabilities,
        [],
        'gen-rpc'
      )
      assert.equal(remoteProjected.length, 1)
      assert.ok(remoteProjected[0]?.aliases?.includes('nf-core/modules/diann'))
      assert.deepEqual(remoteProjected[0]?.inputs, [
        'ms_files (mzml_files)',
        'fasta (protein_fasta)'
      ])

      // 2. Persistent-reload pure-thinking message (without in-memory WeakMap or custom field, stopReason: 'stop') rolls back cleanly
      const reloadedMsgs: Array<Record<string, unknown>> = [
        { role: 'user', content: 'Read task.json' },
        {
          role: 'assistant',
          stopReason: 'stop',
          content: [{ type: 'thinking', thinking: 'Aborted loop persisted in JSONL' }]
        },
        { role: 'user', content: 'Continue' }
      ]
      assert.equal(pruneThinkingLoopContextMessages(reloadedMsgs), true)
      assert.deepEqual(
        reloadedMsgs.map((m) => m.role),
        ['user', 'user']
      )

      // Single-letter species abbreviation (E. coli) is never split mid-sentence during pre-loop distillation
      const longPreLoopLine =
        'Verified 16422 MS2 spectra with 32 variable DIA windows across sample_01.mzML and sample_02.mzML; reference database contains 48 UPS1 human spike-in standards + 4314 E. coli K12 background proteins for library-free quantification. Next step: invoke Wrapper nf-core/modules/diann.'
      const distilledEcoli = distillPreLoopThinkingInsights(longPreLoopLine)
      assert.match(distilledEcoli ?? '', /4314 E\. coli K12 background proteins/)

      // 3. createThinkingLoopGuardStreamFn disables inner pi-ai loopGuard so Phi owns rollback & downgrade
      let capturedLoopGuard: unknown
      const guarded = createThinkingLoopGuardStreamFn(((_model, _ctx, opts) => {
        capturedLoopGuard = (opts as { loopGuard?: unknown } | undefined)?.loopGuard
        return {
          async *[Symbol.asyncIterator]() {
            // empty
          },
          async result() {
            return undefined
          }
        } as never
      }) as never)
      const stream = guarded(
        { id: 'm', provider: 'p', api: 'openai-completions' } as never,
        {
          messages: []
        } as never
      )
      const drained: unknown[] = []
      for await (const chunk of stream) {
        drained.push(chunk)
      }
      assert.equal(drained.length, 0)
      assert.deepEqual(capturedLoopGuard, { enabled: false })
    } finally {
      invalidateCapabilityIndex(tmpDir)
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }
)

bunTest(
  'Round 1-3 Staff audit regressions: Meeus solar horizon parity, pre-clamp wire rollback ordering, Winnowing gate accuracy, wrapper.yaml IO port indexing, and UI state separation',
  async () => {
    const { computeHomeCelestialState, computeSolarEventsMinutes } =
      await import('../src/renderer/src/features/home/lib/homeCelestial')
    const { createThinkingLoopGuardStreamFn } =
      await import('../src/main/agent/engine/phi-extension/lib/thinking-loop-stream')
    const { prepareThinkingLoopWireMessages } =
      await import('../src/main/agent/engine/phi-extension/lib/thinking-loop-distill')
    const { resolveProviderErrorNoticeView } =
      await import('../src/renderer/src/lib/providerErrors')
    const { TabViewStateStore } = await import('../src/renderer/src/lib/tabViewState')

    const noonLocal = new Date(2026, 11, 28, 12, 0, 0)
    const localMidnightMs = new Date(2026, 11, 28, 0, 0, 0).getTime()
    const alignedOffsetSec = -noonLocal.getTimezoneOffset() * 60
    const alignedLon = Math.max(-180, Math.min(180, alignedOffsetSec / 240))
    const loc = { latitude: 31.2304, longitude: alignedLon, utcOffsetSeconds: alignedOffsetSec }
    const solar = computeSolarEventsMinutes(noonLocal, loc)
    const beforeSunrise = computeHomeCelestialState(
      new Date(localMidnightMs + (solar.sunriseMinutes - 2) * 60_000),
      loc
    )
    const afterSunrise = computeHomeCelestialState(
      new Date(localMidnightMs + (solar.sunriseMinutes + 2) * 60_000),
      loc
    )
    assert.equal(beforeSunrise.sun.visible, false)
    assert.equal(afterSunrise.sun.visible, true)

    const wireArr: Array<Record<string, unknown>> = [
      { role: 'user', content: 'Run DIA-NN' },
      { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: 'Checking...' }] }
    ]
    prepareThinkingLoopWireMessages(wireArr)
    recordThinkingLoopInterruption(wireArr[1]!, {
      detection: { reason: 'repetitive_loop', totalChars: 25_000 },
      excerpt: 'looped',
      preLoopPrefix: 'clean'
    })
    prepareThinkingLoopWireMessages(wireArr)
    assert.equal(wireArr.length, 1)

    let innerSawMessagesCount = 0
    const clampPrompt = `<phi_execution_harness>\n${PHI_THINKING_RECOVERY_CLAMP_TAG}\nExecute tool now.\n</phi_execution_harness>`
    const guardedClamp = createThinkingLoopGuardStreamFn(((_m, ctx) => {
      innerSawMessagesCount = ctx.messages.length
      const partial = {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: '' }],
        stopReason: 'stop'
      }
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'thinking_start', contentIndex: 0, partial }
          for (let k = 0; k < 420; k += 1) {
            yield {
              type: 'thinking_delta',
              contentIndex: 0,
              delta: `Unique step ${k}: m/z ${(400 + k * 1.13).toFixed(2)} RT ${(k * 0.31).toFixed(2)} score ${(0.7 + k * 0.001).toFixed(4)} verified.\n`,
              partial
            }
          }
        },
        async result() {
          return partial
        }
      } as never
    }) as never)
    const clampOut = guardedClamp(
      { id: 'm', provider: 'p', api: 'openai-completions' } as never,
      {
        messages: [
          { role: 'user', content: 'Run DIA-NN' },
          { role: 'developer', content: [{ type: 'text', text: clampPrompt }] },
          {
            role: 'assistant',
            stopReason: 'stop',
            content: [{ type: 'thinking', thinking: 'Unpruned trailing pure thinking' }]
          }
        ]
      } as never
    )
    const clampIter = clampOut[Symbol.asyncIterator]()
    while (!(await clampIter.next()).done) {
      // drain stream
    }
    const finalClampMsg = (await clampOut.result()) as unknown as Record<string, unknown>
    assert.equal(innerSawMessagesCount, 2)
    assert.equal(finalClampMsg[PHI_THINKING_LOOP_INTERRUPTED_FIELD], true)

    const uniqueDet = new ThinkingLoopDetector()
    for (let i = 0; i < 450; i += 1) {
      assert.equal(
        uniqueDet.feed(
          `Step ${i}: precursor ${(410 + i * 1.29).toFixed(2)} z+${(i % 4) + 2} RT ${(i * 0.22).toFixed(2)} min q=${(0.0001 + i * 0.00001).toFixed(5)}.\n`
        ),
        undefined
      )
    }
    const noPunctDet = new ThinkingLoopDetector()
    let caughtNoPunct = false
    for (let i = 0; i < 260; i += 1) {
      if (
        noPunctDet.feed(
          'checking spectrum scan mapping alignment across precursor neutral mass charge state window '
        )
      ) {
        caughtNoPunct = true
        break
      }
    }
    assert.equal(caughtNoPunct, true)

    const counterDet = new ThinkingLoopDetector()
    let caughtCounter = false
    for (let i = 0; i < 260; i += 1) {
      if (
        counterDet.feed(
          `Attempt ${i}: I will now invoke bash immediately to inspect the generated DIA-NN report matrix TSV file.\n`
        )
      ) {
        caughtCounter = true
        break
      }
    }
    assert.equal(caughtCounter, true)

    const ioDelivery = discoverTaskCapabilities({
      catalog: [
        {
          ref: { kind: 'wrapper', id: 'module-nf-core-diann', source: 'official_package' },
          title: 'DIA-NN',
          summary: 'Proteomics quantification workflow module',
          wrapperKind: 'module',
          inputs: ['ms_files (mzml_files)', 'fasta (protein_fasta)'],
          outputs: ['pg_matrix (report.pg_matrix.tsv)'],
          generation: 'g-io',
          executionLocality: 'worker_local',
          installed: true
        }
      ],
      context: {
        projectId: 'p-io',
        taskGoal: 'Quantify proteomics dataset files in workspace',
        workspaceFileExtensions: ['mzml', 'fasta'],
        role: 'main',
        mode: 'direct',
        executionHost: 'local',
        platform: 'darwin',
        catalogGeneration: 'g-io',
        permissionVersion: 1,
        envFingerprint: 'local',
        registeredTools: ['Wrapper']
      },
      mode: 'inject'
    })
    assert.equal(ioDelivery.delivered[0]?.capability.id, 'module-nf-core-diann')

    const errView = resolveProviderErrorNoticeView(
      'HTTP 429 rate limit exceeded: raw trace payload sk-secret1234567890'
    )
    assert.ok(errView.title.length > 0)
    assert.equal(errView.defaultExpandTechnicalDetails, true)
    assert.doesNotMatch(errView.expandedBodyText ?? '', /sk-secret1234567890/)

    const store = new TabViewStateStore()
    for (let s = 0; s < 80; s += 1) {
      store.setExpanded(`scope-${s}`, 'item-1', true, false)
    }
    assert.equal(store.scopeCount, 64)
    assert.equal(store.getExpanded('scope-0', 'item-1'), undefined)
    assert.equal(store.getExpanded('scope-79', 'item-1'), true)

    const dedupedPluginL0 = renderGroupedCapabilitiesBlock({
      installedPlugins: [{ name: 'omics-viz', description: 'Omics visualization plugin' }],
      installablePlugins: [
        {
          id: 'omics-viz',
          entry: 'org/omics-viz',
          name: 'Omics Visualization',
          summary: 'Should not duplicate installed plugin'
        },
        {
          id: 'other-plugin',
          entry: 'org/other-plugin',
          name: 'Other Plugin',
          summary: 'Installable plugin'
        }
      ]
    })
    assert.match(dedupedPluginL0, /\[Plugins · installed\]/)
    assert.match(dedupedPluginL0, /org\/other-plugin/)
    assert.doesNotMatch(dedupedPluginL0, /org\/omics-viz/)
  }
)
