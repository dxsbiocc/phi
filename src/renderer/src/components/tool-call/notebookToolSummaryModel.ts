import { chatCopy } from '../../features/chat/lib/chatCopy'
import type { NotebookCellJumpTarget, NotebookToolSummary, ToolCallItem } from '../../types'

export function notebookTargetLabel(notebook: NotebookToolSummary): string {
  return notebook.relativePath ?? notebook.path ?? 'notebook'
}

export function notebookCellLabel(notebook: NotebookToolSummary): string {
  if (typeof notebook.cellNumber === 'number' && Number.isFinite(notebook.cellNumber)) {
    return `Cell ${Math.trunc(notebook.cellNumber)}`
  }
  return notebook.cellId ?? ''
}

type NotebookVerbCopyKeys = readonly [done: keyof typeof chatCopy, running: keyof typeof chatCopy]

const NOTEBOOK_VERB_KEYS: Readonly<Record<string, NotebookVerbCopyKeys>> = {
  notebook_list: ['notebooksListed', 'listNotebooks'],
  notebook_created: ['notebookCreated', 'createNotebook'],
  notebook_document: ['notebookRead', 'readNotebook'],
  notebook_cell_inserted: ['cellInserted', 'insertCell'],
  notebook_cell_updated: ['cellUpdated', 'updateCell'],
  notebook_cell_deleted: ['cellDeleted', 'deleteCell'],
  notebook_cell_executed: ['cellExecuted', 'runCell'],
  notebook_run_all: ['notebookAllCellsExecuted', 'runAllNotebookCells'],
  notebook_saved: ['notebookSaved', 'saveNotebook']
}

export function notebookVerb(kind: string, status: ToolCallItem['status']): string {
  const done = status !== 'running'
  const keys = Object.prototype.hasOwnProperty.call(NOTEBOOK_VERB_KEYS, kind)
    ? NOTEBOOK_VERB_KEYS[kind]
    : undefined
  const key = keys
    ? done
      ? keys[0]
      : keys[1]
    : done
      ? 'notebookOperationCompleted'
      : 'notebookOperation'
  return String(chatCopy[key])
}

export function notebookHeadline(
  item: Pick<ToolCallItem, 'notebook' | 'status'>
): string | undefined {
  if (!item.notebook) return undefined
  const target = notebookTargetLabel(item.notebook)
  const cellLabel = notebookCellLabel(item.notebook)
  const cell = cellLabel ? ` · ${cellLabel}` : ''
  return `${notebookVerb(item.notebook.kind, item.status)} · ${target}${cell}`
}

export function notebookJumpTarget(notebook?: NotebookToolSummary): NotebookCellJumpTarget | null {
  if (!notebook?.cellId) return null
  if (!notebook.path && !notebook.relativePath) return null
  return {
    path: notebook.path,
    relativePath: notebook.relativePath,
    cellId: notebook.cellId
  }
}
