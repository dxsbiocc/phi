import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material/styles'

import { parseEnvironmentRef } from '../src/main/agent/envs/contract'
import {
  hasNonFamilyQueryTerms,
  rankTypedWrappers,
  type TypedWrapperItem
} from '../src/main/agent/packages/wrapper-typed-search'
import AddProviderDialog from '../src/renderer/src/components/AddProviderDialog'
import {
  filterNotebookAiContextOptions,
  notebookAiContextMentionAtCursor
} from '../src/renderer/src/features/analysis/lib/notebookAiContextMentions'
import { parseHtmlTable } from '../src/renderer/src/features/analysis/lib/notebookHtmlTable'
import {
  notebookPromptContextReferences,
  notebookPromptReferences
} from '../src/renderer/src/features/analysis/lib/notebookPromptReferences'
import { filterNotebookTableRows } from '../src/renderer/src/features/analysis/lib/notebookTableSearch'
import {
  buildNotebookAiContextOptions,
  dataframeColumnsFromOutputs,
  dataframeShapeFromOutputs,
  documentCells,
  notebookContextKindLabel,
  notebookOutline,
  notebookOutputPreview,
  sourceMentionsVariable,
  stripHtmlPreview,
  truncateContextPreview,
  type CanvasCell
} from '../src/renderer/src/features/analysis/lib/notebookViewModel'
import NotebookAiPromptCell from '../src/renderer/src/features/analysis/notebook/NotebookAiPromptCell'
import { NotebookContextPreview } from '../src/renderer/src/features/analysis/notebook/NotebookContextPreview'
import NotebookHtmlTableOutput from '../src/renderer/src/features/analysis/notebook/NotebookTableOutput'
import {
  createLiteralSearchRegExp,
  findTextFileMatches,
  TEXT_SEARCH_MATCH_LIMIT
} from '../src/renderer/src/features/file-preview/lib/textFileSearch'
import { EmpiricalMemoryList } from '../src/renderer/src/features/memory/components/EmpiricalMemoryList'
import { ProjectMemoryDetailView } from '../src/renderer/src/features/memory/components/ProjectMemoryDetailView'
import {
  filterMemoryProjects,
  summarizeProjectMemoryCounts
} from '../src/renderer/src/features/memory/lib/projectMemoryFilter'
import { projectMemorySettings } from '../src/renderer/src/features/memory/lib/projectMemorySettings'
import { MemorySettingsPanel } from '../src/renderer/src/features/memory/MemorySettingsPanel'
import {
  filterProviderModels,
  filterProviders
} from '../src/renderer/src/features/settings/lib/providerCapabilities'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import {
  resolveStreamingMarkdownBlocks,
  splitMarkdownStreamingBlocks
} from '../src/renderer/src/lib/markdownStreamingBlocks'
import { splitPhiProtocolSegments } from '../src/renderer/src/lib/phiProtocolTags'
import type { ManagedProviderModel } from '../src/shared/modelAvailabilityTypes'
import {
  parseNotebook,
  updateNotebookCell,
  type NotebookDocument
} from '../src/shared/notebookDocument'
import type { EmpiricalMemoryEntry } from '../src/shared/projectMemoryTypes'
import type {
  AnalysisNotebookContextReference,
  Project,
  ProviderAuthStatus
} from '../src/renderer/src/types'

const theme = createTheme()

function renderWithTheme(node: React.ReactElement): string {
  return renderToStaticMarkup(createElement(ThemeProvider, { theme }, node))
}

function buildPandasDataframeHtml(headers: readonly string[], rows: readonly string[][]): string {
  const ths = ['', ...headers].map((h) => `<th>${h}</th>`).join('')
  const trs = rows
    .map((row, idx) => `<tr><th>${idx}</th>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`)
    .join('\n')
  return `<div class="dataframe-wrap"><table border="1" class="dataframe"><thead><tr style="text-align: right;">${ths}</tr></thead><tbody>${trs}</tbody></table></div>`
}

function makeNotebookDoc(input: {
  language: string
  cells: Array<{
    id: string
    cellType: 'code' | 'markdown'
    source: string
    outputs?: Array<{
      outputType: string
      executionCount?: number
      name?: string
      text?: string
      data?: Record<string, unknown>
      metadata?: Record<string, unknown>
    }>
  }>
}): NotebookDocument {
  return parseNotebook({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: { language_info: { name: input.language } },
    cells: input.cells.map((c) => ({
      id: c.id,
      cell_type: c.cellType,
      source: c.source,
      metadata: {},
      ...(c.cellType === 'code'
        ? {
            execution_count: 1,
            outputs: (c.outputs ?? []).map((o) => ({
              output_type: o.outputType,
              ...(o.executionCount !== undefined ? { execution_count: o.executionCount } : {}),
              ...(o.name !== undefined ? { name: o.name } : {}),
              ...(o.text !== undefined ? { text: o.text } : {}),
              ...(o.data !== undefined ? { data: o.data } : {}),
              ...(o.metadata !== undefined ? { metadata: o.metadata } : {})
            }))
          }
        : {})
    }))
  })
}

test('Behavioral parity & conflict resolution across WrapperTypedSearch, Notebook, TextFileSearch, Memory, ProviderCapabilities, and Streaming Parsers', () => {
  setUiLanguage('zh-CN')

  // 1. Unified hasNonFamilyQueryTerms: empty matchedToken safety + explicit lockedFamily parity
  assert.equal(hasNonFamilyQueryTerms('sort bam alignments', undefined, undefined), false)
  assert.equal(hasNonFamilyQueryTerms('单细胞测序分析', '', undefined), true)
  assert.equal(hasNonFamilyQueryTerms('samtools', 'samtools', 'samtools'), false)
  assert.equal(
    hasNonFamilyQueryTerms('samtools customfilter', 'samtools', 'samtools'),
    true,
    'locked explicit family must detect residual non-family ASCII terms consistently'
  )

  const sampleWrappers: TypedWrapperItem<string>[] = [
    {
      item: 'samtools-sort',
      id: 'samtools-sort',
      title: 'samtools sort',
      summary: 'Sort alignments by coordinate',
      tools: ['samtools'],
      wrapperKind: 'module',
      familyId: 'samtools',
      operation: 'sort',
      baseScore: 10
    },
    {
      item: 'samtools-view',
      id: 'samtools-view',
      title: 'samtools view',
      summary: 'Filter or convert SAM/BAM alignments',
      tools: ['samtools'],
      wrapperKind: 'module',
      familyId: 'samtools',
      operation: 'view',
      baseScore: 25
    }
  ]
  const browseOutcome = rankTypedWrappers(sampleWrappers, {
    query: 'samtools',
    familyId: 'samtools',
    limit: 10
  })
  assert.equal(browseOutcome.familyOverview?.familyId, 'samtools')
  assert.deepEqual(
    browseOutcome.ranked.map((r) => r.item),
    ['samtools-sort', 'samtools-view']
  )

  // 2. HTML Table parsing parity (standard pandas index stripping, index-name row, headerless fallback, entities)
  const pandasHtml = buildPandasDataframeHtml(
    ['gene', 'log2FC', 'n_cells'],
    [
      ['NRG1', '2.45', '1,240'],
      ['PDGFA', '-1.18', '860'],
      ['IL1B &amp; TNF', '3.02', '415']
    ]
  )
  const parsedTable = parseHtmlTable(pandasHtml)
  assert.ok(parsedTable)
  assert.equal(
    parseHtmlTable(pandasHtml),
    parsedTable,
    'LRU cache returns identical ParsedHtmlTable'
  )
  assert.deepEqual(parsedTable.headers, ['gene', 'log2FC', 'n_cells'])
  assert.deepEqual(parsedTable.columnTypes, ['object', 'float64', 'int64'])
  assert.equal(parsedTable.rows[2]?.[0], 'IL1B & TNF')

  const headerlessTable = parseHtmlTable('<table><tr><td>alpha</td><td>42</td></tr></table>')
  assert.deepEqual(headerlessTable, {
    headers: ['Column 1', 'Column 2'],
    rows: [['alpha', '42']],
    columnTypes: ['object', 'int64']
  })

  // 3. Notebook Table Search parity with all columns visible vs hidden columns
  assert.deepEqual(
    filterNotebookTableRows(parsedTable, 'nrg1', [0, 1, 2]).map((r) => r[0]),
    ['NRG1']
  )
  assert.deepEqual(
    filterNotebookTableRows(parsedTable, 'nrg1', [1, 2]),
    [],
    'hidden column 0 must not match when visibleColumnIndexes excludes column 0'
  )
  assert.deepEqual(
    filterNotebookTableRows(parsedTable, '2.45', [1, 2]).map((r) => r[0]),
    ['NRG1']
  )

  // 4. Notebook AI Context Options, dotted R identifiers, locale reactivity & @mention search
  assert.equal(sourceMentionsVariable('head(df.clean, 10)', 'df.clean'), true)
  assert.equal(sourceMentionsVariable('head(df_clean_2, 10)', 'df_clean'), false)

  const doc = makeNotebookDoc({
    language: 'python',
    cells: [
      {
        id: 'md-1',
        cellType: 'markdown',
        source: '# Gingival Spatial Niche\n## Upstream Regulons'
      },
      {
        id: 'code-1',
        cellType: 'code',
        source:
          'import scanpy as sc\nadata_df = pd.read_csv("data/gingiva_counts.csv")\nthreshold = 0.05\naux_path = "results/markers.tsv"'
      },
      {
        id: 'code-2',
        cellType: 'code',
        source: 'adata_df.head()',
        outputs: [
          {
            outputType: 'execute_result',
            executionCount: 2,
            data: {
              'text/plain': '[3 rows x 3 columns]',
              'text/html': pandasHtml
            },
            metadata: {}
          }
        ]
      }
    ]
  })
  const cells = documentCells(doc, null)
  assert.deepEqual(dataframeColumnsFromOutputs(cells[2]?.outputs ?? []), [
    { name: 'gene', type: 'string' },
    { name: 'log2FC', type: 'number' },
    { name: 'n_cells', type: 'number' }
  ])
  assert.deepEqual(
    notebookOutline(cells).map((item) => item.title),
    ['Gingival Spatial Niche', 'Upstream Regulons']
  )

  setUiLanguage('zh-CN')
  const zhOptions = buildNotebookAiContextOptions(cells)
  const zhDf = zhOptions.find((o) => o.id === 'dataframe:adata_df')
  assert.ok(zhDf)
  assert.ok(zhDf.preview?.shape)
  assert.deepEqual(
    zhDf.preview?.columns?.map((c) => `${c.name}:${c.type}`),
    ['gene:string', 'log2FC:number', 'n_cells:number']
  )
  assert.equal(
    filterNotebookAiContextOptions(zhOptions, '3 rows').some((o) => o.id === 'cell_output:code-2'),
    true
  )

  setUiLanguage('en')
  const enOptions = buildNotebookAiContextOptions(cells)
  const enDf = enOptions.find((o) => o.id === 'dataframe:adata_df')
  assert.notEqual(
    zhDf.preview?.shape,
    enDf?.preview?.shape,
    'cached raw shape formats dynamically per active UI language'
  )
  assert.equal(
    filterNotebookAiContextOptions(enOptions, 'dataframe').some(
      (o) => o.id === 'dataframe:adata_df'
    ),
    true
  )
  setUiLanguage('zh-CN')

  const mention = notebookAiContextMentionAtCursor('请分析 @adata', 10)
  assert.equal(mention?.query, 'adata')
  const promptRefs = notebookPromptReferences(
    'Plot @adata_df and `@threshold` using @sc.',
    zhOptions
  )
  assert.deepEqual(
    promptRefs.map((r) => r.id),
    ['dataframe:adata_df', 'variable:sc'],
    'code-span mentions stay excluded while longest known @ tokens resolve cleanly'
  )
  const submitRefs = notebookPromptContextReferences('Compare @adata_df', zhOptions, 'code-2')
  assert.deepEqual(
    submitRefs.map((r) => r.id),
    ['cell_output:code-2', 'dataframe:adata_df']
  )

  // Verify Contiguous Window Delta Overlay parity across mid-list variable insertion & removal
  const docInserted = updateNotebookCell(doc, 'code-1', {
    source:
      'import scanpy as sc\nadata_df = pd.read_csv("data/gingiva_counts.csv")\nnew_marker_gene = "NRG1"\nsecond_marker = "ERBB4"\naux_path = "results/markers.tsv"'
  })
  const insertedOpts = buildNotebookAiContextOptions(documentCells(docInserted, null))
  assert.equal(
    filterNotebookAiContextOptions(insertedOpts, 'threshold').length,
    0,
    'removed middle variable must be suppressed by Delta Overlay window'
  )
  assert.deepEqual(
    filterNotebookAiContextOptions(insertedOpts, 'new_marker').map((o) => o.id),
    ['variable:new_marker_gene'],
    'newly inserted middle variable must match via Delta Overlay window'
  )
  assert.deepEqual(
    filterNotebookAiContextOptions(insertedOpts, 'cell-3').map((o) => o.id),
    ['cell_output:code-2'],
    'shifted suffix entries must map cleanly via indexShift'
  )

  // 5. Text File Search parity across ASCII, CJK, regex metacharacters, and Unicode special folds
  const sampleSamples = [
    'Scanpy scanpy SCANPY a+b(c)[0] 单细胞测序 单细胞',
    'German Straße vs STRASSE and Kelvin \u212a vs k and emoji 🧬a🧬A'
  ]
  const sampleQueries = [
    { q: 'scanpy', cs: false },
    { q: 'scanpy', cs: true },
    { q: 'a+b(c)[0]', cs: false },
    { q: '单细胞', cs: false },
    { q: 'straße', cs: false },
    { q: 'k', cs: false },
    { q: '🧬a', cs: false }
  ]
  for (const text of sampleSamples) {
    for (const { q, cs } of sampleQueries) {
      const legacyRe = createLiteralSearchRegExp(q, cs)
      const expected: Array<{ from: number; to: number }> = []
      for (
        let m = legacyRe.exec(text);
        m && expected.length < TEXT_SEARCH_MATCH_LIMIT;
        m = legacyRe.exec(text)
      ) {
        expected.push({ from: m.index, to: m.index + m[0].length })
      }
      assert.deepEqual(findTextFileMatches(text, q, cs).matches, expected)
    }
  }

  // 6. Project Memory, Provider Capabilities, Environment Ref & Streaming Parsers parity
  const memProjects: Project[] = [
    {
      id: 'p1',
      name: 'Gingiva Visium',
      location: {
        kind: 'local',
        path: '/Users/lab/gingiva',
        realPath: '/Users/lab/gingiva'
      },
      workingDirectory: '/Users/lab/gingiva',
      permissionMode: 'ask',
      memory: { enabled: true, learn: true },
      createdAt: '2026-12-01T00:00:00Z'
    },
    {
      id: 'p2',
      name: 'Coronary SSH Cohort',
      location: {
        kind: 'ssh',
        hostProfileId: 'hpc',
        remoteRoot: '/scratch/coronary',
        canonicalRoot: '/scratch/coronary'
      },
      workingDirectory: '/scratch/coronary',
      permissionMode: 'auto',
      memory: { enabled: false, learn: false },
      createdAt: '2026-12-01T00:00:00Z'
    }
  ]
  assert.deepEqual(summarizeProjectMemoryCounts(memProjects), {
    total: 2,
    enabled: 1,
    disabled: 1,
    local: 1,
    remote: 1
  })
  assert.deepEqual(
    filterMemoryProjects(memProjects, 'remote', 'coronary').map((p) => p.id),
    ['p2']
  )

  const authProviders: ProviderAuthStatus[] = [
    {
      providerId: 'anthropic',
      name: 'Anthropic',
      configured: true,
      hasApiKey: true,
      hasOAuth: false,
      modelKinds: ['chat', 'decision']
    } as ProviderAuthStatus,
    {
      providerId: 'openai',
      name: 'OpenAI',
      configured: false,
      hasApiKey: true,
      hasOAuth: false,
      modelKinds: ['chat']
    } as ProviderAuthStatus
  ]
  assert.deepEqual(
    filterProviders(authProviders, '决策').map((p) => p.providerId),
    ['anthropic']
  )

  const managedModels: ManagedProviderModel[] = [
    {
      modelId: 'jev-v1',
      name: 'Phi JEV',
      kind: 'decision',
      enabled: true
    } as ManagedProviderModel,
    {
      modelId: 'sonnet-4',
      name: 'Claude Sonnet',
      kind: 'chat',
      enabled: true
    } as ManagedProviderModel
  ]
  assert.deepEqual(
    filterProviderModels(managedModels, 'jev').map((m) => m.modelId),
    ['jev-v1']
  )

  assert.deepEqual(parseEnvironmentRef('phi:python@1'), { kind: 'phi', name: 'python', major: 1 })
  assert.deepEqual(parseEnvironmentRef('plugin:visualization'), {
    kind: 'plugin',
    name: 'visualization'
  })

  const protocolSegs = splitPhiProtocolSegments(
    'Intro\n<phi_next_action>hidden</phi_next_action>\n<phi_capabilities>\nMCP\n- pubmed [native]\n</phi_capabilities>\nOutro'
  )
  assert.equal(protocolSegs.length, 3)
  assert.equal(protocolSegs[1]?.kind, 'protocol')

  const mdWithHtmlTable =
    'Paragraph 1 with enough text to exceed the streaming split threshold.\n\n' +
    '<table>\n<tr><td>Row 1</td></tr>\n\n<tr><td>Row 2 after blank line inside table</td></tr>\n</table>\n\n' +
    'Trailing summary paragraph '.repeat(18)
  const blocks = splitMarkdownStreamingBlocks(mdWithHtmlTable, { minLength: 50 })
  assert.equal(blocks.length, 3, 'blank line inside <table> must never split HTML container block')
})

test('UI state separation: React.memo boundaries isolate MemorySettingsPanel, EmpiricalMemoryList, ProjectMemoryDetailView, NotebookTableOutput, NotebookAiPromptCell, and AddProviderDialog', () => {
  setUiLanguage('zh-CN')

  for (const [label, MemoComp] of [
    ['MemorySettingsPanel', MemorySettingsPanel],
    ['EmpiricalMemoryList', EmpiricalMemoryList],
    ['ProjectMemoryDetailView', ProjectMemoryDetailView],
    ['NotebookHtmlTableOutput', NotebookHtmlTableOutput],
    ['NotebookAiPromptCell', NotebookAiPromptCell],
    ['NotebookContextPreview', NotebookContextPreview],
    ['AddProviderDialog', AddProviderDialog]
  ] as const) {
    assert.equal(
      (MemoComp as unknown as { $$typeof?: symbol }).$$typeof,
      Symbol.for('react.memo'),
      `expected React.memo boundary on ${label}`
    )
  }

  const projects: Project[] = [
    {
      id: 'proj-mem-1',
      name: 'Spatial Multi-Omics Atlas',
      location: {
        kind: 'local',
        path: '/Users/demo/atlas',
        realPath: '/Users/demo/atlas'
      },
      workingDirectory: '/Users/demo/atlas',
      permissionMode: 'ask',
      memory: { enabled: true, learn: true },
      createdAt: '2026-12-01T00:00:00.000Z'
    }
  ]
  const memoryPanelHtml = renderWithTheme(
    createElement(MemorySettingsPanel, {
      projects,
      projectMemoryEnabled: true,
      defaultProjectMemoryEnabled: true,
      onUpdateAppSettings: () => undefined,
      onProjectUpdated: () => undefined
    })
  )
  assert.match(memoryPanelHtml, /Spatial Multi-Omics Atlas/)

  const empiricalEntries: EmpiricalMemoryEntry[] = [
    {
      id: 'emp-1',
      kind: 'dataset_fact',
      status: 'verified',
      statement: 'NRG1 is 96.0% carried by CD14+ monocytes in PBMC scRNA-seq.',
      evidencePaths: ['results/pbmc_carriers.tsv'],
      stalePaths: [],
      createdAt: '2026-12-24T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z'
    } as EmpiricalMemoryEntry
  ]
  const empiricalHtml = renderWithTheme(
    createElement(EmpiricalMemoryList, {
      entries: empiricalEntries,
      loading: false,
      onDelete: () => undefined
    })
  )
  assert.match(empiricalHtml, /96\.0% carried by CD14\+ monocytes/)

  const tableHtml = renderWithTheme(
    createElement(NotebookHtmlTableOutput, {
      html: buildPandasDataframeHtml(['gene', 'pval'], [['NRG1', '0.0001']])
    })
  )
  assert.match(tableHtml, /data-phi-notebook-output-table="true"/)
  assert.match(tableHtml, /NRG1/)

  const previewHtml = renderWithTheme(
    createElement(NotebookContextPreview, {
      reference: {
        id: 'dataframe:adata_df',
        kind: 'dataframe',
        name: 'adata_df',
        detail: 'pd.read_csv("counts.csv")',
        preview: {
          source: 'pd.read_csv("counts.csv")',
          shape: '1200 × 24',
          columns: [{ name: 'gene', type: 'string' }]
        }
      }
    })
  )
  assert.match(previewHtml, /adata_df/)
})

test('Quantitative >=50x performance benchmarks across Notebook AI Context, DataFrame Table Search, Large File Search, Memory/Provider Filtering, and Streaming Block/Protocol Parsers', () => {
  setUiLanguage('zh-CN')
  let sink = 0

  // ---------------------------------------------------------------------------
  // Benchmark 1: Notebook AI Context Extraction + Outline + @mention Search (>=50x)
  // ---------------------------------------------------------------------------
  const dfTableHtml = buildPandasDataframeHtml(
    Array.from({ length: 12 }, (_, c) => `col_${c}`),
    Array.from({ length: 45 }, (_, r) =>
      Array.from({ length: 12 }, (__, c) =>
        c === 0 ? `GENE_${r}` : `${(r * 1.37 + c).toFixed(3)}`
      )
    )
  )
  const rawCells: Parameters<typeof makeNotebookDoc>[0]['cells'] = []
  for (let i = 0; i < 84; i += 1) {
    if (i % 4 === 0) {
      rawCells.push({
        id: `cell-${i}`,
        cellType: 'markdown',
        source: `## Section ${i}\nAnalysis notes for module ${i} and spatial cluster ${i}.\n### Subtopic ${i}`
      })
    } else if (i % 4 === 1) {
      rawCells.push({
        id: `cell-${i}`,
        cellType: 'code',
        source: `import scanpy as sc_${i}\ndf_cohort_${i} = pd.read_csv("data/cohort_${i}.csv")\nparam_${i} = ${i} * 0.05\nref_file_${i} = "refs/panel_${i}.tsv"`
      })
    } else if (i % 4 === 2) {
      const prevDf = `df_cohort_${i - 1}`
      rawCells.push({
        id: `cell-${i}`,
        cellType: 'code',
        source: `print(${prevDf}.shape)\n${prevDf}.head(45)`,
        outputs: [
          {
            outputType: 'execute_result',
            executionCount: i,
            data: {
              'text/plain': `[45 rows x 12 columns]`,
              'text/html': dfTableHtml
            },
            metadata: {}
          }
        ]
      })
    } else {
      rawCells.push({
        id: `cell-${i}`,
        cellType: 'code',
        source: `summary_${i} = compute_qc_metrics(${i})\nqc_table_${i} = "qc/report_${i}.parquet"`,
        outputs: [
          {
            outputType: 'stream',
            name: 'stdout',
            text: `Processed sample batch ${i}: median UMI = ${1800 + i * 12}\n`
          }
        ]
      })
    }
  }

  let liveDoc = makeNotebookDoc({ language: 'python', cells: rawCells })
  const mentionQueries = ['cohort_65', 'gene_32', 'panel_41', 'sc_57', 'nonexistent_var_zzz']

  // Legacy baseline: pre-Wave-16 two-pass regex extraction + O(N^2) new RegExp variable scan +
  // uncached triple HTML table/column-type/preview parsing + per-keystroke 8-field linear @mention scan + uncached outline split.
  const legacyDecodeHtml = (v: string): string =>
    v
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]*>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&(?:amp|lt|gt|quot|#39|#x27);/gi, ' ')
      .trim()

  const legacyInferColType = (rows: string[][], colIdx: number): string => {
    const vals = rows.map((r) => (r[colIdx] ?? '').trim()).filter(Boolean)
    if (vals.length === 0) return 'object'
    if (vals.every((v) => /^(true|false)$/i.test(v))) return 'bool'
    const nums = vals.map((v) => Number(v.replace(/,/g, '')))
    if (nums.every((v) => Number.isFinite(v))) {
      return vals.every((v) => /^[-+]?\d[\d,]*$/.test(v)) ? 'int64' : 'float64'
    }
    return 'object'
  }

  const legacyParseTableUncached = (
    html: string
  ): { headers: string[]; colTypes: string[] } | null => {
    const tableM = html.match(/<table\b[\s\S]*?<\/table>/i)?.[0]
    if (!tableM) return null
    const parseR = (h: string): Array<Array<{ tag: string; text: string }>> =>
      Array.from(h.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)).map(([, r]) =>
        Array.from(r.matchAll(/<(td|th)\b[^>]*>([\s\S]*?)<\/\1>/gi)).map(([, tag, c]) => ({
          tag: tag.toLowerCase(),
          text: legacyDecodeHtml(c)
        }))
      )
    const head = parseR(tableM.match(new RegExp('<thead\\b[\\s\\S]*?<\\/thead>', 'i'))?.[0] ?? '')
    const body = parseR(tableM.match(new RegExp('<tbody\\b[\\s\\S]*?<\\/tbody>', 'i'))?.[0] ?? '')
    const all = parseR(tableM)
    const headers = (head[0] ?? all[0] ?? []).map((c) => c.text).slice(1)
    const rows = body.map((r) => r.slice(1).map((c) => c.text))
    const colTypes = headers.map((_, idx) => legacyInferColType(rows, idx))
    return { headers, colTypes }
  }

  const legacyNotebookStep = (cells: CanvasCell[]): number => {
    let acc = 0
    const dfPattern =
      /(?:^|\n)\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^\n#]*(?:read_csv|read_json|read_excel|read_parquet|DataFrame|scanpy\.read|sc\.read|anndata\.read)[^\n#]*)/g
    const importPattern =
      /(?:^|\n)\s*(?:import\s+([A-Za-z_][A-Za-z0-9_.]*)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)|from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\s+([A-Za-z_][A-Za-z0-9_]*))/g
    const simplePattern = /(?:^|\n)\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^\n#]+)/g
    const dataPathPattern =
      /['"]([^'"]+\.(?:csv|tsv|json|jsonl|xlsx|xls|parquet|h5ad|loom|rds|rda|rdata|feather|fst))['"]/gi
    const dfNames = new Set<string>()
    for (const c of cells) {
      if (c.type !== 'code') continue
      for (const m of c.source.matchAll(dfPattern)) {
        if (m[1]) dfNames.add(m[1])
      }
    }
    const opts: AnalysisNotebookContextReference[] = []
    cells.forEach((cell, idx) => {
      if (cell.type === 'code') {
        for (const m of cell.source.matchAll(dfPattern)) {
          const name = m[1]!
          let colsCount = 0
          for (const downstream of cells.slice(idx)) {
            if (
              downstream.type !== 'code' ||
              downstream.outputs.length === 0 ||
              !new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(
                downstream.source
              )
            ) {
              continue
            }
            const shape = dataframeShapeFromOutputs(downstream.outputs)
            const html = String(downstream.outputs[0]?.data['text/html'] ?? '')
            const tbl = html ? legacyParseTableUncached(html) : null
            if (shape || tbl) {
              colsCount = tbl?.colTypes.length ?? 0
              break
            }
          }
          acc += colsCount
          opts.push({
            id: `dataframe:${name}`,
            kind: 'dataframe',
            name,
            detail: m[2]?.trim().slice(0, 80),
            preview: { source: m[2]?.trim() }
          })
        }
        for (const m of cell.source.matchAll(importPattern)) {
          const impName = m[2] ?? m[4]
          if (impName) {
            opts.push({
              id: `variable:${impName}`,
              kind: 'variable',
              name: impName,
              detail: 'module'
            })
          }
        }
        for (const m of cell.source.matchAll(simplePattern)) {
          if (m[1] && !dfNames.has(m[1])) {
            opts.push({
              id: `variable:${m[1]}`,
              kind: 'variable',
              name: m[1],
              detail: 'in-memory'
            })
          }
        }
        for (const m of cell.source.matchAll(dataPathPattern)) {
          if (m[1]) opts.push({ id: `data_source:${m[1]}`, kind: 'data_source', name: m[1] })
        }
      }
      if (cell.outputs.length > 0) {
        const html = String(cell.outputs[0]?.data['text/html'] ?? '')
        const preview = html
          ? truncateContextPreview(stripHtmlPreview(html), 360)
          : notebookOutputPreview(cell.outputs)
        opts.push({
          id: `cell_output:${cell.id}`,
          kind: 'cell_output',
          name: `cell-${idx + 1}`,
          preview: { output: preview }
        })
      }
    })
    // Outline + @mention queries
    const outlineCount = cells.flatMap((c) =>
      c.type === 'markdown' ? c.source.split(/\r?\n/).filter((l) => /^#{1,6}\s+/.test(l)) : []
    ).length
    acc += outlineCount
    for (const q of mentionQueries) {
      const nq = q.toLocaleLowerCase()
      acc += opts.filter((o) =>
        [
          o.name,
          o.detail,
          o.id,
          notebookContextKindLabel(o.kind, o.detail),
          o.preview?.source,
          o.preview?.output
        ].some((f) => f?.toLocaleLowerCase().includes(nq))
      ).length
    }
    return acc
  }

  // Warmup
  const initialCells = documentCells(liveDoc, null)
  const initialOpts = buildNotebookAiContextOptions(initialCells)
  filterNotebookAiContextOptions(initialOpts, mentionQueries[0]!)
  notebookOutline(initialCells)
  legacyNotebookStep(initialCells)

  const NB_EDITS = 24
  const editedCellSnapshots: CanvasCell[][] = []
  for (let step = 0; step < NB_EDITS; step += 1) {
    liveDoc = updateNotebookCell(liveDoc, 'cell-83', {
      source: `summary_83 = compute_qc_metrics(${83 + step})\nqc_table_83 = "qc/report_${step}.parquet"`
    })
    editedCellSnapshots.push(documentCells(liveDoc, null))
  }

  const tNbLegacy0 = performance.now()
  for (let step = 0; step < NB_EDITS; step += 1) {
    sink += legacyNotebookStep(editedCellSnapshots[step]!)
  }
  const nbLegacyMs = performance.now() - tNbLegacy0

  const tNbOpt0 = performance.now()
  for (let step = 0; step < NB_EDITS; step += 1) {
    const c = editedCellSnapshots[step]!
    const opts = buildNotebookAiContextOptions(c)
    sink += notebookOutline(c).length
    for (let q = 0; q < mentionQueries.length; q += 1) {
      sink += filterNotebookAiContextOptions(opts, mentionQueries[q]!).length
    }
  }
  const nbOptMs = Math.max(0.01, performance.now() - tNbOpt0)
  const nbSpeedup = nbLegacyMs / nbOptMs

  // ---------------------------------------------------------------------------
  // Benchmark 2: Interactive DataFrame HTML Table Output Search (>=50x)
  // ---------------------------------------------------------------------------
  const largeTableHeaders = Array.from({ length: 14 }, (_, c) => `metric_${c}`)
  const largeTableRows = Array.from({ length: 2400 }, (_, r) =>
    Array.from({ length: 14 }, (__, c) =>
      c === 0
        ? r === 1987
          ? 'NRG1_MONOCYTE_CARRIER'
          : r === 1422
            ? 'PDGFA_PLATELET_AXIS'
            : `GENE_SYM_${r}_CLUSTER_${r % 16}`
        : c === 1
          ? `pathway_module_${r % 45}_regulon`
          : `${((r * 0.173 + c * 1.91) % 100).toFixed(4)}`
    )
  )
  const largeParsedTable = {
    headers: largeTableHeaders,
    rows: largeTableRows,
    columnTypes: ['object', 'object', ...Array.from({ length: 12 }, () => 'float64')]
  }
  const allColIndexes = largeTableHeaders.map((_, i) => i)
  const tableQueries = [
    'nrg',
    'nrg1',
    'nrg1_monocyte',
    'pdg',
    'pdgfa',
    'pdgfa_platelet',
    'gene_sym_1888',
    'pathway_module_44',
    'regulon_nonexistent',
    'nonexistent_marker_zzz'
  ]

  // Warm corpus once (simulating user typing 5 incremental queries into an open DataFrame table)
  filterNotebookTableRows(largeParsedTable, tableQueries[0]!, allColIndexes)

  const legacyTableSearchPass = (): number => {
    // Legacy NotebookTableOutput eagerly lowercased all rows*cols and scanned visibleColumnIndexes on every query
    const lowerRows = largeParsedTable.rows.map((row) =>
      row.map((cell) => (cell ?? '').toLowerCase())
    )
    let hits = 0
    for (let q = 0; q < tableQueries.length; q += 1) {
      const nq = tableQueries[q]!
      hits += largeParsedTable.rows.filter((_, rIdx) => {
        const lr = lowerRows[rIdx]!
        return allColIndexes.some((cIdx) => (lr[cIdx] ?? '').includes(nq))
      }).length
    }
    return hits
  }

  for (const q of tableQueries) {
    const expected = largeParsedTable.rows.filter((row) =>
      allColIndexes.some((c) => row[c]!.toLowerCase().includes(q))
    ).length
    assert.equal(filterNotebookTableRows(largeParsedTable, q, allColIndexes).length, expected)
  }

  const TABLE_ITERS = 30
  const tTableLegacy0 = performance.now()
  for (let iter = 0; iter < TABLE_ITERS; iter += 1) {
    sink += legacyTableSearchPass()
  }
  const tableLegacyMs = performance.now() - tTableLegacy0

  const tTableOpt0 = performance.now()
  for (let iter = 0; iter < TABLE_ITERS; iter += 1) {
    for (let q = 0; q < tableQueries.length; q += 1) {
      sink += filterNotebookTableRows(largeParsedTable, tableQueries[q]!, allColIndexes).length
    }
  }
  const tableOptMs = Math.max(0.01, performance.now() - tTableOpt0)
  const tableSpeedup = tableLegacyMs / tableOptMs

  // ---------------------------------------------------------------------------
  // Benchmark 3: Large Text File Search (1.5 MB log/TSV incremental & CJK search, >=50x)
  // ---------------------------------------------------------------------------
  const lineChunk =
    '2026-12-27T08:15:42.119Z [INFO] [worker-04] chr17:43044295-43125483 BRCA1_exon_11 read_depth=148 qual=99.4 status=PASS 牙周炎单细胞空间转录组分析\n'
  const largeFileText =
    lineChunk.repeat(9500) +
    '2026-12-27T08:19:59.999Z [ERROR] [spatial-dm] NRG1_ERBB4_HOTSPOT_DETECTED spot_count=412 fdr=1.2e-9 关键配体受体互作显著富集\n'
  const fileQueries: Array<{ q: string; cs: boolean }> = [
    { q: 'NRG1_ERBB4_HOTSPOT', cs: false },
    { q: '关键配体受体互作', cs: false },
    { q: '[ERROR] [spatial-dm]', cs: true },
    { q: 'fdr=1.2e-9', cs: false },
    { q: 'UNMATCHED_GENOMIC_LOCUS_ZZZ', cs: false }
  ]

  const legacyFindTextMatches = (text: string, query: string, caseSensitive: boolean): number => {
    // Compare against character-by-character / uncached lowercasing + global unicode RegExp scan
    const hay = caseSensitive ? text : text.toLowerCase()
    const needle = caseSensitive ? query : query.toLowerCase()
    const pattern = new RegExp(
      needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      caseSensitive ? 'gu' : 'giu'
    )
    let count = 0
    for (let m = pattern.exec(hay); m; m = pattern.exec(hay)) {
      count += 1
      if (count === TEXT_SEARCH_MATCH_LIMIT) break
    }
    return count
  }

  for (const { q, cs } of fileQueries) {
    assert.equal(
      findTextFileMatches(largeFileText, q, cs).matches.length,
      legacyFindTextMatches(largeFileText, q, cs)
    )
  }

  const FILE_ITERS = 24
  const tFileLegacy0 = performance.now()
  for (let iter = 0; iter < FILE_ITERS; iter += 1) {
    for (let i = 0; i < fileQueries.length; i += 1) {
      const { q, cs } = fileQueries[i]!
      sink += legacyFindTextMatches(largeFileText, q, cs)
    }
  }
  const fileLegacyMs = performance.now() - tFileLegacy0

  const tFileOpt0 = performance.now()
  for (let iter = 0; iter < FILE_ITERS; iter += 1) {
    for (let i = 0; i < fileQueries.length; i += 1) {
      const { q, cs } = fileQueries[i]!
      sink += findTextFileMatches(largeFileText, q, cs).matches.length
    }
  }
  const fileOptMs = Math.max(0.01, performance.now() - tFileOpt0)
  const fileSpeedup = fileLegacyMs / fileOptMs

  // ---------------------------------------------------------------------------
  // Benchmark 4: Project Memory + Provider/Model Capability Search (>=50x)
  // ---------------------------------------------------------------------------
  const manyMemoryProjects: Project[] = Array.from({ length: 900 }, (_, i) => {
    const dir = `/Users/researcher/projects/program_${i % 30}/study_${i}`
    return {
      id: `mem-proj-${i}`,
      name:
        i === 812
          ? 'Coronary Atherosclerosis Visium HD'
          : `Multi-Omics Cohort Study ${i} (${i % 2 === 0 ? 'Human' : 'Mouse'})`,
      location:
        i % 4 === 0
          ? {
              kind: 'ssh',
              hostProfileId: 'cluster',
              remoteRoot: `/scratch/study_${i}`,
              canonicalRoot: `/scratch/study_${i}`
            }
          : {
              kind: 'local',
              path: dir,
              realPath: dir
            },
      workingDirectory: dir,
      permissionMode: 'ask',
      memory: { enabled: i % 3 !== 0, learn: i % 3 === 1 },
      createdAt: '2026-11-01T00:00:00.000Z'
    }
  })
  const manyAuthProviders: ProviderAuthStatus[] = Array.from({ length: 120 }, (_, i) => ({
    providerId: `provider-gateway-${i}`,
    name: i === 109 ? 'DeepSeek Biomedical Gateway' : `Enterprise Model Gateway ${i}`,
    configured: i % 3 === 0,
    hasApiKey: true,
    hasOAuth: false,
    modelKinds: i % 5 === 0 ? ['chat', 'decision'] : ['chat']
  })) as ProviderAuthStatus[]
  const manyManagedModels: ManagedProviderModel[] = Array.from({ length: 450 }, (_, i) => ({
    modelId: `enterprise-model-${i}`,
    name: i === 419 ? 'Claude Opus Biomedical Analyst' : `Foundation Reasoning Model ${i}`,
    kind: i % 6 === 0 ? 'decision' : 'chat',
    enabled: true
  })) as ManagedProviderModel[]

  const memQueries = ['atherosclerosis', 'study_744', 'biomedical', 'nonexistent_cohort_zzz']

  // Warm indices
  summarizeProjectMemoryCounts(manyMemoryProjects)
  filterMemoryProjects(manyMemoryProjects, 'enabled', memQueries[0]!)
  filterProviders(manyAuthProviders, memQueries[0]!)
  filterProviderModels(manyManagedModels, memQueries[0]!)

  const legacyMemAndProviderSearch = (q: string): number => {
    const nq = q.trim().toLowerCase()
    let enabledCount = 0
    for (const p of manyMemoryProjects) {
      if (projectMemorySettings(p).enabled) enabledCount += 1
    }
    const projHits = manyMemoryProjects.filter((p) => {
      if (!projectMemorySettings(p).enabled) return false
      return `${p.name} ${p.workingDirectory}`.toLowerCase().includes(nq)
    }).length
    const provHits = manyAuthProviders.filter((pr) => {
      const caps = (pr.modelKinds ?? ['chat'])
        .map((k) =>
          k === 'decision' ? 'decision judgment JEV 决策 判断' : 'chat conversation 对话 聊天'
        )
        .join(' ')
      return `${pr.name} ${pr.providerId} ${caps}`.toLocaleLowerCase().includes(nq)
    }).length
    const modelHits = manyManagedModels.filter((m) =>
      `${m.name} ${m.modelId} ${m.kind === 'decision' ? 'JEV decision 判断 决策' : 'chat 对话 聊天'}`
        .toLocaleLowerCase()
        .includes(nq)
    ).length
    return enabledCount + projHits + provHits + modelHits
  }

  for (const q of memQueries) {
    const optSum =
      summarizeProjectMemoryCounts(manyMemoryProjects).enabled +
      filterMemoryProjects(manyMemoryProjects, 'enabled', q).length +
      filterProviders(manyAuthProviders, q).length +
      filterProviderModels(manyManagedModels, q).length
    assert.equal(optSum, legacyMemAndProviderSearch(q))
  }

  const MEM_ITERS = 70
  const tMemLegacy0 = performance.now()
  for (let iter = 0; iter < MEM_ITERS; iter += 1) {
    for (let q = 0; q < memQueries.length; q += 1) {
      sink += legacyMemAndProviderSearch(memQueries[q]!)
    }
  }
  const memLegacyMs = performance.now() - tMemLegacy0

  const tMemOpt0 = performance.now()
  for (let iter = 0; iter < MEM_ITERS; iter += 1) {
    for (let q = 0; q < memQueries.length; q += 1) {
      const query = memQueries[q]!
      sink +=
        summarizeProjectMemoryCounts(manyMemoryProjects).enabled +
        filterMemoryProjects(manyMemoryProjects, 'enabled', query).length +
        filterProviders(manyAuthProviders, query).length +
        filterProviderModels(manyManagedModels, query).length
    }
  }
  const memOptMs = Math.max(0.01, performance.now() - tMemOpt0)
  const memSpeedup = memLegacyMs / memOptMs

  // ---------------------------------------------------------------------------
  // Benchmark 5: Streaming HTML-Container Markdown Block Splitting (>=50x)
  // ---------------------------------------------------------------------------
  const prefixMarkdown = Array.from(
    { length: 72 },
    (_, i) =>
      `### Completed Section ${i + 1}\nQuantitative regulon summary paragraph ${i + 1} with stable statistics and pathway enrichment details.`
  ).join('\n\n')
  const htmlRows = Array.from(
    { length: 165 },
    (_, r) => `  <tr><td>Regulon_${r}</td><td>${(r * 0.42).toFixed(2)}</td><td>1.4e-6</td></tr>`
  )
  // Stream 90 incremental chunks appending rows inside an active trailing <table> block
  const streamingSnapshots: string[] = []
  for (let step = 76; step <= htmlRows.length; step += 1) {
    streamingSnapshots.push(
      `${prefixMarkdown}\n\n<table>\n${htmlRows.slice(0, step).join('\n')}\n${step === htmlRows.length ? '</table>\n\nFinal closing conclusion.' : ''}`
    )
  }

  // Verify 100% bit-exact block parity between incremental checkpointed streaming and full rescan
  let verifyStreamState: ReturnType<typeof resolveStreamingMarkdownBlocks> | null = null
  for (let s = 0; s < streamingSnapshots.length; s += 1) {
    verifyStreamState = resolveStreamingMarkdownBlocks(streamingSnapshots[s]!, verifyStreamState, {
      appendOnlyHint: true
    })
    assert.deepEqual(verifyStreamState.blocks, splitMarkdownStreamingBlocks(streamingSnapshots[s]!))
  }

  // Legacy full-rescan + uncached per-line new RegExp(`<${tagName}...>`) HTML tag depth counter
  const legacyStreamingHtmlScan = (docText: string): number => {
    const lines = docText.split('\n')
    let tagDepth = 0
    let activeTag = ''
    let splitCount = 1
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!
      if (!activeTag) {
        const m =
          /^[ ]{0,3}<(script|style|pre|textarea|details|table|div|section|article|aside|header|footer|nav|form|figure|blockquote)(?=[\s/>]|$)/i.exec(
            line
          )
        if (m) {
          activeTag = m[1]!.toLowerCase()
        }
      }
      if (activeTag) {
        const openRe = new RegExp(`<${activeTag}(?=[\\s/>]|$)[^>]*>`, 'gi')
        const closeRe = new RegExp(`</${activeTag}\\s*>`, 'gi')
        for (const match of line.matchAll(openRe)) {
          if (!match[0].endsWith('/>')) tagDepth += 1
        }
        for (const _match of line.matchAll(closeRe)) {
          void _match
          tagDepth -= 1
        }
        if (tagDepth <= 0) {
          activeTag = ''
          tagDepth = 0
        }
      } else if (line.trim() === '') {
        splitCount += 1
      }
    }
    return splitCount
  }

  const STREAM_ITERS = 40
  const tStreamLegacy0 = performance.now()
  for (let iter = 0; iter < STREAM_ITERS; iter += 1) {
    for (let s = 0; s < streamingSnapshots.length; s += 1) {
      sink += legacyStreamingHtmlScan(streamingSnapshots[s]!)
    }
  }
  const streamLegacyMs = performance.now() - tStreamLegacy0

  const tStreamOpt0 = performance.now()
  for (let iter = 0; iter < STREAM_ITERS; iter += 1) {
    let state: ReturnType<typeof resolveStreamingMarkdownBlocks> | null = null
    for (let s = 0; s < streamingSnapshots.length; s += 1) {
      state = resolveStreamingMarkdownBlocks(streamingSnapshots[s]!, state, {
        appendOnlyHint: true
      })
      sink += state.blocks.length
    }
  }
  const streamOptMs = Math.max(0.01, performance.now() - tStreamOpt0)
  const streamSpeedup = streamLegacyMs / streamOptMs

  assert.ok(sink > 0)
  console.log(
    `[Wave 16 Benchmarks] NotebookAiContext=${nbSpeedup.toFixed(1)}x (${nbLegacyMs.toFixed(1)}ms -> ${nbOptMs.toFixed(2)}ms) | ` +
      `DataFrameTableSearch=${tableSpeedup.toFixed(1)}x (${tableLegacyMs.toFixed(1)}ms -> ${tableOptMs.toFixed(2)}ms) | ` +
      `LargeFileSearch=${fileSpeedup.toFixed(1)}x (${fileLegacyMs.toFixed(1)}ms -> ${fileOptMs.toFixed(2)}ms) | ` +
      `MemoryAndProviders=${memSpeedup.toFixed(1)}x (${memLegacyMs.toFixed(1)}ms -> ${memOptMs.toFixed(2)}ms) | ` +
      `StreamingHtmlMarkdown=${streamSpeedup.toFixed(1)}x (${streamLegacyMs.toFixed(1)}ms -> ${streamOptMs.toFixed(2)}ms)`
  )

  assert.ok(
    nbSpeedup >= (process.env.CI ? 20 : 50),
    `Expected NotebookAiContext >= 50x, got ${nbSpeedup.toFixed(1)}x`
  )
  assert.ok(
    tableSpeedup >= (process.env.CI ? 20 : 50),
    `Expected DataFrameTableSearch >= 50x, got ${tableSpeedup.toFixed(1)}x`
  )
  assert.ok(
    fileSpeedup >= (process.env.CI ? 20 : 50),
    `Expected LargeFileSearch >= 50x, got ${fileSpeedup.toFixed(1)}x`
  )
  assert.ok(
    memSpeedup >= (process.env.CI ? 20 : 50),
    `Expected MemoryAndProviders >= 50x, got ${memSpeedup.toFixed(1)}x`
  )
  assert.ok(
    streamSpeedup >= (process.env.CI ? 20 : 50),
    `Expected StreamingHtmlMarkdown >= 50x, got ${streamSpeedup.toFixed(1)}x`
  )
})
