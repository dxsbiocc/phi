import assert from 'node:assert/strict'
import test from 'node:test'

import { AgentRunRegistry, type AgentRunCancelActor } from '../src/main/agent/agents/registry'
import { controlAgentRun } from '../src/main/agent/agents/run-control'
import {
  failedResearchReport,
  readScientificHandoff,
  summarizeSpecialistRuntimeError
} from '../src/main/agent/agents/research-handoff'
import { AgentCancelledError, AgentTimeoutError } from '../src/main/agent/agents/runner'
import {
  createReadOffsetCompatExtension,
  rewriteReadOffsetInput
} from '../src/main/agent/engine/phi-extension/extensions/read-offset-compat'
import { createPlanRunState } from '../src/main/agent/plan/model/plan-run-state'
import { scientificStepEvidence } from '../src/main/agent/plan/model/scientific-step-evidence'
import { researchPlanPause } from '../src/main/agent/plan/research-plan-pause'

const QUESTION = 'Which genes met the prespecified differential-expression thresholds?'

test('summarizeSpecialistRuntimeError recognizes network, HTTP/provider, and model/runtime errors', () => {
  const recognized = [
    'fetch failed: connect ECONNREFUSED 127.0.0.1:11434',
    'read ECONNRESET from upstream gateway',
    'connect ETIMEDOUT 10.0.0.5:443',
    'getaddrinfo ENOTFOUND api.provider.example',
    'getaddrinfo EAI_AGAIN proxy.local',
    'write EPIPE',
    'socket hang up',
    'Network error while streaming response',
    'HTTP 502 Bad Gateway',
    'Request failed with status code 429: rate limit exceeded',
    '503 Service Unavailable',
    '504 Gateway Timeout',
    'HTTP 401 Unauthorized: invalid api key',
    'Error (500): upstream overloaded',
    'Quota exceeded for this billing project',
    'No enabled model is configured for specialist execution',
    'Model not found: claude-unknown',
    'Model unavailable during maintenance window',
    'Request exceeded maximum context length',
    'The Wrapper agent timed out after 180 minute(s).',
    'Stream aborted before completion'
  ]

  for (const input of recognized) {
    const summary = summarizeSpecialistRuntimeError(input)
    assert.ok(summary, `expected operational error to be recognized: ${input}`)
    assert.ok(summary.length <= 160)
    // Idempotent so replay validation through readScientificHandoff succeeds.
    assert.equal(summarizeSpecialistRuntimeError(summary), summary)
  }
})

test('summarizeSpecialistRuntimeError redacts secrets, URL query params, newlines, and stack traces', () => {
  const raw = [
    'HTTP 401 Unauthorized calling https://api.example.com/v1/chat?api_key=supersecret&org=lab',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig token=tok_abc123 sk-proj-secretkey999',
    '    at TCPConnectWrap.afterConnect (node:net:1607:16)',
    '    at processTicksAndRejections (node:internal/process/task_queues:95:5)'
  ].join('\n')

  const summary = summarizeSpecialistRuntimeError(raw)
  assert.ok(summary)
  assert.match(summary, /HTTP 401 Unauthorized/)
  assert.match(summary, /https:\/\/api\.example\.com\/v1\/chat/)
  assert.doesNotMatch(summary, /supersecret/)
  assert.doesNotMatch(summary, /org=lab/)
  assert.doesNotMatch(summary, /eyJhbGci/)
  assert.doesNotMatch(summary, /tok_abc123/)
  assert.doesNotMatch(summary, /sk-proj-secretkey999/)
  assert.doesNotMatch(summary, /TCPConnectWrap/)
  assert.doesNotMatch(summary, /[\r\n]/)
  assert.ok(summary.length <= 160)
})

test('summarizeSpecialistRuntimeError clamps long operational messages to <= 160 chars and stays idempotent', () => {
  const longHead = `ECONNREFUSED: ${'x'.repeat(250)}`
  const headSummary = summarizeSpecialistRuntimeError(longHead)
  assert.ok(headSummary)
  assert.ok(headSummary.length <= 160)
  assert.ok(headSummary.startsWith('ECONNREFUSED:'))
  assert.equal(summarizeSpecialistRuntimeError(headSummary), headSummary)

  const longTail = `${'upstream proxy wrapper detail '.repeat(8)}connect ECONNREFUSED 127.0.0.1:8080`
  const tailSummary = summarizeSpecialistRuntimeError(longTail)
  assert.ok(tailSummary)
  assert.ok(tailSummary.length <= 160)
  assert.match(tailSummary, /ECONNREFUSED/)
  assert.equal(summarizeSpecialistRuntimeError(tailSummary), tailSummary)
})

test('summarizeSpecialistRuntimeError rejects empty strings, arbitrary prose, and scientific counts', () => {
  const rejected = [
    undefined,
    '',
    '   \n  ',
    'INTERNAL_DIFFERENTIAL_TABLE_ROW',
    'stderr:\nINTERMEDIATE_TABLE_DO_NOT_FORWARD',
    'The differential expression analysis found 42 significant genes in treated samples.',
    '500 genes were upregulated with padj < 0.05 in the treated cohort.',
    '404 samples failed QC and were excluded from downstream clustering.',
    '401 cells remained after mitochondrial filtering.',
    'gene_id\tlog2fc\nTP53\t2.4',
    '| Gene | log2FC |',
    '<phi_agent_result>{"status":"completed"}</phi_agent_result>'
  ]

  for (const input of rejected) {
    assert.equal(
      summarizeSpecialistRuntimeError(input),
      undefined,
      `expected non-operational text to be rejected: ${String(input)}`
    )
  }
})

test('failedResearchReport surfaces safe runtime diagnostics and round-trips through readScientificHandoff', () => {
  const generic = failedResearchReport(QUESTION, false)
  assert.equal(generic.status, 'failed')
  assert.equal(generic.structured, false)
  assert.deepEqual(JSON.parse(generic.text), {
    originalQuestion: QUESTION,
    status: 'failed',
    missingInputs: [],
    answer: 'The specialist failed before a scientific answer could be returned.'
  })
  assert.deepEqual(readScientificHandoff(generic.text, QUESTION, 'failed'), generic)

  const withDiagnostic = failedResearchReport(
    QUESTION,
    false,
    'fetch failed: connect ECONNREFUSED 127.0.0.1:8080'
  )
  assert.equal(withDiagnostic.status, 'failed')
  assert.equal(withDiagnostic.structured, false)
  assert.deepEqual(JSON.parse(withDiagnostic.text), {
    originalQuestion: QUESTION,
    status: 'failed',
    missingInputs: [],
    answer:
      'Runtime failure before a scientific answer could be returned: fetch failed: connect ECONNREFUSED 127.0.0.1:8080'
  })
  assert.deepEqual(readScientificHandoff(withDiagnostic.text, QUESTION, 'failed'), withDiagnostic)

  // Arbitrary non-operational prose passed as diagnosticReason is dropped.
  const unsafe = failedResearchReport(QUESTION, false, 'TP53 is upregulated 5-fold in cohort A')
  assert.equal(unsafe.text, generic.text)

  // Cancelled runs stay cancelled even if an error message is passed.
  const cancelled = failedResearchReport(QUESTION, true, 'ECONNREFUSED 127.0.0.1:8080')
  assert.deepEqual(JSON.parse(cancelled.text), {
    originalQuestion: QUESTION,
    status: 'failed',
    missingInputs: [],
    answer: 'The specialist was cancelled before a scientific answer could be returned.'
  })
  assert.deepEqual(readScientificHandoff(cancelled.text, QUESTION, 'failed'), cancelled)

  // Tampered stored runtime failure with non-operational text is rejected on replay.
  const tampered = JSON.stringify({
    originalQuestion: QUESTION,
    status: 'failed',
    missingInputs: [],
    answer:
      'Runtime failure before a scientific answer could be returned: TP53 is upregulated 5-fold'
  })
  const replayedTampered = readScientificHandoff(tampered, QUESTION, 'failed')
  assert.equal(replayedTampered.status, 'partial')
  assert.doesNotMatch(replayedTampered.text, /TP53/)
})

test('AgentRunRegistry surfaces sanitized transport/timeout errors in failed research reports without leaking secrets or arbitrary text', async () => {
  const registry = new AgentRunRegistry()

  // 1. Transport error with Error.cause chain + secret redaction
  const connErr = new TypeError('fetch failed', {
    cause: Object.assign(
      new Error('connect ECONNREFUSED 127.0.0.1:11434?api_key=leak123 Bearer secretTok'),
      { code: 'ECONNREFUSED' }
    )
  })
  const transportRun = await (
    await registry.start({
      agent: 'Wrapper',
      background: false,
      researchQuestion: QUESTION,
      task: 'Run differential expression wrapper',
      runner: async () => {
        throw connErr
      }
    })
  ).done

  assert.equal(transportRun.state, 'error')
  assert.equal(transportRun.reportStatus, 'failed')
  assert.equal(transportRun.report, transportRun.error)
  const parsedTransport = JSON.parse(transportRun.report!) as Record<string, unknown>
  assert.equal(parsedTransport.originalQuestion, QUESTION)
  assert.equal(parsedTransport.status, 'failed')
  assert.match(String(parsedTransport.answer), /^Runtime failure before a scientific answer/)
  assert.match(String(parsedTransport.answer), /ECONNREFUSED/)
  assert.doesNotMatch(transportRun.report!, /leak123|secretTok/)

  // 2. Timeout error surfaces clearly
  const timeoutRun = await (
    await registry.start({
      agent: 'General',
      background: false,
      researchQuestion: QUESTION,
      task: 'Summarize outputs',
      runner: async () => {
        throw new AgentTimeoutError('General', 600_000)
      }
    })
  ).done

  assert.equal(timeoutRun.state, 'error')
  assert.match(String(JSON.parse(timeoutRun.report!).answer), /timed out after 10 minute/i)

  // 3. Non-operational failure text never leaks
  const opaqueRun = await (
    await registry.start({
      agent: 'Wrapper',
      background: false,
      researchQuestion: QUESTION,
      task: 'Inspect table',
      runner: async () => {
        throw new Error('SECRET_GENE_TABLE_ROW_42')
      }
    })
  ).done

  assert.equal(opaqueRun.state, 'error')
  assert.doesNotMatch(JSON.stringify(opaqueRun), /SECRET_GENE_TABLE_ROW_42/)
  assert.equal(
    JSON.parse(opaqueRun.report!).answer,
    'The specialist failed before a scientific answer could be returned.'
  )
})

test('plan pause and step evidence preserve safe runtime failure diagnostics while stripping unsafe stderr', () => {
  const runtimeError = failedResearchReport(QUESTION, false, 'HTTP 503 Service Unavailable').text

  const evidenceFromCanonical = scientificStepEvidence({ error: runtimeError }, QUESTION)
  assert.equal(evidenceFromCanonical.error, runtimeError)

  const evidenceFromRawTransport = scientificStepEvidence(
    { error: 'HTTP 503 Service Unavailable' },
    QUESTION
  )
  assert.equal(evidenceFromRawTransport.error, runtimeError)

  const evidenceFromRawStderr = scientificStepEvidence(
    { error: 'stderr:\nRAW_TABLE_SECRET_DO_NOT_LEAK' },
    QUESTION
  )
  assert.equal(evidenceFromRawStderr.error, failedResearchReport(QUESTION, false).text)
  assert.doesNotMatch(evidenceFromRawStderr.error!, /RAW_TABLE_SECRET_DO_NOT_LEAK/)

  const state = createPlanRunState({
    id: 'plan-1',
    sessionId: 'sess-1',
    now: '2026-12-02T00:00:00Z',
    spec: {
      version: 2,
      goal: QUESTION,
      researchQuestion: QUESTION,
      steps: [
        {
          id: 'step-1',
          title: 'Run DE',
          instructions: 'Run DE analysis',
          acceptance: 'DE table produced',
          dependsOn: []
        }
      ]
    }
  })
  state.status = 'paused'
  state.pause = {
    reason: 'step_failed',
    stepId: 'step-1'
  }
  state.steps['step-1'] = { status: 'failed', attempts: 1, error: runtimeError }

  const paused = researchPlanPause(state)
  assert.ok(paused)
  assert.equal(paused.error, runtimeError)
})

test('rewriteReadOffsetInput translates legacy offset/limit into OMP inline path selectors', () => {
  assert.deepEqual(rewriteReadOffsetInput({ path: 'src/app.ts', offset: 340, limit: 20 }), {
    path: 'src/app.ts:340-359'
  })
  assert.deepEqual(rewriteReadOffsetInput({ path: 'src/app.ts', offset: 340 }), {
    path: 'src/app.ts:340-'
  })
  assert.deepEqual(rewriteReadOffsetInput({ path: 'src/app.ts', limit: 25 }), {
    path: 'src/app.ts:1-25'
  })
  assert.deepEqual(rewriteReadOffsetInput({ path: 'C:\\work\\methods.md', offset: 10, limit: 5 }), {
    path: 'C:\\work\\methods.md:10-14'
  })
  assert.deepEqual(
    rewriteReadOffsetInput({ path: 'https://example.com/report.txt', offset: 50, limit: 10 }),
    { path: 'https://example.com/report.txt:50-59' }
  )
})

test('rewriteReadOffsetInput preserves existing selectors, sel, queries, multi-paths, and rejects invalid bounds', () => {
  const untouched = [
    { path: 'src/app.ts' },
    { path: 'src/app.ts:10-20', offset: 50, limit: 10 },
    { path: 'src/app.ts:50-', offset: 10 },
    { path: 'src/app.ts:50+10', offset: 10 },
    { path: 'src/app.ts:-20', offset: 10 },
    { path: 'src/app.ts:raw', offset: 10 },
    { path: 'a:10-20', offset: 5 },
    { path: 'src/app.ts', sel: 'L10-L20', offset: 50, limit: 10 },
    { path: 'data.json?q=.items', offset: 10, limit: 20 },
    { path: 'a.ts; b.ts', offset: 10, limit: 20 },
    { path: 'src/app.ts', offset: 0, limit: 10 },
    { path: 'src/app.ts', offset: -5, limit: 10 },
    { path: 'src/app.ts', offset: 1.5, limit: 10 },
    { path: 'src/app.ts', offset: '10', limit: 10 },
    { path: 'src/app.ts', offset: 10, limit: 0 },
    { path: 'src/app.ts', offset: 10, limit: Number.NaN },
    { path: '   ', offset: 10, limit: 20 },
    null,
    'src/app.ts'
  ]

  for (const input of untouched) {
    assert.equal(rewriteReadOffsetInput(input), undefined)
  }
})

test('createReadOffsetCompatExtension hooks tool_call for read only', () => {
  type Handler = (event: { toolName: string; input: unknown }) => unknown
  let registeredEvent = ''
  let handler: Handler | undefined

  const extension = createReadOffsetCompatExtension()
  extension({
    on(eventName: string, fn: Handler) {
      registeredEvent = eventName
      handler = fn
    }
  } as never)

  assert.equal(registeredEvent, 'tool_call')
  assert.ok(handler)

  assert.deepEqual(
    handler({ toolName: 'read', input: { path: 'methods.md', offset: 20, limit: 30 } }),
    {
      input: { path: 'methods.md:20-49' }
    }
  )
  assert.equal(
    handler({ toolName: 'bash', input: { path: 'methods.md', offset: 20, limit: 30 } }),
    undefined
  )
  assert.equal(handler({ toolName: 'read', input: { path: 'methods.md' } }), undefined)
})

test('failedResearchReport maps trusted cancelActor values deterministically and preserves default copy', () => {
  const expected: Array<[AgentRunCancelActor | undefined, string]> = [
    [undefined, 'The specialist was cancelled before a scientific answer could be returned.'],
    [
      'user',
      'The specialist was cancelled by the user before a scientific answer could be returned.'
    ],
    [
      'main_agent',
      'The specialist was cancelled by the main agent before a scientific answer could be returned.'
    ],
    [
      'session_abort',
      'The specialist was cancelled because the parent session stopped before a scientific answer could be returned.'
    ],
    [
      'session_dispose',
      'The specialist was cancelled because the parent session stopped before a scientific answer could be returned.'
    ],
    [
      'parent_signal',
      'The specialist was cancelled because the parent session stopped before a scientific answer could be returned.'
    ]
  ]

  for (const [actor, answer] of expected) {
    const report = failedResearchReport(QUESTION, true, undefined, actor)
    assert.deepEqual(JSON.parse(report.text), {
      originalQuestion: QUESTION,
      status: 'failed',
      missingInputs: [],
      answer
    })
    assert.deepEqual(readScientificHandoff(report.text, QUESTION, 'failed'), report)
  }

  // Untrusted runtime values fall back to the default cancellation message.
  const untrusted = failedResearchReport(
    QUESTION,
    true,
    undefined,
    'injected prose' as unknown as AgentRunCancelActor
  )
  assert.equal(
    JSON.parse(untrusted.text).answer,
    'The specialist was cancelled before a scientific answer could be returned.'
  )
})

test('AgentRunRegistry attributes cancelled research handoffs by cancelActor without leaking cancelReason', async () => {
  const registry = new AgentRunRegistry()
  const startResearch = (signal?: AbortSignal): ReturnType<AgentRunRegistry['launch']> =>
    registry.launch({
      agent: 'Wrapper',
      background: !signal,
      researchQuestion: QUESTION,
      task: 'Run differential expression analysis',
      ...(signal ? { signal } : {}),
      runner: async ({ signal: runSignal }) =>
        await new Promise((_, reject) => {
          runSignal?.addEventListener('abort', () => reject(new AgentCancelledError('Wrapper')), {
            once: true
          })
        })
    })

  const byUser = startResearch()
  registry.stop(byUser.id, { actor: 'user', reason: 'SECRET_REASON_DO_NOT_INJECT' })
  const userSnap = await byUser.done
  assert.equal(userSnap.cancelActor, 'user')
  assert.equal(userSnap.cancelReason, 'SECRET_REASON_DO_NOT_INJECT')
  assert.equal(
    JSON.parse(userSnap.report!).answer,
    'The specialist was cancelled by the user before a scientific answer could be returned.'
  )
  assert.doesNotMatch(userSnap.report!, /SECRET_REASON_DO_NOT_INJECT/)

  const byMain = startResearch()
  registry.stop(byMain.id, { actor: 'main_agent', reason: 'superseded' })
  const mainSnap = await byMain.done
  assert.equal(
    JSON.parse(mainSnap.report!).answer,
    'The specialist was cancelled by the main agent before a scientific answer could be returned.'
  )

  const ac = new AbortController()
  const byParent = startResearch(ac.signal)
  ac.abort()
  const parentSnap = await byParent.done
  assert.equal(parentSnap.cancelActor, 'parent_signal')
  assert.equal(
    JSON.parse(parentSnap.report!).answer,
    'The specialist was cancelled because the parent session stopped before a scientific answer could be returned.'
  )

  const unattributed = startResearch()
  await controlAgentRun(registry, 'stop', { runId: unattributed.id })
  const unattributedSnap = await unattributed.done
  assert.equal(unattributedSnap.cancelActor, undefined)
  assert.equal(
    JSON.parse(unattributedSnap.report!).answer,
    'The specialist was cancelled before a scientific answer could be returned.'
  )
})

test('summarizeSpecialistRuntimeError and AgentRunRegistry surface remote/local environment binding errors', async () => {
  const envErrors = [
    'Environment binding failed: Remote env_request does not yet support base environments with pip dependencies.',
    'Environment binding failed: 用户取消了远程环境 plugin:bulk-rna-seq 的构建。',
    'Environment binding failed: Open Settings → Remote Hosts and select “Install micromamba”.',
    'Remote environment plugin:bulk-rna-seq has not been created. Call env_request first.',
    'environment plugin:bulk-rna-seq is not ready; aborted',
    'environments.bindSession returned an unexpected result'
  ]
  for (const input of envErrors) {
    const summary = summarizeSpecialistRuntimeError(input)
    assert.ok(summary, `expected environment error to be recognized: ${input}`)
    assert.equal(summarizeSpecialistRuntimeError(summary), summary)
  }

  const registry = new AgentRunRegistry()
  const handle = registry.launch({
    agent: 'BulkRnaSeq',
    background: false,
    researchQuestion: QUESTION,
    task: 'Run DESeq2 on cervical spinal cord counts',
    runner: async () => {
      throw new Error(
        'Environment binding failed: Remote env_request does not yet support base environments with pip dependencies.'
      )
    }
  })
  const snapshot = await handle.done
  assert.equal(snapshot.state, 'error')
  const parsed = JSON.parse(snapshot.error!) as { answer: string }
  assert.match(parsed.answer, /Environment binding failed: Remote env_request does not yet support/)

  // Retrying the same specialist injects clean prose failure memory (never raw JSON or dropped diagnostic).
  let retriedTask = ''
  const retryHandle = registry.launch({
    agent: 'BulkRnaSeq',
    background: false,
    researchQuestion: QUESTION,
    task: 'Retry DESeq2 on cervical spinal cord counts',
    runner: async ({ task }) => {
      retriedTask = task
      throw new Error('Environment binding failed: second attempt')
    }
  })
  await retryHandle.done
  assert.match(retriedTask, /Prior failed attempts by BulkRnaSeq/)
  assert.match(
    retriedTask,
    /Environment binding failed: Remote env_request does not yet support base environments with pip dependencies\./
  )
  assert.doesNotMatch(retriedTask, /\{"originalQuestion":/)
})

test('createAgentRunner + AgentRunRegistry preserve closed-enum gateway providerError diagnostics in failed research reports', async () => {
  const { createAgentRunner } = await import('../src/main/agent/agents/runner')
  const registry = new AgentRunRegistry()
  const runner = createAgentRunner({
    agent: 'BulkRnaSeq',
    createSession: async () => ({
      subscribe: () => () => undefined,
      prompt: async () => undefined,
      abort: async () => undefined,
      dispose: () => undefined,
      getLastAssistantMessage: () => ({
        stopReason: 'error',
        errorMessage: 'Model request failed',
        providerError: {
          kind: 'billing',
          provider: 'openai',
          model: 'gpt-5',
          httpStatus: 402
        }
      })
    })
  })

  const snapshot = await registry.launch({
    agent: 'BulkRnaSeq',
    background: false,
    researchQuestion: QUESTION,
    task: 'Run DESeq2 analysis',
    runner
  }).done

  assert.equal(snapshot.state, 'error')
  const parsed = JSON.parse(snapshot.error!) as { answer: string }
  assert.equal(
    parsed.answer,
    'Runtime failure before a scientific answer could be returned: Model request failed: insufficient balance or quota (HTTP 402)'
  )
})
