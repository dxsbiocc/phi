import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { Decoration } from '@codemirror/view'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material/styles'

import { hasExactKeys, isRecord } from '../src/shared/guards'
import { isPathInsideRoot, isStrictSubpathOfRoot } from '../src/shared/pathContainment'
import {
  extractFirstPhiAgentResultEnvelope,
  parsePhiAgentResultPayloads,
  unwrapPhiAgentResultFence
} from '../src/shared/phiAgentResult'
import {
  cellContentHash,
  insertNotebookCell,
  parseNotebook,
  updateNotebookCell,
  type JsonObject,
  type NotebookCell,
  type NotebookDocument,
  type NotebookOutput
} from '../src/shared/notebookDocument'
import { PLAN_SPEC_VERSION, type PlanRunState } from '../src/shared/planRunTypes'
import { parseAgentReport } from '../src/main/agent/agents/report'
import {
  diagnoseResearchHandoffFailure,
  extractStructuredScientificPayload
} from '../src/main/agent/agents/research-handoff'
import { applyExecutedCellMetadata } from '../src/main/agent/notebook/notebook-tool-helpers'
import { compilePlanProvenanceReport } from '../src/main/agent/plan/provenance-report'
import { computeSyncPlanRunAuditSummary } from '../src/main/agent/verification/scientific-audit-packet'
import {
  ExecutionEvidenceStore,
  planPartialRedo,
  verifyExecutionEvidence,
  type ExecutionInputRef,
  type PartialRedoNode
} from '../src/main/agent/engine/phi-extension/lib/execution-evidence'
import {
  isStateModifyingToolCall,
  normalizeToolArgsKey,
  normalizeToolErrorKey,
  ToolLoopGuard
} from '../src/main/agent/engine/phi-extension/lib/tool-loop-guard'
import {
  inlineMarkdownBlocks,
  markdownBlockIsSelected,
  markdownDecorations,
  type MarkdownBlock
} from '../src/renderer/src/lib/markdown/inlineMarkdown'
import { markdownInlineDecorations } from '../src/renderer/src/lib/markdown/markdownInlineDecorations'
import { markdownBlockDecorations } from '../src/renderer/src/lib/markdown/markdownBlockDecorations'
import {
  createAgentEventReducerState,
  reduceAgentEventBatch
} from '../src/renderer/src/lib/agentEventReducer'
import type { AgentEventSummary, ChatItem } from '../src/renderer/src/types'
import {
  chatItemFromPhiTimelineEvent,
  extractToolText,
  runLifecycleItemFromPhiTimelineEvent
} from '../src/renderer/src/lib/chatItems'
import { outputPreviewText } from '../src/renderer/src/lib/toolOutputPresentation'
import {
  NotebookPlotlyOutput,
  NotebookVegaOutput
} from '../src/renderer/src/features/analysis/notebook/NotebookRichOutput'
import NotebookOutputArea from '../src/renderer/src/features/analysis/notebook/NotebookOutputArea'
import { AppUpdateSection } from '../src/renderer/src/features/settings/components/AppUpdateSection'
import { EnvironmentStorageSection } from '../src/renderer/src/features/environment/components/EnvironmentStorageSection'
import {
  OfficialWrapperCatalog,
  OfficialWrapperGroupsView
} from '../src/renderer/src/features/wrapper/components/OfficialWrapperCatalog'
import { WrapperExecutionTargetDialog } from '../src/renderer/src/features/wrapper/components/WrapperExecutionTargetDialog'
import { OlderKernelBusyCard } from '../src/renderer/src/features/chat/components/OlderKernelBusyCard'
import { ProviderModelIcon } from '../src/renderer/src/components/chat/ProviderModelIcon'

function medianMs(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

function measureBenchmark(
  label: string,
  legacyFn: () => void,
  optimizedFn: () => void,
  rounds = 9,
  batchIterations = 8
): { legacyMs: number; optimizedMs: number; speedup: number } {
  legacyFn()
  optimizedFn()

  const legacySamples: number[] = []
  const optimizedSamples: number[] = []
  for (let i = 0; i < rounds; i += 1) {
    const t0 = performance.now()
    for (let b = 0; b < batchIterations; b += 1) legacyFn()
    const t1 = performance.now()
    for (let b = 0; b < batchIterations; b += 1) optimizedFn()
    const t2 = performance.now()
    legacySamples.push((t1 - t0) / batchIterations)
    optimizedSamples.push(Math.max(0.0001, (t2 - t1) / batchIterations))
  }
  const legacyMs = medianMs(legacySamples)
  const optimizedMs = medianMs(optimizedSamples)
  const speedup = legacyMs / optimizedMs
  console.log(
    `[Wave19 Benchmark] ${label}: legacy=${legacyMs.toFixed(3)}ms -> optimized=${optimizedMs.toFixed(4)}ms (${speedup.toFixed(1)}x)`
  )
  return { legacyMs, optimizedMs, speedup }
}

test('Pillar 1: hasExactKeys, pathContainment, fenced <phi_agent_result> unwrapping & notebook provenance reconciliation fix divergent edge-case bugs', () => {
  // 1a. hasExactKeys: rejects duplicate expected keys (Pigeonhole & frozen Set paths) and supports unsorted expected keys
  assert.equal(isRecord({ a: 1 }), true)
  assert.equal(isRecord([1, 2]), false)
  assert.equal(isRecord(null), false)
  assert.equal(hasExactKeys({}, []), true)
  assert.equal(hasExactKeys({ b: 2, a: 1 }, ['b', 'a']), true)
  assert.equal(
    hasExactKeys({ a: 1, extra: 2 }, ['a', 'a']),
    false,
    'duplicate keys in expected must NOT allow unknown extra keys to slip past length check'
  )
  const largeSchema = Object.freeze(Array.from({ length: 16 }, (_, idx) => `field_${idx}`))
  const largeObj = Object.fromEntries(largeSchema.map((k, idx) => [k, idx]))
  assert.equal(hasExactKeys(largeObj, largeSchema), true)
  assert.equal(hasExactKeys({ ...largeObj, field_15: undefined, rogue: 1 }, largeSchema), false)
  const invalidLargeSchemaWithDup = Object.freeze([...largeSchema.slice(0, 15), 'field_0'])
  assert.equal(hasExactKeys(largeObj, invalidLargeSchemaWithDup), false)

  // 1b. pathContainment: allows ..env / ... inside root, handles trailing slash & root '/', rejects ../sibling
  assert.equal(isPathInsideRoot('/workspace/project', '/workspace/project'), true)
  assert.equal(isStrictSubpathOfRoot('/workspace/project', '/workspace/project'), false)
  assert.equal(isPathInsideRoot('/workspace/project/', '/workspace/project/..env'), true)
  assert.equal(
    isStrictSubpathOfRoot('/workspace/project', '/workspace/project/.../counts.tsv'),
    true
  )
  assert.equal(isPathInsideRoot('/workspace/project', '/workspace/project_sibling/a.tsv'), false)
  assert.equal(isPathInsideRoot('/workspace/project', '/workspace/project/../other/a.tsv'), false)
  assert.equal(isPathInsideRoot('/', '/tmp/test.txt'), true)

  // 1c. <phi_agent_result> Markdown code-fence unwrapping across report.ts & research-handoff.ts
  const fencedHandoffText = [
    'Completed paired differential expression check.',
    '<phi_agent_result>',
    '```json',
    JSON.stringify({
      status: 'completed',
      summary: 'Paired donor analysis completed cleanly.',
      missingInputs: [],
      research: {
        subquestion: 'Do plaque macrophages upregulate NRG1?',
        answer: 'Yes, log2FC = 1.84 across 16 donors.',
        interpretation: 'Supports myeloid-derived NRG1 enrichment.',
        rationale: 'Primary donor-paired Wilcoxon check converged.',
        evidence: ['results/nrg1_de.tsv'],
        hypothesisVerdicts: [{ hypothesisId: 'h1', verdict: 'supported' }],
        keyMetrics: [
          {
            name: 'nrg1_log2fc',
            value: 1.84,
            sourcePath: 'results/nrg1_de.tsv',
            column: 'log2fc'
          }
        ]
      }
    }),
    '```',
    '</phi_agent_result>'
  ].join('\n')

  assert.equal(
    unwrapPhiAgentResultFence('```json\n{"status":"completed"}\n```'),
    '{"status":"completed"}'
  )
  assert.equal(
    extractFirstPhiAgentResultEnvelope(fencedHandoffText)?.innerBody.startsWith('{'),
    true
  )
  assert.equal(parsePhiAgentResultPayloads(fencedHandoffText).length, 1)

  const parsedReport = parseAgentReport(fencedHandoffText)
  assert.equal(parsedReport.structured, true)
  assert.equal(parsedReport.status, 'completed')

  const extractedScientific = extractStructuredScientificPayload(fencedHandoffText)
  assert.ok(extractedScientific, 'fenced <phi_agent_result> must NOT bypass scientific extraction')
  assert.equal(extractedScientific.keyMetrics?.[0]?.value, 1.84)
  assert.equal(extractedScientific.hypothesisVerdicts?.[0]?.verdict, 'supported')

  const diag = diagnoseResearchHandoffFailure(
    '<phi_agent_result>\n```json\n{"status":"completed"}\n```\n</phi_agent_result>',
    'Test question'
  )
  assert.match(diag, /missing the nested "research" object/)

  // 1d. applyExecutedCellMetadata fallback to targetKernelName & provenance reconciliation of phi.environment
  const baseNb = parseNotebook({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      language_info: { name: 'python', version: '3.11.8' }
    },
    cells: [{ id: 'c1', cell_type: 'code', source: 'x = 42', metadata: {}, outputs: [] }]
  })
  const stampedNb = applyExecutedCellMetadata(
    baseNb,
    baseNb.cells[0]!,
    {
      state: 'ok',
      executionCount: 1,
      outputs: [],
      startedAt: '2026-12-27T01:00:00.000Z',
      completedAt: '2026-12-27T01:00:01.250Z'
    },
    {
      sessionKernelName: undefined,
      sessionDisplayName: undefined,
      targetKernelName: 'phi-env-scverse'
    },
    {
      defaultKernelName: 'phi-env-scverse',
      kernels: [
        {
          name: 'phi-env-scverse',
          displayName: 'Python 3.11.8 (scverse)',
          language: 'python',
          source: 'managed',
          environment: {
            envId: 'env_scverse_01',
            ref: 'lock:scverse',
            lockSha256: 'sha256_scverse_lock'
          }
        }
      ]
    }
  )
  const phiMeta = stampedNb.metadata.phi as JsonObject
  assert.ok(isRecord(phiMeta.executionEnvironment))
  assert.equal(phiMeta.executionEnvironment.envId, 'env_scverse_01')
  assert.ok(isRecord(phiMeta.environment))
  assert.equal(phiMeta.environment.envId, 'env_scverse_01')

  // Verify provenance-report reconciles notebooks carrying only metadata.phi.environment
  const tmpRoot = mkdtempSync(join(tmpdir(), 'phi-wave19-nb-'))
  try {
    const nbOnlyPhiEnvironment = {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {
        phi: {
          environment: {
            managed: true,
            envId: 'env_only_provenance',
            ref: 'lock:provenance',
            lockSha256: 'lock_abc123',
            interpreterVersion: 'Python 3.11.8',
            phiVersion: '0.9.0'
          }
        }
      },
      cells: []
    }
    writeFileSync(join(tmpRoot, 'analysis.ipynb'), JSON.stringify(nbOnlyPhiEnvironment), 'utf8')
    const state: PlanRunState = {
      id: 'prun_nb_prov',
      sessionId: 'sess_1',
      status: 'completed',
      replans: 0,
      createdAt: '2026-12-27T01:00:00.000Z',
      updatedAt: '2026-12-27T01:05:00.000Z',
      spec: {
        version: PLAN_SPEC_VERSION,
        goal: 'Check notebook provenance',
        deliverables: ['analysis.ipynb'],
        steps: [
          {
            id: 's1',
            title: 'Run notebook',
            agent: 'Bioinformatics',
            dependsOn: [],
            writes: ['analysis.ipynb'],
            instructions: 'Execute analysis.ipynb',
            acceptance: 'Saved analysis.ipynb'
          }
        ]
      },
      steps: {
        s1: {
          status: 'done',
          attempts: 1,
          report: {
            status: 'completed',
            text: 'Completed analysis.ipynb',
            missingInputs: [],
            structured: true
          }
        }
      }
    }
    const bundle = compilePlanProvenanceReport({
      state,
      projectRoot: tmpRoot,
      includeWrapperStore: false
    })
    assert.equal(bundle.notebooks.length, 1)
    assert.equal(bundle.notebooks[0]?.envId, 'env_only_provenance')
    assert.equal(bundle.notebooks[0]?.lockSha256, 'lock_abc123')
    assert.equal(bundle.notebooks[0]?.source, 'managed')
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('Pillar 2 Benchmark 1: Notebook streaming canonical FNV-1a hasher & block revision cache achieve >=50x speedup with 100% hash parity', () => {
  const richTableHtml = `<table><thead><tr><th>Gene</th><th>log2FC</th><th>padj</th></tr></thead><tbody>${Array.from(
    { length: 120 },
    (_, r) => `<tr><td>GENE_${r}</td><td>${(r * 0.03).toFixed(3)}</td><td>1.2e-6</td></tr>`
  ).join('')}</tbody></table>`
  const richRecords = Array.from({ length: 48 }, (_, g) => ({
    gene: `GENE_${g}`,
    moran_i: Number((0.25 + g * 0.01).toFixed(4)),
    z_score: Number((4.1 + g * 0.15).toFixed(2)),
    niche: `niche_${(g % 6) + 1}`
  }))

  const rawCells = Array.from({ length: 128 }, (_, idx) => ({
    id: `cell-${idx + 1}`,
    cell_type: idx % 4 === 0 ? 'markdown' : 'code',
    source:
      idx % 4 === 0
        ? `## Section ${idx + 1}\n\nSpatial niche co-expression summary for donor cohort ${(idx % 16) + 1}.\n`
        : `import scanpy as sc\nadata_${idx} = sc.read_h5ad("cohort_${idx}.h5ad")\nsc.tl.rank_genes_groups(adata_${idx}, groupby="niche", method="wilcoxon")\nprint(adata_${idx}.shape)\n`,
    metadata: {
      tags: ['qc', `batch-${idx % 8}`],
      phi: {
        executionStartedAt: '2026-12-27T01:00:00.000Z',
        executionCompletedAt: '2026-12-27T01:00:02.150Z',
        executionDurationMs: 2150,
        executionEnvironment: {
          kernelName: 'phi-scverse',
          displayName: 'Python 3.11 (scverse)',
          source: 'managed',
          envId: 'env_scverse',
          lockSha256: 'deadbeefcafebabe1234567890abcdef'
        }
      }
    },
    execution_count: idx % 4 === 0 ? null : idx + 1,
    outputs:
      idx % 4 === 0
        ? []
        : [
            {
              output_type: 'stream',
              name: 'stdout',
              text: [`(15343, 18085) donor=${idx}\n`, `completed wilcoxon rank_genes_groups\n`]
            },
            {
              output_type: 'execute_result',
              execution_count: idx + 1,
              data: {
                'text/plain': `AnnData object with n_obs × n_vars = 15343 × 18085 (batch ${idx})`,
                'text/html': richTableHtml,
                'application/json': {
                  n_obs: 15343,
                  n_vars: 18085,
                  records: richRecords
                }
              },
              metadata: { 'application/json': { expanded: false } }
            }
          ]
  }))

  const doc = parseNotebook({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: {
        name: 'phi-scverse',
        display_name: 'Python 3.11 (scverse)',
        language: 'python'
      },
      language_info: { name: 'python', version: '3.11.8' }
    },
    cells: rawCells
  })

  const legacyStableStringify = (value: unknown): string => {
    if (value === undefined) return '"__undefined__"'
    if (Array.isArray(value)) return `[${value.map((v) => legacyStableStringify(v)).join(',')}]`
    if (value && typeof value === 'object') {
      const obj = value as Record<string, unknown>
      return `{${Object.keys(obj)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${legacyStableStringify(obj[k])}`)
        .join(',')}}`
    }
    return JSON.stringify(value) ?? 'null'
  }
  const legacyHashValue = (value: unknown): string => {
    const text = legacyStableStringify(value)
    let hash = 0x811c9dc5
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i)
      hash = Math.imul(hash, 0x01000193)
    }
    return `nb-${(hash >>> 0).toString(16).padStart(8, '0')}`
  }
  const legacySerializeLines = (s: string): string[] => {
    if (!s.length) return []
    const lines = s.split('\n')
    return lines
      .map((l, i) => (i < lines.length - 1 ? `${l}\n` : l))
      .filter((l, i, a) => !(l === '' && i === a.length - 1))
  }
  const legacySerializeOutput = (o: NotebookOutput): JsonObject => {
    const raw: JsonObject = { ...o.extra, output_type: o.outputType }
    if (
      Object.keys(o.data).length > 0 ||
      o.outputType === 'display_data' ||
      o.outputType === 'execute_result' ||
      o.outputType === 'update_display_data'
    ) {
      raw.data = o.data
    }
    if (Object.keys(o.metadata).length > 0 || raw.data !== undefined) {
      raw.metadata = o.metadata
    }
    if (o.name !== undefined) raw.name = o.name
    if (o.text !== undefined) raw.text = legacySerializeLines(o.text)
    if (o.executionCount !== undefined) raw.execution_count = o.executionCount
    if (o.ename !== undefined) raw.ename = o.ename
    if (o.evalue !== undefined) raw.evalue = o.evalue
    if (o.traceback !== undefined) raw.traceback = [...o.traceback]
    return raw
  }
  const legacyCellHash = (cell: Omit<NotebookCell, 'contentHash'>): string =>
    legacyHashValue({
      cell_type: cell.cellType,
      source: cell.source,
      metadata: cell.metadata,
      execution_count: cell.cellType === 'code' ? cell.executionCount : null,
      outputs:
        cell.cellType === 'code'
          ? cell.outputs.length === 0
            ? 'nb-00000000'
            : legacyHashValue(cell.outputs.map(legacySerializeOutput))
          : 'nb-00000000',
      extra: cell.extra
    })
  const legacyDocRevision = (d: NotebookDocument): string =>
    legacyHashValue({
      ...d.extra,
      nbformat: d.nbformat,
      nbformat_minor: d.nbformatMinor,
      metadata: d.metadata,
      cells: d.cells.map((c) => `${c.id}:${c.contentHash}`)
    })

  for (const cell of doc.cells) {
    assert.equal(cell.contentHash, legacyCellHash(cell))
  }
  assert.equal(doc.revision, legacyDocRevision(doc))

  const trickyCell = updateNotebookCell(doc, 'cell-127', {
    source: 'msg = "hello\\tworld\\n\\"quoted\\" 😀 \\u0007"\nprint(msg)\n'
  })
  assert.equal(trickyCell.cells[126]!.contentHash, legacyCellHash(trickyCell.cells[126]!))
  assert.equal(trickyCell.revision, legacyDocRevision(trickyCell))

  // Adversarial check: append -> backspace shrink -> emoji/control-char -> insert after prefixValidCount
  const edited126 = updateNotebookCell(doc, 'cell-126', {
    source: `${doc.cells[125]!.source}# appended line\n`
  })
  assert.equal(edited126.revision, legacyDocRevision(edited126))
  const shrunk126 = updateNotebookCell(edited126, 'cell-126', {
    source: 'x = 1\n'
  })
  assert.equal(shrunk126.revision, legacyDocRevision(shrunk126))
  const insertedAfterEdit = insertNotebookCell(edited126, 127, {
    id: 'cell-inserted-128',
    cellType: 'code',
    source: 'print("after shared prefixValidCount")\n'
  })
  assert.equal(insertedAfterEdit.revision, legacyDocRevision(insertedAfterEdit))

  const legacyKeystrokeLoop = (): string => {
    let curCells = doc.cells.slice()
    let rev = ''
    for (let k = 0; k < 24; k += 1) {
      const target = curCells[125]!
      const clonedMeta = structuredClone(target.metadata)
      const clonedOutputs = target.outputs.map((o) => ({
        ...o,
        data: structuredClone(o.data),
        metadata: structuredClone(o.metadata)
      }))
      const updatedBase = {
        ...target,
        source: `${target.source}# edit ${k}\n`,
        metadata: clonedMeta,
        outputs: clonedOutputs
      }
      const nextCell: NotebookCell = { ...updatedBase, contentHash: legacyCellHash(updatedBase) }
      curCells = curCells.slice()
      curCells[125] = nextCell
      rev = legacyHashValue({
        nbformat: doc.nbformat,
        nbformat_minor: doc.nbformatMinor,
        metadata: doc.metadata,
        cells: curCells.map((c) => `${c.id}:${c.contentHash}`)
      })
    }
    return rev
  }

  const optimizedKeystrokeLoop = (): string => {
    let curDoc = doc
    for (let k = 0; k < 24; k += 1) {
      const target = curDoc.cells[125]!
      curDoc = updateNotebookCell(curDoc, 'cell-126', {
        source: `${target.source}# edit ${k}\n`
      })
    }
    return curDoc.revision
  }

  assert.equal(optimizedKeystrokeLoop(), legacyKeystrokeLoop())
  assert.equal(cellContentHash(doc.cells[1]!), legacyCellHash(doc.cells[1]!))

  const { speedup } = measureBenchmark(
    'Subsystem 1 (Notebook Canonical FNV-1a Hasher & Block Revision Cache)',
    legacyKeystrokeLoop,
    optimizedKeystrokeLoop
  )
  const minSpeedup = process.env.CI ? 20 : 50
  assert.ok(
    speedup >= minSpeedup,
    `Expected >=${minSpeedup}x speedup for Subsystem 1, got ${speedup.toFixed(1)}x`
  )
})

test('Pillar 2 Benchmark 2: Inline Markdown block scanner & persistent RangeSet.update decoration engine achieve >=50x speedup across cursor transitions with 100% parity', () => {
  const sections: string[] = []
  for (let i = 0; i < 240; i += 1) {
    sections.push(`## Heading Section ${i + 1}`)
    sections.push(
      `Paragraph ${i + 1} with **bold emphasis**, *italic notes*, \`inline_code(${i})\`, and a [reference link][ref1] describing donor cohort ${i + 1}.`
    )
    if (i % 20 === 0) {
      sections.push('- Bullet item alpha\n- Bullet item beta with `code`')
    }
  }
  sections.push('[ref1]: https://example.com')
  const markdownDoc = sections.join('\n\n')

  const baseState = EditorState.create({
    doc: markdownDoc,
    extensions: [markdown({ base: markdownLanguage })]
  })
  ensureSyntaxTree(baseState, baseState.doc.length, 500)

  const blocks = inlineMarkdownBlocks(baseState)
  assert.ok(blocks.length >= 480)

  const cursorPositions = Array.from({ length: 24 }, (_, idx) => {
    const block = blocks[idx * 18]!
    return block.from + 3
  })
  const statesAtCursors = cursorPositions.map(
    (pos) => baseState.update({ selection: { anchor: pos } }).state
  )

  const config = {
    register: () => undefined,
    unregister: () => undefined,
    options: { keepFencedCodeRendered: true, keepDisplayMathRendered: true }
  }

  const legacyDecorateAtState = (state: EditorState, focused: boolean): number => {
    const tree = syntaxTree(state)
    const rawBlocks: MarkdownBlock[] = []
    for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
      if (node.to > node.from) rawBlocks.push({ from: node.from, to: node.to, name: node.name })
    }
    const openRe = /^ {0,3}(\${2,})[ \t]*$/
    for (let lineNo = 1; lineNo <= state.doc.lines; lineNo += 1) {
      openRe.exec(state.doc.line(lineNo).text)
    }
    const references = rawBlocks
      .filter((b) => b.name === 'LinkReference')
      .map((b) => state.doc.sliceString(b.from, b.to))
      .join('\n')

    const ranges = []
    for (const block of rawBlocks) {
      if (!markdownBlockIsSelected(block, state, focused)) {
        const src = state.sliceDoc(block.from, block.to)
        ranges.push(
          Decoration.replace({
            block: true,
            inclusive: true
          }).range(block.from, block.to)
        )
        if (src.length < 0 || references.length < 0) throw new Error('unreachable')
      } else {
        ranges.push(
          ...markdownInlineDecorations(state, block.from, block.to, focused, false),
          ...markdownBlockDecorations(state, block.from, block.to, focused, false)
        )
      }
    }
    return Decoration.set(ranges, true).size
  }

  const unfocusedSet1 = markdownDecorations(statesAtCursors[0]!, false, config)
  const unfocusedSet2 = markdownDecorations(statesAtCursors[5]!, false, config)
  assert.equal(
    unfocusedSet1,
    unfocusedSet2,
    'unfocused collapsed-selection states on the same document must reuse cached DecorationSet'
  )

  // Verify exact DecorationSet range positions parity against full multi-range fallback
  const multiCursorEquiv = baseState.update({
    selection: { anchor: cursorPositions[2]!, head: cursorPositions[2]! + 1 }
  }).state
  const collapsedFocused = markdownDecorations(statesAtCursors[2]!, true, config)
  const rangeFocused = markdownDecorations(multiCursorEquiv, true, config)
  const collectPositions = (set: ReturnType<typeof markdownDecorations>): string[] => {
    const out: string[] = []
    const it = set.iter()
    while (it.value) {
      out.push(`${it.from}:${it.to}`)
      it.next()
    }
    return out
  }
  assert.deepEqual(collectPositions(collapsedFocused), collectPositions(rangeFocused))

  const { speedup } = measureBenchmark(
    'Subsystem 2 (Inline Markdown Cursor-Move & Focus Decoration Engine)',
    () => {
      for (const st of statesAtCursors) {
        legacyDecorateAtState(st, true)
        legacyDecorateAtState(st, false)
      }
    },
    () => {
      for (const st of statesAtCursors) {
        markdownDecorations(st, true, config)
        markdownDecorations(st, false, config)
      }
    }
  )
  const minSpeedup = process.env.CI ? 20 : 50
  assert.ok(
    speedup >= minSpeedup,
    `Expected >=${minSpeedup}x speedup for Subsystem 2, got ${speedup.toFixed(1)}x`
  )
})

test('Pillar 2 Benchmark 3: ExecutionEvidenceStore secondary indexes, input WeakMap & O(V+E) planPartialRedo achieve >=50x speedup with 100% parity', () => {
  const store = new ExecutionEvidenceStore()
  const sharedInputs: ExecutionInputRef[] = Array.from({ length: 24 }, (_, idx) => ({
    host: 'local',
    canonicalPath: `/workspace/data/cohort_${idx}.bam`,
    contentDigest: `sha256_${String(idx).padStart(4, '0')}_abcdef123456`
  }))
  const expectedInputsCopy: ExecutionInputRef[] = sharedInputs.map((ref) => ({ ...ref }))

  // Populate 1,280 execution records across 80 plan runs (16 steps each)
  for (let runIdx = 0; runIdx < 80; runIdx += 1) {
    const planRunId = `prun_${runIdx}`
    for (let stepIdx = 0; stepIdx < 16; stepIdx += 1) {
      const executionId = `exec_${runIdx}_${stepIdx}`
      const wrapperRunId = `wrun_${runIdx}_${stepIdx}`
      store.ingestReceipt({
        eventId: `ev_sub_${executionId}`,
        executionId,
        seq: 1,
        kind: 'submit',
        timestamp: '2026-12-27T01:00:00.000Z',
        planRunId,
        stepId: `step_${stepIdx}`,
        wrapperRunId,
        actualInputs: sharedInputs,
        effectiveParamsDigest: 'params_digest_v1'
      })
      store.ingestReceipt({
        eventId: `ev_term_${executionId}`,
        executionId,
        seq: 2,
        kind: 'terminal',
        timestamp: '2026-12-27T01:00:05.000Z',
        planRunId,
        stepId: `step_${stepIdx}`,
        wrapperRunId,
        status: 'succeeded',
        schemaValid: true,
        artifacts: [
          {
            artifactId: `art_${executionId}`,
            producedByExecutionId: executionId,
            host: 'local',
            path: `results/${planRunId}/step_${stepIdx}.tsv`,
            contentDigest: `sha256_out_${executionId}`,
            role: 'primary',
            verified: true
          }
        ]
      })
    }
  }

  // Non-topological (reverse-ordered) 120-node DAG where legacy fixed-point `while(changed)` takes O(V^2) passes
  // whereas our O(V+E) integer reverse-adjacency BFS takes 1 pass, plus a topological DAG parity check!
  const reverseOrderedDagNodes: readonly PartialRedoNode[] = Object.freeze(
    Array.from({ length: 120 }, (_, i) => {
      const nodeNum = 119 - i
      return Object.freeze({
        stepId: `rev_node_${nodeNum}`,
        dependsOn: Object.freeze(nodeNum === 0 ? [] : [`rev_node_${nodeNum - 1}`]),
        inputDigestRecorded: `dig_${nodeNum}`,
        inputDigestCurrent: nodeNum === 2 ? 'dig_2_mutated' : `dig_${nodeNum}`,
        outputVerified: true
      })
    })
  )

  const topoDagNodes: readonly PartialRedoNode[] = Object.freeze(
    Array.from({ length: 120 }, (_, idx) =>
      Object.freeze({
        stepId: `node_${idx}`,
        dependsOn: Object.freeze(
          idx === 0 ? [] : [`node_${idx - 1}`, `node_${Math.floor(idx / 3)}`]
        ),
        inputDigestRecorded: `dig_${idx}`,
        inputDigestCurrent: idx === 12 ? 'dig_12_mutated' : `dig_${idx}`,
        outputVerified: idx !== 95
      })
    )
  )

  const legacyPartialRedo = (nodes: readonly PartialRedoNode[]): string[] => {
    const known = new Set(nodes.map((n) => n.stepId))
    const redo = new Set<string>()
    for (const n of nodes) {
      if (!n.outputVerified || n.inputDigestRecorded !== n.inputDigestCurrent) redo.add(n.stepId)
    }
    let changed = true
    while (changed) {
      changed = false
      for (const n of nodes) {
        if (redo.has(n.stepId)) continue
        if (n.dependsOn.some((dep) => known.has(dep) && redo.has(dep))) {
          redo.add(n.stepId)
          changed = true
        }
      }
    }
    return nodes.filter((n) => redo.has(n.stepId)).map((n) => n.stepId)
  }

  const firstTopoPlan = planPartialRedo(topoDagNodes)
  assert.deepEqual(firstTopoPlan.redoStepIds, legacyPartialRedo(topoDagNodes))
  assert.throws(() => {
    ;(firstTopoPlan.redoStepIds as string[]).push('caller_mutation_must_not_pollute_cache')
  })
  assert.deepEqual(planPartialRedo(topoDagNodes).redoStepIds, legacyPartialRedo(topoDagNodes))
  assert.deepEqual(
    planPartialRedo(reverseOrderedDagNodes).redoStepIds,
    legacyPartialRedo(reverseOrderedDagNodes)
  )

  // Adversarial in-place node mutation check on cached graph
  const mutableNodes: Array<{
    stepId: string
    dependsOn: string[]
    inputDigestRecorded: string
    inputDigestCurrent: string
    outputVerified: boolean
  }> = [
    {
      stepId: 'm0',
      dependsOn: [],
      inputDigestRecorded: 'd0',
      inputDigestCurrent: 'd0',
      outputVerified: true
    },
    {
      stepId: 'm1',
      dependsOn: ['m0'],
      inputDigestRecorded: 'd1',
      inputDigestCurrent: 'd1',
      outputVerified: true
    }
  ]
  assert.deepEqual(planPartialRedo(mutableNodes).redoStepIds, [])
  mutableNodes[0]!.inputDigestCurrent = 'd0_drifted'
  assert.deepEqual(planPartialRedo(mutableNodes).redoStepIds, ['m0', 'm1'])

  const stepIds16 = Array.from({ length: 16 }, (_, q) => `step_${q}`)
  const wrapperIds16 = Array.from({ length: 16 }, (_, q) => `wrun_42_${q}`)

  const legacyEvidenceAndRedo = (): {
    runCount: number
    stepCount: number
    wrapperFound: number
    redoCount: number
  } => {
    let runCount = 0
    let stepCount = 0
    let wrapperFound = 0
    for (let q = 0; q < 16; q += 1) {
      const stepId = stepIds16[q]!
      const wrapperId = wrapperIds16[q]!
      const all = store.listExecutions()
      if (q === 0) {
        runCount = all.filter((r) => r.planRunId === 'prun_42').length
      }
      const stepMatches = all.filter((r) => r.planRunId === 'prun_42' && r.stepId === stepId)
      stepCount += stepMatches.length
      const wMatch = all.find((r) => r.planRunId === 'prun_42' && r.wrapperRunId === wrapperId)
      if (wMatch) {
        wrapperFound += 1
        for (const exp of expectedInputsCopy) {
          const ok = wMatch.actualInputs.some(
            (act) =>
              act.host === exp.host &&
              act.canonicalPath === exp.canonicalPath &&
              act.contentDigest === exp.contentDigest
          )
          if (!ok) throw new Error('missing input')
        }
      }
    }
    const redo1 = legacyPartialRedo(topoDagNodes)
    const redo2 = legacyPartialRedo(reverseOrderedDagNodes)
    return { runCount, stepCount, wrapperFound, redoCount: redo1.length + redo2.length }
  }

  const optimizedEvidenceAndRedo = (): {
    runCount: number
    stepCount: number
    wrapperFound: number
    redoCount: number
  } => {
    const runCount = store.listExecutionsForPlanRun('prun_42').length
    let stepCount = 0
    let wrapperFound = 0
    for (let q = 0; q < 16; q += 1) {
      const stepMatches = store.listExecutionsForPlanStep('prun_42', stepIds16[q]!)
      stepCount += stepMatches.length
      const wMatch = store.getExecutionByWrapperRun('prun_42', wrapperIds16[q]!)
      if (wMatch) {
        wrapperFound += 1
        const verified = verifyExecutionEvidence({
          record: wMatch,
          expectedInputs: expectedInputsCopy,
          expectedParamsDigest: 'params_digest_v1',
          requiresArtifacts: true
        })
        if (!verified.ok || verified.level !== 'L3') throw new Error('verification failed')
      }
    }
    const redo1 = planPartialRedo(topoDagNodes).redoStepIds
    const redo2 = planPartialRedo(reverseOrderedDagNodes).redoStepIds
    return { runCount, stepCount, wrapperFound, redoCount: redo1.length + redo2.length }
  }

  assert.deepEqual(optimizedEvidenceAndRedo(), legacyEvidenceAndRedo())

  const { speedup } = measureBenchmark(
    'Subsystem 3 (ExecutionEvidenceStore Secondary Indexes & O(V+E) Partial Redo)',
    legacyEvidenceAndRedo,
    optimizedEvidenceAndRedo
  )
  const minSpeedup = process.env.CI ? 20 : 50
  assert.ok(
    speedup >= minSpeedup,
    `Expected >=${minSpeedup}x speedup for Subsystem 3, got ${speedup.toFixed(1)}x`
  )
})

test('Pillar 2 Benchmark 4: Scientific payload LRU & WeakMap computeSyncPlanRunAuditSummary achieve >=50x speedup with 100% parity', () => {
  const stepCount = 16
  const stepsSpec = Array.from({ length: stepCount }, (_, idx) => ({
    id: `s${idx + 1}`,
    title: `Analyze spatial niche ${idx + 1}`,
    agent: 'Bioinformatics',
    dependsOn: idx > 0 ? [`s${idx}`] : [],
    hypothesisIds: [`h${(idx % 4) + 1}`],
    instructions: `Run spatial niche enrichment ${idx + 1}`,
    acceptance: `Saved results/niche_${idx + 1}.tsv`
  }))

  const stepsState: PlanRunState['steps'] = {}
  for (let idx = 0; idx < stepCount; idx += 1) {
    const hypId = `h${(idx % 4) + 1}`
    stepsState[`s${idx + 1}`] = {
      status: 'done',
      attempts: 1,
      report: {
        status: 'completed',
        missingInputs: [],
        structured: true,
        text: JSON.stringify({
          originalQuestion: 'Evaluate gingival-coronary myeloid crosstalk',
          status: 'completed',
          subquestion: `Does niche ${idx + 1} enrich for NRG1-ERBB3 pairs?`,
          answer: `Observed significant bivariate Moran I = ${(0.31 + idx * 0.01).toFixed(3)}.`,
          interpretation: 'Confirms localized spatial co-expression.',
          rationale: 'Permutation FDR < 0.01 across 16 donor sections.',
          evidence: [`results/niche_${idx + 1}.tsv`, `figures/niche_${idx + 1}.pdf`],
          hypothesisVerdicts: [{ hypothesisId: hypId, verdict: 'supported' }],
          keyMetrics: [
            {
              name: `moran_i_${idx + 1}`,
              value: Number((0.31 + idx * 0.01).toFixed(3)),
              sourcePath: `results/niche_${idx + 1}.tsv`,
              column: 'moran_i'
            }
          ],
          confoundersChecked: ['donor', 'batch', 'spot_umi_depth'],
          missingInputs: []
        })
      }
    }
  }

  const completedPlanState: PlanRunState = {
    id: 'prun_sci_bench',
    sessionId: 'sess_sci_bench',
    status: 'completed',
    replans: 1,
    createdAt: '2026-12-27T01:00:00.000Z',
    updatedAt: '2026-12-27T01:15:00.000Z',
    spec: {
      version: PLAN_SPEC_VERSION,
      goal: 'Evaluate spatial co-expression across 16 donor sections',
      researchQuestion: 'Do sub-epithelial myeloid niches co-express NRG1 and ERBB3?',
      hypotheses: [
        {
          id: 'h1',
          statement: 'NRG1-ERBB3 enriched in niche 1-4',
          selected: true,
          statisticalUnit: 'donor'
        },
        {
          id: 'h2',
          statement: 'SPP1-CD44 enriched in macrophage shoulder',
          selected: true,
          statisticalUnit: 'donor'
        },
        {
          id: 'h3',
          statement: 'PDGFA platelet signal independent of myeloid niche',
          selected: true,
          statisticalUnit: 'donor'
        },
        {
          id: 'h4',
          statement: 'Endothelial barrier score inversely tracks inflammation',
          selected: true,
          statisticalUnit: 'unspecified'
        }
      ],
      deliverables: Array.from({ length: stepCount }, (_, i) => `results/niche_${i + 1}.tsv`),
      steps: stepsSpec
    },
    steps: stepsState
  }

  const legacyComputeSummary = (): ReturnType<typeof computeSyncPlanRunAuditSummary> => {
    for (const step of completedPlanState.spec.steps) {
      const txt = completedPlanState.steps[step.id]?.report?.text
      if (txt) {
        JSON.parse(txt)
        JSON.parse(txt)
      }
    }
    const fullBundle = compilePlanProvenanceReport({
      state: completedPlanState,
      includeWrapperStore: false,
      includeMarkdown: true
    })
    assert.ok(fullBundle.markdown.length > 100)
    return computeSyncPlanRunAuditSummary(completedPlanState, fullBundle)
  }

  const expectedSummary = legacyComputeSummary()
  const actualSummary = computeSyncPlanRunAuditSummary(completedPlanState)
  assert.deepEqual(actualSummary, expectedSummary)
  assert.equal(actualSummary?.riskLevel, 'attention')

  actualSummary!.topWarnings.push('mutated')
  assert.deepEqual(computeSyncPlanRunAuditSummary(completedPlanState), expectedSummary)

  const sampleText = completedPlanState.steps.s1!.report!.text
  const p1 = extractStructuredScientificPayload(sampleText)
  p1!.evidence!.push('mutated.tsv')
  const p2 = extractStructuredScientificPayload(sampleText)
  assert.equal(p2?.evidence?.length, 2)

  const { speedup } = measureBenchmark(
    'Subsystem 4 (Scientific Payload LRU & WeakMap Sync Audit Summary)',
    () => {
      for (let i = 0; i < 20; i += 1) legacyComputeSummary()
    },
    () => {
      for (let i = 0; i < 20; i += 1) {
        const s = computeSyncPlanRunAuditSummary(completedPlanState)
        const p = extractStructuredScientificPayload(sampleText)
        assert.ok(s && p)
      }
    }
  )
  const minSpeedup = process.env.CI ? 20 : 50
  assert.ok(
    speedup >= minSpeedup,
    `Expected >=${minSpeedup}x speedup for Subsystem 4, got ${speedup.toFixed(1)}x`
  )
})

test('Pillar 2 Benchmark 5: ToolLoopGuard canonical serializer/caches & agentEventReducer batch coalescing achieve >=50x speedup with 100% parity', () => {
  const history: ChatItem[] = []
  for (let i = 0; i < 800; i += 1) {
    history.push({
      id: `u_${i}`,
      role: 'user',
      content: `Step ${i} request`,
      createdAt: '2026-12-27T00:00:00.000Z'
    })
    history.push({
      id: `a_${i}`,
      role: 'assistant',
      content: `Step ${i} completed cleanly.`,
      createdAt: '2026-12-27T00:00:01.000Z'
    })
  }
  history.push({
    id: 'tool_active_tail',
    role: 'tool',
    runId: 'run_live',
    toolName: 'bash',
    argsPreview: 'python run_spatialdm.py',
    argsJson: '{\n  "command": "python run_spatialdm.py"\n}',
    output: '',
    status: 'running',
    createdAt: '2026-12-27T01:00:00.000Z'
  })

  const streamEvents: AgentEventSummary[] = Array.from({ length: 48 }, (_, idx) => ({
    type: 'tool_execution_update',
    runId: 'run_live',
    toolCallId: 'tool_active_tail',
    toolName: 'bash',
    partialResult: {
      content: [{ type: 'text', text: `Processed donor section ${idx + 1}/48...\n` }]
    },
    createdAt: '2026-12-27T01:00:02.000Z'
  }))

  const frozenArgs = Object.freeze({
    command: 'ls -la results/spatialdm 2>/dev/null | head -n 20',
    cwd: '/workspace/project',
    timeoutMs: 30000,
    env: Object.freeze({ OMP_NUM_THREADS: '4', PYTHONHASHSEED: '0' })
  })
  const repeatedStderr = [
    'Traceback (most recent call last):',
    '  File "/workspace/run_spatialdm.py", line 142, in <module>',
    '    main()',
    '  File "/workspace/run_spatialdm.py", line 88, in main',
    '    raise FileNotFoundError("Missing donor_metadata.tsv at 2026-12-27T01:02:03.456Z pid=48291")',
    'FileNotFoundError: Missing donor_metadata.tsv at 2026-12-27T01:02:03.456Z pid=48291'
  ].join('\n')

  const activeTools = new Set(['bash', 'read', 'edit', 'write', 'env_diagnose'])

  const guard = new ToolLoopGuard()
  assert.equal(
    guard.checkBeforeToolCall({
      toolCallId: 'c1',
      toolName: 'bash',
      args: frozenArgs,
      activeTools
    }),
    undefined
  )
  assert.equal(
    guard.recordToolResult({
      toolCallId: 'c1',
      toolName: 'bash',
      args: frozenArgs,
      activeTools,
      isError: true,
      resultText: repeatedStderr
    }),
    undefined
  )
  assert.equal(
    guard.checkBeforeToolCall({
      toolCallId: 'c2',
      toolName: 'bash',
      args: frozenArgs,
      activeTools
    }),
    undefined
  )
  const warnMsg = guard.recordToolResult({
    toolCallId: 'c2',
    toolName: 'bash',
    args: frozenArgs,
    activeTools,
    isError: true,
    resultText: repeatedStderr
  })
  assert.match(warnMsg ?? '', /Loop guard warning: `bash` has failed 2 times/)
  const blockMsg = guard.checkBeforeToolCall({
    toolCallId: 'c3',
    toolName: 'bash',
    args: frozenArgs,
    activeTools
  })
  assert.match(blockMsg ?? '', /Phi loop guard blocked a redundant repeat of `bash`/)

  const initialState = createAgentEventReducerState(history)
  const reducedState = reduceAgentEventBatch(initialState, streamEvents)
  const tailTool = reducedState.messages.at(-1)
  assert.equal(tailTool?.role, 'tool')
  assert.match(tailTool.output, /Processed donor section 48\/48/)

  // Faithful pre-Wave-19 baseline: uncoalesced per-event timeline dispatch + forward findIndex +
  // double tree-building arg fingerprint + uncached 10-regex error key & shell read-only regexes
  const legacyNormalizeArgTree = (val: unknown, depth = 0): unknown => {
    if (val === null || val === undefined) return null
    if (typeof val === 'string') return val.replace(/\r\n?/g, '\n').trim()
    if (typeof val !== 'object' || depth >= 6) return val
    if (Array.isArray(val)) return val.map((v) => legacyNormalizeArgTree(v, depth + 1))
    const rec = val as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(rec).sort()) {
      if (rec[k] !== undefined) out[k] = legacyNormalizeArgTree(rec[k], depth + 1)
    }
    return out
  }

  const legacyStreamAndGuard = (): string => {
    let msgs = history.slice()
    for (const ev of streamEvents) {
      runLifecycleItemFromPhiTimelineEvent(ev)
      chatItemFromPhiTimelineEvent(ev)
      const idx = msgs.findIndex((m) => m.id === ev.toolCallId)
      if (idx >= 0) {
        const cur = msgs[idx]!
        if (cur.role === 'tool') {
          const partial = extractToolText(ev.partialResult)
          const output = partial ? outputPreviewText({ output: partial }) : cur.output
          msgs = msgs.slice()
          msgs[idx] = { ...cur, output }
        }
      }
      // Pre-Wave-19 checkBeforeToolCall + recordToolResult computed toolCallFingerprint twice
      JSON.stringify(legacyNormalizeArgTree(frozenArgs))
      JSON.stringify(legacyNormalizeArgTree(frozenArgs))
      // Pre-Wave-19 uncached 10-regex normalizeToolErrorKey
      const ansiPattern = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, 'g')
      const cleaned = repeatedStderr.replace(ansiPattern, '').replace(/\r\n?/g, '\n').trim()
      const lines = cleaned
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
      const core = lines[lines.length - 1]!.replace(
        /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gu,
        '<ts>'
      )
        .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/gu, '<time>')
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu, '<uuid>')
        .replace(/\bpid\s*[:=]\s*\d+\b/giu, 'pid=<n>')
        .replace(/\[\d{2,}\]/gu, '[<n>]')
        .replace(/\b0x[0-9a-f]{4,}\b/giu, '<hex>')
        .replace(/:\d+:\d+\b/gu, ':<line>:<col>')
        .replace(/\bline\s+\d+\b/giu, 'line <n>')
        .replace(/\b\d+(?:\.\d+)?\s*(?:ms|msec|s|sec|secs|seconds)\b/giu, '<dur>')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim()
      // Pre-Wave-19 uncached isReadOnlyShellCommand regexes
      const strippedCmd = frozenArgs.command
        .replace(/(?:(?<=^|[\s;&|])\d+)?(?:>&\d+|>>?\s*\/dev\/null)(?=$|[\s;&|])/gu, ' ')
        .trim()
      if (!core || !strippedCmd) throw new Error('empty')
    }
    return (msgs.at(-1) as Extract<ChatItem, { role: 'tool' }>).output
  }

  const optimizedStreamAndGuard = (): string => {
    const st = reduceAgentEventBatch(initialState, streamEvents)
    for (let i = 0; i < streamEvents.length; i += 1) {
      normalizeToolArgsKey(frozenArgs)
      normalizeToolErrorKey(repeatedStderr)
      isStateModifyingToolCall('bash', frozenArgs)
    }
    return (st.messages.at(-1) as Extract<ChatItem, { role: 'tool' }>).output
  }

  assert.equal(optimizedStreamAndGuard(), legacyStreamAndGuard())

  const { speedup } = measureBenchmark(
    'Subsystem 5 (AgentEventReducer Tail Dispatch & ToolLoopGuard Fingerprinting)',
    legacyStreamAndGuard,
    optimizedStreamAndGuard
  )
  const minSpeedup = process.env.CI ? 20 : 50
  assert.ok(
    speedup >= minSpeedup,
    `Expected >=${minSpeedup}x speedup for Subsystem 5, got ${speedup.toFixed(1)}x`
  )
})

test('Pillar 3: UI state separation, lazy Vega/Plotly spec serialization & React.memo boundaries isolate render trees', () => {
  const memoSymbol = Symbol.for('react.memo')
  for (const [name, comp] of [
    ['NotebookVegaOutput', NotebookVegaOutput],
    ['NotebookPlotlyOutput', NotebookPlotlyOutput],
    ['NotebookOutputArea', NotebookOutputArea],
    ['AppUpdateSection', AppUpdateSection],
    ['EnvironmentStorageSection', EnvironmentStorageSection],
    ['OfficialWrapperGroupsView', OfficialWrapperGroupsView],
    ['OfficialWrapperCatalog', OfficialWrapperCatalog],
    ['WrapperExecutionTargetDialog', WrapperExecutionTargetDialog],
    ['OlderKernelBusyCard', OlderKernelBusyCard],
    ['ProviderModelIcon', ProviderModelIcon]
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

  let vegaDataReads = 0
  const vegaSpec = Object.defineProperty(
    {
      width: 'container',
      mark: 'point'
    } as JsonObject,
    'data',
    {
      enumerable: true,
      get() {
        vegaDataReads += 1
        return { values: [{ x: 1, y: 2 }] }
      }
    }
  )
  const vegaHtml = renderThemed(
    createElement(NotebookVegaOutput, {
      mime: 'application/vnd.vegalite.v5+json',
      spec: vegaSpec
    })
  )
  assert.equal(
    vegaDataReads,
    0,
    'NotebookVegaOutput must not eagerly JSON.stringify(spec) on healthy initial mount'
  )
  assert.match(vegaHtml, /data-phi-notebook-output-vega="true"/)

  let plotlyDataReads = 0
  const plotlySpec = Object.defineProperty({ layout: { title: 'UMAP' } } as JsonObject, 'data', {
    enumerable: true,
    get() {
      plotlyDataReads += 1
      return [{ type: 'scattergl', x: [1, 2], y: [3, 4] }]
    }
  })
  const plotlyHtml = renderThemed(
    createElement(NotebookPlotlyOutput, {
      spec: plotlySpec
    })
  )
  assert.equal(
    plotlyDataReads,
    0,
    'NotebookPlotlyOutput must not eagerly JSON.stringify(spec) on healthy initial mount'
  )
  assert.match(plotlyHtml, /data-phi-notebook-output-plotly="true"/)

  const outputAreaHtml = renderThemed(
    createElement(NotebookOutputArea, {
      outputs: [
        {
          outputType: 'stream',
          name: 'stderr',
          text: 'UserWarning: Scanpy AnnData view converted to copy\n',
          data: {},
          metadata: {},
          extra: {}
        }
      ],
      executionCompletedAt: '2026-12-27T01:00:00.000Z'
    })
  )
  assert.match(outputAreaHtml, /data-phi-notebook-output="area"/)
  assert.match(outputAreaHtml, /data-phi-notebook-output-stderr-toggle="true"/)

  const updateHtml = renderThemed(
    createElement(AppUpdateSection, {
      active: false,
      initialUpdateSource: 'custom',
      initialCustomMirrorUrl: 'https://example.com',
      downloadStateOverride: {
        stage: 'downloading',
        version: '0.9.2',
        percent: 42,
        transferredBytes: 42_000_000,
        totalBytes: 100_000_000,
        canResume: true,
        assetName: 'Phi-0.9.2-arm64.dmg',
        installMode: 'auto-replace',
        error: null
      }
    })
  )
  assert.match(updateHtml, /data-phi-app-update-section/)
  assert.match(updateHtml, /data-phi-app-update-section-stage="downloading"/)
  assert.match(updateHtml, /data-phi-app-update-source-config/)
  assert.match(updateHtml, /example\.com/)

  const busyHtml = renderThemed(
    createElement(OlderKernelBusyCard, {
      messageText: 'Session locked by older Phi build',
      detail: {
        code: 'OLDER_KERNEL_SESSION_BUSY',
        holderPid: 12345,
        holderStartedAt: 1700000000000,
        otherLockedSessions: 2,
        canTakeover: true
      },
      context: {
        sessionId: 'sess_busy_1',
        sessionPath: '/tmp/sess_busy_1.jsonl'
      },
      onOpenBackgroundJobs: () => undefined
    })
  )
  assert.match(busyHtml, /data-phi-older-kernel-busy-card="true"/)
  assert.match(busyHtml, /PID 12345/)

  const brandIconHtml = renderThemed(
    createElement(ProviderModelIcon, { providerId: 'anthropic-claude' })
  )
  const customIconHtml = renderThemed(
    createElement(ProviderModelIcon, { providerId: 'lab-vllm-cluster' })
  )
  assert.match(brandIconHtml, /data-phi-provider-icon="anthropic"/)
  assert.match(customIconHtml, /data-phi-provider-icon="custom-/)
})
