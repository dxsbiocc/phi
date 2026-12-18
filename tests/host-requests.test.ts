import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createAgentInteractionRequest,
  type AgentInteractionPromptRun,
  type AgentInteractionRequestDeps
} from '../src/main/agent/host-requests/agent-interaction-request'
import {
  createDeliverablesPresentation,
  type DeliverablesPresentationDeps,
  type DeliverablesPromptRun
} from '../src/main/agent/host-requests/deliverables-presentation'
import {
  createHostConfirmations,
  type HostConfirmationDeps,
  type HostConfirmationPromptRun
} from '../src/main/agent/host-requests/host-confirmations'
import {
  createPlanReviewRequest,
  type PlanReviewPromptRun,
  type PlanReviewRequestDeps
} from '../src/main/agent/host-requests/plan-review-request'
import {
  BUILD_NOW,
  confirmedEnvironmentBuild
} from '../src/main/agent/content/environment-build-prompt'

function optionalStringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function deliverablesFixture(): {
  deps: DeliverablesPresentationDeps<Record<string, unknown>>
  run: DeliverablesPromptRun
  events: Array<Record<string, unknown>>
  broadcasts: Array<Record<string, unknown>>
  setRun(value: DeliverablesPromptRun | null): void
  setRemoteAnchor(value: boolean): void
  setRemoteOwned(value: boolean): void
  setBinding(value: string): void
  setManifest(
    value: ReturnType<DeliverablesPresentationDeps<unknown>['sessions']['findById']>
  ): void
  setProject(value: ReturnType<DeliverablesPresentationDeps<unknown>['projects']['getById']>): void
  setRemoteValidation(
    value: DeliverablesPresentationDeps<Record<string, unknown>>['files']['validateRemote']
  ): void
} {
  const run: DeliverablesPromptRun = {
    phiSessionId: 'phi-1',
    runId: 'run-1',
    cwd: '/workspace',
    projectId: 'project-1',
    cancelled: false
  }
  let activeRun: DeliverablesPromptRun | null = run
  let remoteAnchor = false
  let remoteOwned = false
  let binding = 'binding-1'
  let manifest: ReturnType<DeliverablesPresentationDeps<unknown>['sessions']['findById']> = {
    projectId: 'project-1',
    projectLocation: {
      kind: 'local'
    }
  }
  let project: ReturnType<DeliverablesPresentationDeps<unknown>['projects']['getById']> = {
    location: { kind: 'local' }
  }
  let validateRemote: DeliverablesPresentationDeps<
    Record<string, unknown>
  >['files']['validateRemote'] = async (_identity, value) => ({
    files: value as never,
    rejected: []
  })
  const events: Array<Record<string, unknown>> = []
  const broadcasts: Array<Record<string, unknown>> = []
  const deps: DeliverablesPresentationDeps<Record<string, unknown>> = {
    agentDir: '/agent',
    fields: { optionalStringField },
    runs: { findByRuntimeSessionId: () => activeRun },
    sessions: { findById: () => manifest },
    projects: { getById: () => project },
    remote: {
      isProjectAnchorPath: () => remoteAnchor,
      ownsRuntimeSession: () => remoteOwned,
      bindingKey: () => binding
    },
    files: {
      validateLocal: async (_cwd, value) => ({ files: value as never, rejected: [] }),
      validateRemote: (...args) => validateRemote(...args),
      statSize: () => 17
    },
    timeline: {
      append: (_sessionId, event) => {
        const stored = { ...event, sequence: events.length + 1 }
        events.push(stored)
        return stored
      },
      broadcast: (_sessionId, event) => broadcasts.push(event)
    }
  }
  return {
    deps,
    run,
    events,
    broadcasts,
    setRun: (value) => {
      activeRun = value
    },
    setRemoteAnchor: (value) => {
      remoteAnchor = value
    },
    setRemoteOwned: (value) => {
      remoteOwned = value
    },
    setBinding: (value) => {
      binding = value
    },
    setManifest: (value) => {
      manifest = value
    },
    setProject: (value) => {
      project = value
    },
    setRemoteValidation: (value) => {
      validateRemote = value
    }
  }
}

test('deliverables reject malformed requests and unavailable runs before inspecting files', async () => {
  const fixture = deliverablesFixture()
  const handlers = createDeliverablesPresentation(fixture.deps)
  await assert.rejects(handlers.handlePresentFilesRequest({}), /Invalid file delivery request/)
  await assert.rejects(
    handlers.handlePresentFilesRequest({
      runtimeSessionId: 'runtime-1',
      toolCallId: 'x'.repeat(201)
    }),
    /Invalid file delivery request/
  )
  fixture.setRun(null)
  await assert.rejects(
    handlers.handlePresentFilesRequest({ runtimeSessionId: 'runtime-1', toolCallId: 'call-1' }),
    /No active conversation/
  )
  fixture.setRun({ ...fixture.run, cancelled: true })
  await assert.rejects(
    handlers.handlePresentFilesRequest({ runtimeSessionId: 'runtime-1', toolCallId: 'call-1' }),
    /No active conversation/
  )
})

test('deliverables reject every incomplete remote project identity', async () => {
  for (const field of [
    'projectId',
    'manifestProject',
    'manifestLocation',
    'projectLocation',
    'hostProfile',
    'remoteRoot',
    'canonicalRoot'
  ] as const) {
    const fixture = deliverablesFixture()
    fixture.setRemoteAnchor(true)
    const manifest = {
      projectId: 'project-1',
      projectLocation: {
        kind: 'ssh',
        hostProfileId: 'host-1',
        remoteRoot: '/remote',
        canonicalRoot: '/canonical'
      }
    }
    const project = {
      location: {
        kind: 'ssh',
        hostProfileId: 'host-1',
        remoteRoot: '/remote',
        canonicalRoot: '/canonical'
      }
    }
    fixture.setManifest(manifest)
    fixture.setProject(project)
    if (field === 'projectId') delete fixture.run.projectId
    if (field === 'manifestProject') manifest.projectId = 'different'
    if (field === 'manifestLocation') manifest.projectLocation.kind = 'local'
    if (field === 'projectLocation') project.location.kind = 'local'
    if (field === 'hostProfile') manifest.projectLocation.hostProfileId = 'host-2'
    if (field === 'remoteRoot') manifest.projectLocation.remoteRoot = '/other'
    if (field === 'canonicalRoot') manifest.projectLocation.canonicalRoot = '/other'
    const handlers = createDeliverablesPresentation(fixture.deps)
    assert.throws(
      () =>
        handlers.presentScriptArtifacts({
          runtimeSessionId: 'runtime-1',
          toolCallId: 'call-1',
          artifacts: [],
          envId: 'env-1'
        }),
      /Remote project identity is unavailable/
    )
  }
})

test('deliverables preserve remote inspection and commit ordering', async () => {
  const fixture = deliverablesFixture()
  fixture.setRemoteAnchor(true)
  fixture.setManifest({
    projectId: 'project-1',
    projectLocation: {
      kind: 'ssh',
      hostProfileId: 'host-1',
      remoteRoot: '/remote',
      canonicalRoot: '/canonical'
    }
  })
  fixture.setProject({
    location: {
      kind: 'ssh',
      hostProfileId: 'host-1',
      remoteRoot: '/remote',
      canonicalRoot: '/canonical'
    }
  })
  const calls: string[] = []
  fixture.deps.remote.bindingKey = () => {
    calls.push('binding')
    return 'binding-1'
  }
  fixture.setRemoteValidation(async () => {
    calls.push('inspect')
    return {
      files: [{ path: 'ssh://host/report.txt', displayPath: 'report.txt', bytes: 7 }],
      rejected: []
    }
  })
  const append = fixture.deps.timeline.append
  fixture.deps.timeline.append = (sessionId, event) => {
    calls.push('append')
    return append(sessionId, event)
  }
  const broadcast = fixture.deps.timeline.broadcast
  fixture.deps.timeline.broadcast = (sessionId, event) => {
    calls.push('broadcast')
    broadcast(sessionId, event)
  }
  await createDeliverablesPresentation(fixture.deps).handlePresentFilesRequest({
    runtimeSessionId: 'runtime-1',
    toolCallId: 'call-1',
    files: [{ path: 'report.txt' }]
  })
  assert.deepEqual(calls, ['binding', 'inspect', 'binding', 'append', 'broadcast'])
})

test('deliverables do not inspect or commit after abort or run replacement', async () => {
  const aborted = deliverablesFixture()
  let inspected = false
  aborted.deps.files.validateLocal = async () => {
    inspected = true
    return { files: [], rejected: [] }
  }
  const controller = new AbortController()
  controller.abort(new Error('stopped'))
  await assert.rejects(
    createDeliverablesPresentation(aborted.deps).handlePresentFilesRequest(
      { runtimeSessionId: 'runtime-1', toolCallId: 'call-1', files: [] },
      { signal: controller.signal }
    ),
    /stopped/
  )
  assert.equal(inspected, false)

  const replaced = deliverablesFixture()
  replaced.deps.files.validateLocal = async () => {
    replaced.setRun({ ...replaced.run })
    return {
      files: [{ path: '/workspace/report.txt', displayPath: 'report.txt', bytes: 7 }],
      rejected: []
    }
  }
  await assert.rejects(
    createDeliverablesPresentation(replaced.deps).handlePresentFilesRequest({
      runtimeSessionId: 'runtime-1',
      toolCallId: 'call-1',
      files: []
    }),
    /binding changed during inspection/
  )
  assert.deepEqual(replaced.events, [])
})

test('deliverables enforce routed origin, call, and signal bindings', async () => {
  const fixture = deliverablesFixture()
  fixture.setRemoteOwned(true)
  const present = createDeliverablesPresentation(fixture.deps).handlePresentFilesRequest
  const request = { runtimeSessionId: 'runtime-1', toolCallId: 'call-1', files: [] }
  await assert.rejects(
    present(request, { originSessionId: 'other', toolCallId: 'call-1' }),
    /origin\/call binding differs/
  )
  await assert.rejects(
    present(request, { originSessionId: 'runtime-1', toolCallId: 'other' }),
    /origin\/call binding differs/
  )
  await assert.rejects(
    present(request, { originSessionId: 'runtime-1', toolCallId: 'call-1' }),
    /origin\/call binding differs/
  )
})

test('deliverables recheck the remote binding after the awaited inspection', async () => {
  const fixture = deliverablesFixture()
  fixture.setRemoteAnchor(true)
  fixture.setManifest({
    projectId: 'project-1',
    projectLocation: {
      kind: 'ssh',
      hostProfileId: 'host-1',
      remoteRoot: '/remote',
      canonicalRoot: '/canonical'
    }
  })
  fixture.setProject({
    location: {
      kind: 'ssh',
      hostProfileId: 'host-1',
      remoteRoot: '/remote',
      canonicalRoot: '/canonical'
    }
  })
  fixture.setRemoteValidation(async () => {
    fixture.setBinding('binding-2')
    return {
      files: [{ path: 'ssh://host/report.txt', displayPath: 'report.txt', bytes: 7 }],
      rejected: []
    }
  })
  const present = createDeliverablesPresentation(fixture.deps).handlePresentFilesRequest
  await assert.rejects(
    present({ runtimeSessionId: 'runtime-1', toolCallId: 'call-1', files: [] }),
    /binding changed during inspection/
  )
  assert.deepEqual(fixture.events, [])
})

test('deliverables record validated files in bounded batches and project script artifacts', async () => {
  const fixture = deliverablesFixture()
  const handlers = createDeliverablesPresentation(fixture.deps)
  const files = Array.from({ length: 5 }, (_, index) => ({
    path: `/workspace/${index}.txt`,
    displayPath: `${index}.txt`,
    bytes: index
  }))
  assert.deepEqual(
    await handlers.handlePresentFilesRequest({
      runtimeSessionId: 'runtime-1',
      toolCallId: 'call-1',
      files
    }),
    { files, rejected: [] }
  )
  handlers.presentScriptArtifacts({
    runtimeSessionId: 'runtime-1',
    toolCallId: 'call-2',
    envId: 'env-1',
    artifacts: [
      {
        ok: true,
        path: '/workspace/chart.svg',
        relativePath: 'chart.svg',
        descriptor: {
          contractVersion: '1',
          kind: 'figure',
          file: 'chart.svg',
          mediaType: 'image/svg+xml',
          title: 'Chart',
          provenance: { createdAt: '2026-10-23T00:00:00.000Z', tool: 'plot' }
        }
      }
    ]
  })
  assert.deepEqual(
    fixture.events.map((event) => (event.files as unknown[]).length),
    [4, 1, 1]
  )
  assert.deepEqual(fixture.broadcasts, fixture.events)
  assert.deepEqual((fixture.events[2].files as unknown[])[0], {
    path: '/workspace/chart.svg',
    displayPath: 'chart.svg',
    bytes: 17,
    description: 'Chart',
    artifact: { kind: 'figure', title: 'Chart', envId: 'env-1' }
  })
})

test('prompt fallback only inspects explicitly declared paths without an existing receipt', async () => {
  const fixture = deliverablesFixture()
  const calls: unknown[] = []
  fixture.deps.files.validateLocal = async (_cwd, value) => {
    calls.push(value)
    const files = (value as { path: string }[]).map(({ path }) => ({
      path: '/workspace/' + path,
      displayPath: path,
      bytes: 7
    }))
    return { files, rejected: [] }
  }
  const handlers = createDeliverablesPresentation(fixture.deps)
  await handlers.handlePresentFilesRequest({
    runtimeSessionId: 'runtime-1',
    toolCallId: 'present',
    files: [{ path: 'report.txt' }]
  })
  const signal = new AbortController().signal
  await handlers.finalizePromptDeliverables(
    fixture.run,
    'runtime-1',
    ['report.txt', './report.txt', '/workspace/report.txt'],
    signal
  )
  await handlers.finalizePromptDeliverables(
    fixture.run,
    'runtime-1',
    ['report.txt', 'result.tsv'],
    signal
  )
  assert.deepEqual(calls, [[{ path: 'report.txt' }], [{ path: 'result.tsv' }]])
  assert.deepEqual(
    fixture.events.map((event) => event.toolCallId),
    ['present', 'auto-deliverables']
  )
})

test('automatic plan summary cannot deliver the same final file twice', async () => {
  const fixture = deliverablesFixture()
  fixture.run.priorPresentedDeliverables = new Set(['report.txt'])
  let inspections = 0
  fixture.deps.files.validateLocal = async (_cwd, value) => {
    inspections += 1
    return {
      files: (value as { path: string }[]).map(({ path }) => ({
        path: '/workspace/' + path,
        displayPath: path,
        bytes: 1
      })),
      rejected: []
    }
  }
  const handlers = createDeliverablesPresentation(fixture.deps)
  const signal = new AbortController().signal
  await handlers.finalizePromptDeliverables(fixture.run, 'runtime-1', ['report.txt'], signal)
  assert.equal(inspections, 0)
  await handlers.handlePresentFilesRequest({
    runtimeSessionId: 'runtime-1',
    toolCallId: 'repeat',
    files: [{ path: 'report.txt' }, { path: 'additional.txt' }]
  })
  assert.equal(inspections, 1)
  assert.deepEqual(
    fixture.events.map((event) => event.files),
    [[{ path: '/workspace/additional.txt', displayPath: 'additional.txt', bytes: 1 }]]
  )
})

test('completed plans deliver approved paths without an active prompt, skipping durable prior receipts', async () => {
  const fixture = deliverablesFixture()
  fixture.setRun(null)
  fixture.setManifest({
    cwd: '/workspace',
    cwdRealPath: '/workspace',
    projectId: 'project-1',
    projectLocation: { kind: 'local', realPath: '/workspace' }
  })
  const calls: unknown[] = []
  fixture.deps.files.validateLocal = async (cwd, value, _signal, root) => {
    calls.push({ cwd, value, root })
    return {
      files: [
        { path: '/workspace/results/final.tsv', displayPath: 'results/final.tsv', bytes: 23 }
      ],
      rejected: [{ path: 'missing.pdf', reason: 'File does not exist' }]
    }
  }
  const handlers = createDeliverablesPresentation(fixture.deps)
  const result = await handlers.presentCompletedPlan(
    'phi-1',
    'plan-1',
    ['prior.txt', 'results/final.tsv', 'missing.pdf'],
    ['prior.txt']
  )
  assert.deepEqual(calls, [
    {
      cwd: '/workspace',
      value: [{ path: 'results/final.tsv' }, { path: 'missing.pdf' }],
      root: '/workspace'
    }
  ])
  assert.equal(result.files.length, 1)
  assert.equal(result.rejected.length, 1)
  assert.equal(fixture.events[0]?.runId, 'plan-1')
  assert.equal(fixture.events[0]?.toolCallId, 'plan-deliverables')
  assert.deepEqual(fixture.broadcasts, fixture.events)
})

test('completed plan rejects a relocated project before recording any files', async () => {
  const fixture = deliverablesFixture()
  fixture.setRun(null)
  fixture.setManifest({
    cwd: '/workspace',
    cwdRealPath: '/workspace',
    projectId: 'project-1',
    projectLocation: { kind: 'local', realPath: '/workspace' }
  })
  fixture.deps.files.validateLocal = async () => {
    fixture.setProject({ location: { kind: 'local', realPath: '/elsewhere' } })
    return {
      files: [{ path: '/workspace/report.txt', displayPath: 'report.txt', bytes: 1 }],
      rejected: []
    }
  }
  await assert.rejects(
    createDeliverablesPresentation(fixture.deps).presentCompletedPlan('phi-1', 'plan-1', [
      'report.txt'
    ]),
    /binding changed/
  )
  assert.deepEqual(fixture.events, [])
})

function interactionRun(): AgentInteractionPromptRun {
  return {
    phiSessionId: 'phi-1',
    runId: 'run-1',
    cwd: '/workspace',
    projectId: 'project-1',
    sessionGeneration: 3,
    cancelled: false
  }
}

function interactionFixture(): {
  deps: AgentInteractionRequestDeps
  calls: string[]
  run: AgentInteractionPromptRun
  setRun(value: AgentInteractionPromptRun | null): void
  setResponse(value: Record<string, unknown>): void
  setWindowAvailable(value: boolean): void
} {
  const run = interactionRun()
  let activeRun: AgentInteractionPromptRun | null = run
  let response: Record<string, unknown> = { answers: [] }
  let windowAvailable = true
  const calls: string[] = []
  return {
    run,
    calls,
    deps: {
      fields: { optionalStringField },
      runs: { findByRuntimeSessionId: () => activeRun },
      projects: {
        getById: () => ({ name: 'Research', location: { kind: 'local' } }),
        getByCwd: () => undefined
      },
      renderer: {
        getActiveWindow: () => (windowAvailable ? ({} as never) : null),
        waitForResponse: async (request, window) => {
          calls.push(`wait:${request.cwd}${window ? '' : ' (no window)'}`)
          return response as never
        }
      },
      state: {
        createId: () => 'interaction-1',
        sessionPath: (sessionId) => `phi-session:${sessionId}`,
        markNeedsInput: () => calls.push('requested'),
        markInputCancelled: () => calls.push('cancelled'),
        markInputAnswered: () => calls.push('answered'),
        notifySessionChanged: () => calls.push('notified')
      }
    },
    setRun: (value) => {
      activeRun = value
    },
    setResponse: (value) => {
      response = value
    },
    setWindowAvailable: (value) => {
      windowAvailable = value
    }
  }
}

const validInteractionRequest = {
  runtimeSessionId: 'runtime-1',
  questions: [
    {
      header: 'Scope',
      question: 'Which scope?',
      options: [{ label: 'Project', description: 'Use this project', preview: ' /workspace ' }],
      multiSelect: true
    }
  ]
}

test('agent interaction rejects malformed questions and unavailable run bindings', async () => {
  const fixture = interactionFixture()
  const request = createAgentInteractionRequest(fixture.deps)
  await assert.rejects(request({ runtimeSessionId: 'runtime-1', questions: [] }), /Invalid/)
  fixture.setRun(null)
  await assert.rejects(request(validInteractionRequest), /No active run/)
  fixture.setRun({ ...fixture.run, cancelled: true })
  await assert.rejects(request(validInteractionRequest), /No active run/)
  fixture.setRun(fixture.run)
  await assert.rejects(
    request(validInteractionRequest, { originSessionId: 'other' }),
    /No active run/
  )
})

test('agent interaction waits for a window instead of failing when none is open', async () => {
  const fixture = interactionFixture()
  fixture.setWindowAvailable(false)
  fixture.setResponse({ answers: [{ question: 'Which scope?', answer: 'Project' }] })
  await createAgentInteractionRequest(fixture.deps)(validInteractionRequest)
  assert.deepEqual(fixture.calls, [
    'requested',
    'wait:/workspace (no window)',
    'answered',
    'notified'
  ])
})

test('agent interaction records answered and renderer-cancelled outcomes in order', async () => {
  const answered = interactionFixture()
  answered.setResponse({ answers: [{ question: 'Which scope?', answer: 'Project' }] })
  const result = await createAgentInteractionRequest(answered.deps)(validInteractionRequest)
  assert.deepEqual(result, { answers: [{ question: 'Which scope?', answer: 'Project' }] })
  assert.deepEqual(answered.calls, ['requested', 'wait:/workspace', 'answered', 'notified'])

  const cancelled = interactionFixture()
  cancelled.setResponse({ answers: [], cancelled: true })
  await createAgentInteractionRequest(cancelled.deps)(validInteractionRequest)
  assert.deepEqual(cancelled.calls, ['requested', 'wait:/workspace', 'cancelled', 'notified'])
})

test('agent interaction preserves parsed options before opening the renderer', async () => {
  const fixture = interactionFixture()
  fixture.deps.renderer.waitForResponse = async (request) => {
    assert.deepEqual(request.questions, [
      {
        header: 'Scope',
        question: 'Which scope?',
        options: [{ label: 'Project', description: 'Use this project', preview: '/workspace' }],
        multiSelect: true
      }
    ])
    return { requestId: request.requestId, answers: [] }
  }
  await createAgentInteractionRequest(fixture.deps)(validInteractionRequest)
})

test('agent interaction preserves a validated missing-tool card payload', async () => {
  const fixture = interactionFixture()
  fixture.deps.renderer.waitForResponse = async (request) => {
    assert.deepEqual(request.missingTool, {
      runtimeSessionId: 'runtime-1',
      tool: { id: 'nextflow', label: 'Nextflow' },
      candidates: [
        {
          path: '/cluster/envs/nextflow/bin/nextflow',
          source: 'conda',
          version: '25.04.7'
        }
      ],
      install: {
        environment: 'phi-nextflow',
        location: '/cluster/.phi/runtime/envs',
        packages: ['nextflow', 'openjdk>=17'],
        approximateSize: 'about 350 MiB download'
      }
    })
    return { requestId: request.requestId, answers: [], cancelled: true }
  }
  await createAgentInteractionRequest(fixture.deps)({
    ...validInteractionRequest,
    missingTool: {
      runtimeSessionId: 'runtime-1',
      tool: { id: 'nextflow', label: ' Nextflow ' },
      candidates: [
        {
          path: '/cluster/envs/nextflow/bin/nextflow',
          source: 'conda',
          version: '25.04.7'
        }
      ],
      install: {
        environment: 'phi-nextflow',
        location: '/cluster/.phi/runtime/envs',
        packages: ['nextflow', 'openjdk>=17'],
        approximateSize: 'about 350 MiB download'
      }
    }
  })
})

test('agent interaction cancels every stale run condition after the renderer round-trip', async () => {
  for (const stale of ['signal', 'cancelled', 'replaced'] as const) {
    const fixture = interactionFixture()
    const controller = new AbortController()
    fixture.deps.renderer.waitForResponse = async (request) => {
      if (stale === 'signal') controller.abort()
      if (stale === 'cancelled') fixture.run.cancelled = true
      if (stale === 'replaced') fixture.setRun({ ...fixture.run })
      return { requestId: request.requestId, answers: [] }
    }
    assert.deepEqual(
      await createAgentInteractionRequest(fixture.deps)(validInteractionRequest, {
        signal: controller.signal
      }),
      { requestId: 'interaction-1', answers: [], cancelled: true }
    )
    assert.deepEqual(fixture.calls, ['requested', 'cancelled', 'notified'])
  }
})

test('agent interaction routes a host-origin plan step without an active prompt run', async () => {
  const fixture = interactionFixture()
  fixture.setRun(null)
  fixture.deps.runs.findDetachedByRuntimeSessionId = (runtimeSessionId) =>
    runtimeSessionId === 'runtime-1'
      ? { ...interactionRun(), runId: 'host-run-1', detached: true }
      : null
  fixture.setResponse({ answers: [{ question: 'Which scope?', answer: 'Project' }] })

  const result = await createAgentInteractionRequest(fixture.deps)(validInteractionRequest)

  assert.deepEqual(result, { answers: [{ question: 'Which scope?', answer: 'Project' }] })
  assert.deepEqual(fixture.calls, ['requested', 'wait:/workspace', 'answered', 'notified'])
})

test('agent interaction uses the remote project root in the renderer request', async () => {
  const fixture = interactionFixture()
  fixture.deps.projects.getById = () => ({
    name: 'Cluster',
    location: { kind: 'ssh', remoteRoot: '/remote/project' }
  })
  await createAgentInteractionRequest(fixture.deps)(validInteractionRequest)
  assert.deepEqual(fixture.calls, ['requested', 'wait:/remote/project', 'answered', 'notified'])
})

function planFixture(): {
  deps: PlanReviewRequestDeps<Record<string, unknown>>
  run: PlanReviewPromptRun
  calls: string[]
  events: Array<Record<string, unknown>>
  setRun(value: PlanReviewPromptRun | null): void
  setResponse(value: Record<string, unknown>): void
  setProjectLocation(kind: 'local' | 'ssh'): void
  setManifestLocation(kind: 'local' | 'ssh'): void
  setWindowAvailable(value: boolean): void
} {
  const run: PlanReviewPromptRun = {
    phiSessionId: 'phi-1',
    runId: 'run-1',
    cwd: '/workspace',
    projectId: 'project-1',
    sessionGeneration: 2,
    cancelled: false
  }
  let activeRun: PlanReviewPromptRun | null = run
  let response: Record<string, unknown> = { answers: [] }
  let projectLocation: 'local' | 'ssh' = 'local'
  let manifestLocation: 'local' | 'ssh' = 'local'
  let windowAvailable = true
  const calls: string[] = []
  const events: Array<Record<string, unknown>> = []
  return {
    run,
    calls,
    events,
    deps: {
      fields: { optionalStringField },
      runs: { findByRuntimeSessionId: () => activeRun },
      projects: { getById: () => ({ name: 'Research', location: { kind: projectLocation } }) },
      sessions: {
        findById: () => ({ projectLocation: { kind: manifestLocation } }),
        sessionPath: (sessionId) => `phi-session:${sessionId}`
      },
      renderer: {
        getActiveWindow: () => (windowAvailable ? ({} as never) : null),
        waitForResponse: async (_input, window) => {
          calls.push(window ? 'wait' : 'wait (no window)')
          return response as never
        }
      },
      timeline: {
        append: (_sessionId, event) => {
          const stored = { ...event, sequence: events.length + 1 }
          calls.push(`append:${event.type}`)
          events.push(stored)
          return stored
        },
        broadcast: (_sessionId, event) => calls.push(`broadcast:${event.type}`)
      },
      state: {
        createId: () => 'review-1',
        markNeedsInput: () => calls.push('requested'),
        markInputCancelled: () => calls.push('cancelled'),
        markInputAnswered: () => calls.push('answered'),
        notifySessionChanged: () => calls.push('notified')
      }
    },
    setRun: (value) => {
      activeRun = value
    },
    setResponse: (value) => {
      response = value
    },
    setProjectLocation: (value) => {
      projectLocation = value
    },
    setManifestLocation: (value) => {
      manifestLocation = value
    },
    setWindowAvailable: (value) => {
      windowAvailable = value
    }
  }
}

const validPlanRequest = {
  runtimeSessionId: 'runtime-1',
  title: 'Analysis plan',
  planContent: '# Plan',
  planFilePath: 'local://analysis-plan.md'
}

test('plan review rejects every malformed request before resolving a run', async () => {
  const fixture = planFixture()
  const review = createPlanReviewRequest(fixture.deps)
  const invalid = [
    {},
    { ...validPlanRequest, title: '' },
    { ...validPlanRequest, title: 'x'.repeat(121) },
    { ...validPlanRequest, planContent: ' ' },
    { ...validPlanRequest, planContent: 'x'.repeat(64 * 1024 + 1) },
    { ...validPlanRequest, planFilePath: '/tmp/plan.md' }
  ]
  for (const request of invalid)
    await assert.rejects(review(request), /Invalid plan review request/)
  assert.deepEqual(fixture.calls, [])
})

test('plan review rejects missing, cancelled and remote conversations', async () => {
  const wrongOrigin = planFixture()
  await assert.rejects(
    createPlanReviewRequest(wrongOrigin.deps)(validPlanRequest, { originSessionId: 'runtime-2' }),
    /No active conversation/
  )
  await assert.rejects(
    createPlanReviewRequest(wrongOrigin.deps)(validPlanRequest),
    /No active conversation/
  )
  assert.deepEqual(wrongOrigin.calls, [])

  const missing = planFixture()
  missing.setRun(null)
  await assert.rejects(
    createPlanReviewRequest(missing.deps)(validPlanRequest, { originSessionId: 'runtime-1' }),
    /No active/
  )

  const cancelled = planFixture()
  cancelled.setRun({ ...cancelled.run, cancelled: true })
  await assert.rejects(
    createPlanReviewRequest(cancelled.deps)(validPlanRequest, { originSessionId: 'runtime-1' }),
    /No active/
  )

  const remoteProject = planFixture()
  remoteProject.setProjectLocation('ssh')
  await assert.rejects(
    createPlanReviewRequest(remoteProject.deps)(validPlanRequest, { originSessionId: 'runtime-1' }),
    /远程项目暂不支持/
  )

  const remoteManifest = planFixture()
  remoteManifest.setManifestLocation('ssh')
  await assert.rejects(
    createPlanReviewRequest(remoteManifest.deps)(validPlanRequest, {
      originSessionId: 'runtime-1'
    }),
    /远程项目暂不支持/
  )
})

test('plan review waits for a window instead of failing when none is open', async () => {
  const windowless = planFixture()
  windowless.setWindowAvailable(false)
  windowless.setResponse({ answers: [{ question: 'plan_review', answer: 'approve' }] })
  await createPlanReviewRequest(windowless.deps)(validPlanRequest, { originSessionId: 'runtime-1' })
  assert.ok(windowless.calls.includes('wait (no window)'))
})

test('plan review records approval after the submitted event and renderer round-trip', async () => {
  const fixture = planFixture()
  fixture.setResponse({
    answers: [{ question: 'plan_review', answer: 'approve' }]
  })
  assert.deepEqual(
    await createPlanReviewRequest(fixture.deps)(validPlanRequest, { originSessionId: 'runtime-1' }),
    {
      decision: 'approve'
    }
  )
  assert.deepEqual(fixture.calls, [
    'append:plan_review_submitted',
    'broadcast:plan_review_submitted',
    'requested',
    'notified',
    'wait',
    'answered',
    'append:plan_review_decided',
    'broadcast:plan_review_decided',
    'notified'
  ])
})

test('plan review turns renderer rejection into cancellation and keeps notes only for revision', async () => {
  const cancelled = planFixture()
  cancelled.setResponse({
    answers: [{ question: 'plan_review', answer: 'approve' }],
    cancelled: true
  })
  assert.deepEqual(
    await createPlanReviewRequest(cancelled.deps)(validPlanRequest, {
      originSessionId: 'runtime-1'
    }),
    {
      decision: 'cancel'
    }
  )
  assert.equal(cancelled.events[1].note, undefined)
  assert.equal(cancelled.calls.includes('cancelled'), true)

  const unknown = planFixture()
  unknown.setResponse({ answers: [{ question: 'plan_review', answer: 'other' }] })
  assert.deepEqual(
    await createPlanReviewRequest(unknown.deps)(validPlanRequest, { originSessionId: 'runtime-1' }),
    {
      decision: 'cancel'
    }
  )

  const revised = planFixture()
  revised.setResponse({
    answers: [{ question: 'plan_review', answer: 'revise' }],
    globalNote: `  ${'n'.repeat(2100)}  `
  })
  const result = await createPlanReviewRequest(revised.deps)(validPlanRequest, {
    originSessionId: 'runtime-1'
  })
  assert.equal(result.decision, 'revise')
  assert.equal(result.note?.length, 2000)
  assert.equal(revised.events[1].note, result.note)
})

function confirmationFixture(): {
  deps: HostConfirmationDeps
  run: HostConfirmationPromptRun
  calls: string[]
  setRun(value: HostConfirmationPromptRun | null): void
  setInteractionResponse(value: unknown): void
  setApprovalDecision(value: 'approved' | 'denied' | 'cancelled'): void
  setSessionAvailable(value: boolean): void
} {
  const run: HostConfirmationPromptRun = {
    phiSessionId: 'phi-1',
    runId: 'run-1',
    cwd: '/workspace',
    projectId: 'project-1',
    sessionGeneration: 4
  }
  let activeRun: HostConfirmationPromptRun | null = run
  let interactionResponse: unknown = { answers: [{ answer: 'yes' }] }
  let approvalDecision: 'approved' | 'denied' | 'cancelled' = 'approved'
  let sessionAvailable = true
  const calls: string[] = []
  return {
    run,
    calls,
    deps: {
      interactions: {
        request: async (request) => {
          assert.ok(request && typeof request === 'object' && 'questions' in request)
          const questions = request.questions as Array<{
            options: Array<{ label: string }>
          }>
          calls.push(`interaction:${questions[0]?.options[0]?.label}`)
          return interactionResponse
        },
        buildQuestion: () => 'Build this environment?',
        buildConfirmed: (response) => response === interactionResponse && response !== false,
        requestConfirmed: (response) => response === interactionResponse && response !== false
      },
      runs: {
        findByRuntimeSessionId: () => activeRun,
        sessionPath: (sessionId) => `phi-session:${sessionId}`
      },
      projects: {
        getById: () => ({ name: 'Research' }),
        getByCwd: () => undefined
      },
      sessions: { findById: () => (sessionAvailable ? {} : undefined) },
      approvals: {
        createId: () => 'approval-1',
        request: async () => {
          calls.push('await-approval')
          return approvalDecision
        },
        getActiveWindow: () => null,
        markNeedsApproval: () => calls.push('requested'),
        markApproved: () => calls.push('approved'),
        markDenied: () => calls.push('denied'),
        markCancelled: () => calls.push('cancelled'),
        sendCancelled: () => calls.push('cancel-event'),
        notifySessionChanged: () => calls.push('notified')
      },
      capability: { assertCurrent: () => calls.push('assert-current') }
    },
    setRun: (value) => {
      activeRun = value
    },
    setInteractionResponse: (value) => {
      interactionResponse = value
    },
    setApprovalDecision: (value) => {
      approvalDecision = value
    },
    setSessionAvailable: (value) => {
      sessionAvailable = value
    }
  }
}

test('environment build and request confirmations map answers and renderer failures to booleans', async () => {
  const fixture = confirmationFixture()
  const confirmations = createHostConfirmations(fixture.deps)
  assert.equal(
    await confirmations.confirmEnvironmentBuild({
      runtimeSessionId: 'runtime-1',
      ref: 'phi:python@1',
      skill: 'scanpy',
      estimate: { packages: 1, cachedPackages: 0 }
    }),
    true
  )
  assert.equal(
    await confirmations.confirmEnvironmentRequest({
      runtimeSessionId: 'runtime-1',
      packages: ['six'],
      reason: 'needed',
      environment: 'phi:python@1',
      question: 'Add six?'
    }),
    true
  )
  assert.deepEqual(fixture.calls, ['interaction:现在构建', 'interaction:添加'])

  fixture.setInteractionResponse(false)
  assert.equal(
    await confirmations.confirmEnvironmentBuild({
      runtimeSessionId: 'runtime-1',
      ref: 'phi:python@1',
      skill: 'scanpy',
      estimate: { packages: 1, cachedPackages: 0 }
    }),
    false
  )
  assert.equal(
    await confirmations.confirmEnvironmentRequest({
      runtimeSessionId: 'runtime-1',
      packages: ['six'],
      reason: 'needed',
      environment: 'phi:python@1',
      question: 'Add six?'
    }),
    false
  )

  fixture.deps.interactions.request = async () => {
    throw new Error('renderer unavailable')
  }
  assert.equal(
    await confirmations.confirmEnvironmentBuild({
      runtimeSessionId: 'runtime-1',
      ref: 'phi:python@1',
      skill: 'scanpy',
      estimate: { packages: 1, cachedPackages: 0 }
    }),
    false
  )
  assert.equal(
    await confirmations.confirmEnvironmentRequest({
      runtimeSessionId: 'runtime-1',
      packages: ['six'],
      reason: 'needed',
      environment: 'phi:python@1',
      question: 'Add six?'
    }),
    false
  )
})

test('a plan-step build confirmation is not reported as declined without a prompt run', async () => {
  const interaction = interactionFixture()
  interaction.setRun(null)
  interaction.deps.runs.findDetachedByRuntimeSessionId = () => ({
    ...interactionRun(),
    runId: 'host-run-1',
    detached: true
  })
  interaction.setResponse({
    answers: [{ question: 'Build this environment?', answer: BUILD_NOW }]
  })
  const request = createAgentInteractionRequest(interaction.deps)
  const confirmations = createHostConfirmations({
    ...confirmationFixture().deps,
    interactions: {
      request: (params) => request(params),
      buildQuestion: () => 'Build this environment?',
      buildConfirmed: confirmedEnvironmentBuild,
      requestConfirmed: () => false
    }
  })

  assert.equal(
    await confirmations.confirmEnvironmentBuild({
      runtimeSessionId: 'runtime-1',
      ref: 'phi:r@1',
      agent: 'Visualization',
      estimate: { packages: 1, cachedPackages: 0 }
    }),
    true
  )
  assert.deepEqual(interaction.calls, ['requested', 'wait:/workspace', 'answered', 'notified'])
})

test('host tool approval returns false without a run, signal, or tool call', async () => {
  const fixture = confirmationFixture()
  const confirm = createHostConfirmations(fixture.deps).confirmHostToolApproval
  fixture.setRun(null)
  assert.equal(await confirm('runtime-1', 'tool', 'summary', {}), false)
  fixture.setRun(fixture.run)
  assert.equal(await confirm('runtime-1', 'tool', 'summary', { toolCallId: 'call-1' }), false)
  assert.equal(
    await confirm('runtime-1', 'tool', 'summary', {
      signal: new AbortController().signal
    }),
    false
  )
  assert.deepEqual(fixture.calls, [])
})

test('host tool approval records approved, denied, and cancelled decisions in order', async () => {
  for (const decision of ['approved', 'denied', 'cancelled'] as const) {
    const fixture = confirmationFixture()
    fixture.setApprovalDecision(decision)
    const approved = await createHostConfirmations(fixture.deps).confirmHostToolApproval(
      'runtime-1',
      'tool',
      'summary',
      { toolCallId: 'call-1', signal: new AbortController().signal }
    )
    assert.equal(approved, decision === 'approved')
    assert.deepEqual(fixture.calls, [
      'requested',
      'await-approval',
      decision,
      ...(decision === 'cancelled' ? ['cancel-event'] : []),
      'notified'
    ])
  }
})

test('agent module installation asserts currency, forwards metadata, and omits cwd', async () => {
  const fixture = confirmationFixture()
  let capturedRequest: Parameters<HostConfirmationDeps['approvals']['request']>[0] | undefined
  fixture.deps.approvals.request = async (request) => {
    capturedRequest = request
    fixture.calls.push('await-approval')
    return 'approved'
  }
  const approved = await createHostConfirmations(fixture.deps).confirmAgentModuleInstallation(
    'runtime-1',
    'Install Plugin: mendelian-randomization @ 1.0.0',
    { toolCallId: 'call-1', signal: new AbortController().signal },
    { kind: 'plugin', action: 'install' }
  )
  assert.equal(approved, true)
  assert.equal(capturedRequest?.toolName, 'capability_install')
  assert.equal(capturedRequest?.cwd, undefined)
  assert.deepEqual(capturedRequest?.capabilityInstall, { kind: 'plugin', action: 'install' })
  assert.deepEqual(fixture.calls, [
    'assert-current',
    'requested',
    'await-approval',
    'approved',
    'notified',
    'assert-current'
  ])
})

test('remote Jupyter confirmation requires its session and rechecks cancellation after approval', async () => {
  const missing = confirmationFixture()
  missing.setSessionAvailable(false)
  await assert.rejects(
    createHostConfirmations(missing.deps).approveRemoteJupyterStart(
      { runtimeSessionId: 'runtime-1', sessionId: 'phi-1' },
      { serverLabel: 'cluster', projectName: 'Research' },
      { toolCallId: 'call-1', signal: new AbortController().signal }
    ),
    /所属会话不可用/
  )

  const cancelled = confirmationFixture()
  const controller = new AbortController()
  cancelled.deps.approvals.request = async () => {
    controller.abort(new Error('stopped'))
    return 'approved'
  }
  await assert.rejects(
    createHostConfirmations(cancelled.deps).approveRemoteJupyterStart(
      { runtimeSessionId: 'runtime-1', sessionId: 'phi-1' },
      { serverLabel: 'cluster', projectName: 'Research' },
      { toolCallId: 'call-1', signal: controller.signal }
    ),
    /stopped/
  )

  const denied = confirmationFixture()
  denied.deps.approvals.request = async (request) => {
    assert.equal(request.toolName, 'remote_jupyter_start')
    assert.equal(
      request.summary,
      '启动远程 Jupyter（会占用服务器资源）\n服务器：cluster\n项目：Research'
    )
    return 'denied'
  }
  assert.equal(
    await createHostConfirmations(denied.deps).approveRemoteJupyterStart(
      { runtimeSessionId: 'runtime-1', sessionId: 'phi-1' },
      { serverLabel: 'cluster', projectName: 'Research' },
      { toolCallId: 'call-1', signal: new AbortController().signal }
    ),
    false
  )
})

test('host tool approval uses remoteRoot for SSH projects and forwards capabilityInstall to background approvals', async () => {
  const sshFixture = confirmationFixture()
  sshFixture.run.cwd = '/tmp/custom-agent/remote-project-anchors/proj-1'
  sshFixture.deps.projects.getById = () => ({
    name: 'Cluster',
    location: {
      kind: 'ssh',
      hostProfileId: 'host-1',
      remoteRoot: '/cluster/work/proj-1',
      canonicalRoot: '/cluster/work/proj-1'
    }
  })
  let capturedSshRequest: Parameters<HostConfirmationDeps['approvals']['request']>[0] | undefined
  sshFixture.deps.approvals.request = async (request) => {
    capturedSshRequest = request
    return 'approved'
  }
  await createHostConfirmations(sshFixture.deps).confirmHostToolApproval(
    'runtime-1',
    'remote_jupyter_start',
    'Start Jupyter',
    { toolCallId: 'call-ssh', signal: new AbortController().signal }
  )
  assert.equal(capturedSshRequest?.cwd, '/cluster/work/proj-1')

  const bgFixture = confirmationFixture()
  bgFixture.setRun(null)
  bgFixture.deps.runs.findDetachedByRuntimeSessionId = () => ({
    ...bgFixture.run,
    detached: true
  })
  const bgRecorded: unknown[] = []
  bgFixture.deps.approvals.backgroundApprovals = {
    requested: (req) => bgRecorded.push(req),
    resolved: () => undefined
  }
  await createHostConfirmations(bgFixture.deps).confirmAgentModuleInstallation(
    'runtime-1',
    'Install Wrapper: nf-core/fastqc @ 1.0.0',
    { toolCallId: 'call-bg', agentRunId: 'agent-run-1', signal: new AbortController().signal },
    { kind: 'wrapper', action: 'install' }
  )
  assert.equal(bgRecorded.length, 1)
  assert.deepEqual((bgRecorded[0] as { capabilityInstall?: unknown }).capabilityInstall, {
    kind: 'wrapper',
    action: 'install'
  })
})
