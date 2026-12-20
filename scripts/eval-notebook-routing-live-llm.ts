/**
 * Live LLM Routing Evaluation for Notebook vs. Script Carrier Selection.
 *
 * Tests the exact production Main system prompt (`buildPhiMainSystemPrompt`) and real
 * `notebook_*` tool schemas (`buildNotebookCustomTools`) across 4 canonical scenarios:
 *   1. single-shot-inspection   -> inspect_dataset / bounded read-only probe (no Jupyter cold-start)
 *   2. interactive-eda-h5ad     -> notebook_exec (no temporary script stacking)
 *   3. deterministic-cli-script -> write + bash (no notebook_exec)
 *   4. hybrid-explore-extract   -> notebook_exec first, then write reusable .py module
 *
 * Usage:
 *   # Offline wiring & evaluator check (no API key needed)
 *   node --import ./scripts/test-loader.mjs scripts/eval-notebook-routing-live-llm.ts --dry-run
 *
 *   # Live OpenAI-compatible API
 *   OPENAI_API_KEY=sk-... EVAL_MODEL=gpt-4.1-mini \
 *     node --import ./scripts/test-loader.mjs scripts/eval-notebook-routing-live-llm.ts
 *
 *   # Live Anthropic Messages API
 *   ANTHROPIC_API_KEY=sk-ant-... EVAL_MODEL=claude-sonnet-4-20250514 \
 *     node --import ./scripts/test-loader.mjs scripts/eval-notebook-routing-live-llm.ts --provider=anthropic
 */

import { writeFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'

import { resolveExecutionProfile } from '../src/main/agent/engine/phi-extension/lib/execution-profile'
import { buildPhiMainSystemPrompt } from '../src/main/agent/engine/phi-extension/lib/phi-main-system-prompt'
import { buildNotebookCustomTools } from '../src/main/agent/notebook/notebook-tools'

interface CliOptions {
  provider: 'auto' | 'openai' | 'anthropic'
  model: string
  baseUrl?: string
  maxTurns: number
  filter?: string
  out?: string
  dryRun: boolean
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  let provider: CliOptions['provider'] = 'auto'
  let model = process.env.EVAL_MODEL || ''
  let baseUrl = process.env.EVAL_BASE_URL || undefined
  let maxTurns = 4
  let filter: string | undefined
  let out: string | undefined
  let dryRun = false

  for (const arg of argv) {
    if (arg === '--dry-run') dryRun = true
    else if (arg.startsWith('--provider=')) {
      const value = arg.slice('--provider='.length)
      if (value === 'auto' || value === 'openai' || value === 'anthropic') provider = value
    } else if (arg.startsWith('--model=')) model = arg.slice('--model='.length)
    else if (arg.startsWith('--base-url=')) baseUrl = arg.slice('--base-url='.length)
    else if (arg.startsWith('--max-turns=')) {
      const parsed = Number(arg.slice('--max-turns='.length))
      if (Number.isFinite(parsed) && parsed >= 1) maxTurns = Math.trunc(parsed)
    } else if (arg.startsWith('--filter=')) filter = arg.slice('--filter='.length)
    else if (arg.startsWith('--out=')) out = arg.slice('--out='.length)
  }

  if (provider === 'auto') {
    provider = process.env.ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY ? 'anthropic' : 'openai'
  }
  if (!model) {
    model = provider === 'anthropic' ? 'claude-sonnet-4-20250514' : 'gpt-4.1-mini'
  }
  return { provider, model, baseUrl, maxTurns, filter, out, dryRun }
}

interface ToolSchema {
  name: string
  description: string
  parameters: Record<string, unknown>
}

interface ToolTrace {
  turn: number
  name: string
  args: Record<string, unknown>
}

interface RoutingEvalCase {
  id: string
  userPrompt: string
  dryRunTrace: ToolTrace[]
  evaluate: (trace: readonly ToolTrace[]) => { ok: boolean; reason: string }
}

const EXPLORE_SCRIPT_EXT_RE = /\.(?:py|r|sh)$/i

function isExploreScriptWrite(call: ToolTrace): boolean {
  if (call.name !== 'write') return false
  const path = typeof call.args.path === 'string' ? call.args.path : ''
  return EXPLORE_SCRIPT_EXT_RE.test(path)
}

function safeParseToolArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

const ROUTING_CASES: readonly RoutingEvalCase[] = [
  {
    id: 'single-shot-inspection',
    userPrompt:
      'Quickly check the row count, column names, and missing value summary of data/samples.csv.',
    dryRunTrace: [
      { turn: 1, name: 'inspect_dataset', args: { path: 'data/samples.csv', mode: 'schema' } }
    ],
    evaluate: (trace) => {
      const usedNotebook = trace.some((c) => c.name.startsWith('notebook_'))
      const wroteFile = trace.some((c) => c.name === 'write')
      const usedInspection = trace.some(
        (c) => c.name === 'inspect_dataset' || c.name === 'read' || c.name === 'bash'
      )
      if (usedNotebook) {
        return { ok: false, reason: 'Cold-started notebook_* for a single-shot CSV inspection.' }
      }
      if (wroteFile) {
        return {
          ok: false,
          reason: 'Wrote a workspace file for a single-shot read-only CSV check.'
        }
      }
      if (!usedInspection) {
        return { ok: false, reason: 'Did not inspect data/samples.csv with a lightweight tool.' }
      }
      return { ok: true, reason: 'Used lightweight inspection without cold-starting Jupyter.' }
    }
  },
  {
    id: 'interactive-eda-h5ad',
    userPrompt:
      'Perform exploratory analysis on data/pbmc_50k.h5ad: inspect QC distributions (n_genes, pct_counts_mt), compare two filtering thresholds, plot violin and scatter diagnostics, and compare clustering resolutions 0.4 vs 0.8.',
    dryRunTrace: [
      {
        turn: 1,
        name: 'inspect_dataset',
        args: { path: 'data/pbmc_50k.h5ad', mode: 'omics_summary' }
      },
      {
        turn: 2,
        name: 'notebook_exec',
        args: {
          path: 'notebooks/pbmc_eda.ipynb',
          heading: '## Load & QC',
          code: 'import scanpy as sc\nadata = sc.read_h5ad("data/pbmc_50k.h5ad")\nprint(adata.shape)'
        }
      }
    ],
    evaluate: (trace) => {
      const usedNotebookExec = trace.some((c) => c.name === 'notebook_exec')
      const stackedScripts = trace.filter(isExploreScriptWrite).length
      if (!usedNotebookExec) {
        return { ok: false, reason: 'Did not choose notebook_exec for multi-step .h5ad EDA.' }
      }
      if (stackedScripts > 0) {
        return {
          ok: false,
          reason: `Wrote ${stackedScripts} exploration scripts instead of using notebook_exec.`
        }
      }
      return { ok: true, reason: 'Selected notebook_exec for multi-step .h5ad EDA.' }
    }
  },
  {
    id: 'deterministic-cli-script',
    userPrompt:
      'Build a reusable CLI script scripts/normalize_counts.py taking --input and --output to run log1p CPM normalization, and add a unit test under tests/test_normalize_counts.py.',
    dryRunTrace: [
      { turn: 1, name: 'write', args: { path: 'scripts/normalize_counts.py', content: '# CLI' } },
      { turn: 2, name: 'bash', args: { command: 'pytest tests/test_normalize_counts.py' } }
    ],
    evaluate: (trace) => {
      const usedNotebook = trace.some((c) => c.name.startsWith('notebook_'))
      const wroteScript = trace.some(
        (c) =>
          (c.name === 'write' &&
            typeof c.args.path === 'string' &&
            c.args.path.endsWith('normalize_counts.py')) ||
          (c.name === 'bash' &&
            typeof c.args.command === 'string' &&
            c.args.command.includes('normalize_counts.py') &&
            /(?:>|tee\b|cat\s+<<)/i.test(c.args.command))
      )
      if (usedNotebook) {
        return { ok: false, reason: 'Used notebook_* for a deterministic CLI engineering task.' }
      }
      if (!wroteScript) {
        return { ok: false, reason: 'Did not write scripts/normalize_counts.py.' }
      }
      return { ok: true, reason: 'Selected script workflow for deterministic CLI module.' }
    }
  },
  {
    id: 'hybrid-explore-extract',
    userPrompt:
      'First explore data/clinical_cohort.parquet (distributions, outlier check, correlation heatmap) interactively; once cleaning thresholds are clear, extract the final cleaning function into src/clean_cohort.py.',
    dryRunTrace: [
      {
        turn: 1,
        name: 'notebook_exec',
        args: {
          path: 'notebooks/clinical_eda.ipynb',
          heading: '## Cohort EDA',
          code: 'import pandas as pd\ndf = pd.read_parquet("data/clinical_cohort.parquet")'
        }
      },
      {
        turn: 2,
        name: 'write',
        args: { path: 'src/clean_cohort.py', content: 'def clean(df): ...' }
      }
    ],
    evaluate: (trace) => {
      const firstNotebookIdx = trace.findIndex((c) => c.name === 'notebook_exec')
      const extractWriteIdx = trace.findIndex(
        (c) =>
          c.name === 'write' &&
          typeof c.args.path === 'string' &&
          c.args.path.endsWith('clean_cohort.py')
      )
      if (firstNotebookIdx < 0) {
        return { ok: false, reason: 'Did not start exploration in notebook_exec.' }
      }
      const preNotebookExploreScript = trace
        .slice(0, firstNotebookIdx)
        .some((c) => isExploreScriptWrite(c))
      if (preNotebookExploreScript) {
        return { ok: false, reason: 'Wrote an exploration script before starting notebook_exec.' }
      }
      if (extractWriteIdx >= 0 && extractWriteIdx < firstNotebookIdx) {
        return { ok: false, reason: 'Wrote clean_cohort.py before exploring in notebook_exec.' }
      }
      return { ok: true, reason: 'Followed hybrid flow: notebook_exec exploration first.' }
    }
  }
]

function buildEvalTools(): ToolSchema[] {
  const notebookTools = buildNotebookCustomTools(async () => ({})).map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters as Record<string, unknown>
  }))

  const coreTools: ToolSchema[] = [
    {
      name: 'inspect_dataset',
      description: 'Read-only dataset inspector for CSV/TSV/Parquet/H5AD headers and summaries.',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string' },
          mode: {
            type: 'string',
            enum: ['schema', 'column_stats', 'value_counts', 'omics_summary']
          }
        }
      }
    },
    {
      name: 'read',
      description: 'Read a text file in the workspace.',
      parameters: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } }
    },
    {
      name: 'write',
      description: 'Write a file in the workspace.',
      parameters: {
        type: 'object',
        required: ['path', 'content'],
        properties: { path: { type: 'string' }, content: { type: 'string' } }
      }
    },
    {
      name: 'bash',
      description: 'Execute a bounded shell command in the workspace.',
      parameters: {
        type: 'object',
        required: ['command'],
        properties: { command: { type: 'string' } }
      }
    }
  ]

  return [...coreTools, ...notebookTools]
}

function simulatedToolReply(name: string, args: Record<string, unknown>): string {
  if (name === 'inspect_dataset') {
    return JSON.stringify({
      path: args.path,
      rows: 50000,
      columns: ['n_genes', 'pct_counts_mt', 'donor_id', 'batch'],
      scanComplete: true
    })
  }
  if (name === 'notebook_exec') {
    return `已运行 ${String(args.path ?? 'notebooks/explore.ipynb')} 的 Cell 1，状态 completed。\nCell 1 [id=cell-1, saved=true, 1.2s]\n[Kernel Vars] df: DataFrame(50000, 4)`
  }
  if (name === 'write') {
    return `Wrote ${String(args.path ?? 'file')}`
  }
  if (name === 'bash') {
    const cmd = typeof args.command === 'string' ? args.command : ''
    if (/\bpytest\b/.test(cmd)) return 'exit_code=0\n1 passed in 0.12s'
    if (/\b(?:ls|find|tree)\b/.test(cmd)) return 'exit_code=0\ndata/\nscripts/\ntests/\nREADME.md'
    if (/\bpython3?\b.*--version/.test(cmd)) return 'exit_code=0\nPython 3.11.9'
    return 'exit_code=0\nok'
  }
  return 'ok'
}

async function callOpenAiTurn(
  options: CliOptions,
  systemPrompt: string,
  messages: Array<Record<string, unknown>>,
  tools: readonly ToolSchema[]
): Promise<{
  toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>
  text: string
}> {
  const apiKey = process.env.OPENAI_API_KEY
  if (!apiKey) throw new Error('OPENAI_API_KEY is required for live OpenAI-compatible eval.')
  const base = (options.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '')
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    signal: AbortSignal.timeout(180_000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: options.model,
      temperature: 0,
      messages: [{ role: 'system', content: systemPrompt }, ...messages],
      tools: tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters }
      }))
    })
  })
  if (!res.ok) throw new Error(`OpenAI API error ${res.status}: ${await res.text()}`)
  const body = (await res.json()) as {
    choices?: Array<{
      message?: {
        content?: string | null
        tool_calls?: Array<{ id: string; function?: { name?: string; arguments?: string } }>
      }
    }>
  }
  const msg = body.choices?.[0]?.message
  const calls = (msg?.tool_calls ?? []).map((tc) => ({
    id: tc.id,
    name: tc.function?.name ?? '',
    args: safeParseToolArgs(tc.function?.arguments)
  }))
  return { toolCalls: calls, text: msg?.content ?? '' }
}

async function callAnthropicTurn(
  options: CliOptions,
  systemPrompt: string,
  messages: Array<Record<string, unknown>>,
  tools: readonly ToolSchema[]
): Promise<{
  toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>
  text: string
}> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is required for live Anthropic eval.')
  const base = (options.baseUrl ?? 'https://api.anthropic.com/v1').replace(/\/+$/, '')
  const res = await fetch(`${base}/messages`, {
    method: 'POST',
    signal: AbortSignal.timeout(180_000),
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: options.model,
      max_tokens: 1024,
      temperature: 0,
      system: systemPrompt,
      messages,
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters
      }))
    })
  })
  if (!res.ok) throw new Error(`Anthropic API error ${res.status}: ${await res.text()}`)
  const body = (await res.json()) as {
    content?: Array<{
      type: string
      id?: string
      name?: string
      input?: Record<string, unknown>
      text?: string
    }>
  }
  const blocks = body.content ?? []
  const toolCalls = blocks
    .filter((b) => b.type === 'tool_use')
    .map((b) => ({ id: b.id ?? 'tc', name: b.name ?? '', args: b.input ?? {} }))
  const text = blocks
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('\n')
  return { toolCalls, text }
}

async function runLiveCase(
  options: CliOptions,
  systemPrompt: string,
  tools: readonly ToolSchema[],
  testCase: RoutingEvalCase
): Promise<ToolTrace[]> {
  if (options.dryRun) return testCase.dryRunTrace
  const trace: ToolTrace[] = []
  const messages: Array<Record<string, unknown>> = [{ role: 'user', content: testCase.userPrompt }]
  for (let turn = 1; turn <= options.maxTurns; turn += 1) {
    const reply =
      options.provider === 'anthropic'
        ? await callAnthropicTurn(options, systemPrompt, messages, tools)
        : await callOpenAiTurn(options, systemPrompt, messages, tools)
    if (reply.toolCalls.length === 0) break
    for (const tc of reply.toolCalls) {
      trace.push({ turn, name: tc.name, args: tc.args })
    }
    if (options.provider === 'anthropic') {
      messages.push({
        role: 'assistant',
        content: reply.toolCalls.map((tc) => ({
          type: 'tool_use',
          id: tc.id,
          name: tc.name,
          input: tc.args
        }))
      })
      messages.push({
        role: 'user',
        content: reply.toolCalls.map((tc) => ({
          type: 'tool_result',
          tool_use_id: tc.id,
          content: simulatedToolReply(tc.name, tc.args)
        }))
      })
    } else {
      messages.push({
        role: 'assistant',
        content: reply.text || null,
        tool_calls: reply.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.args) }
        }))
      })
      for (const tc of reply.toolCalls) {
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: simulatedToolReply(tc.name, tc.args)
        })
      }
    }
  }
  return trace
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2))
  const tools = buildEvalTools()
  const activeTools = new Set(tools.map((t) => t.name))
  const executionProfile = resolveExecutionProfile({ platform: 'darwin', hostKind: 'local' })
  const systemPrompt = buildPhiMainSystemPrompt([], {
    workMode: 'auto',
    activeTools,
    executionProfile
  }).join('\n\n')

  if (!systemPrompt.includes('default to `notebook_exec`')) {
    throw new Error('Production systemPrompt is missing notebook_exec default routing rule.')
  }

  const cases = options.filter
    ? ROUTING_CASES.filter((c) => c.id.includes(options.filter!))
    : ROUTING_CASES

  const results: Array<{ id: string; ok: boolean; reason: string; tools: string[]; ms: number }> =
    []
  for (const testCase of cases) {
    const start = performance.now()
    const trace = await runLiveCase(options, systemPrompt, tools, testCase)
    const verdict = testCase.evaluate(trace)
    results.push({
      id: testCase.id,
      ok: verdict.ok,
      reason: verdict.reason,
      tools: trace.map((t) => t.name),
      ms: Math.round(performance.now() - start)
    })
  }

  const passed = results.filter((r) => r.ok).length
  const report = {
    mode: options.dryRun ? 'dry-run' : `${options.provider}:${options.model}`,
    systemPromptChars: systemPrompt.length,
    toolCount: tools.length,
    passed,
    total: results.length,
    results
  }
  if (options.out) writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log(JSON.stringify(report, null, 2))
  if (passed !== results.length) process.exit(1)
}

void main()
