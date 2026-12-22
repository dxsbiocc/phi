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

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const HTML_TAG_OR_COMMENT_RE = /<!--|<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:[\s/][^<>]*)?>/u
const DANGEROUS_SCHEME_RE = /\b(?:javascript|vbscript)\s*:|data\s*:\s*text\/html/iu
export const SAFE_PATH_SEGMENT_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u
const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9_.:-]{1,64}$/u
const SCIENTIFIC_DECIMAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu

export function isForbiddenA2UIKey(key: string): boolean {
  return FORBIDDEN_KEYS.has(key)
}

export function containsForbiddenHtmlOrScript(value: string): boolean {
  if (value.includes('\0')) return true
  return HTML_TAG_OR_COMMENT_RE.test(value) || DANGEROUS_SCHEME_RE.test(value)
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

export function isSafeA2UIDecimalString(value: string): boolean {
  const trimmed = value.trim()
  return trimmed.length > 0 && SCIENTIFIC_DECIMAL_RE.test(trimmed)
}

export function isSafeA2UIPath(path: string): boolean {
  if (typeof path !== 'string' || path.length === 0 || path.length > 128) return false
  if (containsForbiddenHtmlOrScript(path)) return false
  const segments = path.split('.')
  if (segments.length < 1 || segments.length > A2UI_MAX_DATA_MODEL_DEPTH) return false
  return segments.every(
    (segment) => SAFE_PATH_SEGMENT_RE.test(segment) && !FORBIDDEN_KEYS.has(segment)
  )
}

export function isSafeA2UIIdentifier(id: string): boolean {
  return (
    typeof id === 'string' &&
    SAFE_IDENTIFIER_RE.test(id) &&
    !FORBIDDEN_KEYS.has(id) &&
    !containsForbiddenHtmlOrScript(id)
  )
}

export function isPlainA2UIRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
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
