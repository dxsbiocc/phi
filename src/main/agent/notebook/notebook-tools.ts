import { randomUUID } from 'node:crypto'

import type { PhiTool, PhiToolContext } from '../engine/types'

import { isRecord } from '../../../shared/guards'
import { errorMessage } from '../../../shared/errorCodes'

export type NotebookToolAction =
  | 'list'
  | 'create'
  | 'read'
  | 'insert_cell'
  | 'update_cell'
  | 'delete_cell'
  | 'run_cell'
  | 'exec'
  | 'run_all'
  | 'save'

export const NOTEBOOK_TOOL_NAMES = [
  'notebook_list',
  'notebook_create',
  'notebook_read',
  'notebook_insert_cell',
  'notebook_update_cell',
  'notebook_delete_cell',
  'notebook_run_cell',
  'notebook_exec',
  'notebook_run_all',
  'notebook_save'
] as const

export const NOTEBOOK_TOOL_DESCRIPTIONS: ReadonlyMap<string, string> = new Map([
  [
    'notebook_list',
    'List .ipynb notebooks in the current project or ordinary workspace. Use this before opening or modifying a notebook when the path is unknown.'
  ],
  [
    'notebook_create',
    'Create a new .ipynb notebook inside the current project or ordinary workspace and open it into the live in-memory draft. Use this instead of writing raw .ipynb JSON with write or bash. Returns initial cell summaries with stable id values ready for editing or execution.'
  ],
  [
    'notebook_read',
    'Read the current in-memory notebook draft for a workspace notebook. Opens the notebook into the live agent workspace on first use. Cell summaries use one-based cellNumber values for human-facing order; use the stable id field as cellId when editing, deleting, or running a cell.'
  ],
  [
    'notebook_insert_cell',
    'Insert a code, markdown, or raw cell into the live in-memory notebook draft. This does not save to disk until notebook_save is called.'
  ],
  [
    'notebook_update_cell',
    'Replace the source and optionally type of an existing cell in the live in-memory notebook draft. This does not save to disk until notebook_save is called.'
  ],
  [
    'notebook_delete_cell',
    'Delete a cell from the live in-memory notebook draft. This does not save to disk until notebook_save is called.'
  ],
  [
    'notebook_run_cell',
    'Run one existing code cell through the Phi app-managed Jupyter server for the current project or ordinary workspace and update the live in-memory notebook draft with execution count, outputs, and duration metadata. Do not assume localhost:8888 or ask the user to restart an external JupyterLab; the host app starts or attaches the correct workspace server.'
  ],
  [
    'notebook_exec',
    'Single-step notebook execution: auto-creates the .ipynb if missing, optionally prepends a Markdown heading cell, appends a new code cell (or replaces the last code cell in-place with mode="replace_last" when fixing an error), runs it in the Phi app-managed Jupyter kernel, auto-saves to disk by default, and returns outputs plus a compact snapshot of live kernel variables.'
  ],
  [
    'notebook_run_all',
    'Run all code cells in a .ipynb notebook sequentially from top to bottom (or from startCellNumber) through the Phi app-managed Jupyter server to verify clean end-to-end reproducibility, auto-saving by default and returning per-cell outcomes plus a compact kernel variable snapshot.'
  ],
  [
    'notebook_save',
    'Save the live in-memory notebook draft back to its .ipynb file. Use after notebook edits that should persist in the workspace.'
  ]
])

export type NotebookToolName = (typeof NOTEBOOK_TOOL_NAMES)[number]

export type NotebookRemoteProjectIdentity = {
  runtimeSessionId: string
  sessionId: string
  projectId: string
}

export type NotebookToolRequest = {
  action: NotebookToolAction
  cwd: string
  params: Record<string, unknown>
  requestId?: string
  remoteProject?: NotebookRemoteProjectIdentity
}

/** Main-only ownership; never serialized into the host-tool request. */
export type NotebookToolDispatchControl = {
  signal?: AbortSignal
  beforeDispatch?: () => void
  /** Active chat runtime whose missing-tool card should receive this paused request. */
  runtimeSessionId?: string
  /**
   * Asks the user once before the agent starts a remote Jupyter server on their behalf.
   * Resolves false when the user denies; rejects when the run is cancelled.
   */
  approveRemoteJupyterStart?: (info: RemoteJupyterStartApprovalInfo) => Promise<boolean>
}

export type RemoteJupyterStartApprovalInfo = { serverLabel: string; projectName: string }

export type NotebookToolHostExecutor = (
  request: NotebookToolRequest,
  control?: NotebookToolDispatchControl
) => Promise<unknown>

export type NotebookToolBuildOptions = {
  remoteProject?: NotebookRemoteProjectIdentity
}

function recordValue(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function formatKernelVariablesLine(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const parts: string[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.name !== 'string' || typeof item.datatype !== 'string') {
      continue
    }
    const detail =
      typeof item.shape === 'string'
        ? `(${item.shape})`
        : typeof item.length === 'number'
          ? `(len=${item.length})`
          : ''
    parts.push(`${item.name}: ${item.datatype}${detail}`)
  }
  return parts.length > 0 ? `[Kernel Vars] ${parts.join(' | ')}` : undefined
}

function formatOutputLines(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
}

function appendNotebookListLines(lines: string[], notebooks: unknown): void {
  if (!Array.isArray(notebooks)) return
  for (const nb of notebooks) {
    if (isRecord(nb) && typeof nb.relativePath === 'string') {
      lines.push(`- ${nb.relativePath}`)
    }
  }
}

function appendNotebookCellLines(lines: string[], cells: unknown): void {
  if (!Array.isArray(cells)) return
  for (const cell of cells) {
    if (!isRecord(cell)) continue
    const num = typeof cell.cellNumber === 'number' ? cell.cellNumber : '?'
    const id = typeof cell.id === 'string' ? cell.id : ''
    const cellType = typeof cell.cellType === 'string' ? cell.cellType : 'code'
    const header = `Cell ${num} [${cellType}, id=${id}]`
    const source = typeof cell.source === 'string' ? cell.source : ''
    lines.push(source ? `${header}\n${source}` : header)
    const outs = formatOutputLines(cell.outputs)
    if (outs.length > 0) lines.push(`Outputs:\n${outs.join('\n')}`)
  }
}

function collectExecutionTailLines(result: Record<string, unknown>): string[] {
  const tail: string[] = []
  if (typeof result.saveError === 'string' && result.saveError) {
    tail.push(`[Save Warning] ${result.saveError}`)
  }
  const varsLine = formatKernelVariablesLine(result.kernelVariables)
  if (varsLine) tail.push(varsLine)
  return tail
}

function appendExecutedCellLines(lines: string[], result: Record<string, unknown>): void {
  if (typeof result.cellId === 'string') {
    const num = typeof result.cellNumber === 'number' ? result.cellNumber : '?'
    const savedNote = typeof result.saved === 'boolean' ? `, saved=${result.saved}` : ''
    lines.push(`Cell ${num} [id=${result.cellId}${savedNote}]`)
  }
  if (isRecord(result.execution)) {
    const outs = formatOutputLines(result.execution.outputs)
    if (outs.length > 0) lines.push(outs.join('\n'))
  }
}

const MAX_TOOL_RESULT_TEXT_CHARS = 32_000

function capToolResultText(text: string, preservedTail = ''): string {
  const combined = preservedTail ? (text ? `${text}\n${preservedTail}` : preservedTail) : text
  if (combined.length <= MAX_TOOL_RESULT_TEXT_CHARS) return combined
  if (!preservedTail) {
    return `${text.slice(0, MAX_TOOL_RESULT_TEXT_CHARS - 80)}\n… [truncated ${text.length - MAX_TOOL_RESULT_TEXT_CHARS + 80} chars]`
  }
  const reserved = preservedTail.length + 88
  const headBudget = Math.max(0, MAX_TOOL_RESULT_TEXT_CHARS - reserved)
  if (headBudget === 0) return preservedTail.slice(0, MAX_TOOL_RESULT_TEXT_CHARS)
  const dropped = Math.max(0, text.length - headBudget)
  return `${text.slice(0, headBudget)}\n… [truncated ${dropped} chars]\n${preservedTail}`
}

function formatRunAllEntryLine(entry: Record<string, unknown>): string {
  const num = typeof entry.cellNumber === 'number' ? entry.cellNumber : '?'
  const state = typeof entry.state === 'string' ? entry.state : 'unknown'
  const idPart = typeof entry.cellId === 'string' && entry.cellId ? `, id=${entry.cellId}` : ''
  const outs = formatOutputLines(entry.outputs)
  if (outs.length === 0) return `- Cell ${num} [${state}${idPart}]`
  const preview =
    state === 'error'
      ? (outs[outs.length - 1] ?? '').slice(0, 600)
      : outs.join(' | ').slice(0, 300)
  return `- Cell ${num} [${state}${idPart}]: ${preview}`
}

function appendRunAllLines(lines: string[], result: Record<string, unknown>): void {
  if (Array.isArray(result.results)) {
    for (const entry of result.results) {
      if (isRecord(entry)) lines.push(formatRunAllEntryLine(entry))
    }
  }
}

function appendMutatedCellLine(lines: string[], result: Record<string, unknown>): void {
  if (!isRecord(result.cell) || typeof result.cell.id !== 'string') return
  const num = typeof result.cell.cellNumber === 'number' ? result.cell.cellNumber : result.cellNumber
  lines.push(`Cell ${num ?? '?'} [id=${result.cell.id}]`)
}

const NOTEBOOK_RESULT_FORMATTERS: Readonly<
  Record<string, (lines: string[], result: Record<string, unknown>) => void>
> = {
  notebook_list: (lines, result) => appendNotebookListLines(lines, result.notebooks),
  notebook_created: (lines, result) => appendNotebookCellLines(lines, result.cells),
  notebook_document: (lines, result) => appendNotebookCellLines(lines, result.cells),
  notebook_cell_inserted: appendMutatedCellLine,
  notebook_cell_updated: appendMutatedCellLine,
  notebook_cell_executed: appendExecutedCellLines,
  notebook_run_all: appendRunAllLines
}

export function formatNotebookToolResultText(result: unknown): string {
  if (typeof result === 'string') return capToolResultText(result)
  if (!isRecord(result)) return capToolResultText(JSON.stringify(result, null, 2) ?? String(result))
  const summary = typeof result.summary === 'string' ? result.summary : ''
  const kind = typeof result.kind === 'string' ? result.kind : ''
  const formatter = Object.prototype.hasOwnProperty.call(NOTEBOOK_RESULT_FORMATTERS, kind)
    ? NOTEBOOK_RESULT_FORMATTERS[kind]
    : undefined
  if (!formatter) {
    return capToolResultText(summary || JSON.stringify(result, null, 2) || String(result))
  }
  const lines: string[] = summary ? [summary] : []
  formatter(lines, result)
  const tailLines =
    kind === 'notebook_cell_executed' || kind === 'notebook_run_all'
      ? collectExecutionTailLines(result)
      : []
  return capToolResultText(lines.join('\n'), tailLines.join('\n'))
}

function resultText(result: unknown): string {
  return formatNotebookToolResultText(result)
}

function resultDetails(result: unknown): Record<string, unknown> {
  return isRecord(result) ? result : { result }
}

const MAX_BOUNDED_TOOL_CALL_ID_LENGTH = 512

function normalizedBoundedToolCallId(toolCallId: unknown): string | undefined {
  if (typeof toolCallId !== 'string') return undefined
  const trimmed = toolCallId.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_BOUNDED_TOOL_CALL_ID_LENGTH) return undefined
  return trimmed
}

function buildNotebookTool(
  action: NotebookToolAction,
  definition: Omit<PhiTool, 'execute' | 'site'>,
  executeHost: NotebookToolHostExecutor,
  options: NotebookToolBuildOptions
): PhiTool {
  return {
    ...definition,
    site: 'host',
    // Core research tools: keep them in the model's tool list instead of behind xd://.
    loadMode: 'essential',
    async execute(toolCallId, params, _onUpdate, ctx: PhiToolContext, signal?: AbortSignal) {
      try {
        const requestId = normalizedBoundedToolCallId(toolCallId) ?? randomUUID()
        const request: NotebookToolRequest = {
          action,
          cwd: ctx.cwd,
          params: recordValue(params),
          requestId,
          ...(options.remoteProject ? { remoteProject: options.remoteProject } : {})
        }
        const result = signal ? await executeHost(request, { signal }) : await executeHost(request)
        return {
          content: [{ type: 'text', text: resultText(result) }],
          details: resultDetails(result)
        }
      } catch (error) {
        return {
          content: [{ type: 'text', text: errorMessage(error) }],
          isError: true
        }
      }
    }
  }
}

export function buildNotebookCustomTools(
  executeHost: NotebookToolHostExecutor,
  options: NotebookToolBuildOptions = {}
): PhiTool[] {
  return [
    buildNotebookTool(
      'list',
      {
        name: 'notebook_list',
        label: 'List Notebooks',
        description: NOTEBOOK_TOOL_DESCRIPTIONS.get('notebook_list')!,
        parameters: {
          type: 'object',
          properties: {}
        },
        approval: 'read'
      },
      executeHost,
      options
    ),
    buildNotebookTool(
      'create',
      {
        name: 'notebook_create',
        label: 'Create Notebook',
        description: NOTEBOOK_TOOL_DESCRIPTIONS.get('notebook_create')!,
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description:
                'Optional workspace-relative .ipynb path to create (e.g. notebooks/explore.ipynb). Omit to auto-name under notebooks/Untitled.ipynb.'
            },
            initialCode: {
              type: 'string',
              description: 'Optional initial code for the first code cell.'
            }
          }
        },
        approval: 'write'
      },
      executeHost,
      options
    ),
    buildNotebookTool(
      'read',
      {
        name: 'notebook_read',
        label: 'Read Notebook',
        description: NOTEBOOK_TOOL_DESCRIPTIONS.get('notebook_read')!,
        parameters: {
          type: 'object',
          required: ['path'],
          properties: {
            path: {
              type: 'string',
              description: 'Workspace-relative or absolute path to a .ipynb notebook.'
            },
            includeOutputs: {
              type: 'boolean',
              description: 'Include output summaries for cells. Defaults to true.'
            }
          }
        },
        approval: 'read'
      },
      executeHost,
      options
    ),
    buildNotebookTool(
      'insert_cell',
      {
        name: 'notebook_insert_cell',
        label: 'Insert Notebook Cell',
        description: NOTEBOOK_TOOL_DESCRIPTIONS.get('notebook_insert_cell')!,
        parameters: {
          type: 'object',
          required: ['path', 'source'],
          properties: {
            path: { type: 'string', description: 'Workspace-relative or absolute notebook path.' },
            source: { type: 'string', description: 'Cell source content.' },
            cellType: {
              type: 'string',
              enum: ['code', 'markdown', 'raw'],
              description: 'Cell type. Defaults to code.'
            },
            cellNumber: {
              type: 'number',
              description:
                'One-based insertion position. 1 inserts before the first cell; N inserts before Cell N; values after the last cell append. Defaults to the end of the notebook.'
            },
            afterCellId: {
              type: 'string',
              description: 'Insert after this cell id. Takes precedence over cellNumber.'
            },
            beforeCellId: {
              type: 'string',
              description: 'Insert before this cell id. Takes precedence over cellNumber.'
            }
          }
        },
        approval: 'write'
      },
      executeHost,
      options
    ),
    buildNotebookTool(
      'update_cell',
      {
        name: 'notebook_update_cell',
        label: 'Update Notebook Cell',
        description: NOTEBOOK_TOOL_DESCRIPTIONS.get('notebook_update_cell')!,
        parameters: {
          type: 'object',
          required: ['path', 'cellId', 'source'],
          properties: {
            path: { type: 'string', description: 'Workspace-relative or absolute notebook path.' },
            cellId: {
              type: 'string',
              description:
                'Stable target cell id from notebook_read. Do not use the one-based Cell N label here.'
            },
            source: { type: 'string', description: 'Replacement cell source.' },
            cellType: {
              type: 'string',
              enum: ['code', 'markdown', 'raw'],
              description: 'Optional replacement cell type.'
            }
          }
        },
        approval: 'write'
      },
      executeHost,
      options
    ),
    buildNotebookTool(
      'delete_cell',
      {
        name: 'notebook_delete_cell',
        label: 'Delete Notebook Cell',
        description: NOTEBOOK_TOOL_DESCRIPTIONS.get('notebook_delete_cell')!,
        parameters: {
          type: 'object',
          required: ['path', 'cellId'],
          properties: {
            path: { type: 'string', description: 'Workspace-relative or absolute notebook path.' },
            cellId: {
              type: 'string',
              description:
                'Stable target cell id from notebook_read. Do not use the one-based Cell N label here.'
            }
          }
        },
        approval: 'write'
      },
      executeHost,
      options
    ),
    buildNotebookTool(
      'run_cell',
      {
        name: 'notebook_run_cell',
        label: 'Run Notebook Cell',
        description: NOTEBOOK_TOOL_DESCRIPTIONS.get('notebook_run_cell')!,
        parameters: {
          type: 'object',
          required: ['path', 'cellId'],
          properties: {
            path: { type: 'string', description: 'Workspace-relative or absolute notebook path.' },
            cellId: {
              type: 'string',
              description:
                'Stable target code cell id from notebook_read. Do not use the one-based Cell N label here.'
            }
          }
        },
        approval: 'write'
      },
      executeHost,
      options
    ),
    buildNotebookTool(
      'exec',
      {
        name: 'notebook_exec',
        label: 'Execute Notebook Step',
        description: NOTEBOOK_TOOL_DESCRIPTIONS.get('notebook_exec')!,
        parameters: {
          type: 'object',
          required: ['path', 'code'],
          properties: {
            path: {
              type: 'string',
              description:
                'Workspace-relative or absolute .ipynb path (auto-created if it does not exist yet).'
            },
            code: { type: 'string', description: 'Code cell source to execute.' },
            heading: {
              type: 'string',
              description:
                'Optional Markdown heading/notes inserted before the code cell when appending a new step.'
            },
            mode: {
              type: 'string',
              enum: ['append', 'replace_last'],
              description:
                'append (default) adds a new code cell; replace_last replaces the last code cell in-place (ideal for fixing an errored cell without clutter).'
            },
            autoSave: {
              type: 'boolean',
              description:
                'Automatically persist the notebook to disk after execution. Defaults to true.'
            },
            includeVariables: {
              type: 'boolean',
              description:
                'Include a compact snapshot of live kernel variables after execution. Defaults to true.'
            }
          }
        },
        approval: 'write'
      },
      executeHost,
      options
    ),
    buildNotebookTool(
      'run_all',
      {
        name: 'notebook_run_all',
        label: 'Run All Notebook Cells',
        description: NOTEBOOK_TOOL_DESCRIPTIONS.get('notebook_run_all')!,
        parameters: {
          type: 'object',
          required: ['path'],
          properties: {
            path: { type: 'string', description: 'Workspace-relative or absolute .ipynb path.' },
            startCellNumber: {
              type: 'number',
              description: 'Optional one-based starting cell number. Defaults to 1.'
            },
            stopOnError: {
              type: 'boolean',
              description: 'Stop on the first errored code cell. Defaults to true.'
            },
            autoSave: {
              type: 'boolean',
              description:
                'Automatically persist the notebook to disk after execution. Defaults to true.'
            },
            includeVariables: {
              type: 'boolean',
              description:
                'Include a compact snapshot of live kernel variables after the final cell. Defaults to true.'
            }
          }
        },
        approval: 'write'
      },
      executeHost,
      options
    ),
    buildNotebookTool(
      'save',
      {
        name: 'notebook_save',
        label: 'Save Notebook',
        description: NOTEBOOK_TOOL_DESCRIPTIONS.get('notebook_save')!,
        parameters: {
          type: 'object',
          required: ['path'],
          properties: {
            path: { type: 'string', description: 'Workspace-relative or absolute notebook path.' }
          }
        },
        approval: 'write'
      },
      executeHost,
      options
    )
  ]
}
