import assert from 'node:assert/strict'
import test from 'node:test'

import {
  finalDeliverablePathsFromMessage,
  parseFinalDeliverablePaths
} from '../src/main/agent/deliverables/final-declaration'
import {
  extractFinalReplyDeliverableCandidates,
  normalizeCandidatePath,
  recordRunArtifactPaths
} from '../src/main/agent/deliverables/run-artifact-ledger'
import {
  persistSessionEvent,
  type SessionEventPersistenceDeps,
  type SessionEventPersistenceRun
} from '../src/main/agent/session/session-event-persistence'
import { MAX_DELIVERABLE_CANDIDATES } from '../src/shared/presentedFileTypes'
import { buildPhiMainSystemPrompt } from '../src/main/agent/engine/phi-extension/lib/phi-main-system-prompt'

import { stripSuggestedNextActionFromText } from '../src/renderer/src/lib/suggestedNextAction'

const marker = (paths: unknown): string => `<!-- phi:deliverables ${JSON.stringify(paths)} -->`
const answer = (paths: unknown): string => `Final results attached.\n\n${marker(paths)}`

test('only a bounded, final, single-block deliverable declaration supplies candidates', () => {
  const paths = ['results/中文 报告.pdf', 'results/clusters.tsv']
  assert.deepEqual(parseFinalDeliverablePaths(answer([...paths, paths[0]])), paths)
  assert.deepEqual(parseFinalDeliverablePaths(`${answer(paths)}\r\n `), paths)
  assert.deepEqual(parseFinalDeliverablePaths(`Final results attached.\n${marker(paths)}`), paths)
  assert.deepEqual(
    parseFinalDeliverablePaths(
      `Final results attached.\n${marker(paths)}\n<phi_next_action>Run pathway enrichment</phi_next_action>`
    ),
    paths
  )
  assert.deepEqual(
    parseFinalDeliverablePaths(`Read \`inputs/counts.tsv\`; updated \`code.ts\`.`),
    []
  )
  assert.deepEqual(parseFinalDeliverablePaths('[Read the log](logs/run.txt)'), [])
  assert.deepEqual(parseFinalDeliverablePaths(`Final results: ${marker(paths)}`), [])
  assert.deepEqual(parseFinalDeliverablePaths(`${answer(paths)}\nNot finished yet.`), [])
  assert.deepEqual(parseFinalDeliverablePaths(`\`\`\`md\n${answer(paths)}\n\`\`\``), [])
  assert.deepEqual(parseFinalDeliverablePaths(`\`\`\`md\n${answer(paths)}`), [])
  assert.deepEqual(parseFinalDeliverablePaths(`> ${marker(paths)}`), [])
  assert.deepEqual(parseFinalDeliverablePaths(answer({ path: paths[0] })), [])
  assert.deepEqual(parseFinalDeliverablePaths(`Done.\n\n<!-- phi:deliverables [invalid] -->`), [])
  assert.deepEqual(
    parseFinalDeliverablePaths(
      answer(Array.from({ length: MAX_DELIVERABLE_CANDIDATES + 1 }, (_, i) => `result${i}`))
    ),
    []
  )
  assert.deepEqual(
    parseFinalDeliverablePaths(answer([paths[0], null, {}, 'a'.repeat(4097), ' '])),
    [paths[0]]
  )
  assert.deepEqual(parseFinalDeliverablePaths(`${'x'.repeat(2 ** 18)}\n\n${marker(paths)}`), [])
  assert.deepEqual(
    parseFinalDeliverablePaths(`\`\`\`python\nprint('example')\n\`\`\`\n\n${marker(paths)}`),
    paths
  )
})

test('assistant declaration is accepted only on a clean termination and absence of tool calls', () => {
  const paths = ['output/report.pdf']
  const content = [
    { type: 'thinking', thinking: 'ignore' },
    { type: 'text', text: answer(paths) }
  ]
  for (const stopReason of ['aborted', 'error', 'toolUse', 'length', undefined]) {
    assert.deepEqual(
      finalDeliverablePathsFromMessage({ role: 'assistant', stopReason, content }),
      []
    )
  }
  assert.deepEqual(
    finalDeliverablePathsFromMessage({ role: 'user', stopReason: 'stop', content }),
    []
  )
  assert.deepEqual(
    finalDeliverablePathsFromMessage({ role: 'assistant', stopReason: 'stop', content }),
    paths
  )
  assert.deepEqual(
    finalDeliverablePathsFromMessage({
      role: 'assistant',
      stopReason: 'stop',
      content: [...content, { type: 'toolCall' }]
    }),
    []
  )
  assert.deepEqual(
    finalDeliverablePathsFromMessage({
      role: 'assistant',
      stopReason: 'stop',
      content: [
        { type: 'text', text: '```md\n' },
        { type: 'text', text: answer(paths) }
      ]
    }),
    []
  )
  assert.deepEqual(
    finalDeliverablePathsFromMessage({
      role: 'assistant',
      stopReason: 'stop',
      content: [
        { type: 'text', text: 'Finished.\n\n' },
        { type: 'text', text: marker(paths) }
      ]
    }),
    paths
  )
  assert.deepEqual(
    finalDeliverablePathsFromMessage({
      role: 'assistant',
      stopReason: 'stop',
      content: [
        { type: 'text', text: answer(paths) },
        { type: 'text', text: '\n\n<phi_next_action>Inspect the report</phi_next_action>' }
      ]
    }),
    paths
  )
  assert.deepEqual(
    finalDeliverablePathsFromMessage({
      role: 'assistant',
      stopReason: 'stop',
      content: [
        { type: 'text', text: answer(paths) },
        { type: 'text', text: '\n   ' }
      ]
    }),
    paths
  )
})

test('the main prompt advertises declaration only when present_files is active', () => {
  const prompt = buildPhiMainSystemPrompt([], { activeTools: new Set(['present_files']) }).join(
    '\n'
  )
  assert.match(prompt, /<!-- phi:deliverables/)
  assert.match(prompt, /workspace-relative paths/)
  assert.doesNotMatch(
    buildPhiMainSystemPrompt([], { activeTools: new Set(['read']) }).join('\n'),
    /phi:deliverables/
  )
})

test('suggested next action and trailing deliverables comment coexist without breaking either parser', () => {
  const paths = ['results/summary.tsv', 'results/volcano.pdf']
  const zhReply = `分析已完成，共检出 42 个差异基因。\n\n推荐下一步：运行通路富集分析\n\n${marker(paths)}`
  assert.deepEqual(parseFinalDeliverablePaths(zhReply), paths)
  const zhStripped = stripSuggestedNextActionFromText(zhReply)
  assert.doesNotMatch(zhStripped, /推荐下一步/)
  assert.match(zhStripped, /分析已完成/)
  assert.deepEqual(parseFinalDeliverablePaths(zhStripped), paths)

  const enReply = `Analysis complete with 42 DEGs.\n\nNext step: Run pathway enrichment on results/summary.tsv\n\n${marker(paths)}`
  assert.deepEqual(parseFinalDeliverablePaths(enReply), paths)
  const enStripped = stripSuggestedNextActionFromText(enReply)
  assert.doesNotMatch(enStripped, /Next step:/)
  assert.match(enStripped, /Analysis complete/)
  assert.deepEqual(parseFinalDeliverablePaths(enStripped), paths)
})

test('run-artifact ledger preserves document order, resolves unique case-insensitive matches, and rejects unproduced or scratch files', () => {
  const ledger = new Set<string>()
  recordRunArtifactPaths(ledger, 'write', { path: 'results/scientific_audit/AUDIT_REPORT.md' })
  recordRunArtifactPaths(ledger, 'write', { path: '/tmp/scratch_output.md' })
  recordRunArtifactPaths(ledger, 'write', { path: '$PHI_AUDIT_SCRATCH_DIR/audit_report.md' })
  recordRunArtifactPaths(ledger, 'write', { path: 'results/intermediate_cache_01.tsv' })
  recordRunArtifactPaths(ledger, 'read', { path: 'inputs/counts.tsv' })
  recordRunArtifactPaths(
    ledger,
    'agent_scientific_audit',
    undefined,
    '<phi_agent_result>{"evidence":["results/a/summary.tsv","results/b/summary.tsv","results/volcano.pdf"]}</phi_agent_result>'
  )

  const reply = [
    '分析完成，核心报告见 `audit_report.md` 和 [火山图](results/volcano.pdf)。',
    '原始输入 `inputs/counts.tsv` 保持只读，另有同名 `summary.tsv` 分布于两个子目录，越界 `../secret.txt` 与 `/tmp/scratch_output.md` 不得交付。',
    '```md',
    'results/a/summary.tsv',
    'results/intermediate_cache_01.tsv',
    '```'
  ].join('\n')

  assert.deepEqual(extractFinalReplyDeliverableCandidates(reply, ledger), [
    'results/scientific_audit/AUDIT_REPORT.md',
    'results/volcano.pdf'
  ])
})

test('Page 4 exact regression: Direct+todo run omitting present_files and comment emits single files_presented with descriptions', async () => {
  const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join, resolve } = await import('node:path')
  const { validatePresentedFiles } = await import('../src/main/agent/deliverables/present-files')
  const { createDeliverablesPresentation } =
    await import('../src/main/agent/host-requests/deliverables-presentation')
  const { PHI_REMOTE_PRESENT_FILES_DESCRIPTION, buildPresentFilesToolForHost } =
    await import('../src/main/agent/deliverables/remote-present-tool')

  // P5.1: Verify SSH executionHost wires PHI_REMOTE_PRESENT_FILES_DESCRIPTION without "local result files"
  const sshPresentTool = buildPresentFilesToolForHost('ssh', 'ssh-sess', async () => ({
    files: [],
    rejected: []
  }))
  const localPresentTool = buildPresentFilesToolForHost('local', 'local-sess', async () => ({
    files: [],
    rejected: []
  }))
  assert.equal(sshPresentTool.description, PHI_REMOTE_PRESENT_FILES_DESCRIPTION)
  assert.doesNotMatch(sshPresentTool.description, /local result files/i)
  assert.match(localPresentTool.description, /local result files/i)
  const registrySource = readFileSync(
    resolve('src/main/agent/engine/in-process/tool-registry.ts'),
    'utf8'
  )
  assert.match(registrySource, /buildPresentFilesToolForHost\(\s*executionHost,/)

  // P5.3 & P5.4: End-to-end Page 4 regression with real filesystem validation + descriptions
  const workspaceDir = mkdtempSync(join(tmpdir(), 'phi-p5-page4-'))
  try {
    mkdirSync(join(workspaceDir, 'results', 'scientific_audit'), { recursive: true })
    writeFileSync(join(workspaceDir, 'answer.txt'), 'Resistance mechanism summary\n')
    writeFileSync(join(workspaceDir, 'trace.md'), '# Full analysis trace\n')
    writeFileSync(
      join(workspaceDir, 'results', 'scientific_audit', 'AUDIT_REPORT.md'),
      '# Independent audit\n'
    )
    writeFileSync(join(workspaceDir, 'intermediate_matrix.tsv'), 'gene\tcount\n')

    const run: SessionEventPersistenceRun = {
      phiSessionId: 'session-p5',
      runId: 'run-p5',
      thinkingBlocks: new Map(),
      thinkingBlockStartedAtMs: new Map(),
      compactionReasons: new Map(),
      agentToolCallIds: new Set(),
      sdkToolCallIds: new Set(),
      browserSdkToolCallIds: new Set(),
      persistedToolCallIds: new Set(),
      pendingProviderToolCalls: new Map()
    }
    const deps: SessionEventPersistenceDeps = {
      storage: {
        appendSessionEvent: (_sessionId, event) =>
          ({ id: 'evt-1', seq: 1, createdAt: '2026-12-12T00:00:00Z', ...event }) as never,
        persistToolOutput: (_sessionId, input) => ({
          outputPreview: input.output,
          outputBytes: Buffer.byteLength(input.output),
          truncated: false
        }),
        toolOutputInlineLimit: 4096
      },
      shared: {
        createdAtFromSummary: () => ({}),
        extractAssistantText: () => '',
        persistSdkCompactionNotice: () => null,
        persistSdkShakeEvent: () => null,
        redactStructuredValue: (value) => value
      }
    }

    for (const [id, path] of [
      ['tc-1', 'answer.txt'],
      ['tc-2', 'trace.md'],
      ['tc-3', 'intermediate_matrix.tsv']
    ] as const) {
      persistSessionEvent(
        run,
        {
          type: 'tool_execution_start',
          toolCallId: id,
          toolName: 'write',
          args: { path }
        } as never,
        deps
      )
      persistSessionEvent(
        run,
        {
          type: 'tool_execution_end',
          toolCallId: id,
          toolName: 'write',
          isError: false,
          result: { content: [{ type: 'text', text: 'ok' }] }
        } as never,
        deps
      )
    }

    // Subagent ScientificAudit reports results/scientific_audit/AUDIT_REPORT.md in <phi_agent_result>
    persistSessionEvent(
      run,
      {
        type: 'tool_execution_start',
        toolCallId: 'tc-audit',
        toolName: 'ScientificAudit',
        args: { task: 'Audit statistics' }
      } as never,
      deps
    )
    persistSessionEvent(
      run,
      {
        type: 'tool_execution_end',
        toolCallId: 'tc-audit',
        toolName: 'ScientificAudit',
        isError: false,
        result: {
          content: [
            {
              type: 'text',
              text: '<phi_agent_result>{"status":"completed","evidence":["results/scientific_audit/AUDIT_REPORT.md"]}</phi_agent_result>\nAudit passed.'
            }
          ],
          details: { kind: 'agent_result', agent: 'ScientificAudit', toolCalls: 4 }
        }
      } as never,
      deps
    )

    // Closing reply has NO present_files call and NO <!-- phi:deliverables --> comment
    const closingReply = [
      'All resistance-mechanism hypotheses have been evaluated and audited.',
      '',
      '```markdown',
      '- `nonexistent_example.md` — example inside code fence',
      '```',
      '',
      'Deliverables:',
      '- `answer.txt` — final answer to the resistance-mechanism question',
      '- `trace.md` — full analysis trace (objective through limitations)',
      '- `audit_report.md` — independent check of those statistics against the tables'
    ].join('\n')

    persistSessionEvent(
      run,
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [{ type: 'text', text: closingReply }]
        }
      } as never,
      deps
    )

    assert.deepEqual(run.finalDeliverableCandidates, [
      { path: 'answer.txt', description: 'final answer to the resistance-mechanism question' },
      { path: 'trace.md', description: 'full analysis trace (objective through limitations)' },
      {
        path: 'results/scientific_audit/AUDIT_REPORT.md',
        description: 'independent check of those statistics against the tables'
      }
    ])

    const emittedEvents: Array<Record<string, unknown>> = []
    const promptRun = {
      phiSessionId: 'session-p5',
      runId: 'run-p5',
      cwd: workspaceDir,
      cancelled: false
    }
    const presentation = createDeliverablesPresentation({
      agentDir: '/tmp/phi-agent',
      fields: {
        optionalStringField: (rec, key) =>
          typeof rec[key] === 'string' ? (rec[key] as string) : undefined
      },
      runs: { findByRuntimeSessionId: () => promptRun },
      sessions: { findById: () => ({ cwd: workspaceDir }) },
      projects: { getById: () => undefined },
      remote: {
        isProjectAnchorPath: () => false,
        ownsRuntimeSession: () => false,
        bindingKey: () => ''
      },
      files: {
        validateLocal: validatePresentedFiles,
        validateRemote: async () => ({ files: [], rejected: [] }),
        statSize: () => 0
      },
      timeline: {
        append: (_sid, event) => {
          emittedEvents.push(event)
          return event
        },
        broadcast: () => undefined
      }
    })

    await presentation.finalizePromptDeliverables(
      promptRun,
      'rt-session-p5',
      run.finalDeliverableCandidates!,
      new AbortController().signal
    )

    assert.equal(emittedEvents.length, 1)
    const files = emittedEvents[0].files as Array<{ displayPath: string; description?: string }>
    assert.deepEqual(
      files.map((f) => ({ displayPath: f.displayPath, description: f.description })),
      [
        {
          displayPath: 'answer.txt',
          description: 'final answer to the resistance-mechanism question'
        },
        {
          displayPath: 'trace.md',
          description: 'full analysis trace (objective through limitations)'
        },
        {
          displayPath: 'results/scientific_audit/AUDIT_REPORT.md',
          description: 'independent check of those statistics against the tables'
        }
      ]
    )
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('real-machine regression: workspace-rooted absolute paths, file/ssh URIs, 160-char descriptions, and background subagent automatic continuations resolve cleanly', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const { createPromptRunStart } = await import('../src/main/session-runtime/prompt-run-start')
  const { validatePresentedFiles } = await import('../src/main/agent/deliverables/present-files')

  const workspaceDir = mkdtempSync(join(tmpdir(), 'phi-p5-realmachine-'))
  try {
    mkdirSync(join(workspaceDir, 'results', 'scientific_audit'), { recursive: true })
    const answerAbs = join(workspaceDir, 'answer.txt')
    const traceAbs = join(workspaceDir, 'trace.md')
    const auditAbs = join(workspaceDir, 'results', 'scientific_audit', 'AUDIT_REPORT.md')
    writeFileSync(answerAbs, 'Primary resistance answer\n')
    writeFileSync(traceAbs, '# Trace\n')
    writeFileSync(auditAbs, '# Independent audit\n')

    let generation = 0
    const promptRunStart = createPromptRunStart({
      runs: {
        advanceGeneration: () => ++generation,
        setActiveRun: () => undefined,
        activeRuns: () => []
      },
      continuations: { delete: () => undefined },
      images: { persist: () => [] },
      events: { append: () => ({ eventId: 'evt-u1' }) },
      cleanup: { deleteActiveRun: () => undefined },
      notify: { parallelRun: () => undefined }
    })

    const baseAdmission = (runId: string, automatic: boolean): never =>
      ({
        input: {
          sessionKey: 'phi:sess-rm',
          snapshot: { path: undefined, cwd: workspaceDir, permissionMode: 'auto' },
          text: automatic ? '[background continuation]' : 'run analysis',
          promptTarget: null,
          automatic
        },
        phiSessionId: 'sess-rm',
        runId,
        normalizedText: 'run analysis',
        runSessionKey: 'phi:sess-rm',
        runSessionGeneration: 1,
        runSnapshot: { path: undefined, cwd: workspaceDir, permissionMode: 'auto' as const },
        stableSessionPath: 'phi://sess-rm',
        promptTarget: null
      }) as never

    const deps: SessionEventPersistenceDeps = {
      storage: {
        appendSessionEvent: (_sid, event) =>
          ({ id: 'evt-1', seq: 1, createdAt: '2026-12-12T00:00:00Z', ...event }) as never,
        persistToolOutput: (_sid, input) => ({
          outputPreview: input.output,
          outputBytes: Buffer.byteLength(input.output),
          truncated: false
        }),
        toolOutputInlineLimit: 4096
      },
      shared: {
        createdAtFromSummary: () => ({}),
        extractAssistantText: () => '',
        persistSdkCompactionNotice: () => null,
        persistSdkShakeEvent: () => null,
        redactStructuredValue: (v) => v
      }
    }

    // 1. Parent run writes answer.txt & trace.md using workspace-rooted absolute paths
    const parentCtx = promptRunStart.allocate(baseAdmission('run-parent', false))
    for (const [id, absPath] of [
      ['tc-a', answerAbs],
      ['tc-t', traceAbs],
      ['tc-out', '/tmp/outside_unscoped.txt']
    ] as const) {
      persistSessionEvent(
        parentCtx.promptRun,
        {
          type: 'tool_execution_start',
          toolCallId: id,
          toolName: 'write',
          args: { path: absPath }
        } as never,
        deps
      )
      persistSessionEvent(
        parentCtx.promptRun,
        {
          type: 'tool_execution_end',
          toolCallId: id,
          toolName: 'write',
          isError: false,
          result: { content: [{ type: 'text', text: 'ok' }] }
        } as never,
        deps
      )
    }

    // 2. Background subagent writes AUDIT_REPORT.md (absolute path) with standard 4-key <phi_agent_result>
    promptRunStart.recordSubagentEvent('sess-rm', 'child-audit-1', {
      type: 'tool_execution_start',
      toolCallId: 'sub-tc-1',
      toolName: 'write',
      args: { path: auditAbs }
    })
    promptRunStart.recordSubagentEvent('sess-rm', 'child-audit-1', {
      type: 'tool_execution_end',
      toolCallId: 'sub-tc-1',
      toolName: 'write',
      isError: false
    })
    promptRunStart.clearSubagentRun('sess-rm', 'child-audit-1')
    promptRunStart.recordAgentReportArtifacts(
      'sess-rm',
      '<phi_agent_result>{"status":"completed","missingInputs":[],"nextAgent":null,"fallbackReason":null}</phi_agent_result>\nAudit finished.'
    )

    // 3. Automatic continuation run finishes with Markdown links (abs path + file://) and basename `audit_report.md`
    const contCtx = promptRunStart.allocate(baseAdmission('run-cont', true))
    const longDesc = ' independent verification '.repeat(10).trim()
    const contReply = [
      'Completed analysis and background audit.',
      '',
      'Deliverables:',
      `- [answer.txt](${answerAbs}) — concise resistance mechanism conclusion`,
      `- [trace.md](${pathToFileURL(traceAbs).href}#L1) — end-to-end derivation trace`,
      `- \`audit_report.md\` — ${longDesc}`,
      `- [outside](/tmp/outside_unscoped.txt) — outside workspace must be ignored`
    ].join('\n')

    persistSessionEvent(
      contCtx.promptRun,
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [{ type: 'text', text: contReply }]
        }
      } as never,
      deps
    )

    assert.equal(contCtx.promptRun.finalDeliverableCandidates?.length, 3)
    assert.deepEqual(
      contCtx.promptRun.finalDeliverableCandidates?.map((c) => c.path),
      ['answer.txt', 'trace.md', 'results/scientific_audit/AUDIT_REPORT.md']
    )
    assert.ok(
      (contCtx.promptRun.finalDeliverableCandidates?.[2]?.description?.length ?? 0) <= 160,
      'description must fit within MAX_DESCRIPTION_LENGTH (160)'
    )

    const validated = await validatePresentedFiles(
      workspaceDir,
      contCtx.promptRun.finalDeliverableCandidates!
    )
    assert.equal(validated.rejected.length, 0)
    assert.equal(validated.files.length, 3)
    assert.ok(validated.files[2]?.description?.endsWith('…'))

    // 4. SSH URI normalization check (including port and #L line anchor) + uppercase <PHI_AGENT_RESULT>
    const sshLedger = new Set<string>()
    const sshRoots = ['/tmp/phi_e2e_gpu_tmp']
    recordRunArtifactPaths(
      sshLedger,
      'write',
      { path: '/tmp/phi_e2e_gpu_tmp/results/scientific_audit/AUDIT_REPORT.md' },
      '<PHI_AGENT_RESULT>{"evidence":["results/upper_case.tsv"]}</PHI_AGENT_RESULT>',
      sshRoots
    )
    assert.equal(sshLedger.has('results/upper_case.tsv'), true)
    const sshCandidates = extractFinalReplyDeliverableCandidates(
      'Deliverables:\n- [AUDIT_REPORT.md](ssh://user@GPU:2222/tmp/phi_e2e_gpu_tmp/results/scientific_audit/AUDIT_REPORT.md#L1)',
      sshLedger,
      sshRoots
    )
    assert.deepEqual(sshCandidates, ['results/scientific_audit/AUDIT_REPORT.md'])

    // 5. observeHostEvent records artifacts from agent_run_finished_host reports
    const hostReportFile = join(workspaceDir, 'results', 'host_report.md')
    writeFileSync(hostReportFile, '# Host report\n')
    promptRunStart.observeHostEvent('sess-rm', {
      type: 'agent_run_finished_host',
      state: 'done',
      report: `<phi_agent_result>{"evidence":["results/host_report.md"]}</phi_agent_result>`
    })
    assert.equal(contCtx.promptRun.producedArtifactPaths?.has('results/host_report.md'), true)

    // 6. turn_end recomputes closing deliverables when an artifact arrives in ledger after message_end
    const lateArtifact = join(workspaceDir, 'results', 'late_summary.tsv')
    writeFileSync(lateArtifact, 'a\tb\n1\t2\n')
    const lateCtx = promptRunStart.allocate(baseAdmission('run-late-turn-end', false))
    persistSessionEvent(
      lateCtx.promptRun,
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [{ type: 'text', text: 'Summary saved to `late_summary.tsv`.' }]
        }
      } as never,
      deps
    )
    assert.equal(lateCtx.promptRun.finalDeliverableCandidates, undefined)
    lateCtx.promptRun.producedArtifactPaths?.add('results/late_summary.tsv')
    persistSessionEvent(
      lateCtx.promptRun,
      { type: 'turn_end', message: { role: 'assistant' }, toolResults: [] } as never,
      deps
    )
    assert.deepEqual(lateCtx.promptRun.finalDeliverableCandidates, [
      { path: 'results/late_summary.tsv' }
    ])

    // 7. Next non-automatic user turn resets the artifact ledger cleanly
    const nextUserTurnCtx = promptRunStart.allocate(baseAdmission('run-next-user', false))
    assert.equal(nextUserTurnCtx.promptRun.producedArtifactPaths?.size, 0)
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('cursor-agent regression: interleaved mid-stream toolCall blocks + post-assistant buffered toolResult and custom context messages preserve and resolve deliverables across both bridge and provider paths', () => {
  const paths = ['results/report.pdf']
  assert.deepEqual(
    finalDeliverablePathsFromMessage({
      role: 'assistant',
      api: 'cursor-agent',
      stopReason: 'stop',
      content: [
        { type: 'thinking', thinking: 'Inspect workspace' },
        { type: 'text', text: 'Checking intermediate/draft.md first.' },
        {
          type: 'toolCall',
          id: 'cursor-tc-1',
          name: 'write',
          arguments: { path: 'results/report.pdf', content: 'pdf' }
        },
        { type: 'thinking', thinking: 'Summarize outputs' },
        { type: 'text', text: answer(paths) }
      ]
    }),
    paths
  )

  const makeDeps = (): SessionEventPersistenceDeps => ({
    storage: {
      appendSessionEvent: (_sid, event) =>
        ({ id: 'evt-c1', seq: 1, createdAt: '2026-12-12T00:00:00Z', ...event }) as never,
      persistToolOutput: (_sid, input) => ({
        outputPreview: input.output,
        outputBytes: Buffer.byteLength(input.output),
        truncated: false
      }),
      toolOutputInlineLimit: 4096
    },
    shared: {
      createdAtFromSummary: () => ({}),
      extractAssistantText: (msg) =>
        Array.isArray((msg as { content?: unknown })?.content)
          ? (msg as { content: Array<{ text?: string }> }).content.map((p) => p.text ?? '').join('')
          : '',
      persistSdkCompactionNotice: () => null,
      persistSdkShakeEvent: () => null,
      redactStructuredValue: (v) => v
    }
  })

  const makeRun = (runId: string): SessionEventPersistenceRun => ({
    phiSessionId: 'session-cursor-p5',
    runId,
    thinkingBlocks: new Map(),
    thinkingBlockStartedAtMs: new Map(),
    compactionReasons: new Map(),
    agentToolCallIds: new Set(),
    sdkToolCallIds: new Set(),
    browserSdkToolCallIds: new Set(),
    persistedToolCallIds: new Set(),
    pendingProviderToolCalls: new Map()
  })

  const cursorClosingText = [
    'Created the four files in the project directory.',
    '',
    'Deliverables:',
    '- answer.txt — final answer to the resistance-mechanism question',
    '- trace.md — full analysis trace (objective through limitations)',
    '- `audit_report.md` — independent check of those statistics against the tables'
  ].join('\n')

  const expectedCandidates = [
    { path: 'answer.txt', description: 'final answer to the resistance-mechanism question' },
    { path: 'trace.md', description: 'full analysis trace (objective through limitations)' },
    {
      path: 'results/scientific_audit/AUDIT_REPORT.md',
      description: 'independent check of those statistics against the tables'
    }
  ]

  const writtenFiles = [
    ['c-1', 'answer.txt'],
    ['c-2', 'trace.md'],
    ['c-3', 'results/scientific_audit/AUDIT_REPORT.md'],
    ['c-4', 'scratch_cache.tmp']
  ] as const

  for (const emitSdkToolExecution of [true, false]) {
    const deps = makeDeps()
    const run = makeRun(emitSdkToolExecution ? 'run-bridge' : 'run-provider')

    if (emitSdkToolExecution) {
      for (const [id, path] of writtenFiles) {
        persistSessionEvent(
          run,
          {
            type: 'tool_execution_start',
            toolCallId: id,
            toolName: 'write',
            args: { path }
          } as never,
          deps
        )
        persistSessionEvent(
          run,
          {
            type: 'tool_execution_end',
            toolCallId: id,
            toolName: 'write',
            isError: false,
            result: { content: [{ type: 'text', text: 'Wrote file' }] }
          } as never,
          deps
        )
      }
    }

    persistSessionEvent(
      run,
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          api: 'cursor-agent',
          stopReason: 'stop',
          content: [
            { type: 'text', text: 'Let me inspect scratch_notes.md before writing.' },
            ...writtenFiles.map(([id, path]) => ({
              type: 'toolCall',
              id,
              name: 'write',
              arguments: { path, content: 'x' }
            })),
            { type: 'thinking', thinking: 'All four files written.' },
            { type: 'text', text: cursorClosingText }
          ]
        }
      } as never,
      deps
    )

    for (const [id] of writtenFiles) {
      const tr = {
        role: 'toolResult',
        toolCallId: id,
        toolName: 'write',
        content: [{ type: 'text', text: 'Wrote file' }],
        isError: false,
        timestamp: Date.now()
      }
      persistSessionEvent(run, { type: 'message_start', message: tr } as never, deps)
      persistSessionEvent(run, { type: 'message_end', message: tr } as never, deps)
    }
    const additionalCtxMsg = {
      role: 'custom',
      customType: 'additional-context',
      content: 'passive context',
      timestamp: Date.now()
    }
    persistSessionEvent(run, { type: 'message_start', message: additionalCtxMsg } as never, deps)
    persistSessionEvent(run, { type: 'message_end', message: additionalCtxMsg } as never, deps)
    persistSessionEvent(
      run,
      { type: 'turn_end', message: { role: 'assistant' }, toolResults: [] } as never,
      deps
    )
    persistSessionEvent(run, { type: 'agent_end', messages: [] } as never, deps)

    assert.deepEqual(run.finalDeliverableCandidates, expectedCandidates)

    persistSessionEvent(
      run,
      { type: 'message_start', message: { role: 'assistant' } } as never,
      deps
    )
    assert.equal(run.finalDeliverableCandidates, undefined)
    assert.equal(run.finalDeliverablePaths, undefined)
  }
})

test('run-artifact ledger normalizes Windows drive-letter paths and file:///C:/ URIs', () => {
  const roots = ['C:\\Users\\Alice\\project']
  assert.equal(
    normalizeCandidatePath('C:\\Users\\Alice\\project\\reports\\summary.pdf', roots),
    'reports/summary.pdf'
  )
  assert.equal(
    normalizeCandidatePath('c:/users/alice/project/results/table.csv', roots),
    'results/table.csv'
  )
  assert.equal(
    normalizeCandidatePath('file:///C:/Users/Alice/project/figures/plot.png', roots),
    'figures/plot.png'
  )
  assert.equal(normalizeCandidatePath('D:\\Other\\outside.pdf', roots), undefined)
})

test('bash-generated deliverable with inline 输出文件 label, bold/CJK bare filenames, and mtime-verified prose fallback filters out read-only inputs', async () => {
  const { mkdtempSync, rmSync, utimesSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { validatePresentedFiles } = await import('../src/main/agent/deliverables/present-files')
  const { createDeliverablesPresentation } =
    await import('../src/main/agent/host-requests/deliverables-presentation')

  const workspaceDir = mkdtempSync(join(tmpdir(), 'phi-bash-deliverables-'))
  try {
    // Pre-existing read-only inputs backdated well before the run
    const oldTime = new Date(Date.now() - 120_000)
    const taskJson = join(workspaceDir, 'task.json')
    const inputCsv = join(workspaceDir, 'input_data.csv')
    writeFileSync(taskJson, '{"expected_output":"gam_performance.csv"}\n')
    writeFileSync(inputCsv, 'Age,BMI\n30,22\n')
    utimesSync(taskJson, oldTime, oldTime)
    utimesSync(inputCsv, oldTime, oldTime)

    const makeDeps = (): SessionEventPersistenceDeps => ({
      storage: {
        appendSessionEvent: (_sid, event) =>
          ({ id: 'evt-b1', seq: 1, createdAt: '2026-12-18T00:00:00Z', ...event }) as never,
        persistToolOutput: (_sid, input) => ({
          outputPreview: input.output,
          outputBytes: Buffer.byteLength(input.output),
          truncated: false
        }),
        toolOutputInlineLimit: 4096
      },
      shared: {
        createdAtFromSummary: () => ({}),
        extractAssistantText: () => '',
        persistSdkCompactionNotice: () => null,
        persistSdkShakeEvent: () => null,
        redactStructuredValue: (v) => v
      }
    })

    const makeRun = (runId: string): SessionEventPersistenceRun => ({
      phiSessionId: 'session-bash-1',
      runId,
      thinkingBlocks: new Map(),
      thinkingBlockStartedAtMs: new Map(),
      compactionReasons: new Map(),
      agentToolCallIds: new Set(),
      sdkToolCallIds: new Set(),
      browserSdkToolCallIds: new Set(),
      persistedToolCallIds: new Set(),
      pendingProviderToolCalls: new Map()
    })

    // Case 1: Exact screenshot reproduction — bash creates gam_performance.csv, no present_files, no HTML comment,
    // inline `输出文件：gam_performance.csv` line + prose mention
    const run1 = makeRun('run-bash-inline')
    const deps = makeDeps()
    persistSessionEvent(
      run1,
      {
        type: 'tool_execution_start',
        toolCallId: 'b-1',
        toolName: 'bash',
        args: { command: 'python3 fit.py' }
      } as never,
      deps
    )
    writeFileSync(join(workspaceDir, 'gam_performance.csv'), 'Metric,Value\nR2,0.891761\n')
    persistSessionEvent(
      run1,
      {
        type: 'tool_execution_end',
        toolCallId: 'b-1',
        toolName: 'bash',
        isError: false,
        result: { content: [{ type: 'text', text: 'Done' }] }
      } as never,
      deps
    )
    persistSessionEvent(
      run1,
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [
            {
              type: 'text',
              text: [
                '已完成 GAM 拟合与评估，并生成 gam_performance.csv 。',
                '输出文件：gam_performance.csv （列：`Metric`, `Value`）。'
              ].join('\n')
            }
          ]
        }
      } as never,
      deps
    )
    assert.deepEqual(run1.finalDeliverableCandidates, [{ path: 'gam_performance.csv' }])

    // Case 2: Pure prose without ANY deliverable label/heading (plus bold & CJK-adjacent bare filenames),
    // mentioning BOTH old read-only inputs (`task.json`, `input_data.csv`) AND newly created `gam_performance.csv`
    const run2 = makeRun('run-bash-prose')
    persistSessionEvent(
      run2,
      {
        type: 'tool_execution_start',
        toolCallId: 'b-2',
        toolName: 'bash',
        args: { command: 'python3 fit.py' }
      } as never,
      deps
    )
    writeFileSync(join(workspaceDir, 'gam_performance.csv'), 'Metric,Value\nR2,0.891761\n')
    persistSessionEvent(
      run2,
      {
        type: 'tool_execution_end',
        toolCallId: 'b-2',
        toolName: 'bash',
        isError: false,
        result: { content: [{ type: 'text', text: 'Done' }] }
      } as never,
      deps
    )
    persistSessionEvent(
      run2,
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [
            {
              type: 'text',
              text: '已读取 **task.json** 与 input_data.csv，完成拟合后已生成gam_performance.csv。'
            }
          ]
        }
      } as never,
      deps
    )
    assert.deepEqual(run2.finalDeliverableCandidates, [
      { path: 'task.json', requireModifiedSinceRun: true },
      { path: 'input_data.csv', requireModifiedSinceRun: true },
      { path: 'gam_performance.csv', requireModifiedSinceRun: true }
    ])

    const emittedEvents: Array<Record<string, unknown>> = []
    const promptRun = {
      phiSessionId: 'session-bash-1',
      runId: 'run-bash-prose',
      cwd: workspaceDir,
      cancelled: false,
      opaqueExecution: run2.opaqueExecution
    }
    const presentation = createDeliverablesPresentation({
      agentDir: '/tmp/phi-agent',
      fields: {
        optionalStringField: (rec, key) =>
          typeof rec[key] === 'string' ? (rec[key] as string) : undefined
      },
      runs: { findByRuntimeSessionId: () => promptRun },
      sessions: { findById: () => ({ cwd: workspaceDir }) },
      projects: { getById: () => undefined },
      remote: {
        isProjectAnchorPath: () => false,
        ownsRuntimeSession: () => false,
        bindingKey: () => ''
      },
      files: {
        validateLocal: validatePresentedFiles,
        validateRemote: async () => ({ files: [], rejected: [] }),
        statSize: () => 0
      },
      timeline: {
        append: (_sid, event) => {
          emittedEvents.push(event)
          return event
        },
        broadcast: () => undefined
      }
    })

    const batch = await presentation.finalizePromptDeliverables(
      promptRun,
      'rt-bash-prose',
      run2.finalDeliverableCandidates!,
      new AbortController().signal
    )
    assert.equal(emittedEvents.length, 1)
    assert.deepEqual(
      batch?.files.map((f) => f.displayPath),
      ['gam_performance.csv']
    )
    assert.equal(batch?.rejected.length, 2)
    assert.ok(batch?.rejected.every((r) => /not modified during this run/i.test(r.reason)))

    // Case 3: Read-only run (only `read`, no bash/opaque execution) must NOT present mentioned inputs
    const run3 = makeRun('run-readonly')
    persistSessionEvent(
      run3,
      {
        type: 'tool_execution_start',
        toolCallId: 'r-1',
        toolName: 'read',
        args: { path: 'task.json' }
      } as never,
      deps
    )
    persistSessionEvent(
      run3,
      {
        type: 'tool_execution_end',
        toolCallId: 'r-1',
        toolName: 'read',
        isError: false,
        result: { content: [{ type: 'text', text: '{}' }] }
      } as never,
      deps
    )
    persistSessionEvent(
      run3,
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [{ type: 'text', text: 'Reviewed `task.json` and `input_data.csv`.' }]
        }
      } as never,
      deps
    )
    assert.equal(run3.finalDeliverableCandidates, undefined)
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('adversarial regression: bold-colon headings/labels, explicit section suppression, provider toolCall start timing, and ./path dedup', async () => {
  const { mkdtempSync, rmSync, writeFileSync, utimesSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { extractFinalReplyDeliverableItems } =
    await import('../src/main/agent/deliverables/run-artifact-ledger')
  const { validatePresentedFiles } = await import('../src/main/agent/deliverables/present-files')
  const { createDeliverablesPresentation } =
    await import('../src/main/agent/host-requests/deliverables-presentation')

  // 1. Bold-colon inline label (`**输出文件：**` and `**Deliverables:**`) + suppression of unverified prose mentions
  const zhBoldInline = extractFinalReplyDeliverableItems(
    [
      '已读取 task.json 并缓存了中间结果 tmp_stage.csv。',
      '**输出文件：** gam_performance.csv （列：Metric, Value）。'
    ].join('\n'),
    new Set(),
    undefined,
    { includeUnverifiedMentions: true }
  )
  assert.deepEqual(zhBoldInline, [{ path: 'gam_performance.csv' }])

  const enBoldHeading = extractFinalReplyDeliverableItems(
    [
      'Processed input_data.csv and wrote scratch tmp_cache.csv.',
      '**Deliverables:**',
      '- `final_report.pdf` — Executive summary',
      '**Next Steps:**',
      '- Review `task.json`.'
    ].join('\n'),
    new Set(),
    undefined,
    { includeUnverifiedMentions: true }
  )
  assert.deepEqual(enBoldHeading, [{ path: 'final_report.pdf', description: 'Executive summary' }])

  const enBoldInline = extractFinalReplyDeliverableItems(
    '**Deliverables:** `summary.csv`',
    new Set(),
    undefined,
    { includeUnverifiedMentions: true }
  )
  assert.deepEqual(enBoldInline, [{ path: 'summary.csv' }])

  // 2. Provider toolCall (e.g. cursor-agent `terminal` without `createdAt`) captures startedAtMs at toolCall start
  const deps: SessionEventPersistenceDeps = {
    storage: {
      appendSessionEvent: (_sessionId, event) =>
        ({ ...event, eventId: 'evt-1', seq: 1, createdAt: new Date().toISOString() }) as never,
      persistToolOutput: (_sessionId, input) => ({
        outputPreview: input.output,
        outputBytes: Buffer.byteLength(input.output),
        truncated: false
      }),
      toolOutputInlineLimit: 4096
    },
    shared: {
      createdAtFromSummary: () => ({}),
      extractAssistantText: () => '',
      persistSdkCompactionNotice: () => null,
      persistSdkShakeEvent: () => null,
      redactStructuredValue: (v) => v
    }
  }
  const providerRun: SessionEventPersistenceRun = {
    phiSessionId: 'session-adv',
    runId: 'run-provider-terminal',
    thinkingBlocks: new Map(),
    thinkingBlockStartedAtMs: new Map(),
    compactionReasons: new Map(),
    agentToolCallIds: new Set(),
    sdkToolCallIds: new Set(),
    browserSdkToolCallIds: new Set(),
    persistedToolCallIds: new Set(),
    pendingProviderToolCalls: new Map()
  }
  const startTs = Date.now() - 5_000
  persistSessionEvent(
    providerRun,
    {
      type: 'message_end',
      createdAt: new Date(startTs).toISOString(),
      message: {
        role: 'assistant',
        stopReason: 'toolUse',
        content: [
          {
            type: 'toolCall',
            id: 'call-term-1',
            name: 'terminal',
            arguments: { command: 'python run.py' }
          }
        ]
      }
    } as never,
    deps
  )
  assert.equal(providerRun.opaqueExecution?.startedAtMs, startTs)
  persistSessionEvent(
    providerRun,
    {
      type: 'message_end',
      message: {
        role: 'toolResult',
        toolCallId: 'call-term-1',
        isError: false,
        content: [{ type: 'text', text: 'ok' }]
      }
    } as never,
    deps
  )
  assert.equal(providerRun.opaqueExecution?.completed, true)
  assert.equal(providerRun.opaqueExecution?.startedAtMs, startTs)

  // 3. finalizePromptDeliverables deduplicates `./path` vs `path` (trusted wins) & ignores invalid startedAtMs
  const workspaceDir = mkdtempSync(join(tmpdir(), 'phi-adv-dedup-'))
  try {
    const oldFile = join(workspaceDir, 'gam_performance.csv')
    writeFileSync(oldFile, 'Metric,Value\nR2,0.9\n')
    const oldTime = new Date(Date.now() - 60_000)
    utimesSync(oldFile, oldTime, oldTime)

    // Invalid (NaN) startedAtMs must reject unverified candidates rather than bypassing mtime checks
    const invalidRun = {
      phiSessionId: 'session-adv',
      runId: 'run-invalid-ts',
      cwd: workspaceDir,
      cancelled: false,
      opaqueExecution: { startedAtMs: Number.NaN, completed: true }
    }
    const emitted: unknown[] = []
    const presentation = createDeliverablesPresentation({
      agentDir: join(workspaceDir, '.phi-agent'),
      fields: { optionalStringField: () => undefined },
      runs: {
        findByRuntimeSessionId: (id) => (id === 'rt-invalid' ? invalidRun : dedupRun)
      },
      sessions: { findById: () => ({ cwd: workspaceDir }) },
      projects: { getById: () => undefined },
      remote: {
        isProjectAnchorPath: () => false,
        ownsRuntimeSession: () => false,
        bindingKey: () => ''
      },
      files: {
        validateLocal: validatePresentedFiles,
        validateRemote: async () => ({ files: [], rejected: [] }),
        statSize: () => 0
      },
      timeline: {
        append: (_sid, event) => {
          emitted.push(event)
          return event
        },
        broadcast: () => undefined
      }
    })
    const invalidBatch = await presentation.finalizePromptDeliverables(
      invalidRun,
      'rt-invalid',
      [{ path: 'gam_performance.csv', requireModifiedSinceRun: true }],
      new AbortController().signal
    )
    assert.equal(invalidBatch, undefined)
    assert.equal(emitted.length, 0)

    // Dedup `./gam_performance.csv` (unverified) + `gam_performance.csv` (trusted with description)
    const dedupRun = {
      phiSessionId: 'session-adv',
      runId: 'run-dedup',
      cwd: workspaceDir,
      cancelled: false,
      opaqueExecution: { startedAtMs: Date.now(), completed: true }
    }
    const dedupBatch = await presentation.finalizePromptDeliverables(
      dedupRun,
      'rt-dedup',
      [
        { path: './gam_performance.csv', requireModifiedSinceRun: true },
        { path: 'gam_performance.csv', description: 'GAM metrics' }
      ],
      new AbortController().signal
    )
    assert.equal(dedupBatch?.files.length, 1)
    assert.equal(dedupBatch?.files[0]?.displayPath, 'gam_performance.csv')
    assert.equal(dedupBatch?.files[0]?.description, 'GAM metrics')
    assert.equal(dedupBatch?.rejected.length, 0)

    // Direct validatePresentedFiles with NaN/<=0 sinceMs fails closed
    const nanCheck = await validatePresentedFiles(
      workspaceDir,
      [{ path: 'gam_performance.csv' }],
      undefined,
      undefined,
      { requireModifiedSinceMsByPath: new Map([['gam_performance.csv', Number.NaN]]) }
    )
    assert.equal(nanCheck.files.length, 0)
    assert.deepEqual(nanCheck.rejected, [
      { path: 'gam_performance.csv', reason: 'File was not modified during this run' }
    ])
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true })
  }
})
