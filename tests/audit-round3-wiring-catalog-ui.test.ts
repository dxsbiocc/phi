import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { KernelProtocolCore, type FrameTransport } from '../src/kernel/protocol'
import { createWorkerKernelAdapter } from '../src/kernel/worker'
import { AppKernelDesktopServices } from '../src/main/agent/app-kernel-desktop-services'
import { setEnabled } from '../src/main/agent/enablement'
import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'
import {
  listWrapperCompositionCatalogStatus,
  resetWrapperCompositionCatalogCache
} from '../src/main/agent/wrappers/composition/discovery'
import type { PhiEngineBridge } from '../src/main/agent/engine/in-process-engine'
import {
  KernelProtocolClient,
  type KernelClientTransport
} from '../src/main/agent/engine/kernel-client'
import { readEmpiricalMemory, saveEmpiricalMemory } from '../src/main/agent/memory/empirical-memory'
import {
  parseCitationReference,
  verifyPlanLiteratureCitations
} from '../src/main/agent/plan/citation-verifier'
import { replanPrompt } from '../src/main/agent/plan/replan-prompt'
import { createPhiSession, getSessionDir } from '../src/main/agent/session/session-store'
import { RemoteRuntimeController } from '../src/main/agent/remote-runtime/controller'
import { SshHostContext } from '../src/main/agent/workspace-host/ssh-host-context'
import { readWrapperRun, writeWrapperRun } from '../src/main/agent/wrappers/store'
import type { WrapperRun } from '../src/main/agent/wrappers/types'
import { parseHtmlTable } from '../src/renderer/src/features/analysis/lib/notebookHtmlTable'
import { foldedOutput } from '../src/renderer/src/features/analysis/lib/notebookFoldedOutput'
import { pdfObjectUrlFromDataUrl } from '../src/renderer/src/features/file-preview/lib/pdfObjectUrl'
import { BackgroundJobHistory } from '../src/renderer/src/features/jobs/lib/backgroundJobHistory'
import {
  jobDetail,
  jobDetailFields,
  jobOperation,
  jobSource,
  jobTitle
} from '../src/renderer/src/features/jobs/lib/backgroundJobLabels'
import type { UnifiedBackgroundJob } from '../src/renderer/src/features/jobs/lib/backgroundJobs'
import { buildCapabilityCatalogSnapshot } from '../src/main/agent/engine/in-process/capability-prerouter'
import { getUiLanguage, setUiLanguage } from '../src/renderer/src/lib/i18n'
import type { PlanRunState } from '../src/shared/planRunTypes'

const bunRuntime = 'Bun' in globalThis

class PairedTransport implements FrameTransport, KernelClientTransport {
  peer?: PairedTransport
  private readonly lines = new Set<(line: string) => void>()
  private readonly closes = new Set<() => void>()

  send(line: string): void {
    queueMicrotask(() => {
      for (const listener of this.peer?.lines ?? []) listener(line)
    })
  }

  onLine(callback: (line: string) => void): void {
    this.lines.add(callback)
  }

  onClose(callback: () => void): void {
    this.closes.add(callback)
  }

  close(): void {
    for (const listener of this.closes) listener()
    for (const listener of this.peer?.closes ?? []) listener()
  }
}

function createTempWorkspace(): { root: string; agentDir: string; projectDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'phi-audit-r3-'))
  const agentDir = join(root, 'agent')
  const projectDir = join(root, 'project')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })
  return { root, agentDir, projectDir }
}

if (!bunRuntime) {
  test('production-default createSession desktopServices empirical learn & LLM payload E2E (via Bun runtime)', () => {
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
      `Bun Round 3 E2E test failed (status=${result.status}):\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`
    )
  })
} else {
  const { getContext } = await import('../src/main/agent/engine/in-process/runtime-context')
  const { setWorkerOutbound } = await import('../src/main/agent/engine/in-process/ipc')
  const { handleWorkerRequest } = await import('../src/main/agent/engine/in-process/method-table')
  const { createSession } = await import('../src/main/agent/engine/in-process/session-creation')
  const { sessions } = await import('../src/main/agent/engine/in-process/state')

  test('production-default createSession (desktopServices: true) + AppKernelDesktopServices exposes empirical learn to LLM, writes empirical.json over kernel protocol, and injects <empirical_scientific_memory>', async (t) => {
    const { root, agentDir, projectDir } = createTempWorkspace()
    const sessionId = `prod-default-r3-${Date.now()}`
    const prevAgentDirEnv = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_DIR = agentDir
    const phiSession = createPhiSession({
      kind: 'project',
      projectId: 'proj-r3-1',
      cwd: projectDir,
      cwdRealPath: projectDir,
      permissionMode: 'auto'
    })

    const evidenceRelPath = 'results/de_genes.tsv'
    const evidenceAbsPath = join(projectDir, 'results', 'de_genes.tsv')
    mkdirSync(join(projectDir, 'results'), { recursive: true })
    writeFileSync(evidenceAbsPath, 'gene\tpadj\nTP53\t1.2e-6\n', 'utf8')

    // Register fake provider on the real worker runtime context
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

    // Stand up real KernelProtocolClient <-> KernelProtocolCore <-> AppKernelDesktopServices wire
    const clientSide = new PairedTransport()
    const serverSide = new PairedTransport()
    clientSide.peer = serverSide
    serverSide.peer = clientSide

    let releaseKernelRun: (() => void) | undefined
    const worker = createWorkerKernelAdapter({
      agentDir,
      callWorker: async (method) => {
        if (method === 'session.prompt') {
          await new Promise<void>((resolve) => {
            releaseKernelRun = resolve
          })
        }
        return {}
      }
    })
    const core = new KernelProtocolCore({
      kernelVersion: 'test',
      ompVersion: 'test',
      handlers: worker.handlers
    })
    const unbind = worker.bind(core)
    core.attachTransport(serverSide, { trusted: true, connectionId: 'desktop' })

    const inProcessBridge = {
      request: (method: string, params?: unknown) => handleWorkerRequest(method, params ?? {}),
      hostServices: {
        invoke: async () => undefined
      }
    } as unknown as PhiEngineBridge
    const desktopServices = new AppKernelDesktopServices({} as never, inProcessBridge)
    const resolvedSessions = new Map<
      string,
      {
        logicalSessionId: string
        params: {
          cwd: string
          agentDir: string
          phiSessionId: string
          memory: { enabled: boolean; learn: boolean }
        }
      }
    >()
    const client = new KernelProtocolClient(clientSide)
    const stopDesktop = desktopServices.configureClient(client as never, {
      resolveSession: (id) =>
        (resolvedSessions.get(id) ?? {
          logicalSessionId: `phi-logical-${id}`,
          params: {
            cwd: projectDir,
            agentDir,
            phiSessionId: phiSession.manifest.sessionId,
            memory: { enabled: true, learn: true }
          }
        }) as never,
      resolveState: () => undefined
    })

    await client.hello({
      hostCapabilities: desktopServices.hostCapabilities,
      hostInstanceId: desktopServices.hostInstanceId
    })
    const kernelCreated = (await client.request('session.create', {
      cwd: projectDir,
      model: { provider: 'test-provider', id: 'test-model' },
      sessionManager: { kind: 'memory' },
      memory: { enabled: true, learn: true }
    })) as { sessionId: string }
    const kernelSessionId = kernelCreated.sessionId
    resolvedSessions.set(kernelSessionId, {
      logicalSessionId: sessionId,
      params: {
        cwd: projectDir,
        agentDir,
        phiSessionId: phiSession.manifest.sessionId,
        memory: { enabled: true, learn: true }
      }
    })

    let activeKernelRunId = 'run-r3-init'
    // Route real in-process worker requestHost() calls through KernelProtocolCore to AppKernelDesktopServices
    setWorkerOutbound(
      {
        send: () => undefined,
        event: () => undefined,
        hostRequest: (method, params) =>
          core.requestHost(method, params as never, {
            sessionId: kernelSessionId,
            runId: activeKernelRunId
          })
      },
      { toJsonSafe: (value) => value }
    )
    t.after(async () => {
      setWorkerOutbound(undefined)
      const existing = sessions.get(kernelSessionId)
      await existing?.result.session.dispose().catch(() => undefined)
      sessions.delete(kernelSessionId)
      stopDesktop()
      await worker.closeAll()
      unbind()
      await client.close()
      await desktopServices.close()
      rmSync(getSessionDir(phiSession.manifest.sessionId), { recursive: true, force: true })
      if (prevAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = prevAgentDirEnv
      rmSync(root, { recursive: true, force: true })
    })

    // Call real production createSession with desktopServices: true and default capability options
    await createSession(
      {
        sessionId: kernelSessionId,
        cwd: projectDir,
        agentDir,
        desktopServices: true,
        desktopHostCapabilities: [...desktopServices.hostCapabilities],
        memory: { enabled: true, learn: true },
        model: { provider: 'test-provider', id: 'test-model' }
      },
      {
        modelAccess: {
          authStorage: ctx.authStorage,
          modelRegistry: ctx.modelRegistry
        }
      }
    )

    const sessionEntry = sessions.get(kernelSessionId)
    assert.ok(sessionEntry, 'Real production createSession must register live session')

    const capturedSystemPrompts: string[] = []
    const capturedLearnSchemas: string[] = []
    sessionEntry.result.session.agent.streamFn = ((
      _model: unknown,
      context: {
        systemPrompt?: string | string[]
        tools?: Array<{ name?: string; parameters?: unknown }>
      }
    ) => {
      const promptText = Array.isArray(context.systemPrompt)
        ? context.systemPrompt.join('\n\n')
        : String(context.systemPrompt ?? '')
      capturedSystemPrompts.push(promptText)
      const learnDef = (context.tools ?? []).find((tool) => tool.name === 'learn')
      if (learnDef) capturedLearnSchemas.push(JSON.stringify(learnDef.parameters ?? {}))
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

    await sessionEntry.result.session.prompt('Check project memory tools.')
    assert.equal(
      capturedLearnSchemas.length,
      1,
      'LLM payload must include learn tool under production desktopServices: true'
    )
    assert.match(
      capturedLearnSchemas[0]!,
      /"empirical"/,
      'Intercepted LLM learn tool schema must include empirical category'
    )

    const acceptedRun = (await client.request(
      'session.prompt',
      { text: 'Record empirical finding' },
      { sessionId: kernelSessionId }
    )) as { runId: string }
    activeKernelRunId = acceptedRun.runId

    // Execute real learn tool from active production session tools over the real kernel wire
    const liveLearnTool = (
      sessionEntry.result.session.agent.state.tools as unknown as Array<{
        name: string
        execute: (
          id: string,
          params: Record<string, unknown>
        ) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>
      }>
    ).find((tool) => tool.name === 'learn')
    assert.ok(liveLearnTool, 'Active session state must contain learn tool')
    const learnRes = await liveLearnTool.execute('call-emp-e2e', {
      category: 'empirical',
      kind: 'finding',
      memory: 'TP53 is significantly upregulated (padj = 1.2e-6) in treated cohort.',
      evidencePaths: [evidenceRelPath],
      status: 'verified'
    })
    releaseKernelRun?.()
    assert.notEqual(
      learnRes.isError,
      true,
      `Expected learn(empirical) to succeed, got: ${JSON.stringify(learnRes.content)}`
    )

    const memoryFiles = (await handleWorkerRequest('memory.read', {
      agentDir,
      cwd: projectDir
    })) as { empirical?: Array<{ stalePaths?: string[]; artifactSha256?: Record<string, string> }> }
    const storedEntries = memoryFiles.empirical ?? []
    assert.equal(storedEntries.length, 1)
    assert.equal(storedEntries[0]?.stalePaths, undefined)
    assert.ok(storedEntries[0]?.artifactSha256?.[evidenceRelPath])

    // Also verify real requestHost('memory.read', ...) over the kernel protocol returns the updated memoryBlock
    const readBack = (await core.requestHost(
      'memory.read',
      { runtimeSessionId: kernelSessionId, cwd: projectDir },
      { sessionId: kernelSessionId }
    )) as { memoryBlock?: string }
    assert.match(readBack.memoryBlock ?? '', /Empirical findings/)
    assert.match(
      readBack.memoryBlock ?? '',
      /\[verified\|finding\] TP53 is significantly upregulated \(padj = 1\.2e-6\) in treated cohort\. \(evidence: results\/de_genes\.tsv\)/
    )

    // Open a follow-up production session in the same project and assert LLM systemPrompt receives the empirical block
    const followUpSessionId = `${kernelSessionId}-followup`
    resolvedSessions.set(followUpSessionId, {
      logicalSessionId: `${sessionId}-followup`,
      params: {
        cwd: projectDir,
        agentDir,
        phiSessionId: phiSession.manifest.sessionId,
        memory: { enabled: true, learn: true }
      }
    })
    setWorkerOutbound(
      {
        send: () => undefined,
        event: () => undefined,
        hostRequest: (method, params) =>
          core.requestHost(method, params as never, {
            sessionId: followUpSessionId,
            runId: activeKernelRunId
          })
      },
      { toJsonSafe: (value) => value }
    )
    await createSession(
      {
        sessionId: followUpSessionId,
        cwd: projectDir,
        agentDir,
        desktopServices: true,
        desktopHostCapabilities: [...desktopServices.hostCapabilities],
        memory: { enabled: true, learn: true },
        model: { provider: 'test-provider', id: 'test-model' }
      },
      {
        modelAccess: {
          authStorage: ctx.authStorage,
          modelRegistry: ctx.modelRegistry
        }
      }
    )
    const followUpEntry = sessions.get(followUpSessionId)
    assert.ok(followUpEntry)
    t.after(async () => {
      await followUpEntry.result.session.dispose().catch(() => undefined)
      sessions.delete(followUpSessionId)
    })
    const followUpPrompts: string[] = []
    followUpEntry.result.session.agent.streamFn = ((
      _model: unknown,
      context: { systemPrompt?: string | string[] }
    ) => {
      const promptText = Array.isArray(context.systemPrompt)
        ? context.systemPrompt.join('\n\n')
        : String(context.systemPrompt ?? '')
      followUpPrompts.push(promptText)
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
    await followUpEntry.result.session.prompt('Summarize project empirical findings.')
    assert.match(
      followUpPrompts[0] ?? '',
      /Empirical findings[\s\S]*\[verified\|finding\] TP53 is significantly upregulated/,
      'Follow-up session LLM systemPrompt must contain persisted empirical finding from desktopServices'
    )
  })
}

test('TOCTOU stat-watermark SHA-256 cache invalidates immediately on artifact mutation', async (t) => {
  const { root, agentDir, projectDir } = createTempWorkspace()
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const memoryRoot = join(agentDir, 'project-memory')
  const evidenceRelPath = 'results/counts.tsv'
  const evidenceAbsPath = join(projectDir, 'results', 'counts.tsv')
  mkdirSync(join(projectDir, 'results'), { recursive: true })
  writeFileSync(evidenceAbsPath, 'gene\tcount\nTP53\t120\n', 'utf8')

  const saved = await saveEmpiricalMemory(
    memoryRoot,
    {
      kind: 'dataset_fact',
      statement: 'TP53 count is 120 in baseline sample.',
      evidencePaths: [evidenceRelPath]
    },
    projectDir
  )
  const cachedHash1 = saved.entry.artifactSha256?.[evidenceRelPath]
  assert.ok(cachedHash1)
  assert.equal((await readEmpiricalMemory(memoryRoot, projectDir))[0]?.stalePaths, undefined)
  assert.equal((await readEmpiricalMemory(memoryRoot, projectDir))[0]?.stalePaths, undefined)

  writeFileSync(evidenceAbsPath, 'gene\tcount\nTP53\t999\nBRCA1\t42\n', 'utf8')
  const future = new Date(Date.now() + 2_000)
  utimesSync(evidenceAbsPath, future, future)

  assert.deepEqual((await readEmpiricalMemory(memoryRoot, projectDir))[0]?.stalePaths, [
    evidenceRelPath
  ])
  const resaved = await saveEmpiricalMemory(
    memoryRoot,
    {
      kind: 'dataset_fact',
      statement: 'TP53 count updated to 999.',
      evidencePaths: [evidenceRelPath]
    },
    projectDir
  )
  assert.notEqual(resaved.entry.artifactSha256?.[evidenceRelPath], cachedHash1)
})

test('replanPrompt preserves step-scoped methodIntents and auditDecision contracts', () => {
  const state: PlanRunState = {
    id: 'run-replan-1',
    sessionId: 'sess-1',
    status: 'paused',
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:01:00.000Z',
    replanCount: 0,
    spec: {
      version: 1,
      title: 'scRNA QC & Integration',
      goal: 'Run QC and Harmony integration',
      deliverables: ['results/integrated.h5ad'],
      steps: [
        {
          id: 'step-qc',
          title: 'Filter low-quality cells',
          kind: 'analysis',
          objective: 'Filter cells by mito percentage',
          expectedOutputs: ['results/qc.h5ad'],
          dependsOn: []
        },
        {
          id: 'step-integrate',
          title: 'Integrate batches',
          kind: 'analysis',
          objective: 'Run Harmony batch integration',
          expectedOutputs: ['results/integrated.h5ad'],
          dependsOn: ['step-qc']
        }
      ],
      methodIntents: [
        {
          stepId: 'step-integrate',
          taskCategory: 'batch_integration',
          chosenMethod: 'Harmony',
          rationale: 'Preserves biological variance across donors'
        }
      ],
      auditDecision: {
        mode: 'required',
        rationale: 'Multi-donor clinical integration requires L2 review',
        afterStepIds: ['step-integrate']
      }
    },
    steps: {
      'step-qc': { status: 'done', attempts: 1 },
      'step-integrate': { status: 'failed', attempts: 1, error: 'OOM during PCA' }
    }
  }

  const prompt = replanPrompt(state, 'Split PCA and Harmony into separate steps')
  assert.match(prompt, /"methodIntents"/)
  assert.match(prompt, /"Harmony"/)
  assert.match(prompt, /"auditDecision"/)
  assert.match(prompt, /"afterStepIds"/)
  assert.match(prompt, /Preserve all approved methodIntents/)
  assert.match(prompt, /Preserve auditDecision/)
})

test('parseCitationReference blocks SSRF private/loopback URLs and rejects arXiv API error XML', async () => {
  let fetchCount = 0

  for (const unsafeUrl of [
    'http://127.0.0.1:8080/admin',
    'http://localhost:3000/secret',
    'http://169.254.169.254/latest/meta-data/',
    'http://192.168.1.10/router',
    'http://10.0.0.5/internal',
    'http://[::1]:8000/private',
    'http://cluster.local/metrics'
  ]) {
    const result = parseCitationReference(unsafeUrl)
    assert.equal(result, null, `Expected SSRF block for ${unsafeUrl}`)
  }

  const arxivErrorFetch: typeof globalThis.fetch = async () => {
    fetchCount += 1
    return new Response(
      `<?xml version="1.0" encoding="UTF-8"?>
       <feed xmlns="http://www.w3.org/2005/Atom">
         <entry>
           <id>http://arxiv.org/api/errors#incorrect_id_format_for_9999.99999</id>
           <title>Error</title>
           <summary>incorrect id format</summary>
         </entry>
       </feed>`,
      { status: 200 }
    )
  }
  const outcome = await verifyPlanLiteratureCitations(
    {
      version: 1,
      title: 'Test citation check',
      goal: 'Verify arXiv error feed handling',
      steps: [],
      literatureReview: {
        needed: true,
        rationale: 'Benchmark method citations',
        references: ['arXiv:2401.99999']
      }
    },
    { fetchImpl: arxivErrorFetch }
  )
  assert.equal(fetchCount, 1)
  assert.equal(outcome.ok, false, 'arXiv error feed must not verify as a valid citation')
  if (!outcome.ok) {
    assert.match(outcome.errors[0] ?? '', /does not exist/)
  }
})

test('buildCapabilityCatalogSnapshot dynamically reflects wrapper enablement toggles without stale index reads', (t) => {
  const { root, agentDir, projectDir } = createTempWorkspace()
  t.after(() => {
    resetWrapperCompositionCatalogCache()
    rmSync(root, { recursive: true, force: true })
  })

  const wrapperDir = join(
    agentDir,
    'wrappers',
    'custom',
    'modules',
    'custom',
    'fastqc-check',
    'wrapper'
  )
  mkdirSync(wrapperDir, { recursive: true })
  writeFileSync(
    join(wrapperDir, 'wrapper.yaml'),
    [
      'id: custom/modules/fastqc-check',
      'name: FastQC Quality Check',
      'summary: Run FastQC quality control on raw FASTQ reads',
      'params: {}',
      'outputs:',
      '  report:',
      '    type: path',
      '    path: report.html',
      '    primary: true'
    ].join('\n'),
    'utf8'
  )
  writeFileSync(join(wrapperDir, 'main.nf'), 'workflow {}\n', 'utf8')
  writeFileSync(join(wrapperDir, 'params.json'), '{}\n', 'utf8')
  resetWrapperCompositionCatalogCache()

  const enabledSnap = buildCapabilityCatalogSnapshot(agentDir, projectDir)
  assert.ok(
    enabledSnap.installedWrappers.some((entry) => entry.id === 'custom/modules/fastqc-check'),
    'Enabled custom wrapper must appear in installedWrappers'
  )

  const statusItem = listWrapperCompositionCatalogStatus({ agentDir }).find(
    (entry) => entry.id === 'custom/modules/fastqc-check'
  )
  assert.ok(statusItem?.enablementId)
  setEnabled(`wrapper:${statusItem.enablementId}`, false, { agentDir })
  const disabledSnap = buildCapabilityCatalogSnapshot(agentDir, projectDir)
  assert.equal(
    disabledSnap.installedWrappers.some((entry) => entry.id === 'custom/modules/fastqc-check'),
    false,
    'Disabled wrapper must immediately disappear from installedWrappers without manual index rebuild'
  )
  assert.notEqual(
    disabledSnap.generation,
    enabledSnap.generation,
    'Snapshot generation must update when wrapper enablement changes'
  )
})

test('atomic writeWrapperRun cache isolation, RemoteRuntimeController session eviction, and SshHostContext post-dispose waiter fallback', async (t) => {
  const { root, agentDir } = createTempWorkspace()
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const run: WrapperRun = {
    schemaVersion: 1,
    runId: 'wrun-atomic-1',
    state: 'running',
    createdAt: '2026-12-27T01:00:00.000Z',
    updatedAt: '2026-12-27T01:00:00.000Z',
    executionMode: 'composition',
    wrapper: {
      canonicalId: 'bio/fastqc',
      shortId: 'fastqc',
      name: 'FastQC',
      version: '0.12.1',
      command: ['nextflow', 'run']
    },
    cwd: root,
    outputDir: join(root, 'out'),
    params: { reads: 'sample.fq.gz' },
    artifacts: []
  }
  writeWrapperRun(run, agentDir)
  const firstRead = readWrapperRun(run.runId, agentDir)
  assert.ok(firstRead)
  firstRead.state = 'failed'
  const secondRead = readWrapperRun(run.runId, agentDir)
  assert.equal(secondRead?.state, 'running', 'Cached readWrapperRun must return isolated clones')

  writeWrapperRun(
    { ...run, state: 'completed', exitCode: 0, updatedAt: '2026-12-27T01:02:00.000Z' },
    agentDir
  )
  assert.equal(readWrapperRun(run.runId, agentDir)?.state, 'completed')

  const controller = new RemoteRuntimeController({
    micromambaVersion: '2.0.5',
    agentDir,
    resolveTarget: (params) => {
      const rec = params as Record<string, string> | undefined
      if (!rec?.runtimeSessionId || !rec.remoteSessionId || !rec.projectId) return undefined
      return {
        runtimeSessionId: rec.runtimeSessionId,
        sessionId: rec.remoteSessionId,
        projectId: rec.projectId,
        configuredRoot: '/remote/phi'
      }
    },
    listSkills: async () => [],
    confirmEnvironment: async () => false
  })
  assert.equal(
    controller.owns({
      runtimeSessionId: 'rt-1',
      remoteSessionId: 'phi-1',
      projectId: 'proj-1'
    }),
    true
  )
  assert.equal(controller.owns({ runtimeSessionId: 'rt-1' }), true)
  controller.forgetSession('rt-1')
  assert.equal(controller.owns({ runtimeSessionId: 'rt-1' }), false)

  let connectCount = 0
  let closeCount = 0
  const releaseSlots = Promise.withResolvers<void>()
  let activeSlots = 0
  const allSlotsFull = Promise.withResolvers<void>()
  const hostCtx = new SshHostContext({
    remoteRoot: '/remote/work',
    canonicalRoot: '/remote/work',
    connect: async () => {
      connectCount += 1
      return {
        exec: async () => ({ stdout: 'ok', stderr: '', code: 0 }),
        close: async () => {
          closeCount += 1
        }
      }
    }
  })

  const saturatingOps = Array.from({ length: 8 }, (_, idx) =>
    hostCtx.withSession(async () => {
      activeSlots += 1
      if (activeSlots === 8) allSlotsFull.resolve()
      await releaseSlots.promise
      return `slot-${idx}`
    })
  )
  await allSlotsFull.promise

  const queuedWaiter = hostCtx.withSession(async () => 'after-dispose')
  const disposePromise = hostCtx.dispose()
  releaseSlots.resolve()

  const saturatedResults = await Promise.all(saturatingOps)
  assert.equal(saturatedResults.length, 8)
  assert.equal(await queuedWaiter, 'after-dispose')
  await disposePromise
  assert.equal(
    connectCount,
    closeCount,
    'Every SSH session opened across dispose race must be closed'
  )
})

test('frontend 50x hot paths and older-kernel-wait i18n / history labels preserve exact semantics', async () => {
  const shortText = 'alpha\r\nbeta\r\ngamma'
  assert.deepEqual(foldedOutput(shortText), {
    isFoldable: false,
    previewText: shortText,
    totalLines: 3
  })
  const manyLines = Array.from({ length: 60 }, (_, idx) => `row-${idx}`).join('\r\n')
  const folded = foldedOutput(manyLines)
  assert.equal(folded.isFoldable, true)
  assert.equal(folded.totalLines, 60)
  assert.equal(folded.previewText.split('\n').length, 48)
  assert.equal(folded.previewText.includes('\r'), false)

  const pandasTable = parseHtmlTable(
    '<table><thead><tr><th></th><th>gene</th><th>score</th></tr></thead><tbody><tr><th>0</th><td>TP53</td><td>4.5</td></tr></tbody></table>'
  )
  assert.ok(pandasTable)
  assert.deepEqual(pandasTable.headers, ['gene', 'score'])
  assert.deepEqual(pandasTable.rows, [['TP53', '4.5']])
  assert.deepEqual(pandasTable.columnTypes, ['object', 'float64'])

  const plainTable = parseHtmlTable('<table><tr><td>A</td><td>10</td></tr></table>')
  assert.ok(plainTable)
  assert.deepEqual(plainTable.headers, ['Column 1', 'Column 2'])
  assert.deepEqual(plainTable.rows, [['A', '10']])

  const rawPdf = '%PDF-1.7\nhello-phi\n%%EOF'
  const b64 = Buffer.from(rawPdf, 'utf8').toString('base64')
  const blobUrl = pdfObjectUrlFromDataUrl(`data:application/pdf;base64,${b64}`)
  assert.match(blobUrl, /^blob:/)
  const fetchedBlob = await fetch(blobUrl).then((res) => res.text())
  URL.revokeObjectURL(blobUrl)
  assert.equal(fetchedBlob, rawPdf)

  const prevLang = getUiLanguage()
  setUiLanguage('en')
  try {
    const waitJob: UnifiedBackgroundJob = {
      kind: 'older-kernel-wait',
      key: 'older-kernel-wait:sess-1',
      active: false,
      timestamp: '2026-12-27T02:00:00.000Z',
      wait: {
        sessionId: 'sess-1',
        sessionTitle: '',
        holderPid: 4321,
        pollCount: 3,
        state: 'succeeded',
        startedAt: Date.parse('2026-12-27T01:59:50.000Z'),
        finishedAt: Date.parse('2026-12-27T02:00:00.000Z')
      }
    }
    const nowMs = Date.parse('2026-12-27T02:00:05.000Z')
    assert.equal(jobTitle(waitJob), 'Waiting for older kernel exit')
    assert.equal(jobSource(waitJob), 'Kernel takeover')
    assert.equal(jobOperation(waitJob), 'Wait for older kernel to release session lock')
    assert.match(jobDetail(waitJob, nowMs), /Polled 3 times/)
    assert.match(jobDetail(waitJob, nowMs), /Automatically resumed/)

    const fields = jobDetailFields(waitJob, nowMs)
    assert.ok(fields.some((field) => field.label === 'Poll attempts' && field.value === '3'))

    const storageMap = new Map<string, string>()
    const fakeStorage = {
      getItem: (key: string) => storageMap.get(key) ?? null,
      setItem: (key: string, val: string) => void storageMap.set(key, val)
    }
    const historyStore = new BackgroundJobHistory(fakeStorage)
    historyStore.observe([waitJob])
    const history = historyStore.select({ active: [], recent: [] }).recent
    assert.equal(history.length, 1)
    assert.equal(history[0]?.kind, 'history')
    assert.ok(
      history[0]?.snapshot.fields.some(
        (field) => field.label === 'Poll attempts' && field.value === '3'
      ),
      'Poll attempts detail field must be retained in job history snapshot'
    )
  } finally {
    setUiLanguage(prevLang)
  }
})
