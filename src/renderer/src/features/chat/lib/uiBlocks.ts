import { getUiLocale } from '../../../lib/i18n'
import type {
  MetricsUiBlock,
  StepsUiBlock,
  TableUiBlock,
  UiBlock,
  UiBlocks,
  UiBlocksDetails
} from '../../../../../shared/uiBlockTypes'

const MAX_UI_BLOCKS = 6
const MAX_UI_TABLE_ROWS = 200
const MAX_UI_TABLE_COLUMNS = 12
const MAX_UI_TEXT_LENGTH = 200
const MAX_UI_METRICS = 24
const MAX_UI_STEPS = 50
const MAX_UI_TABLE_COLUMN_KEY_LENGTH = 64

const METRIC_STATUSES = new Set(['ok', 'warn', 'error', 'neutral'])
const TABLE_ALIGNS = new Set(['left', 'center', 'right'])
const STEP_STATUSES = new Set(['done', 'running', 'pending', 'failed'])

const DETAILS_KEYS = new Set(['kind', 'blocks'])
const METRICS_BLOCK_KEYS = new Set(['type', 'title', 'items'])
const METRIC_ITEM_KEYS = new Set(['label', 'value', 'unit', 'status', 'hint'])
const TABLE_BLOCK_KEYS = new Set(['type', 'title', 'columns', 'rows'])
const TABLE_COLUMN_KEYS = new Set(['key', 'label', 'align'])
const STEPS_BLOCK_KEYS = new Set(['type', 'title', 'items'])
const STEP_ITEM_KEYS = new Set(['label', 'status', 'detail'])

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isObjectRecord(value)) return false
  const ctor = value.constructor
  if (ctor === undefined || typeof ctor !== 'function') return true
  const proto = ctor.prototype
  if (!isObjectRecord(proto)) return false
  return Object.prototype.hasOwnProperty.call(proto, 'isPrototypeOf')
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key in value) {
    if (!allowed.has(key)) return false
  }
  return true
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_UI_TEXT_LENGTH
}

function isRequiredText(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= MAX_UI_TEXT_LENGTH
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isTableCell(value: unknown): value is string | number | null {
  return value === null || isText(value) || isFiniteNumber(value)
}

function copyOptionalText(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  key: string
): boolean {
  if (!(key in source)) return true
  const value = source[key]
  if (value !== undefined && !isText(value)) return false
  target[key] = value
  return true
}

function copyOptionalEnum(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  key: string,
  allowed: ReadonlySet<string>
): boolean {
  if (!(key in source)) return true
  const value = source[key]
  if (value !== undefined && (typeof value !== 'string' || !allowed.has(value))) return false
  target[key] = value
  return true
}

function parseMetricItem(input: unknown): MetricsUiBlock['items'][number] | null {
  if (!isObjectRecord(input) || !hasOnlyKeys(input, METRIC_ITEM_KEYS)) return null
  const { label, value } = input
  if (!isRequiredText(label)) return null
  if (!isText(value) && !isFiniteNumber(value)) return null
  const item: Record<string, unknown> = { label, value }
  if (!copyOptionalText(item, input, 'unit')) return null
  if (!copyOptionalEnum(item, input, 'status', METRIC_STATUSES)) return null
  if (!copyOptionalText(item, input, 'hint')) return null
  return item as MetricsUiBlock['items'][number]
}

function parseMetricsBlock(input: Record<string, unknown>): MetricsUiBlock | null {
  if (!hasOnlyKeys(input, METRICS_BLOCK_KEYS)) return null
  if (
    !Array.isArray(input.items) ||
    input.items.length < 1 ||
    input.items.length > MAX_UI_METRICS
  ) {
    return null
  }
  const items: MetricsUiBlock['items'] = []
  for (const rawItem of input.items) {
    const parsed = parseMetricItem(rawItem)
    if (!parsed) return null
    items.push(parsed)
  }
  const block: Record<string, unknown> = { type: 'metrics' }
  if (!copyOptionalText(block, input, 'title')) return null
  block.items = items
  return block as MetricsUiBlock
}

function parseTableColumn(input: unknown): TableUiBlock['columns'][number] | null {
  if (!isObjectRecord(input) || !hasOnlyKeys(input, TABLE_COLUMN_KEYS)) return null
  const { key, label } = input
  if (typeof key !== 'string' || key.length < 1 || key.length > MAX_UI_TABLE_COLUMN_KEY_LENGTH) {
    return null
  }
  if (!isRequiredText(label)) return null
  const column: Record<string, unknown> = { key, label }
  if (!copyOptionalEnum(column, input, 'align', TABLE_ALIGNS)) return null
  return column as TableUiBlock['columns'][number]
}

function parseTableRow(
  input: unknown,
  declaredKeys: ReadonlySet<string>
): TableUiBlock['rows'][number] | null {
  if (!isPlainObject(input)) return null
  const row: TableUiBlock['rows'][number] = {}
  for (const [key, cellValue] of Object.entries(input)) {
    if (
      !declaredKeys.has(key) ||
      key.length > MAX_UI_TABLE_COLUMN_KEY_LENGTH ||
      !isTableCell(cellValue)
    ) {
      return null
    }
    if (key !== '__proto__') row[key] = cellValue
  }
  return row
}

function parseTableBlock(input: Record<string, unknown>): TableUiBlock | null {
  if (!hasOnlyKeys(input, TABLE_BLOCK_KEYS)) return null
  if (
    !Array.isArray(input.columns) ||
    input.columns.length < 1 ||
    input.columns.length > MAX_UI_TABLE_COLUMNS
  ) {
    return null
  }
  if (!Array.isArray(input.rows) || input.rows.length > MAX_UI_TABLE_ROWS) return null
  const columns: TableUiBlock['columns'] = []
  const declaredKeys = new Set<string>()
  for (const rawColumn of input.columns) {
    const parsed = parseTableColumn(rawColumn)
    if (!parsed || declaredKeys.has(parsed.key)) return null
    declaredKeys.add(parsed.key)
    columns.push(parsed)
  }
  const rows: TableUiBlock['rows'] = []
  for (const rawRow of input.rows) {
    const parsed = parseTableRow(rawRow, declaredKeys)
    if (!parsed) return null
    rows.push(parsed)
  }
  const block: Record<string, unknown> = { type: 'table' }
  if (!copyOptionalText(block, input, 'title')) return null
  block.columns = columns
  block.rows = rows
  return block as TableUiBlock
}

function parseStepItem(input: unknown): StepsUiBlock['items'][number] | null {
  if (!isObjectRecord(input) || !hasOnlyKeys(input, STEP_ITEM_KEYS)) return null
  const { label, status } = input
  if (!isRequiredText(label) || typeof status !== 'string' || !STEP_STATUSES.has(status)) {
    return null
  }
  const item: Record<string, unknown> = { label, status }
  if (!copyOptionalText(item, input, 'detail')) return null
  return item as StepsUiBlock['items'][number]
}

function parseStepsBlock(input: Record<string, unknown>): StepsUiBlock | null {
  if (!hasOnlyKeys(input, STEPS_BLOCK_KEYS)) return null
  if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > MAX_UI_STEPS) {
    return null
  }
  const items: StepsUiBlock['items'] = []
  for (const rawItem of input.items) {
    const parsed = parseStepItem(rawItem)
    if (!parsed) return null
    items.push(parsed)
  }
  const block: Record<string, unknown> = { type: 'steps' }
  if (!copyOptionalText(block, input, 'title')) return null
  block.items = items
  return block as StepsUiBlock
}

function parseUiBlock(input: unknown): UiBlock | null {
  if (!isObjectRecord(input)) return null
  if (input.type === 'table') return parseTableBlock(input)
  if (input.type === 'metrics') return parseMetricsBlock(input)
  if (input.type === 'steps') return parseStepsBlock(input)
  return null
}

/** Validates ui_blocks tool details in the renderer without loading Zod at startup. */
export function parseUiBlocksDetails(input: unknown): UiBlocksDetails | null {
  if (!isObjectRecord(input) || !hasOnlyKeys(input, DETAILS_KEYS)) return null
  if (input.kind !== 'ui_blocks') return null
  if (
    !Array.isArray(input.blocks) ||
    input.blocks.length < 1 ||
    input.blocks.length > MAX_UI_BLOCKS
  ) {
    return null
  }
  const blocks: UiBlocks = []
  for (const rawBlock of input.blocks) {
    const parsed = parseUiBlock(rawBlock)
    if (!parsed) return null
    blocks.push(parsed)
  }
  return { kind: 'ui_blocks', blocks }
}

export type TableSortDirection = 'asc' | 'desc'

export function sortTableRows(
  rows: readonly TableUiBlock['rows'][number][],
  key: string,
  direction: TableSortDirection
): TableUiBlock['rows'] {
  return [...rows].sort((left, right) => {
    const leftValue = left[key]
    const rightValue = right[key]
    if (leftValue === null || leftValue === undefined) {
      return rightValue === null || rightValue === undefined ? 0 : 1
    }
    if (rightValue === null || rightValue === undefined) return -1
    const comparison =
      typeof leftValue === 'number' && typeof rightValue === 'number'
        ? leftValue - rightValue
        : String(leftValue).localeCompare(String(rightValue), getUiLocale(), {
            numeric: true,
            sensitivity: 'base'
          })
    return direction === 'asc' ? comparison : -comparison
  })
}

export interface UiBlocksItem {
  id: string
  role: 'ui_blocks'
  runId?: string
  createdAt?: string
  blocks: UiBlocks | null
}

type UiBlocksToolEvent = {
  type?: string
  toolCallId?: string
  runId?: string
  createdAt?: string
  details?: unknown
  result?: unknown
}

export function uiBlocksItemFromToolEvent(event: UiBlocksToolEvent): UiBlocksItem | null {
  if (!event.toolCallId) return null
  const parsed = parseUiBlocksDetails(detailsFromEvent(event))
  if (!parsed) return null
  return itemFrom(event, parsed.blocks)
}

export function unavailableUiBlocksItemFromToolEvent(
  event: UiBlocksToolEvent
): UiBlocksItem | null {
  if (!event.toolCallId) return null
  const details = detailsFromEvent(event)
  if (!hasUiBlocksKind(details) || parseUiBlocksDetails(details) !== null) return null
  return itemFrom(event, null)
}

function itemFrom(event: UiBlocksToolEvent, blocks: UiBlocks | null): UiBlocksItem {
  return {
    id: `ui-blocks-${event.toolCallId}`,
    role: 'ui_blocks',
    ...(event.runId ? { runId: event.runId } : {}),
    ...(event.createdAt ? { createdAt: event.createdAt } : {}),
    blocks
  }
}

function detailsFromEvent(event: UiBlocksToolEvent): unknown {
  if (event.details !== undefined) return event.details
  if (!event.result || typeof event.result !== 'object' || Array.isArray(event.result))
    return undefined
  return (event.result as { details?: unknown }).details
}

function hasUiBlocksKind(value: unknown): boolean {
  return Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value as { kind?: unknown }).kind === 'ui_blocks'
  )
}
