import {
  A2UI_MAX_OPTIONS,
  A2UI_MAX_TABLE_COLUMNS,
  A2UI_MAX_TABLE_ROWS,
  isForbiddenA2UIKey,
  isPlainA2UIRecord,
  isSafeA2UIIdentifier,
  isSafeA2UIPath,
  isSafeA2UIText,
  type A2UINode,
  type A2UIScalarComparison,
  type A2UISelectOption,
  type A2UITableCellValue,
  type A2UITableColumn,
  type A2UITableRow,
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
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) clean[k] = v
  }
  return clean as T
}

export function hasStrictPlainKeys(
  value: unknown,
  allowed: ReadonlySet<string>
): value is Record<string, unknown> {
  if (!isPlainA2UIRecord(value)) return false
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || isForbiddenA2UIKey(key) || !allowed.has(key)) return false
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

function parseVisibleWhen(raw: unknown): A2UIVisibleWhen | null {
  if (!isPlainA2UIRecord(raw)) return null
  if (Reflect.ownKeys(raw).length !== 2) return null
  if (typeof raw.path !== 'string' || !isSafeA2UIPath(raw.path)) return null
  if (Object.hasOwn(raw, 'equals') && isScalarComparison(raw.equals)) {
    return { path: raw.path, equals: raw.equals }
  }
  if (Object.hasOwn(raw, 'in') && isValidInList(raw.in)) {
    return { path: raw.path, in: [...raw.in] }
  }
  if (Object.hasOwn(raw, 'truthy') && typeof raw.truthy === 'boolean') {
    return { path: raw.path, truthy: raw.truthy }
  }
  return null
}

export function readOptionalVisibleWhen(
  rec: Record<string, unknown>,
  loc: string
): { ok: true; value?: A2UIVisibleWhen } | { ok: false; reason: string } {
  if (rec.visibleWhen === undefined) return { ok: true }
  const parsed = parseVisibleWhen(rec.visibleWhen)
  return parsed
    ? { ok: true, value: parsed }
    : { ok: false, reason: `${loc}.visibleWhen: Invalid rule` }
}

function parseSingleOption(raw: unknown): A2UISelectOption | null {
  if (!hasStrictPlainKeys(raw, OPTION_KEYS)) return null
  if (!isSafeA2UIText(raw.value, true) || !isSafeA2UIText(raw.label, true)) return null
  if (!isOptSafeText(raw.description)) return null
  return omitUndefinedFields({ value: raw.value, label: raw.label, description: raw.description })
}

function parseOptionsList(
  raw: unknown,
  loc: string
): { ok: true; options: A2UISelectOption[] } | { ok: false; reason: string } {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > A2UI_MAX_OPTIONS) {
    return { ok: false, reason: `${loc}.options: Must contain 1-${A2UI_MAX_OPTIONS} options` }
  }
  const seen = new Set<string>()
  const options: A2UISelectOption[] = []
  for (let idx = 0; idx < raw.length; idx += 1) {
    const opt = parseSingleOption(raw[idx])
    if (!opt) return { ok: false, reason: `${loc}.options.${idx}: Invalid select option` }
    if (seen.has(opt.value)) {
      return { ok: false, reason: `${loc}.options.${idx}.value: Duplicate option "${opt.value}"` }
    }
    seen.add(opt.value)
    options.push(opt)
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

function parseSingleColumn(raw: unknown): A2UITableColumn | null {
  if (!hasStrictPlainKeys(raw, COLUMN_KEYS)) return null
  if (typeof raw.key !== 'string' || !isSafeA2UIIdentifier(raw.key)) return null
  if (!isSafeA2UIText(raw.label, true)) return null
  if (!isOptEnum<'left' | 'center' | 'right'>(raw.align, TABLE_ALIGNS)) return null
  return omitUndefinedFields({ key: raw.key, label: raw.label, align: raw.align })
}

function parseTableColumns(
  raw: unknown,
  loc: string
): { ok: true; columns: A2UITableColumn[]; keySet: Set<string> } | { ok: false; reason: string } {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > A2UI_MAX_TABLE_COLUMNS) {
    return { ok: false, reason: `${loc}.columns: Must contain 1-${A2UI_MAX_TABLE_COLUMNS} columns` }
  }
  const keySet = new Set<string>()
  const columns: A2UITableColumn[] = []
  for (let idx = 0; idx < raw.length; idx += 1) {
    const col = parseSingleColumn(raw[idx])
    if (!col) return { ok: false, reason: `${loc}.columns.${idx}: Invalid table column` }
    if (keySet.has(col.key)) {
      return { ok: false, reason: `${loc}.columns.${idx}.key: Duplicate column key "${col.key}"` }
    }
    keySet.add(col.key)
    columns.push(col)
  }
  return { ok: true, columns, keySet }
}

function parseSingleTableRow(
  raw: unknown,
  colKeys: ReadonlySet<string>,
  seenIds: Set<string>,
  loc: string
): { ok: true; row: A2UITableRow } | { ok: false; reason: string } {
  if (!isPlainA2UIRecord(raw) || typeof raw.id !== 'string' || !isSafeA2UIIdentifier(raw.id)) {
    return { ok: false, reason: `${loc}: Invalid table row or missing safe string "id"` }
  }
  if (seenIds.has(raw.id)) return { ok: false, reason: `${loc}.id: Duplicate row id "${raw.id}"` }
  const row: Record<string, A2UITableCellValue> = { id: raw.id }
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== 'string' || isForbiddenA2UIKey(key)) {
      return { ok: false, reason: `${loc}: Forbidden row property` }
    }
    if (key !== 'id' && !colKeys.has(key)) {
      return { ok: false, reason: `${loc}.${key}: Undeclared column "${key}"` }
    }
    const cell = raw[key]
    if (!isTableCell(cell)) return { ok: false, reason: `${loc}.${key}: Invalid cell value` }
    row[key] = cell
  }
  seenIds.add(raw.id)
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

function parseSelectableTableNode(
  rec: Record<string, unknown>,
  visibleWhen: A2UIVisibleWhen | undefined,
  loc: string
): A2UINodeParseResult {
  if (!isSelectableTableHeaderValid(rec)) {
    return { ok: false, reason: `${loc}: Invalid SelectableTable attributes` }
  }
  const colsRes = parseTableColumns(rec.columns, loc)
  if (!colsRes.ok) return colsRes
  if (!Array.isArray(rec.rows) || rec.rows.length > A2UI_MAX_TABLE_ROWS) {
    return { ok: false, reason: `${loc}.rows: Invalid rows array` }
  }
  if (rec.required === true && rec.rows.length === 0) {
    return { ok: false, reason: `${loc}.rows: SelectableTable with required=true needs >= 1 row` }
  }
  const seenIds = new Set<string>()
  const rows: A2UITableRow[] = []
  for (let idx = 0; idx < rec.rows.length; idx += 1) {
    const rowRes = parseSingleTableRow(rec.rows[idx], colsRes.keySet, seenIds, `${loc}.rows.${idx}`)
    if (!rowRes.ok) return rowRes
    rows.push(rowRes.row)
  }
  return {
    ok: true,
    node: omitUndefinedFields({
      type: 'SelectableTable' as const,
      bindPath: rec.bindPath as string,
      columns: colsRes.columns,
      rows,
      title: rec.title as string | undefined,
      maxSelect: rec.maxSelect as number | undefined,
      required: rec.required as boolean | undefined,
      helperText: rec.helperText as string | undefined,
      visibleWhen
    })
  }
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
  return {
    ok: true,
    node: omitUndefinedFields({
      type: 'TextField' as const,
      bindPath: rec.bindPath as string,
      label: rec.label as string,
      inputType: rec.inputType as 'text' | 'number' | undefined,
      placeholder: rec.placeholder as string | undefined,
      helperText: rec.helperText as string | undefined,
      required: rec.required as boolean | undefined,
      min,
      max,
      visibleWhen
    })
  }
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
  return {
    ok: true,
    node: omitUndefinedFields({
      type: 'Slider' as const,
      bindPath: rec.bindPath as string,
      label: rec.label as string,
      min,
      max,
      step,
      unit: rec.unit as string | undefined,
      helperText: rec.helperText as string | undefined,
      visibleWhen
    })
  }
}

function parseChoiceControlNode(
  rec: Record<string, unknown>,
  visibleWhen: A2UIVisibleWhen | undefined,
  loc: string
): A2UINodeParseResult {
  if (!isValidBindAndLabel(rec) || !isOptBool(rec.required) || !isOptSafeText(rec.helperText)) {
    return { ok: false, reason: `${loc}: Invalid choice control attributes` }
  }
  const optsRes = parseOptionsList(rec.options, loc)
  if (!optsRes.ok) return optsRes
  if (rec.type === 'Select') {
    if (!isOptEnum<'dropdown' | 'radio'>(rec.presentation, SELECT_PRESENTATIONS)) {
      return { ok: false, reason: `${loc}.presentation: Invalid Select presentation` }
    }
    return {
      ok: true,
      node: omitUndefinedFields({
        type: 'Select' as const,
        bindPath: rec.bindPath as string,
        label: rec.label as string,
        options: optsRes.options,
        presentation: rec.presentation as 'dropdown' | 'radio' | undefined,
        required: rec.required as boolean | undefined,
        helperText: rec.helperText as string | undefined,
        visibleWhen
      })
    }
  }
  return {
    ok: true,
    node: omitUndefinedFields({
      type: 'CheckboxGroup' as const,
      bindPath: rec.bindPath as string,
      label: rec.label as string,
      options: optsRes.options,
      required: rec.required as boolean | undefined,
      helperText: rec.helperText as string | undefined,
      visibleWhen
    })
  }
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
  return {
    ok: true,
    node: omitUndefinedFields({
      type: 'Text' as const,
      text: rec.text,
      variant: rec.variant,
      tone: rec.tone,
      visibleWhen
    })
  }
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
  return {
    ok: true,
    node: omitUndefinedFields({
      type: 'Badge' as const,
      label: rec.label,
      status: rec.status,
      visibleWhen
    })
  }
}

function parseSwitchNode(
  rec: Record<string, unknown>,
  visibleWhen: A2UIVisibleWhen | undefined,
  loc: string
): A2UINodeParseResult {
  if (!isValidBindAndLabel(rec) || !isOptSafeText(rec.helperText)) {
    return { ok: false, reason: `${loc}: Invalid Switch node` }
  }
  return {
    ok: true,
    node: omitUndefinedFields({
      type: 'Switch' as const,
      bindPath: rec.bindPath as string,
      label: rec.label as string,
      helperText: rec.helperText as string | undefined,
      visibleWhen
    })
  }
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
  return {
    ok: true,
    node: omitUndefinedFields({
      type: 'Button' as const,
      actionId: rec.actionId,
      label: rec.label,
      variant: rec.variant,
      requiresValid: rec.requiresValid,
      visibleWhen
    })
  }
}

export function dispatchA2UILeafNode(
  rec: Record<string, unknown>,
  visibleWhen: A2UIVisibleWhen | undefined,
  loc: string
): A2UINodeParseResult {
  switch (rec.type) {
    case 'SelectableTable':
      return parseSelectableTableNode(rec, visibleWhen, loc)
    case 'TextField':
      return parseTextFieldNode(rec, visibleWhen, loc)
    case 'Slider':
      return parseSliderNode(rec, visibleWhen, loc)
    case 'Select':
    case 'CheckboxGroup':
      return parseChoiceControlNode(rec, visibleWhen, loc)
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
