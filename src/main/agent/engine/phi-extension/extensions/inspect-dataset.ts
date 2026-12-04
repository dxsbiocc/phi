import type { ExtensionFactory, ToolDefinition } from '@oh-my-pi/pi-coding-agent'

import type { PhiTool, PhiToolLoadMode } from '../../types'
import type { PhiExtensionHost } from '../host'
import {
  DEFAULT_MAX_ROWS,
  DEFAULT_TOP_K,
  MAX_ALLOWED_ROWS,
  MAX_REQUESTED_COLUMNS,
  MAX_TOP_K,
  runInspectDataset,
  type CompareIdsOptions,
  type InspectDatasetDetails,
  type InspectDatasetMode
} from '../lib/inspect-dataset'

export const INSPECT_DATASET_TOOL_NAME = 'inspect_dataset'

const VALID_MODES = new Set<InspectDatasetMode>([
  'schema',
  'column_stats',
  'value_counts',
  'omics_summary'
])

const parameters = {
  type: 'object',
  additionalProperties: false,
  required: ['path'],
  properties: {
    path: {
      type: 'string',
      minLength: 1,
      maxLength: 1024,
      description:
        'Project-relative path to the dataset (.csv, .tsv, .txt, .csv.gz, .tsv.gz, .parquet, .h5ad, .h5).'
    },
    mode: {
      type: 'string',
      enum: ['schema', 'column_stats', 'value_counts', 'omics_summary'],
      description:
        'Inspection mode: "schema" (dimensions, types, null rates, preview), "column_stats" (sums/library sizes, non_zero_count, min/median/mean/max, value-domain shape hints only; data provenance/normalization cannot be inferred from values alone; median may be approximate), "value_counts" (category frequencies for donor/batch/condition), or "omics_summary" (Parquet/HDF5 header metadata).'
    },
    columns: {
      type: 'array',
      maxItems: MAX_REQUESTED_COLUMNS,
      uniqueItems: true,
      items: { type: 'string', minLength: 1, maxLength: 256 },
      description: 'Optional subset of column names to inspect on wide tables.'
    },
    delimiter: {
      type: 'string',
      enum: [',', '\t'],
      description: 'Optional field delimiter override; inferred automatically by default.'
    },
    topK: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_TOP_K,
      description: `Top category values per column for value_counts (default ${DEFAULT_TOP_K}).`
    },
    maxRows: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_ALLOWED_ROWS,
      description: `Maximum rows scanned when streaming large tables (default ${DEFAULT_MAX_ROWS}). If capped, totals only describe the scanned prefix.`
    },
    compareIdsWith: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      description:
        'Optional cross-table sample or feature ID alignment check (e.g. counts matrix columns vs metadata sample IDs, or Ensembl version mismatch diagnosis).',
      properties: {
        path: {
          type: 'string',
          minLength: 1,
          maxLength: 1024,
          description: 'Project-relative path to the secondary metadata/annotation table.'
        },
        column: {
          type: 'string',
          minLength: 1,
          maxLength: 256,
          description: 'Column name in the secondary table (defaults to first column).'
        },
        primarySource: {
          type: 'string',
          enum: ['columns', 'first_column'],
          description:
            'Compare primary table column headers ("columns", default for sample matrices) or first-column row IDs ("first_column", for gene/feature IDs).'
        }
      }
    }
  }
} as ToolDefinition['parameters']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

interface ParsedInspectInput {
  path: string
  mode: InspectDatasetMode
  columns?: string[]
  delimiter?: ',' | '\t'
  topK?: number
  maxRows?: number
  compareIdsWith?: CompareIdsOptions
}

function parseInspectInput(
  raw: unknown
): { ok: true; input: ParsedInspectInput } | { ok: false; errors: string[] } {
  if (!isRecord(raw)) return { ok: false, errors: ['arguments must be an object'] }
  const errors: string[] = []
  const allowedKeys = new Set([
    'path',
    'mode',
    'columns',
    'delimiter',
    'topK',
    'maxRows',
    'compareIdsWith'
  ])
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) errors.push(`unknown property "${key}"`)
  }
  const path = typeof raw.path === 'string' ? raw.path.trim() : ''
  if (!path) errors.push('path must be a non-empty string')

  let mode: InspectDatasetMode = 'schema'
  if (raw.mode !== undefined) {
    if (typeof raw.mode === 'string' && VALID_MODES.has(raw.mode as InspectDatasetMode)) {
      mode = raw.mode as InspectDatasetMode
    } else {
      errors.push('mode must be one of schema, column_stats, value_counts, omics_summary')
    }
  }

  let columns: string[] | undefined
  if (raw.columns !== undefined) {
    if (
      !Array.isArray(raw.columns) ||
      raw.columns.length > MAX_REQUESTED_COLUMNS ||
      raw.columns.some((c) => typeof c !== 'string' || !c.trim() || c.trim().length > 256)
    ) {
      errors.push(
        `columns must contain at most ${MAX_REQUESTED_COLUMNS} non-empty names (up to 256 characters each)`
      )
    } else {
      columns = [...new Set(raw.columns.map((c) => c.trim()))]
    }
  }

  let delimiter: ',' | '\t' | undefined
  if (raw.delimiter !== undefined) {
    if (raw.delimiter === ',' || raw.delimiter === '\t') delimiter = raw.delimiter
    else errors.push('delimiter must be "," or "\\t"')
  }

  let topK: number | undefined
  if (raw.topK !== undefined) {
    if (typeof raw.topK === 'number' && Number.isInteger(raw.topK) && raw.topK >= 1) {
      topK = Math.min(raw.topK, MAX_TOP_K)
    } else {
      errors.push(`topK must be an integer between 1 and ${MAX_TOP_K}`)
    }
  }

  let maxRows: number | undefined
  if (raw.maxRows !== undefined) {
    if (typeof raw.maxRows === 'number' && Number.isInteger(raw.maxRows) && raw.maxRows >= 1) {
      maxRows = Math.min(raw.maxRows, MAX_ALLOWED_ROWS)
    } else {
      errors.push(`maxRows must be a positive integer`)
    }
  }

  let compareIdsWith: CompareIdsOptions | undefined
  if (raw.compareIdsWith !== undefined) {
    if (!isRecord(raw.compareIdsWith) || typeof raw.compareIdsWith.path !== 'string') {
      errors.push('compareIdsWith must be an object with a non-empty path')
    } else {
      const cmpPath = raw.compareIdsWith.path.trim()
      if (!cmpPath) errors.push('compareIdsWith.path must be non-empty')
      const primarySource = raw.compareIdsWith.primarySource
      if (
        primarySource !== undefined &&
        primarySource !== 'columns' &&
        primarySource !== 'first_column'
      ) {
        errors.push('compareIdsWith.primarySource must be "columns" or "first_column"')
      }
      compareIdsWith = {
        path: cmpPath,
        ...(typeof raw.compareIdsWith.column === 'string' && raw.compareIdsWith.column.trim()
          ? { column: raw.compareIdsWith.column.trim() }
          : {}),
        ...(primarySource === 'columns' || primarySource === 'first_column'
          ? { primarySource }
          : {})
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    input: {
      path,
      mode,
      ...(columns ? { columns } : {}),
      ...(delimiter ? { delimiter } : {}),
      ...(topK !== undefined ? { topK } : {}),
      ...(maxRows !== undefined ? { maxRows } : {}),
      ...(compareIdsWith ? { compareIdsWith } : {})
    }
  }
}

const INSPECT_DATASET_DESCRIPTION =
  'Fast, read-only streaming inspection of tabular/matrix datasets (.csv, .tsv, .csv.gz, .tsv.gz) and binary omics headers (.parquet, .h5ad, .h5) inside the project. Computes dimensions, column types, column sums (RNA-seq library sizes), non-zero feature counts, descriptive value-domain properties (integer/fractional/signed; not proof of normalization or raw counts), category frequencies, and cross-table sample/feature ID overlap without bash or file writes. Reports partial scans, approximate medians, and incomplete ID comparisons explicitly.'

async function executeInspectDatasetCall(
  rawInput: unknown,
  effectiveCwd: string,
  timeoutMs?: number,
  signal?: AbortSignal
): Promise<{
  content: Array<{ type: 'text'; text: string }>
  details: InspectDatasetDetails
  isError?: boolean
}> {
  const parsed = parseInspectInput(rawInput)
  if (!parsed.ok) {
    const text = `Invalid inspect_dataset input:\n${parsed.errors.join('\n')}`
    return {
      content: [{ type: 'text', text }],
      details: { ok: false, path: '', mode: 'schema', error: text },
      isError: true
    }
  }
  const result = await runInspectDataset({
    cwd: effectiveCwd,
    ...parsed.input,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(signal ? { signal } : {})
  })
  return {
    content: [{ type: 'text', text: result.text }],
    details: result.details,
    ...(result.isError ? { isError: true } : {})
  }
}

export function buildInspectDatasetTool(
  options: { cwd?: string; timeoutMs?: number; loadMode?: PhiToolLoadMode } = {}
): PhiTool<Record<string, unknown>, InspectDatasetDetails> {
  return {
    name: INSPECT_DATASET_TOOL_NAME,
    label: 'Inspect dataset',
    description: INSPECT_DATASET_DESCRIPTION,
    parameters: parameters as unknown as Record<string, unknown>,
    site: 'runtime',
    loadMode: options.loadMode ?? 'discoverable',
    approval: 'read',
    strict: true,
    lenientArgValidation: true,
    execute: async (_toolCallId, rawInput, _onUpdate, ctx, signal) => {
      const effectiveCwd = options.cwd ?? ctx?.cwd ?? process.cwd()
      return executeInspectDatasetCall(rawInput, effectiveCwd, options.timeoutMs, signal)
    }
  }
}

export function createInspectDatasetExtension(
  _host: PhiExtensionHost,
  options: { cwd?: string; timeoutMs?: number } = {}
): ExtensionFactory {
  return (pi) => {
    const definition: ToolDefinition<typeof parameters, InspectDatasetDetails> & {
      lenientArgValidation: true
    } = {
      name: INSPECT_DATASET_TOOL_NAME,
      label: 'Inspect dataset',
      description: INSPECT_DATASET_DESCRIPTION,
      parameters,
      defaultInactive: true,
      loadMode: 'essential',
      approval: 'read',
      strict: true,
      lenientArgValidation: true,
      execute: async (_toolCallId, rawInput, signal, _onUpdate, ctx) => {
        const effectiveCwd = options.cwd ?? ctx?.sessionManager?.getCwd?.() ?? process.cwd()
        return executeInspectDatasetCall(rawInput, effectiveCwd, options.timeoutMs, signal)
      }
    }
    pi.registerTool(definition)
  }
}
