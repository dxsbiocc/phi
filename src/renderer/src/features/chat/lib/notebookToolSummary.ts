import type { NotebookToolSummary } from '../../../types'

function detailsFromToolResult(result: unknown): unknown {
  if (!result || typeof result !== 'object') return undefined
  const record = result as { details?: unknown }
  return record.details ?? result
}

function stringField(record: Record<string, unknown> | null, key: string): string | undefined {
  if (!record) return undefined
  const value = record[key]
  return typeof value === 'string' && value ? value : undefined
}

function numberOrNullField(
  record: Record<string, unknown> | null,
  key: string
): number | null | undefined {
  if (!record) return undefined
  const value = record[key]
  if (value === null) return null
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function numberField(record: Record<string, unknown> | null, key: string): number | undefined {
  const value = numberOrNullField(record, key)
  return typeof value === 'number' ? value : undefined
}

function objectField(record: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const value = record[key]
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function firstDefined<Value>(...values: Array<Value | undefined>): Value | undefined {
  return values.find((value): value is Value => value !== undefined)
}

function optionalField<Key extends string, Value>(
  key: Key,
  value: Value | undefined
): Partial<Record<Key, Value>> {
  return value === undefined ? {} : ({ [key]: value } as Record<Key, Value>)
}

function notebookCellNumberFrom(
  record: Record<string, unknown>,
  cell: Record<string, unknown> | null
): number | undefined {
  const explicit =
    numberField(record, 'cellNumber') ??
    (cell ? (numberField(cell, 'cellNumber') ?? numberField(cell, 'number')) : undefined)
  if (explicit !== undefined && explicit >= 1) return Math.trunc(explicit)
  const legacyIndex = cell ? numberField(cell, 'index') : undefined
  return legacyIndex !== undefined && legacyIndex >= 0 ? Math.trunc(legacyIndex) + 1 : undefined
}

/**
 * Notebook tool results can include full notebook/cell/output objects. Chat history
 * only needs a small operation receipt, so this intentionally projects details down
 * to path, one-based cell number, cell id/type, execution state/count, and the
 * human summary string.
 */
export function extractNotebookToolSummary(result: unknown): NotebookToolSummary | undefined {
  const details = detailsFromToolResult(result)
  if (!details || typeof details !== 'object') return undefined
  const record = details as Record<string, unknown>
  const kind = stringField(record, 'kind')
  if (!kind || !kind.startsWith('notebook_')) return undefined

  const cell = objectField(record, 'cell')
  const execution = objectField(record, 'execution')
  const cellNumber = notebookCellNumberFrom(record, cell)
  const cellId = firstDefined(stringField(record, 'cellId'), stringField(cell, 'id'))
  const cellType = firstDefined(
    stringField(record, 'cellType'),
    stringField(cell, 'cellType'),
    stringField(cell, 'cell_type')
  )
  const executionState = firstDefined(
    stringField(record, 'executionState'),
    stringField(execution, 'state')
  )
  const executionCount =
    numberOrNullField(record, 'executionCount') ?? numberOrNullField(execution, 'executionCount')

  return {
    kind,
    ...optionalField('path', stringField(record, 'path')),
    ...optionalField('relativePath', stringField(record, 'relativePath')),
    ...optionalField('cellNumber', cellNumber),
    ...optionalField('cellId', cellId),
    ...optionalField('cellType', cellType),
    ...optionalField('executionState', executionState),
    ...optionalField('executionCount', executionCount),
    ...optionalField('summary', stringField(record, 'summary'))
  }
}
