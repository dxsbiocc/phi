import {
  A2UI_MAX_OPTIONS,
  A2UI_MAX_TABLE_COLUMNS,
  A2UI_MAX_TABLE_ROWS,
  isForbiddenA2UIKey,
  isObjectProtoEnumerablyClean,
  isPlainA2UIRecord,
  isSafeA2UIIdentifier,
  isSafeA2UIPath,
  isSafeA2UIText,
  type A2UIBadgeNode,
  type A2UIButtonNode,
  type A2UICheckboxGroupNode,
  type A2UINode,
  type A2UIScalarComparison,
  type A2UISelectableTableNode,
  type A2UISelectNode,
  type A2UISelectOption,
  type A2UISliderNode,
  type A2UISwitchNode,
  type A2UITableCellValue,
  type A2UITableColumn,
  type A2UITableRow,
  type A2UITextFieldNode,
  type A2UITextNode,
  type A2UIVisibleWhen
} from './a2ui-guards'

const OPTION_KEYS = new Set(['value', 'label', 'description'])
const COLUMN_KEYS = new Set(['key', 'label', 'align'])

const TEXT_VARIANTS = new Set(['title', 'body', 'caption'])
const TEXT_TONES = new Set(['default', 'secondary', 'warn', 'error'])
const BADGE_STATUSES = new Set(['ok', 'warn', 'error', 'neutral'])
const TABLE_ALIGNS = new Set(['left', 'center', 'right'])
const INPUT_TYPES = new Set(['text', 'number'])
const SELECT_PRESENTATIONS = new Set(['dropdown', 'radio'])
const BUTTON_VARIANTS = new Set(['primary', 'secondary'])

export type A2UINodeParseResult = { ok: true; node: A2UINode } | { ok: false; reason: string }

export function omitUndefinedFields<T extends Record<string, unknown>>(obj: T): T {
  const clean: Record<string, unknown> = {}
  for (const key in obj) {
    if (!Object.hasOwn(obj, key)) continue
    const val = obj[key]
    if (val !== undefined) clean[key] = val
  }
  return clean as T
}

export function collectUnexpectedA2UIKeys(
  rec: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  protoClean: boolean
): string[] {
  const unexpected: string[] = []
  const skipHasOwn = protoClean || Object.getPrototypeOf(rec) === null
  for (const key in rec) {
    if (!skipHasOwn && !Object.hasOwn(rec, key)) continue
    if (isForbiddenA2UIKey(key) || !allowed.has(key)) {
      const clean = key.replace(/[\0\r\n]/gu, ' ')
      unexpected.push(clean.length > 32 ? `${clean.slice(0, 32)}…` : clean)
      if (unexpected.length >= 4) break
    }
  }
  return unexpected
}

export function formatUnexpectedA2UIKeysReason(
  loc: string,
  opts: {
    subject: string
    raw: unknown
    allowed: ReadonlySet<string>
    protoClean: boolean
    fallback: string
  }
): string {
  if (isPlainA2UIRecord(opts.raw)) {
    const badKeys = collectUnexpectedA2UIKeys(opts.raw, opts.allowed, opts.protoClean)
    if (badKeys.length > 0) {
      return `${loc}: Unexpected property "${badKeys.join('", "')}" on ${opts.subject} (allowed: ${[...opts.allowed].join(', ')})`
    }
  }
  return `${loc}: ${opts.fallback}`
}

export function hasStrictPlainKeys(
  value: unknown,
  allowed: ReadonlySet<string>,
  protoClean = isObjectProtoEnumerablyClean()
): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  const skipHasOwn = protoClean || proto === null
  const rec = value as Record<string, unknown>
  for (const key in rec) {
    if (!skipHasOwn && !Object.hasOwn(rec, key)) continue
    if (isForbiddenA2UIKey(key) || !allowed.has(key)) return false
  }
  return true
}

export function isFiniteNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export function isOptFiniteNum(value: unknown): value is number | undefined {
  return value === undefined || isFiniteNum(value)
}

export function isOptBool(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === 'boolean'
}

export function isOptSafeText(value: unknown): value is string | undefined {
  return value === undefined || isSafeA2UIText(value, false)
}

export function isOptIdentifier(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === 'string' && isSafeA2UIIdentifier(value))
}

export function isOptEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<string>
): value is T | undefined {
  return value === undefined || (typeof value === 'string' && allowed.has(value))
}

function isValidBindAndLabel(rec: Record<string, unknown>): boolean {
  return (
    typeof rec.bindPath === 'string' &&
    isSafeA2UIPath(rec.bindPath) &&
    isSafeA2UIText(rec.label, true)
  )
}

function isScalarComparison(value: unknown): value is A2UIScalarComparison {
  return typeof value === 'boolean' || isFiniteNum(value) || isSafeA2UIText(value, false)
}

function isValidInList(value: unknown): value is A2UIScalarComparison[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= A2UI_MAX_OPTIONS &&
    value.every(isScalarComparison)
  )
}

const VIS_RULE_KEYS = new Set(['path', 'equals', 'in', 'truthy'])

function parseVisibleWhen(raw: unknown, protoClean: boolean): A2UIVisibleWhen | null {
  if (!hasStrictPlainKeys(raw, VIS_RULE_KEYS, protoClean)) return null
  if (typeof raw.path !== 'string' || !isSafeA2UIPath(raw.path)) return null
  const hasEq = Object.hasOwn(raw, 'equals')
  const hasIn = Object.hasOwn(raw, 'in')
  const hasTr = Object.hasOwn(raw, 'truthy')
  if ((hasEq ? 1 : 0) + (hasIn ? 1 : 0) + (hasTr ? 1 : 0) !== 1) return null
  if (hasEq && isScalarComparison(raw.equals)) return { path: raw.path, equals: raw.equals }
  if (hasIn && isValidInList(raw.in)) return { path: raw.path, in: raw.in.slice() }
  if (hasTr && typeof raw.truthy === 'boolean') return { path: raw.path, truthy: raw.truthy }
  return null
}

export function readOptionalVisibleWhen(
  rec: Record<string, unknown>,
  loc: string,
  protoClean = isObjectProtoEnumerablyClean()
): { ok: true; value?: A2UIVisibleWhen } | { ok: false; reason: string } {
  if (rec.visibleWhen === undefined) return { ok: true }
  const parsed = parseVisibleWhen(rec.visibleWhen, protoClean)
  return parsed
    ? { ok: true, value: parsed }
    : { ok: false, reason: `${loc}.visibleWhen: Invalid rule` }
}

function parseSingleOption(raw: unknown, protoClean: boolean): A2UISelectOption | null {
  if (!hasStrictPlainKeys(raw, OPTION_KEYS, protoClean)) return null
  if (!isSafeA2UIText(raw.value, true) || !isSafeA2UIText(raw.label, true)) return null
  if (!isOptSafeText(raw.description)) return null
  const opt: A2UISelectOption = { value: raw.value, label: raw.label }
  if (raw.description !== undefined) opt.description = raw.description
  return opt
}

function parseOptionsList(
  raw: unknown,
  loc: string,
  protoClean: boolean
): { ok: true; options: A2UISelectOption[] } | { ok: false; reason: string } {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > A2UI_MAX_OPTIONS) {
    return { ok: false, reason: `${loc}.options: Must contain 1-${A2UI_MAX_OPTIONS} options` }
  }
  const seen = Object.create(null) as Record<string, true | undefined>
  const options = new Array<A2UISelectOption>(raw.length)
  for (let idx = 0; idx < raw.length; idx += 1) {
    const opt = parseSingleOption(raw[idx], protoClean)
    if (!opt) {
      return {
        ok: false,
        reason: formatUnexpectedA2UIKeysReason(`${loc}.options.${idx}`, {
          subject: 'select option',
          raw: raw[idx],
          allowed: OPTION_KEYS,
          protoClean,
          fallback: 'Invalid select option (requires non-empty string value and label)'
        })
      }
    }
    if (seen[opt.value]) {
      return { ok: false, reason: `${loc}.options.${idx}.value: Duplicate option "${opt.value}"` }
    }
    seen[opt.value] = true
    options[idx] = opt
  }
  return { ok: true, options }
}

function isTableCell(value: unknown): value is A2UITableCellValue {
  return (
    value === null ||
    typeof value === 'boolean' ||
    isFiniteNum(value) ||
    isSafeA2UIText(value, false)
  )
}

function parseSingleColumn(raw: unknown, protoClean: boolean): A2UITableColumn | null {
  if (!hasStrictPlainKeys(raw, COLUMN_KEYS, protoClean)) return null
  if (typeof raw.key !== 'string' || !isSafeA2UIIdentifier(raw.key)) return null
  if (!isSafeA2UIText(raw.label, true)) return null
  if (!isOptEnum<'left' | 'center' | 'right'>(raw.align, TABLE_ALIGNS)) return null
  const col: A2UITableColumn = { key: raw.key, label: raw.label }
  if (raw.align !== undefined) col.align = raw.align
  return col
}

function parseTableColumns(
  raw: unknown,
  loc: string,
  protoClean: boolean
):
  | { ok: true; columns: A2UITableColumn[]; colLookup: Record<string, true | undefined> }
  | { ok: false; reason: string } {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > A2UI_MAX_TABLE_COLUMNS) {
    return { ok: false, reason: `${loc}.columns: Must contain 1-${A2UI_MAX_TABLE_COLUMNS} columns` }
  }
  const colLookup = Object.create(null) as Record<string, true | undefined>
  const columns = new Array<A2UITableColumn>(raw.length)
  for (let idx = 0; idx < raw.length; idx += 1) {
    const col = parseSingleColumn(raw[idx], protoClean)
    if (!col) {
      return {
        ok: false,
        reason: formatUnexpectedA2UIKeysReason(`${loc}.columns.${idx}`, {
          subject: 'table column',
          raw: raw[idx],
          allowed: COLUMN_KEYS,
          protoClean,
          fallback: 'Invalid table column (requires safe key and non-empty label)'
        })
      }
    }
    if (colLookup[col.key]) {
      return { ok: false, reason: `${loc}.columns.${idx}.key: Duplicate column key "${col.key}"` }
    }
    colLookup[col.key] = true
    columns[idx] = col
  }
  return { ok: true, columns, colLookup }
}

function parseSingleTableRow(
  raw: unknown,
  colLookup: Readonly<Record<string, true | undefined>>,
  seenIds: Record<string, true | undefined>,
  loc: string,
  protoClean: boolean
): { ok: true; row: A2UITableRow } | { ok: false; reason: string } {
  if (!isPlainA2UIRecord(raw) || typeof raw.id !== 'string' || !isSafeA2UIIdentifier(raw.id)) {
    return { ok: false, reason: `${loc}: Invalid table row or missing safe string "id"` }
  }
  if (seenIds[raw.id]) return { ok: false, reason: `${loc}.id: Duplicate row id "${raw.id}"` }
  const skipHasOwn = protoClean || Object.getPrototypeOf(raw) === null
  const row: Record<string, A2UITableCellValue> = { id: raw.id }
  for (const key in raw) {
    if (!skipHasOwn && !Object.hasOwn(raw, key)) continue
    if (isForbiddenA2UIKey(key)) return { ok: false, reason: `${loc}: Forbidden row property` }
    if (key === 'id') continue
    if (!colLookup[key]) return { ok: false, reason: `${loc}.${key}: Undeclared column "${key}"` }
    const cell = raw[key]
    if (!isTableCell(cell)) return { ok: false, reason: `${loc}.${key}: Invalid cell value` }
    row[key] = cell
  }
  seenIds[raw.id] = true
  return { ok: true, row: row as A2UITableRow }
}

function isOptMaxSelect(value: unknown): value is number | undefined {
  return (
    value === undefined ||
    (typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= 1 &&
      value <= A2UI_MAX_TABLE_ROWS)
  )
}

function isSelectableTableHeaderValid(rec: Record<string, unknown>): boolean {
  return (
    typeof rec.bindPath === 'string' &&
    isSafeA2UIPath(rec.bindPath) &&
    isOptSafeText(rec.title) &&
    isOptSafeText(rec.helperText) &&
    isOptBool(rec.required) &&
    isOptMaxSelect(rec.maxSelect)
  )
}

function buildSelectableTableNode(
  rec: Record<string, unknown>,
  columns: A2UITableColumn[],
  rows: A2UITableRow[],
  visibleWhen: A2UIVisibleWhen | undefined
): A2UISelectableTableNode {
  const node: A2UISelectableTableNode = {
    type: 'SelectableTable',
    bindPath: rec.bindPath as string,
    columns,
    rows
  }
  if (rec.title !== undefined) node.title = rec.title as string
  if (rec.maxSelect !== undefined) node.maxSelect = rec.maxSelect as number
  if (rec.required !== undefined) node.required = rec.required as boolean
  if (rec.helperText !== undefined) node.helperText = rec.helperText as string
  if (visibleWhen !== undefined) node.visibleWhen = visibleWhen
  return node
}

function parseSelectableTableNode(
  rec: Record<string, unknown>,
  visibleWhen: A2UIVisibleWhen | undefined,
  loc: string,
  protoClean: boolean
): A2UINodeParseResult {
  if (!isSelectableTableHeaderValid(rec)) {
    return { ok: false, reason: `${loc}: Invalid SelectableTable attributes` }
  }
  const colsRes = parseTableColumns(rec.columns, loc, protoClean)
  if (!colsRes.ok) return colsRes
  if (!Array.isArray(rec.rows) || rec.rows.length > A2UI_MAX_TABLE_ROWS) {
    return { ok: false, reason: `${loc}.rows: Invalid rows array` }
  }
  if (rec.required === true && rec.rows.length === 0) {
    return { ok: false, reason: `${loc}.rows: SelectableTable with required=true needs >= 1 row` }
  }
  const seenIds = Object.create(null) as Record<string, true | undefined>
  const rows = new Array<A2UITableRow>(rec.rows.length)
  for (let idx = 0; idx < rec.rows.length; idx += 1) {
    const rowRes = parseSingleTableRow(
      rec.rows[idx],
      colsRes.colLookup,
      seenIds,
      `${loc}.rows.${idx}`,
      protoClean
    )
    if (!rowRes.ok) return rowRes
    rows[idx] = rowRes.row
  }
  return { ok: true, node: buildSelectableTableNode(rec, colsRes.columns, rows, visibleWhen) }
}

function isTextFieldValid(rec: Record<string, unknown>): boolean {
  return (
    isValidBindAndLabel(rec) &&
    isOptEnum<'text' | 'number'>(rec.inputType, INPUT_TYPES) &&
    isOptSafeText(rec.placeholder) &&
    isOptSafeText(rec.helperText) &&
    isOptBool(rec.required) &&
    isOptFiniteNum(rec.min) &&
    isOptFiniteNum(rec.max)
  )
}

function buildTextFieldNode(
  rec: Record<string, unknown>,
  min: number | undefined,
  max: number | undefined,
  visibleWhen: A2UIVisibleWhen | undefined
): A2UITextFieldNode {
  const node: A2UITextFieldNode = {
    type: 'TextField',
    bindPath: rec.bindPath as string,
    label: rec.label as string
  }
  if (rec.inputType !== undefined) node.inputType = rec.inputType as 'text' | 'number'
  if (rec.placeholder !== undefined) node.placeholder = rec.placeholder as string
  if (rec.helperText !== undefined) node.helperText = rec.helperText as string
  if (rec.required !== undefined) node.required = rec.required as boolean
  if (min !== undefined) node.min = min
  if (max !== undefined) node.max = max
  if (visibleWhen !== undefined) node.visibleWhen = visibleWhen
  return node
}

function parseTextFieldNode(
  rec: Record<string, unknown>,
  visibleWhen: A2UIVisibleWhen | undefined,
  loc: string
): A2UINodeParseResult {
  if (!isTextFieldValid(rec)) return { ok: false, reason: `${loc}: Invalid TextField attributes` }
  const min = rec.min as number | undefined
  const max = rec.max as number | undefined
  if ((min !== undefined || max !== undefined) && rec.inputType !== 'number') {
    return {
      ok: false,
      reason: `${loc}.${min !== undefined ? 'min' : 'max'}: TextField min and max require inputType="number"`
    }
  }
  if (min !== undefined && max !== undefined && min > max) {
    return { ok: false, reason: `${loc}.min: TextField min must be <= max` }
  }
  return { ok: true, node: buildTextFieldNode(rec, min, max, visibleWhen) }
}

function isSliderValid(rec: Record<string, unknown>): boolean {
  return (
    isValidBindAndLabel(rec) &&
    isFiniteNum(rec.min) &&
    isFiniteNum(rec.max) &&
    isFiniteNum(rec.step) &&
    rec.step > 0 &&
    isOptSafeText(rec.unit) &&
    isOptSafeText(rec.helperText)
  )
}

function parseSliderNode(
  rec: Record<string, unknown>,
  visibleWhen: A2UIVisibleWhen | undefined,
  loc: string
): A2UINodeParseResult {
  if (!isSliderValid(rec)) return { ok: false, reason: `${loc}: Invalid Slider attributes` }
  const min = rec.min as number
  const max = rec.max as number
  const step = rec.step as number
  if (min >= max) return { ok: false, reason: `${loc}.min: Slider min must be < max` }
  const span = max - min
  if (Number.isFinite(span) && step > span + 1e-12 * Math.max(1, Math.abs(span))) {
    return { ok: false, reason: `${loc}.step: Slider step must not exceed (max - min)` }
  }
  const node: A2UISliderNode = {
    type: 'Slider',
    bindPath: rec.bindPath as string,
    label: rec.label as string,
    min,
    max,
    step
  }
  if (rec.unit !== undefined) node.unit = rec.unit as string
  if (rec.helperText !== undefined) node.helperText = rec.helperText as string
  if (visibleWhen !== undefined) node.visibleWhen = visibleWhen
  return { ok: true, node }
}

function parseChoiceControlNode(
  rec: Record<string, unknown>,
  visibleWhen: A2UIVisibleWhen | undefined,
  loc: string,
  protoClean: boolean
): A2UINodeParseResult {
  if (!isValidBindAndLabel(rec) || !isOptBool(rec.required) || !isOptSafeText(rec.helperText)) {
    return { ok: false, reason: `${loc}: Invalid choice control attributes` }
  }
  const optsRes = parseOptionsList(rec.options, loc, protoClean)
  if (!optsRes.ok) return optsRes
  if (rec.type === 'Select') {
    if (!isOptEnum<'dropdown' | 'radio'>(rec.presentation, SELECT_PRESENTATIONS)) {
      return { ok: false, reason: `${loc}.presentation: Invalid Select presentation` }
    }
    const node: A2UISelectNode = {
      type: 'Select',
      bindPath: rec.bindPath as string,
      label: rec.label as string,
      options: optsRes.options
    }
    if (rec.presentation !== undefined) node.presentation = rec.presentation
    if (rec.required !== undefined) node.required = rec.required
    if (rec.helperText !== undefined) node.helperText = rec.helperText
    if (visibleWhen !== undefined) node.visibleWhen = visibleWhen
    return { ok: true, node }
  }
  const node: A2UICheckboxGroupNode = {
    type: 'CheckboxGroup',
    bindPath: rec.bindPath as string,
    label: rec.label as string,
    options: optsRes.options
  }
  if (rec.required !== undefined) node.required = rec.required
  if (rec.helperText !== undefined) node.helperText = rec.helperText
  if (visibleWhen !== undefined) node.visibleWhen = visibleWhen
  return { ok: true, node }
}

function parseTextNode(
  rec: Record<string, unknown>,
  visibleWhen: A2UIVisibleWhen | undefined,
  loc: string
): A2UINodeParseResult {
  if (
    !isSafeA2UIText(rec.text, true) ||
    !isOptEnum<'title' | 'body' | 'caption'>(rec.variant, TEXT_VARIANTS) ||
    !isOptEnum<'default' | 'secondary' | 'warn' | 'error'>(rec.tone, TEXT_TONES)
  ) {
    return { ok: false, reason: `${loc}: Invalid Text node` }
  }
  const node: A2UITextNode = { type: 'Text', text: rec.text }
  if (rec.variant !== undefined) node.variant = rec.variant
  if (rec.tone !== undefined) node.tone = rec.tone
  if (visibleWhen !== undefined) node.visibleWhen = visibleWhen
  return { ok: true, node }
}

function parseBadgeNode(
  rec: Record<string, unknown>,
  visibleWhen: A2UIVisibleWhen | undefined,
  loc: string
): A2UINodeParseResult {
  if (
    !isSafeA2UIText(rec.label, true) ||
    !isOptEnum<'ok' | 'warn' | 'error' | 'neutral'>(rec.status, BADGE_STATUSES)
  ) {
    return { ok: false, reason: `${loc}: Invalid Badge node` }
  }
  const node: A2UIBadgeNode = { type: 'Badge', label: rec.label }
  if (rec.status !== undefined) node.status = rec.status
  if (visibleWhen !== undefined) node.visibleWhen = visibleWhen
  return { ok: true, node }
}

function parseSwitchNode(
  rec: Record<string, unknown>,
  visibleWhen: A2UIVisibleWhen | undefined,
  loc: string
): A2UINodeParseResult {
  if (!isValidBindAndLabel(rec) || !isOptSafeText(rec.helperText)) {
    return { ok: false, reason: `${loc}: Invalid Switch node` }
  }
  const node: A2UISwitchNode = {
    type: 'Switch',
    bindPath: rec.bindPath as string,
    label: rec.label as string
  }
  if (rec.helperText !== undefined) node.helperText = rec.helperText
  if (visibleWhen !== undefined) node.visibleWhen = visibleWhen
  return { ok: true, node }
}

function parseButtonNode(
  rec: Record<string, unknown>,
  visibleWhen: A2UIVisibleWhen | undefined,
  loc: string
): A2UINodeParseResult {
  if (
    typeof rec.actionId !== 'string' ||
    !isSafeA2UIIdentifier(rec.actionId) ||
    !isSafeA2UIText(rec.label, true) ||
    !isOptEnum<'primary' | 'secondary'>(rec.variant, BUTTON_VARIANTS) ||
    !isOptBool(rec.requiresValid)
  ) {
    return { ok: false, reason: `${loc}: Invalid Button node` }
  }
  const node: A2UIButtonNode = { type: 'Button', actionId: rec.actionId, label: rec.label }
  if (rec.variant !== undefined) node.variant = rec.variant
  if (rec.requiresValid !== undefined) node.requiresValid = rec.requiresValid
  if (visibleWhen !== undefined) node.visibleWhen = visibleWhen
  return { ok: true, node }
}

export function dispatchA2UILeafNode(
  rec: Record<string, unknown>,
  visibleWhen: A2UIVisibleWhen | undefined,
  loc: string,
  protoClean = isObjectProtoEnumerablyClean()
): A2UINodeParseResult {
  switch (rec.type) {
    case 'SelectableTable':
      return parseSelectableTableNode(rec, visibleWhen, loc, protoClean)
    case 'TextField':
      return parseTextFieldNode(rec, visibleWhen, loc)
    case 'Slider':
      return parseSliderNode(rec, visibleWhen, loc)
    case 'Select':
    case 'CheckboxGroup':
      return parseChoiceControlNode(rec, visibleWhen, loc, protoClean)
    case 'Text':
      return parseTextNode(rec, visibleWhen, loc)
    case 'Badge':
      return parseBadgeNode(rec, visibleWhen, loc)
    case 'Switch':
      return parseSwitchNode(rec, visibleWhen, loc)
    default:
      return parseButtonNode(rec, visibleWhen, loc)
  }
}
