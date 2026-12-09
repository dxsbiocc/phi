import { randomUUID } from 'node:crypto'

import type { PhiTool, PhiToolContext } from '../engine/types'

import { isRecord } from '../../../shared/guards'
import { errorMessage } from '../../../shared/errorCodes'

export type NotebookToolAction =
  'list' | 'create' | 'read' | 'insert_cell' | 'update_cell' | 'delete_cell' | 'run_cell' | 'save'

export const NOTEBOOK_TOOL_NAMES = [
  'notebook_list',
  'notebook_create',
  'notebook_read',
  'notebook_insert_cell',
  'notebook_update_cell',
  'notebook_delete_cell',
  'notebook_run_cell',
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
    'Run one code cell through the Phi app-managed Jupyter server for the current project or ordinary workspace and update the live in-memory notebook draft with execution count, outputs, and duration metadata. Do not assume localhost:8888 or ask the user to restart an external JupyterLab; the host app starts or attaches the correct workspace server.'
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

function resultText(result: unknown): string {
  if (isRecord(result) && typeof result.summary === 'string') return result.summary
  if (typeof result === 'string') return result
  return JSON.stringify(result, null, 2)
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
