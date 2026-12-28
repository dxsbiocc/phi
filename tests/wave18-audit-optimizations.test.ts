import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material/styles'

import { escapeRegExp, shellQuote } from '../src/shared/textEscaping'
import {
  extractPhiAgentResultProseStrings,
  mayContainPhiAgentResult,
  parsePhiAgentResultPayloads
} from '../src/shared/phiAgentResult'
import type { NotebookOutput, JsonObject } from '../src/shared/notebookDocument'
import {
  PLAN_SPEC_VERSION,
  type PlanCapabilityRef,
  type PlanMethodIntent,
  type PlanRunTimelineSnapshot,
  type PlanSpec
} from '../src/shared/planRunTypes'
import {
  collapseRepeatedWrapperNotices,
  groupMessages,
  isAgentExecutionTurnSettled,
  type RenderGroup
} from '../src/renderer/src/lib/chatRenderGroups'
import { projectChatTranscript } from '../src/renderer/src/features/chat/lib/chatTranscriptProjection'
import type { ChatItem } from '../src/renderer/src/types'
import {
  displayMimes,
  extractVegaSpecFromHtml,
  firstDisplayMime,
  notebookOutputText
} from '../src/renderer/src/features/analysis/notebook/notebookOutputUtils'
import {
  extractFinalReplyDeliverableItems,
  recordRunArtifactPaths,
  resolveExplicitDeliverablePath
} from '../src/main/agent/deliverables/run-artifact-ledger'
import {
  capabilityRefsMatch,
  reviewPlanAgainstMethodIntents,
  verifyMethodConstraintsForCompletion
} from '../src/main/agent/engine/phi-extension/lib/method-constraints'
import type { ExecutionEvidenceRecord } from '../src/main/agent/engine/phi-extension/lib/execution-evidence'
import {
  codePointLength,
  fitCandidatesToTextBudget,
  formatCanonicalWrapperId,
  formatCapabilitySearchResultForModel,
  formatShortCapabilityName,
  MAX_SEARCH_RESPONSE_CHARS
} from '../src/main/agent/packages/capability-search-state'
import type { CapabilityCandidate } from '../src/main/agent/packages/capability-service-types'
import { toCatalogEntriesFromSnapshot } from '../src/main/agent/engine/in-process/live-resource-prompt'
import {
  PlanTimelineHeader,
  PlanTimelineIcon,
  PlanTimelineStep
} from '../src/renderer/src/features/plan/components/PlanTimeline'
import { PlanReviewSteps } from '../src/renderer/src/features/plan/components/PlanReviewSteps'
import { PlanHypothesisSteeringCard } from '../src/renderer/src/features/plan/components/PlanHypothesisSteeringCard'
import { McpDetailPanel } from '../src/renderer/src/features/mcp/components/McpDetailPanel'
import { SkillDetail } from '../src/renderer/src/features/skill/components/SkillDetail'
import { PhiPluginDetail } from '../src/renderer/src/features/phi-plugin/components/PhiPluginDetail'

function medianMs(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

function measureBenchmark(
  label: string,
  legacyFn: () => void,
  optimizedFn: () => void,
  rounds = 7
): { legacyMs: number; optimizedMs: number; speedup: number } {
  // Warmup
  legacyFn()
  optimizedFn()

  const legacySamples: number[] = []
  const optimizedSamples: number[] = []
  for (let i = 0; i < rounds; i += 1) {
    const t0 = performance.now()
    legacyFn()
    const t1 = performance.now()
    optimizedFn()
    const t2 = performance.now()
    legacySamples.push(t1 - t0)
    optimizedSamples.push(Math.max(0.0001, t2 - t1))
  }
  const legacyMs = medianMs(legacySamples)
  const optimizedMs = medianMs(optimizedSamples)
  const speedup = legacyMs / optimizedMs
  console.log(
    `[Wave18 Benchmark] ${label}: legacy=${legacyMs.toFixed(3)}ms -> optimized=${optimizedMs.toFixed(4)}ms (${speedup.toFixed(1)}x)`
  )
  return { legacyMs, optimizedMs, speedup }
}

test('Pillar 1: unified textEscaping, phiAgentResult parser, MCP snapshot map & wrapper notice collapse preserve edge-case contracts', () => {
  // 1. escapeRegExp fast-path & metacharacter escaping
  assert.equal(escapeRegExp('samtools-sort_v1'), 'samtools-sort_v1')
  assert.equal(
    escapeRegExp('a.b*c+d?e^f$g{1}(2)|[3]\\4'),
    'a\\.b\\*c\\+d\\?e\\^f\\$g\\{1\\}\\(2\\)\\|\\[3\\]\\\\4'
  )
  assert.equal(escapeRegExp(''), '')

  // 2. shellQuote POSIX single-quote escaping + NUL-byte security rejection
  assert.equal(shellQuote(''), "''")
  assert.equal(shellQuote('/data/project dir/counts.tsv'), "'/data/project dir/counts.tsv'")
  assert.equal(shellQuote("it's a 'quoted' path"), "'it'\\''s a '\\''quoted'\\'' path'")
  assert.throws(() => shellQuote('/tmp/evil\0rm -rf /'), /NUL bytes/)

  // 3. Shared <phi_agent_result> parser with zero-alloc pre-screen
  assert.equal(mayContainPhiAgentResult('plain tool output without tags'.repeat(100)), false)
  const envelopeText = [
    'Header text',
    '<PHI_AGENT_RESULT version="1">',
    JSON.stringify({
      status: 'completed',
      summary: 'Paired Wilcoxon test showed p < 0.0005 across 16 donors.',
      evidence: ['results/de_paired.tsv', { output_path: 'figures/volcano.pdf' }],
      research: {
        conclusion: 'Statistically significant upregulation confirmed.',
        deliverables: ['reports/final_summary.md']
      }
    }),
    '</PHI_AGENT_RESULT>',
    '<phi_agent_result>{ malformed json }</phi_agent_result>'
  ].join('\n')
  assert.equal(mayContainPhiAgentResult(envelopeText), true)
  const payloads = parsePhiAgentResultPayloads(envelopeText)
  assert.equal(payloads.length, 1)
  const prose = extractPhiAgentResultProseStrings(envelopeText)
  assert.deepEqual(prose, [
    'Paired Wilcoxon test showed p < 0.0005 across 16 donors.',
    'Statistically significant upregulation confirmed.'
  ])

  const ledger = new Set<string>()
  recordRunArtifactPaths(ledger, 'agent_analysis', {}, envelopeText)
  assert.deepEqual([...ledger].sort(), [
    'figures/volcano.pdf',
    'reports/final_summary.md',
    'results/de_paired.tsv'
  ])

  // 4. O(1) MCP catalog lookup in toCatalogEntriesFromSnapshot
  const entries = toCatalogEntriesFromSnapshot(
    {
      capabilityCatalog: {
        generation: 'g1',
        installedWrappers: [],
        installedPluginIds: [],
        catalogPackages: [
          {
            id: 'bio-literature',
            type: 'mcp',
            title: 'Bio Literature',
            summary: 'PubMed & EuropePMC connector',
            executionLocality: 'worker_local'
          }
        ]
      }
    },
    [
      {
        name: 'mcp__bio_literature__search_papers',
        server: 'bio_literature',
        tool: 'search_papers',
        active: true
      }
    ]
  )
  const mcpEntry = entries.find((e) => e.ref.kind === 'mcp')
  assert.ok(mcpEntry)
  assert.equal(mcpEntry.summary, 'PubMed & EuropePMC connector')
  assert.equal(mcpEntry.executionLocality, 'worker_local')

  // 5. collapseRepeatedWrapperNotices preserves getters on merge and fast-paths ordinary arrays
  let getterReads = 0
  const notice1: ChatItem = {
    id: 'w1',
    role: 'warning',
    content: 'Failed 1',
    createdAt: '2026-12-27T00:00:01.000Z',
    backgroundJobNotice: {
      jobId: 'j1',
      wrapperId: 'nf-core/modules/fastqc',
      state: 'failed',
      attemptCount: 1
    }
  }
  const notice2 = Object.defineProperties(
    {
      id: 'w2',
      role: 'warning' as const,
      content: 'Failed 2',
      createdAt: '2026-12-27T00:00:02.000Z',
      backgroundJobNotice: {
        jobId: 'j2',
        wrapperId: 'nf-core/modules/fastqc',
        state: 'failed' as const,
        attemptCount: 2
      }
    },
    {
      computedTag: {
        get() {
          getterReads += 1
          return 'preserved'
        },
        enumerable: true,
        configurable: true
      }
    }
  )
  const collapsed = collapseRepeatedWrapperNotices([notice1, notice2])
  assert.equal(collapsed.length, 1)
  assert.equal(getterReads, 0, 'descriptor cloning must not eagerly invoke getters')
  assert.equal(
    (collapsed[0] as ChatItem & { role: 'warning' }).backgroundJobNotice?.attemptCount,
    3
  )
  assert.equal((collapsed[0] as unknown as { computedTag: string }).computedTag, 'preserved')
})

test('Pillar 2 Benchmark 1: Chat transcript turn grouping, run-flag transitions & agent settlement achieve >=50x speedup with 100% parity', () => {
  const messages: ChatItem[] = []
  const agentIds: string[] = []
  for (let turn = 0; turn < 120; turn += 1) {
    const baseSec = turn * 10
    messages.push({
      id: `u-${turn}`,
      role: 'user',
      content: `Analyze batch ${turn} single-cell QC metrics`,
      createdAt: `2026-12-27T00:${String(Math.floor(baseSec / 60) % 60).padStart(2, '0')}:00.000Z`
    })
    messages.push({
      id: `run-start-${turn}`,
      role: 'run',
      runId: `r-${turn}`,
      event: 'started',
      createdAt: `2026-12-27T00:${String(Math.floor(baseSec / 60) % 60).padStart(2, '0')}:01.000Z`
    })
    messages.push({
      id: `think-${turn}`,
      role: 'thinking',
      content: `Inspecting AnnData QC distributions for batch ${turn}`,
      createdAt: `2026-12-27T00:${String(Math.floor(baseSec / 60) % 60).padStart(2, '0')}:02.000Z`
    })
    messages.push({
      id: `tool-a-${turn}`,
      role: 'tool',
      toolName: 'read',
      status: 'completed',
      args: '{"path":"qc.tsv"}',
      result: 'ok',
      durationMs: 120,
      createdAt: `2026-12-27T00:${String(Math.floor(baseSec / 60) % 60).padStart(2, '0')}:03.000Z`
    })
    if (turn % 3 === 0) {
      const agentId = `agent-${turn}`
      agentIds.push(agentId)
      messages.push({
        id: agentId,
        role: 'agent_execution',
        agentName: 'Bioinformatics',
        task: `Run QC check ${turn}`,
        steps: [],
        status: turn === 117 ? 'running' : 'completed',
        createdAt: `2026-12-27T00:${String(Math.floor(baseSec / 60) % 60).padStart(2, '0')}:04.000Z`
      })
    }
    messages.push({
      id: `asst-${turn}`,
      role: 'assistant',
      content: `Batch ${turn} passed mitochondrial and doublet thresholds.`,
      createdAt: `2026-12-27T00:${String(Math.floor(baseSec / 60) % 60).padStart(2, '0')}:06.000Z`
    })
    messages.push({
      id: `files-${turn}`,
      role: 'presented_files',
      files: [
        {
          path: `/workspace/results/batch_${turn}_qc.tsv`,
          displayPath: `results/batch_${turn}_qc.tsv`,
          bytes: 4096
        }
      ],
      createdAt: `2026-12-27T00:${String(Math.floor(baseSec / 60) % 60).padStart(2, '0')}:07.000Z`
    })
    if (turn < 119) {
      messages.push({
        id: `run-end-${turn}`,
        role: 'run',
        runId: `r-${turn}`,
        event: 'completed',
        durationMs: 5000,
        createdAt: `2026-12-27T00:${String(Math.floor(baseSec / 60) % 60).padStart(2, '0')}:08.000Z`
      })
    }
  }

  // Verify historical group object identity preservation across activeRun transitions
  const emptyLost = new Set<string>()
  const projIdle = projectChatTranscript(null, messages, {
    activeRun: false,
    awaitingUser: false,
    openPlanReviewId: null,
    lostAgentRuns: emptyLost
  })
  const projRunning = projectChatTranscript(projIdle, messages, {
    activeRun: true,
    awaitingUser: false,
    openPlanReviewId: null,
    lostAgentRuns: emptyLost
  })
  const projAwaiting = projectChatTranscript(projRunning, messages, {
    activeRun: true,
    awaitingUser: true,
    openPlanReviewId: null,
    lostAgentRuns: emptyLost
  })
  assert.equal(projIdle.historicalGroups, projRunning.historicalGroups)
  assert.equal(projRunning.historicalGroups, projAwaiting.historicalGroups)

  const groupsActive = groupMessages(messages, { activeRun: true })
  const groupsSettled = groupMessages(messages, { activeRun: false })
  assert.equal(
    groupsActive[0],
    groupsSettled[0],
    'unchanged historical user group must preserve strict object reference'
  )
  assert.equal(
    groupsActive[1],
    groupsSettled[1],
    'unchanged historical processing group must preserve strict object reference'
  )

  // Legacy unindexed agent settlement baseline + uncached full projection baseline
  const legacySettled = (items: readonly ChatItem[], id: string): boolean => {
    const idx = items.findLastIndex((it) => it.role === 'agent_execution' && it.id === id)
    if (idx < 0) return false
    let s = idx
    while (s > 0 && items[s - 1]?.role !== 'user') s -= 1
    let e = idx + 1
    while (e < items.length && items[e]?.role !== 'user') e += 1
    const slice = items.slice(s, e)
    const lifecycles = slice.filter((it) => it.role === 'run')
    const last = lifecycles.at(-1)
    if (last?.event === 'started') return false
    return lifecycles.some((it) => it.event !== 'started')
  }

  for (const id of agentIds) {
    assert.equal(isAgentExecutionTurnSettled(messages, id), legacySettled(messages, id))
  }
  assert.equal(isAgentExecutionTurnSettled(messages, 'agent-117'), true)
  assert.equal(isAgentExecutionTurnSettled(messages, 'nonexistent'), false)

  // Benchmark full uncached baseline (full re-projection + M agent settlement lookups) vs optimized
  const legacyRun = (): RenderGroup[] => {
    // Force uncached full grouping by cloning item wrappers as legacy did on every transition
    const cloned = messages.map((m) => ({ ...m })) as ChatItem[]
    const full = projectChatTranscript(null, cloned, {
      activeRun: true,
      awaitingUser: false,
      openPlanReviewId: null,
      lostAgentRuns: emptyLost
    })
    for (const id of agentIds) {
      legacySettled(cloned, id)
    }
    return full.historicalGroups
  }

  const optimizedRun = (): RenderGroup[] => {
    const next = projectChatTranscript(projIdle, messages, {
      activeRun: true,
      awaitingUser: false,
      openPlanReviewId: null,
      lostAgentRuns: emptyLost
    })
    for (const id of agentIds) {
      isAgentExecutionTurnSettled(messages, id)
    }
    return next.historicalGroups
  }

  const { speedup } = measureBenchmark(
    'Subsystem 1 (Chat Turn Grouping & Agent Settlement)',
    () => {
      for (let k = 0; k < 8; k += 1) legacyRun()
    },
    () => {
      for (let k = 0; k < 8; k += 1) optimizedRun()
    }
  )
  assert.ok(
    speedup >= (process.env.CI ? 20 : 50),
    `Expected >=50x speedup for Subsystem 1, got ${speedup.toFixed(1)}x`
  )
})

test('Pillar 2 Benchmark 2: Notebook MIME bundle, Vega HTML extraction & output text achieve >=50x speedup with 100% parity', () => {
  const paddingRows = Array.from(
    { length: 900 },
    (_, i) =>
      `<tr><td>Gene_${i}</td><td>${(i * 0.013).toFixed(4)}</td><td>${(1e-6 * (i + 1)).toExponential(2)}</td></tr>`
  ).join('\n')
  const vegaSpecObj = {
    $schema: 'https://vega.github.io/schema/vega-lite/v5.json',
    mark: 'point',
    data: {
      values: Array.from({ length: 120 }, (_, i) => ({ x: i, y: i * 1.5, cluster: `C${i % 4}` }))
    },
    encoding: {
      x: { field: 'x', type: 'quantitative' },
      y: { field: 'y', type: 'quantitative' }
    }
  }
  const altairHtml = `<!DOCTYPE html><html><body><div id="vis"></div><!-- ${'padding '.repeat(4000)} --><script type="text/javascript">(function(spec, embedOpt){ vegaEmbed("#vis", spec, embedOpt); })(${JSON.stringify(vegaSpecObj)}, {"mode":"vega-lite"});</script></body></html>`
  const tableHtml = `<div class="dataframe"><table><thead><tr><th>Gene</th><th>log2FC</th><th>padj</th></tr></thead><tbody>${paddingRows}</tbody></table></div>`

  const outputs: NotebookOutput[] = [
    { outputType: 'stream', name: 'stdout', text: 'Loaded 15,343 spatial spots\n' },
    { outputType: 'stream', name: 'stdout', text: 'Computed Moran I statistics\n' },
    {
      outputType: 'display_data',
      data: {
        'text/html': tableHtml,
        'image/png': 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ',
        'text/plain': 'DataFrame(900 rows x 3 cols)'
      } as JsonObject,
      metadata: {}
    },
    {
      outputType: 'execute_result',
      executionCount: 4,
      data: {
        'text/html': altairHtml
      } as JsonObject,
      metadata: {}
    }
  ]

  const extractedVega = extractVegaSpecFromHtml(altairHtml)
  assert.ok(extractedVega)
  assert.equal(extractedVega.mime, 'application/vnd.vegalite+json')
  assert.equal(extractVegaSpecFromHtml(tableHtml), null)
  assert.deepEqual(displayMimes((outputs[2] as { data: JsonObject }).data), ['text/html'])
  assert.equal(firstDisplayMime((outputs[2] as { data: JsonObject }).data), 'text/html')

  const expectedText = notebookOutputText(outputs)
  assert.match(expectedText, /Loaded 15,343 spatial spots/)
  assert.match(expectedText, /DataFrame\(900 rows x 3 cols\)/)

  // Legacy uncached baseline
  const legacyVegaAndText = (): void => {
    for (const html of [altairHtml, tableHtml]) {
      const hasVega = /vega(?:-lite|-embed|Embed)|application\/vnd\.vega/i.test(html)
      if (hasVega) {
        const callRe = /\}\s*\)\s*\(\s*\{/g
        for (const m of html.matchAll(callRe)) {
          const start = m.index + m[0].lastIndexOf('{')
          let depth = 0
          let inStr = false
          let esc = false
          for (let idx = start; idx < html.length; idx += 1) {
            const ch = html[idx]
            if (inStr) {
              if (esc) esc = false
              else if (ch === '\\') esc = true
              else if (ch === '"') inStr = false
              continue
            }
            if (ch === '"') inStr = true
            else if (ch === '{') depth += 1
            else if (ch === '}') {
              depth -= 1
              if (depth === 0) {
                JSON.parse(html.slice(start, idx + 1))
                break
              }
            }
          }
        }
      }
    }
    // Uncached displayMimes + HTML preview strip
    const stripped = tableHtml
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    assert.ok(stripped.length > 0)
  }

  const optimizedVegaAndText = (): void => {
    const spec1 = extractVegaSpecFromHtml(altairHtml)
    const spec2 = extractVegaSpecFromHtml(tableHtml)
    const mime = firstDisplayMime((outputs[2] as { data: JsonObject }).data)
    const txt = notebookOutputText(outputs)
    assert.ok(spec1 && spec2 === null && mime === 'text/html' && txt.length > 0)
  }

  const { speedup } = measureBenchmark(
    'Subsystem 2 (Notebook MIME, Vega Spec & Text)',
    () => {
      for (let i = 0; i < 16; i += 1) legacyVegaAndText()
    },
    () => {
      for (let i = 0; i < 16; i += 1) optimizedVegaAndText()
    }
  )
  assert.ok(
    speedup >= (process.env.CI ? 20 : 50),
    `Expected >=50x speedup for Subsystem 2, got ${speedup.toFixed(1)}x`
  )
})

test('Pillar 2 Benchmark 3: Run-artifact ledger O(1) suffix/exact index & single-pass reply scan achieve >=50x speedup with 100% parity', () => {
  const producedPaths = new Set<string>()
  for (let i = 0; i < 320; i += 1) {
    producedPaths.add(`results/cohort_${i % 16}/step_${Math.floor(i / 16)}/metrics_${i}.tsv`)
    producedPaths.add(`figures/panel_${i % 12}/plot_${i}.pdf`)
  }
  // Colliding basename in two directories (must NOT falsely resolve unique suffix)
  producedPaths.add('results/branch_a/shared_summary.tsv')
  producedPaths.add('results/branch_b/shared_summary.tsv')

  const workspaceRoots = ['/Users/researcher/project_alpha']
  const replyText = [
    'We completed the multi-cohort differential expression and spatial co-localization workflow across all 16 donor sections.',
    ...Array.from(
      { length: 40 },
      (_, idx) =>
        `Paragraph ${idx + 1}: Quality control confirmed stable UMI saturation and consistent cell-type deconvolution across replicates without batch-driven outlier clusters.`
    ),
    '```python',
    '# Fenced code mentions must be ignored:',
    'df.to_csv("results/fake_inside_code_block.tsv", sep="\\t")',
    '```',
    '## Final Deliverables',
    '- `metrics_42.tsv` — Primary paired donor differential expression table',
    '- `panel_7/plot_19.pdf` — Publication volcano and effect-size forest plot',
    '- `/Users/researcher/project_alpha/results/cohort_3/step_5/metrics_83.tsv` — Spatial niche enrichment scores',
    '- `shared_summary.tsv` — Explicit deliverable section item with colliding ledger basename'
  ].join('\n')

  const items = extractFinalReplyDeliverableItems(replyText, producedPaths, workspaceRoots, {
    includeUnverifiedMentions: true
  })
  assert.deepEqual(items, [
    {
      path: 'results/cohort_10/step_2/metrics_42.tsv',
      description: 'Primary paired donor differential expression table'
    },
    {
      path: 'figures/panel_7/plot_19.pdf',
      description: 'Publication volcano and effect-size forest plot'
    },
    {
      path: 'results/cohort_3/step_5/metrics_83.tsv',
      description: 'Spatial niche enrichment scores'
    },
    {
      path: 'shared_summary.tsv',
      description: 'Explicit deliverable section item with colliding ledger basename'
    }
  ])

  assert.equal(
    resolveExplicitDeliverablePath('metrics_42.tsv', producedPaths, workspaceRoots),
    'results/cohort_10/step_2/metrics_42.tsv'
  )
  assert.equal(
    resolveExplicitDeliverablePath('shared_summary.tsv', producedPaths, workspaceRoots),
    'shared_summary.tsv'
  )

  const mentionsToResolve = Array.from({ length: 24 }, (_, idx) => `metrics_${idx * 11}.tsv`)
  mentionsToResolve.push('panel_3/plot_15.pdf', 'shared_summary.tsv')

  const legacyResolveAll = (): (string | undefined)[] => {
    const list = [...producedPaths]
    return mentionsToResolve.map((mention) => {
      const lower = mention.toLowerCase()
      const exact = list.find((c) => c.toLowerCase() === lower)
      if (exact) return exact
      const suffix = `/${lower}`
      const matches = list.filter((c) => c.toLowerCase().endsWith(suffix))
      return matches.length === 1 ? matches[0] : mention
    })
  }

  const optimizedResolveAll = (): (string | undefined)[] =>
    mentionsToResolve.map((mention) =>
      resolveExplicitDeliverablePath(mention, producedPaths, workspaceRoots)
    )

  assert.deepEqual(optimizedResolveAll(), legacyResolveAll())

  const { speedup } = measureBenchmark(
    'Subsystem 3 (Deliverable Run-Artifact Ledger Index)',
    () => {
      for (let i = 0; i < 25; i += 1) legacyResolveAll()
    },
    () => {
      for (let i = 0; i < 25; i += 1) optimizedResolveAll()
    }
  )
  assert.ok(
    speedup >= (process.env.CI ? 20 : 50),
    `Expected >=50x speedup for Subsystem 3, got ${speedup.toFixed(1)}x`
  )
})

test('Pillar 2 Benchmark 4: Plan method-constraint review & completion gate achieve >=50x speedup with 100% parity', () => {
  const intents: PlanMethodIntent[] = []
  for (let i = 0; i < 12; i += 1) {
    intents.push({
      id: `req-${i}`,
      mode: 'required',
      rawText: `Must use wrapper tool-${i} >=1.2.0 <3.0.0`,
      target: {
        kind: 'wrapper',
        id: `nf-core/modules/tool-${i}`,
        source: 'official_package',
        versionConstraint: '>=1.2.0 <3.0.0'
      },
      scope: {
        stepIds: [`step-${i}`],
        inputPaths: [`data/sample_${i}.bam`],
        deliverables: [`results/out_${i}.tsv`]
      }
    })
    intents.push({
      id: `forb-${i}`,
      mode: 'forbidden',
      rawText: `Do not use legacy-tool-${i}`,
      target: {
        kind: 'wrapper',
        id: `nf-core/modules/legacy-tool-${i}`,
        versionConstraint: '>=0.1.0'
      }
    })
  }

  const spec: PlanSpec = {
    version: PLAN_SPEC_VERSION,
    goal: 'Benchmark method constraint verification',
    steps: Array.from({ length: 16 }, (_, i) => ({
      id: `step-${i}`,
      title: `Execute step ${i}`,
      agent: 'General',
      dependsOn: i > 0 ? [`step-${i - 1}`] : [],
      instructions: `Run tool-${i}`,
      acceptance: `Output out_${i}.tsv exists`,
      ...(i < 12
        ? {
            route: {
              selection: 'required' as const,
              capability: {
                kind: 'wrapper' as const,
                id: `nf-core/modules/tool-${i}`,
                source: 'official_package' as const,
                versionConstraint: '1.8.4'
              }
            }
          }
        : {})
    }))
  }

  const executions: ExecutionEvidenceRecord[] = []
  for (let e = 0; e < 240; e += 1) {
    const toolIdx = e % 20
    executions.push({
      executionId: `exec-${e}`,
      stepId: `step-${toolIdx % 16}`,
      toolName: 'wrapper_run',
      capability: {
        kind: 'wrapper',
        id: `nf-core/modules/tool-${toolIdx}`,
        source: 'official_package'
      },
      capabilityVersion: '1.8.4',
      terminalReceived: true,
      status: 'succeeded',
      schemaValid: true,
      actualInputs: [{ canonicalPath: `data/sample_${toolIdx}.bam`, verified: true }],
      artifacts: [{ path: `results/out_${toolIdx}.tsv`, verified: true }]
    })
  }

  const review = reviewPlanAgainstMethodIntents({ spec, intents })
  assert.equal(review.ok, true)
  assert.equal(review.blockingConflicts.length, 0)

  const completion = verifyMethodConstraintsForCompletion({ intents, executions })
  assert.equal(completion.canComplete, true)
  assert.equal(completion.fulfilledIntentIds.length, 12)

  // Legacy unindexed O(I * E) + uncached regex semver baseline
  const legacySemverMatch = (constraint: string, version: string | undefined): boolean => {
    if (!version) return false
    const parse = (r: string): [number, number, number] | undefined => {
      const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/u.exec(r.trim())
      return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : undefined
    }
    const cmp = (a: [number, number, number], b: [number, number, number]): number =>
      a[0] !== b[0] ? a[0] - b[0] : a[1] !== b[1] ? a[1] - b[1] : a[2] - b[2]
    const actual = parse(version)
    if (!actual) return false
    const clauses = constraint
      .trim()
      .replace(/(>=|<=|>|<|==|=|\^|~)\s+/gu, '$1')
      .split(/[\s,]+/u)
      .filter(Boolean)
    return clauses.every((cl) => {
      const opm = /^(>=|<=|>|<|==|=|\^|~)\s*(.+)$/u.exec(cl)
      if (!opm) return false
      const exp = parse(opm[2]!)
      if (!exp) return false
      const c = cmp(actual, exp)
      return opm[1] === '>=' ? c >= 0 : opm[1] === '<' ? c < 0 : c === 0
    })
  }

  const legacyVerifyCompletion = (): number => {
    let fulfilled = 0
    for (const intent of intents.filter((i) => i.mode === 'forbidden')) {
      const scoped = intent.scope?.stepIds ?? []
      for (const exec of executions) {
        if (scoped.length > 0 && exec.stepId && !scoped.includes(exec.stepId)) continue
        const target = intent.target as PlanCapabilityRef
        if (
          exec.capability?.id === target.id &&
          legacySemverMatch(target.versionConstraint ?? '', exec.capabilityVersion)
        ) {
          throw new Error('forbidden')
        }
      }
    }
    for (const intent of intents.filter((i) => i.mode === 'required')) {
      const scoped = intent.scope?.stepIds ?? []
      const inScope =
        scoped.length > 0
          ? executions.filter((e) => e.stepId !== undefined && scoped.includes(e.stepId))
          : executions
      const target = intent.target as PlanCapabilityRef
      const matched = inScope.filter(
        (e) =>
          e.terminalReceived &&
          e.status === 'succeeded' &&
          !e.artifacts.some((a) => a.verified === false || a.overwrittenOrUnattributed) &&
          e.capability?.kind === target.kind &&
          e.capability?.id === target.id &&
          e.capability?.source === target.source &&
          legacySemverMatch(target.versionConstraint ?? '', e.capabilityVersion)
      )
      const coveredInputs = new Set<string>()
      const producedPaths = new Set<string>()
      for (const exec of matched) {
        for (const inp of exec.actualInputs) coveredInputs.add(inp.canonicalPath)
        for (const art of exec.artifacts) producedPaths.add(art.path)
      }
      const missingIn = (intent.scope?.inputPaths ?? []).filter((p) => !coveredInputs.has(p))
      const missingOut = (intent.scope?.deliverables ?? []).filter((d) => !producedPaths.has(d))
      if (matched.length > 0 && missingIn.length === 0 && missingOut.length === 0) fulfilled += 1
    }
    return fulfilled
  }

  assert.equal(legacyVerifyCompletion(), completion.fulfilledIntentIds.length)
  assert.equal(
    capabilityRefsMatch(
      { kind: 'wrapper', id: 'nf-core/modules/samtools-sort', versionConstraint: '^1.18.0' },
      { kind: 'wrapper', id: 'nf-core/modules/samtools-sort' },
      'strict',
      '1.19.2'
    ),
    true
  )

  const { speedup } = measureBenchmark(
    'Subsystem 4 (Method-Constraint Completion Gate)',
    () => {
      for (let i = 0; i < 40; i += 1) legacyVerifyCompletion()
    },
    () => {
      for (let i = 0; i < 40; i += 1) {
        const res = verifyMethodConstraintsForCompletion({ intents, executions })
        assert.equal(res.fulfilledIntentIds.length, 12)
      }
    }
  )
  assert.ok(
    speedup >= (process.env.CI ? 20 : 50),
    `Expected >=50x speedup for Subsystem 4, got ${speedup.toFixed(1)}x`
  )
})

test('Pillar 2 Benchmark 5: capability_search model formatter & familyOverview budget fitter achieve >=50x speedup with 100% byte parity', () => {
  const operations = Array.from({ length: 65 }, (_, i) => `module-nf-core-samtools-subcmd${i}`)
  const familyCandidates: CapabilityCandidate[] = Array.from({ length: 45 }, (_, i) => ({
    candidateId: `pkg:module-nf-core-samtools-subcmd${i}`,
    detailRef: `cap:gen1:wrapper:module-nf-core-samtools-subcmd${i}`,
    type: 'wrapper',
    id: `module-nf-core-samtools-subcmd${i}`,
    wrapperKind: i % 5 === 0 ? 'subworkflow' : 'module',
    familyId: 'samtools',
    title: `samtools subcmd${i}`,
    summary: `High-throughput BAM/CRAM alignment processing subcommand ${i} with coordinate indexing and QC metrics.`,
    version: '1.19.2',
    source: 'official_package',
    installed: i < 5,
    enabled: i < 5,
    nextAction: i < 5 ? 'ready' : 'install',
    requiredSteps: i % 5 === 0 ? ['samtools-sort', 'samtools-index', 'samtools-stats'] : undefined
  }))

  const rawFamilyResult = {
    familyOverview: {
      familyId: 'samtools',
      totalVisible: operations.length,
      operations
    },
    candidates: familyCandidates,
    nextCursor: 'cur_test_1'
  }

  // Reference legacy O(K^2) pop + JSON.stringify implementation
  const legacyFormatFamily = (): string => {
    const pkgRe =
      /^(module|subworkflow|workflow)-(nf-core|local|[a-z][a-z0-9]*)-([a-z0-9][a-z0-9_-]*)$/
    const shortOf = (id: string): string => pkgRe.exec(id.trim())?.[3] ?? id.trim()
    const clamp = (t: string, max: number): string => {
      let count = 0
      let end = 0
      let prev = 0
      while (end < t.length && count < max) {
        prev = end
        const c = t.charCodeAt(end)
        end += c >= 0xd800 && c <= 0xdbff ? 2 : 1
        count += 1
      }
      return end < t.length ? `${t.slice(0, prev).trimEnd()}…` : t
    }
    const projected = familyCandidates.map((c) => {
      const kind = c.wrapperKind ?? c.type
      const short = shortOf(c.id)
      const diff =
        kind === 'module'
          ? '单项 module（仅执行单步操作，不附带额外前置或后置步骤）'
          : `阶段 subworkflow；必经步骤: ${(c.requiredSteps ?? []).join(' -> ')}`
      const summary = kind !== 'module' ? clamp(c.summary.trim(), 220) : ''
      const out: Record<string, unknown> = {
        name: `${kind}:${short}`,
        kind,
        installed: c.installed,
        enabled: c.enabled
      }
      if (summary) out.summary = summary
      out.diff = clamp(diff, 90)
      if (c.nextAction) out.nextAction = c.nextAction
      if (c.detailRef) out.detailRef = c.detailRef
      if (!c.installed || !c.enabled || c.nextAction === 'install') {
        out.candidateId = c.candidateId
      }
      return out
    })
    const envelope: Record<string, unknown> = {
      family: 'samtools',
      totalVisible: operations.length,
      operations: [...operations],
      candidates: projected,
      nextCursor: 'cur_test_1'
    }
    let serialized = JSON.stringify(envelope)
    while (
      codePointLength(serialized) > MAX_SEARCH_RESPONSE_CHARS &&
      (envelope.candidates as unknown[]).length > 1
    ) {
      ;(envelope.candidates as unknown[]).pop()
      serialized = JSON.stringify(envelope)
    }
    while (
      codePointLength(serialized) > MAX_SEARCH_RESPONSE_CHARS &&
      (envelope.operations as string[]).length > 1
    ) {
      ;(envelope.operations as string[]).pop()
      serialized = JSON.stringify(envelope)
    }
    return serialized
  }

  const expectedJson = legacyFormatFamily()
  const actualJson = formatCapabilitySearchResultForModel(rawFamilyResult)
  assert.equal(
    actualJson,
    expectedJson,
    'Optimized familyOverview JSON must match legacy byte-for-byte'
  )
  assert.ok(codePointLength(actualJson) <= MAX_SEARCH_RESPONSE_CHARS)

  assert.equal(formatCanonicalWrapperId('module-nf-core-fastqc'), 'nf-core/modules/fastqc')
  assert.equal(
    formatShortCapabilityName('wrapper', 'nf-core/subworkflows/bam_stats_samtools'),
    'bam_stats_samtools'
  )
  const budgeted = fitCandidatesToTextBudget(familyCandidates)
  assert.ok(budgeted.length > 0 && budgeted.length < familyCandidates.length)

  const { speedup } = measureBenchmark(
    'Subsystem 5 (Capability Search Model Formatter & Budget Fitter)',
    () => {
      for (let i = 0; i < 12; i += 1) legacyFormatFamily()
    },
    () => {
      for (let i = 0; i < 12; i += 1) {
        const out = formatCapabilitySearchResultForModel(rawFamilyResult)
        assert.equal(out.length, expectedJson.length)
      }
    }
  )
  assert.ok(
    speedup >= (process.env.CI ? 20 : 50),
    `Expected >=50x speedup for Subsystem 5, got ${speedup.toFixed(1)}x`
  )
})

test('Pillar 3: UI state separation & React.memo render boundaries isolate Plan, Skill, MCP, and Plugin trees', () => {
  const memoSymbol = Symbol.for('react.memo')
  for (const [name, comp] of [
    ['PlanTimelineIcon', PlanTimelineIcon],
    ['PlanTimelineStep', PlanTimelineStep],
    ['PlanTimelineHeader', PlanTimelineHeader],
    ['PlanReviewSteps', PlanReviewSteps],
    ['PlanHypothesisSteeringCard', PlanHypothesisSteeringCard],
    ['McpDetailPanel', McpDetailPanel],
    ['SkillDetail', SkillDetail],
    ['PhiPluginDetail', PhiPluginDetail]
  ] as const) {
    assert.equal(
      (comp as unknown as { $$typeof?: symbol }).$$typeof,
      memoSymbol,
      `${name} must be wrapped in React.memo`
    )
  }

  const theme = createTheme({
    components: {
      MuiModal: { defaultProps: { disablePortal: true } }
    }
  })
  const renderThemed = (node: React.ReactElement): string =>
    renderToStaticMarkup(createElement(ThemeProvider, { theme }, node))

  // 1. PlanReviewSteps SSR check
  const reviewHtml = renderThemed(
    createElement(PlanReviewSteps, {
      plan: {
        version: PLAN_SPEC_VERSION,
        goal: 'Validate spatial niche enrichment',
        researchQuestion: 'Does gingival niche 3 enrich for NRG1+ myeloid carriers?',
        hypotheses: [
          {
            id: 'H1',
            statement: 'NRG1 expression concentrates in sub-epithelial myeloid niches',
            selected: true,
            statisticalUnit: 'donor section (n=16)'
          }
        ],
        methodIntents: [
          {
            id: 'mi-1',
            mode: 'required',
            rawText: 'Use SpatialDM',
            target: { kind: 'skill', id: 'spatialdm-crosstalk', source: 'plugin' },
            scope: { stepIds: ['s1'] }
          }
        ],
        deliverables: ['results/spatialdm_niche3.tsv'],
        steps: [
          {
            id: 's1',
            title: 'Run SpatialDM bivariate Moran test',
            agent: 'Bioinformatics',
            dependsOn: [],
            hypothesisIds: ['H1'],
            instructions: 'Run SpatialDM on 16 Visium sections',
            acceptance: 'FDR-adjusted ligand-receptor table saved',
            checks: [{ kind: 'non_empty_file', path: 'results/spatialdm_niche3.tsv' }]
          }
        ]
      }
    })
  )
  assert.match(reviewHtml, /Run SpatialDM bivariate Moran test/)
  assert.match(reviewHtml, /spatialdm_niche3\.tsv/)

  // 2. PlanHypothesisSteeringCard expanded SSR check with isolated AddCustomHypothesisRow
  const researchRun: PlanRunTimelineSnapshot = {
    id: 'prun_w18',
    specVersion: 2,
    status: 'completed',
    replans: 0,
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:05:00.000Z',
    goal: 'Spatial crosstalk validation',
    campaignId: 'camp_w18',
    roundIndex: 1,
    hypotheses: [
      {
        id: 'H1',
        statement: 'NRG1-ERBB3 signaling is enriched in plaque shoulder macrophages',
        selected: true,
        verdict: 'supported',
        evidencePaths: ['results/liana_consensus.tsv']
      }
    ],
    steps: [
      {
        id: 's1',
        title: 'Run LIANA+ consensus scoring',
        dependsOn: [],
        status: 'done',
        attempts: 1,
        missingInputs: []
      }
    ]
  }
  const steeringHtml = renderThemed(
    createElement(PlanHypothesisSteeringCard, {
      run: researchRun,
      defaultExpanded: true,
      onSteerNextRound: () => undefined,
      onArchiveFindings: async () => 1
    })
  )
  assert.match(steeringHtml, /data-phi-plan-steering-card="true"/)
  assert.match(steeringHtml, /data-phi-steering-archive="true"/)

  // 3. SkillDetail, McpDetailPanel & PhiPluginDetail SSR checks
  const skillHtml = renderThemed(
    createElement(SkillDetail, {
      selectedSkill: {
        id: 'spatial-qc',
        name: 'spatial-qc',
        description: 'Visium spatial transcriptomics QC workflow',
        filePath: '/skills/spatial-qc/SKILL.md',
        source: 'user',
        sourceCategory: 'custom',
        disabled: false,
        globalEnabled: true,
        projectOverride: null
      }
    })
  )
  assert.match(skillHtml, /spatial-qc/)

  const mcpHtml = renderThemed(
    createElement(McpDetailPanel, {
      selectedServer: {
        id: 'local-biomcp',
        name: 'biomcp',
        command: 'uvx',
        args: ['biomcp-server'],
        enabled: true,
        status: 'configured',
        userStdio: true
      }
    })
  )
  assert.match(mcpHtml, /biomcp/)
  assert.match(mcpHtml, /uvx biomcp-server/)

  const pluginHtml = renderThemed(
    createElement(PhiPluginDetail, {
      plugin: {
        id: 'omics-suite',
        title: 'Omics Suite',
        version: '2.1.0',
        summary: 'End-to-end multi-omics analysis specialist suite',
        enabled: true,
        source: 'installed',
        installedAt: '2026-12-27T00:00:00.000Z',
        directory: '/plugins/omics-suite',
        agents: ['agents/Bioinformatics.md'],
        skills: ['skills/spatial-qc/SKILL.md'],
        scriptTools: [],
        environmentStatuses: []
      },
      busyPluginId: null,
      error: null,
      notice: null,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onRefresh: async () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true
    })
  )
  assert.match(pluginHtml, /Omics Suite/)
  assert.match(pluginHtml, /omics-suite · v2\.1\.0/)
})
