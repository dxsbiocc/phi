export const A2UI_MAX_NODES = 40
export const A2UI_MAX_DEPTH = 5
export const A2UI_MAX_TEXT_LENGTH = 300
export const A2UI_MAX_USER_INPUT_LENGTH = 2000
export const A2UI_MAX_FALLBACK_TEXT_LENGTH = 4000
export const A2UI_MAX_TABLE_ROWS = 100
export const A2UI_MAX_TABLE_COLUMNS = 10
export const A2UI_MAX_OPTIONS = 20
export const A2UI_MAX_TABS = 8
export const A2UI_MAX_DATA_MODEL_DEPTH = 4
export const A2UI_MAX_DATA_MODEL_KEYS = 64

export const A2UI_COMPONENT_TYPES = [
  'Stack',
  'Section',
  'Tabs',
  'Text',
  'Badge',
  'SelectableTable',
  'TextField',
  'Slider',
  'Select',
  'CheckboxGroup',
  'Switch',
  'Button'
] as const

export type A2UIComponentType = (typeof A2UI_COMPONENT_TYPES)[number]

const HTML_TAG_OR_COMMENT_RE = /<!--|<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:[\s/][^<>]*)?>/u
const DANGEROUS_SCHEME_RE = /\b(?:javascript|vbscript)\s*:|data\s*:\s*text\/html/iu
export const SAFE_PATH_SEGMENT_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u

export function isForbiddenA2UIKey(key: string): boolean {
  const len = key.length
  if (len !== 9 && len !== 11) return false
  return key === '__proto__' || key === 'prototype' || key === 'constructor'
}

export function containsForbiddenHtmlOrScript(value: string): boolean {
  if (value.includes('\0')) return true
  if (value.includes('<') && HTML_TAG_OR_COMMENT_RE.test(value)) return true
  if (value.includes(':') && DANGEROUS_SCHEME_RE.test(value)) return true
  return false
}

export function isSafeA2UIText(value: unknown, required = false): value is string {
  if (typeof value !== 'string' || value.length > A2UI_MAX_TEXT_LENGTH) return false
  if (required && value.trim().length === 0) return false
  return !containsForbiddenHtmlOrScript(value)
}

/** Validates user-authored text values (allows `<NA>`, `vector<int>`, file paths; bans null bytes). */
export function isSafeA2UIUserText(
  value: unknown,
  maxLen = A2UI_MAX_USER_INPUT_LENGTH
): value is string {
  return typeof value === 'string' && value.length <= maxLen && !value.includes('\0')
}

function isDigitCode(code: number): boolean {
  return code >= 48 && code <= 57
}

function scanExponentPart(str: string, startIdx: number, endIdx: number): boolean {
  let idx = startIdx + 1
  if (idx < endIdx && (str.charCodeAt(idx) === 43 || str.charCodeAt(idx) === 45)) idx += 1
  let expDigits = 0
  while (idx < endIdx && isDigitCode(str.charCodeAt(idx))) {
    expDigits += 1
    idx += 1
  }
  return expDigits > 0 && idx === endIdx
}

function scanDecimalRange(str: string, startIdx: number, endIdx: number): boolean {
  if (startIdx >= endIdx) return false
  let idx = startIdx
  if (str.charCodeAt(idx) === 43 || str.charCodeAt(idx) === 45) idx += 1
  let mantissaDigits = 0
  while (idx < endIdx && isDigitCode(str.charCodeAt(idx))) {
    mantissaDigits += 1
    idx += 1
  }
  if (idx < endIdx && str.charCodeAt(idx) === 46) {
    idx += 1
    while (idx < endIdx && isDigitCode(str.charCodeAt(idx))) {
      mantissaDigits += 1
      idx += 1
    }
  }
  if (mantissaDigits === 0) return false
  if (idx === endIdx) return true
  const expChar = str.charCodeAt(idx)
  return (expChar === 101 || expChar === 69) && scanExponentPart(str, idx, endIdx)
}

export function isSafeA2UIDecimalString(value: string): boolean {
  const len = value.length
  if (len === 0) return false
  const c0 = value.charCodeAt(0)
  const cLast = value.charCodeAt(len - 1)
  if (c0 > 32 && c0 < 127 && cLast > 32 && cLast < 127) {
    return scanDecimalRange(value, 0, len)
  }
  const trimmed = value.trim()
  return scanDecimalRange(trimmed, 0, trimmed.length)
}

function isAsciiAlphaOrUnderscore(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95
}

function isAsciiPathBodyChar(code: number): boolean {
  return isAsciiAlphaOrUnderscore(code) || isDigitCode(code) || code === 45
}

function checkSegmentEnd(
  path: string,
  segStart: number,
  idx: number,
  segCount: number
): number | null {
  const segLen = idx - segStart
  if (segLen < 1 || segLen > 64) return null
  if ((segLen === 9 || segLen === 11) && isForbiddenA2UIKey(path.slice(segStart, idx))) {
    return null
  }
  if (idx === path.length) return segCount
  const nextCount = segCount + 1
  return nextCount <= A2UI_MAX_DATA_MODEL_DEPTH ? nextCount : null
}

export function isSafeA2UIPath(path: string): boolean {
  if (typeof path !== 'string' || path.length === 0 || path.length > 128) return false
  let segStart = 0
  let segCount = 1
  for (let idx = 0; idx <= path.length; idx += 1) {
    if (idx < path.length && path.charCodeAt(idx) !== 46) {
      const code = path.charCodeAt(idx)
      const valid = idx === segStart ? isAsciiAlphaOrUnderscore(code) : isAsciiPathBodyChar(code)
      if (!valid) return false
      continue
    }
    const updated = checkSegmentEnd(path, segStart, idx, segCount)
    if (updated === null) return false
    segCount = updated
    segStart = idx + 1
  }
  return true
}

function isSafeIdentifierCode(code: number): boolean {
  return (
    isAsciiPathBodyChar(code) ||
    code === 46 || // .
    code === 58 // :
  )
}

export function isSafeA2UIIdentifier(id: string): boolean {
  if (typeof id !== 'string') return false
  const len = id.length
  if (len < 1 || len > 64 || isForbiddenA2UIKey(id)) return false
  let hasColon = false
  for (let idx = 0; idx < len; idx += 1) {
    const code = id.charCodeAt(idx)
    if (!isSafeIdentifierCode(code)) return false
    if (code === 58) hasColon = true
  }
  return !hasColon || !DANGEROUS_SCHEME_RE.test(id)
}

export function isSafeA2UIPathSegment(key: string): boolean {
  const len = key.length
  if (len < 1 || len > 64 || !isAsciiAlphaOrUnderscore(key.charCodeAt(0))) return false
  if ((len === 9 || len === 11) && isForbiddenA2UIKey(key)) return false
  for (let idx = 1; idx < len; idx += 1) {
    if (!isAsciiPathBodyChar(key.charCodeAt(idx))) return false
  }
  return true
}

export function isObjectProtoEnumerablyClean(): boolean {
  for (const _ in Object.prototype) return false
  return true
}

export function isPlainA2UIRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function mapA2UICowList<T>(items: readonly T[], mapper: (item: T) => T): readonly T[] {
  let copy: T[] | null = null
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx]!
    const next = mapper(item)
    if (next !== item) copy ??= items.slice(0, idx)
    if (copy) copy.push(next)
  }
  return copy ?? items
}

export type A2UIScalarComparison = string | number | boolean

export type A2UIVisibleWhen =
  | { path: string; equals: A2UIScalarComparison }
  | { path: string; in: A2UIScalarComparison[] }
  | { path: string; truthy: boolean }

export type A2UISelectOption = {
  value: string
  label: string
  description?: string
}

export type A2UITableColumn = {
  key: string
  label: string
  align?: 'left' | 'center' | 'right'
}

export type A2UITableCellValue = string | number | boolean | null
export type A2UITableRow = { id: string } & Record<string, A2UITableCellValue>

export type A2UITextNode = {
  type: 'Text'
  text: string
  variant?: 'title' | 'body' | 'caption'
  tone?: 'default' | 'secondary' | 'warn' | 'error'
  visibleWhen?: A2UIVisibleWhen
}

export type A2UIBadgeNode = {
  type: 'Badge'
  label: string
  status?: 'ok' | 'warn' | 'error' | 'neutral'
  visibleWhen?: A2UIVisibleWhen
}

export type A2UISelectableTableNode = {
  type: 'SelectableTable'
  title?: string
  columns: A2UITableColumn[]
  rows: A2UITableRow[]
  bindPath: string
  maxSelect?: number
  required?: boolean
  helperText?: string
  visibleWhen?: A2UIVisibleWhen
}

export type A2UITextFieldNode = {
  type: 'TextField'
  bindPath: string
  label: string
  inputType?: 'text' | 'number'
  placeholder?: string
  helperText?: string
  required?: boolean
  min?: number
  max?: number
  visibleWhen?: A2UIVisibleWhen
}

export type A2UISliderNode = {
  type: 'Slider'
  bindPath: string
  label: string
  min: number
  max: number
  step: number
  unit?: string
  helperText?: string
  visibleWhen?: A2UIVisibleWhen
}

export type A2UISelectNode = {
  type: 'Select'
  bindPath: string
  label: string
  options: A2UISelectOption[]
  presentation?: 'dropdown' | 'radio'
  required?: boolean
  helperText?: string
  visibleWhen?: A2UIVisibleWhen
}

export type A2UICheckboxGroupNode = {
  type: 'CheckboxGroup'
  bindPath: string
  label: string
  options: A2UISelectOption[]
  required?: boolean
  helperText?: string
  visibleWhen?: A2UIVisibleWhen
}

export type A2UISwitchNode = {
  type: 'Switch'
  bindPath: string
  label: string
  helperText?: string
  visibleWhen?: A2UIVisibleWhen
}

export type A2UIButtonNode = {
  type: 'Button'
  actionId: string
  label: string
  variant?: 'primary' | 'secondary'
  requiresValid?: boolean
  visibleWhen?: A2UIVisibleWhen
}

export type A2UIStackNode = {
  type: 'Stack'
  direction?: 'row' | 'column'
  gap?: 'sm' | 'md' | 'lg'
  children: A2UINode[]
  visibleWhen?: A2UIVisibleWhen
}

export type A2UISectionNode = {
  type: 'Section'
  title: string
  description?: string
  collapsible?: boolean
  defaultExpanded?: boolean
  children: A2UINode[]
  visibleWhen?: A2UIVisibleWhen
}

export type A2UITabItem = {
  id: string
  label: string
  children: A2UINode[]
}

export type A2UITabsNode = {
  type: 'Tabs'
  items: A2UITabItem[]
  visibleWhen?: A2UIVisibleWhen
}

export type A2UINode =
  | A2UIStackNode
  | A2UISectionNode
  | A2UITabsNode
  | A2UITextNode
  | A2UIBadgeNode
  | A2UISelectableTableNode
  | A2UITextFieldNode
  | A2UISliderNode
  | A2UISelectNode
  | A2UICheckboxGroupNode
  | A2UISwitchNode
  | A2UIButtonNode

export type A2UIDataLeaf = string | number | boolean | null | Array<string | number>
export type A2UIDataValue = A2UIDataLeaf | { [key: string]: A2UIDataValue }
export type A2UIDataModel = Record<string, A2UIDataValue>

export type A2UISurfacePayload = {
  title: string
  description?: string
  root: A2UINode
  dataModel?: A2UIDataModel
}

export type A2UIReceiptEntry = {
  path: string
  label: string
  value: string
}

export type A2UIInteractionResult = {
  actionId: string
  actionLabel?: string
  dataModel: A2UIDataModel
  summaryEntries?: A2UIReceiptEntry[]
  fallbackText?: string
}

export type A2UIReceiptDetails = {
  kind: 'a2ui_receipt'
  title: string
  cancelled: boolean
  actionId?: string
  actionLabel?: string
  entries: A2UIReceiptEntry[]
  fallbackText?: string
}
