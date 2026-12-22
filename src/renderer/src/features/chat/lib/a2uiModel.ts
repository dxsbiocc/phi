import type {
  A2UICheckboxGroupNode,
  A2UIDataModel,
  A2UIDataValue,
  A2UINode,
  A2UIReceiptDetails,
  A2UIReceiptEntry,
  A2UISelectableTableNode,
  A2UISelectNode,
  A2UISelectOption,
  A2UISliderNode,
  A2UISurfacePayload,
  A2UITextFieldNode,
  A2UIVisibleWhen
} from '../../../../../shared/a2uiTypes'
import { isRecord } from '../../../../../shared/guards'
import {
  A2UI_MAX_TEXT_LENGTH as MAX_TEXT_LENGTH,
  isForbiddenA2UIKey,
  isSafeA2UIPath
} from '../../../../../shared/kernel-protocol/a2ui-guards'
import {
  parseA2UIReceiptDetailsStrict,
  parseA2UISurfacePayload
} from '../../../../../shared/kernel-protocol/a2ui-runtime-validation'
import { chatCopy } from './chatCopy'

export type A2UIFieldError =
  | { code: 'required' }
  | { code: 'invalid_number' }
  | { code: 'min'; min: number }
  | { code: 'max'; max: number }
  | { code: 'max_select'; max: number }

export type A2UIValidationOutcome = {
  valid: boolean
  errorsByPath: Record<string, A2UIFieldError>
  firstInvalidTab?: { tabsPathKey: string; tabId: string }
  firstInvalidTabs?: Record<string, string>
}

export function formatA2UIFieldError(error: A2UIFieldError | undefined): string | undefined {
  if (!error) return undefined
  switch (error.code) {
    case 'required':
      return chatCopy.a2uiRequiredField
    case 'invalid_number':
      return chatCopy.a2uiInvalidNumber
    case 'min':
      return chatCopy.a2uiNumberMinValue(error.min)
    case 'max':
      return chatCopy.a2uiNumberMaxValue(error.max)
    case 'max_select':
      return chatCopy.a2uiMaxSelectValue(error.max)
  }
}

/** Validates A2UI surfaces in the renderer without loading the Zod runtime at startup. */
export function validateA2UISurfaceForRenderer(
  raw: unknown
): { ok: true; surface: A2UISurfacePayload } | { ok: false; reason: string } {
  try {
    const parsed = parseA2UISurfacePayload(raw)
    return parsed.ok ? { ok: true, surface: parsed.data } : parsed
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'Unexpected validation error' }
  }
}

export function getA2UIDataValue(model: A2UIDataModel, path: string): unknown {
  if (!isSafeA2UIPath(path)) return undefined
  let cursor: unknown = model
  for (const segment of path.split('.')) {
    if (!isRecord(cursor) || isForbiddenA2UIKey(segment) || !Object.hasOwn(cursor, segment)) {
      return undefined
    }
    cursor = cursor[segment]
  }
  return cursor
}

function setNestedSegment(
  current: A2UIDataModel,
  segments: readonly string[],
  index: number,
  value: A2UIDataValue
): A2UIDataModel {
  const key = segments[index]
  if (!key || isForbiddenA2UIKey(key)) return current
  if (index === segments.length - 1) {
    return { ...current, [key]: value }
  }
  const existing = current[key]
  const childRecord: A2UIDataModel =
    isRecord(existing) && !Array.isArray(existing) ? (existing as A2UIDataModel) : {}
  return {
    ...current,
    [key]: setNestedSegment(childRecord, segments, index + 1, value)
  }
}

export function setA2UIDataValue(
  model: A2UIDataModel,
  path: string,
  value: A2UIDataValue
): A2UIDataModel {
  if (!isSafeA2UIPath(path)) return model
  return setNestedSegment(model, path.split('.'), 0, value)
}

function clonePlainDataModel(source: A2UIDataModel | undefined): A2UIDataModel {
  if (!source || !isRecord(source)) return {}
  const copy: A2UIDataModel = {}
  for (const key of Object.keys(source)) {
    if (isForbiddenA2UIKey(key)) continue
    const val = source[key]
    if (Array.isArray(val)) {
      copy[key] = [...val]
    } else if (isRecord(val)) {
      copy[key] = clonePlainDataModel(val as A2UIDataModel)
    } else {
      copy[key] = val
    }
  }
  return copy
}

function sanitizeSelectValue(node: A2UISelectNode, existing: unknown): string {
  if (typeof existing === 'string' && node.options.some((opt) => opt.value === existing)) {
    return existing
  }
  if (existing === '') return ''
  return node.options[0]?.value ?? ''
}

function sanitizeAllowedStringList(existing: unknown, allowed: ReadonlySet<string>): string[] {
  if (!Array.isArray(existing)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of existing) {
    const str = String(item)
    if (allowed.has(str) && !seen.has(str)) {
      seen.add(str)
      result.push(str)
    }
  }
  return result
}

function stepDecimalPlaces(step: number): number {
  const text = String(step)
  const expIdx = text.indexOf('e-')
  if (expIdx >= 0) {
    return Math.min(6, Math.max(0, Number(text.slice(expIdx + 2)) || 0))
  }
  const dotIdx = text.indexOf('.')
  return dotIdx >= 0 ? Math.min(6, text.length - dotIdx - 1) : 0
}

export function sanitizeSliderValue(node: A2UISliderNode, existing: unknown): number {
  const num = typeof existing === 'number' ? existing : Number(existing)
  if (!Number.isFinite(num)) return node.min
  const clamped = Math.min(node.max, Math.max(node.min, num))
  const decimals = Math.max(stepDecimalPlaces(node.step), stepDecimalPlaces(node.min))
  return decimals > 0 ? Number(clamped.toFixed(decimals)) : clamped
}

function normalizeInitialBoundValue(node: A2UINode, existing: unknown): A2UIDataValue | undefined {
  switch (node.type) {
    case 'Switch':
      return typeof existing === 'boolean' ? existing : false
    case 'CheckboxGroup':
      return sanitizeAllowedStringList(existing, new Set(node.options.map((o) => o.value)))
    case 'SelectableTable':
      return sanitizeAllowedStringList(existing, new Set(node.rows.map((r) => r.id)))
    case 'Slider':
      return sanitizeSliderValue(node, existing)
    case 'Select':
      return sanitizeSelectValue(node, existing)
    case 'TextField':
      return existing === undefined || existing === null
        ? ''
        : typeof existing === 'number' || typeof existing === 'string'
          ? existing
          : String(existing)
    default:
      return undefined
  }
}

function populateDefaultNodeValues(node: A2UINode, state: { model: A2UIDataModel }): void {
  if ('bindPath' in node) {
    const existing = getA2UIDataValue(state.model, node.bindPath)
    const normalized = normalizeInitialBoundValue(node, existing)
    if (normalized !== undefined) {
      state.model = setA2UIDataValue(state.model, node.bindPath, normalized)
    }
  }
  if (node.type === 'Stack' || node.type === 'Section') {
    for (const child of node.children) populateDefaultNodeValues(child, state)
  } else if (node.type === 'Tabs') {
    for (const tab of node.items) {
      for (const child of tab.children) populateDefaultNodeValues(child, state)
    }
  }
}

export function buildInitialA2UIDataModel(surface: A2UISurfacePayload): A2UIDataModel {
  const state = { model: clonePlainDataModel(surface.dataModel) }
  populateDefaultNodeValues(surface.root, state)
  return state.model
}

export function evaluateA2UIVisibleWhen(
  rule: A2UIVisibleWhen | undefined,
  model: A2UIDataModel
): boolean {
  if (!rule) return true
  const actual = getA2UIDataValue(model, rule.path)
  if ('equals' in rule) return actual === rule.equals
  if ('in' in rule) return rule.in.some((candidate) => candidate === actual)
  const isTruthy = Array.isArray(actual) ? actual.length > 0 : Boolean(actual)
  return rule.truthy ? isTruthy : !isTruthy
}

function validateTextFieldValue(node: A2UITextFieldNode, raw: unknown): A2UIFieldError | undefined {
  const text = raw === undefined || raw === null ? '' : String(raw).trim()
  if (text.length === 0) {
    return node.required ? { code: 'required' } : undefined
  }
  if (node.inputType === 'number') {
    const num = typeof raw === 'number' ? raw : Number(text)
    if (!Number.isFinite(num)) return { code: 'invalid_number' }
    if (node.min !== undefined && num < node.min) return { code: 'min', min: node.min }
    if (node.max !== undefined && num > node.max) return { code: 'max', max: node.max }
  }
  return undefined
}

function validateSelectNodeValue(node: A2UISelectNode, raw: unknown): A2UIFieldError | undefined {
  const str = typeof raw === 'string' ? raw.trim() : ''
  const isValidOption = str.length > 0 && node.options.some((opt) => opt.value === str)
  if (node.required && !isValidOption) return { code: 'required' }
  return undefined
}

function validateCheckboxGroupValue(
  node: A2UICheckboxGroupNode,
  raw: unknown
): A2UIFieldError | undefined {
  const validItems = sanitizeAllowedStringList(raw, new Set(node.options.map((o) => o.value)))
  return node.required && validItems.length === 0 ? { code: 'required' } : undefined
}

function validateSelectableTableValue(
  node: A2UISelectableTableNode,
  raw: unknown
): A2UIFieldError | undefined {
  const validItems = sanitizeAllowedStringList(raw, new Set(node.rows.map((r) => r.id)))
  if (node.required && validItems.length === 0) return { code: 'required' }
  if (node.maxSelect !== undefined && validItems.length > node.maxSelect) {
    return { code: 'max_select', max: node.maxSelect }
  }
  return undefined
}

function validateInputNode(node: A2UINode, model: A2UIDataModel): A2UIFieldError | undefined {
  if (!('bindPath' in node)) return undefined
  const raw = getA2UIDataValue(model, node.bindPath)
  switch (node.type) {
    case 'TextField':
      return validateTextFieldValue(node, raw)
    case 'Select':
      return validateSelectNodeValue(node, raw)
    case 'CheckboxGroup':
      return validateCheckboxGroupValue(node, raw)
    case 'SelectableTable':
      return validateSelectableTableValue(node, raw)
    default:
      return undefined
  }
}

type EnclosingTabRef = { tabsPathKey: string; tabId: string }

function walkVisibleNodes(
  node: A2UINode,
  model: A2UIDataModel,
  nodeKey: string,
  enclosingTabs: readonly EnclosingTabRef[],
  onVisibleNode: (n: A2UINode, tabs: readonly EnclosingTabRef[]) => void
): void {
  if (!evaluateA2UIVisibleWhen(node.visibleWhen, model)) return
  onVisibleNode(node, enclosingTabs)
  if (node.type === 'Stack' || node.type === 'Section') {
    node.children.forEach((child, idx) =>
      walkVisibleNodes(child, model, `${nodeKey}.${idx}`, enclosingTabs, onVisibleNode)
    )
  } else if (node.type === 'Tabs') {
    node.items.forEach((tab) => {
      const nextTabs = [...enclosingTabs, { tabsPathKey: nodeKey, tabId: tab.id }]
      tab.children.forEach((child, idx) =>
        walkVisibleNodes(child, model, `${nodeKey}.${tab.id}.${idx}`, nextTabs, onVisibleNode)
      )
    })
  }
}

export function validateVisibleA2UISurface(
  surface: A2UISurfacePayload,
  model: A2UIDataModel
): A2UIValidationOutcome {
  const errorsByPath: Record<string, A2UIFieldError> = {}
  let firstInvalidTabChain: readonly EnclosingTabRef[] | undefined
  walkVisibleNodes(surface.root, model, 'root', [], (node, tabChain) => {
    if (!('bindPath' in node)) return
    const err = validateInputNode(node, model)
    if (!err) return
    errorsByPath[node.bindPath] = err
    if (!firstInvalidTabChain && tabChain.length > 0) firstInvalidTabChain = tabChain
  })
  const firstInvalidTabs = firstInvalidTabChain
    ? Object.fromEntries(firstInvalidTabChain.map((t) => [t.tabsPathKey, t.tabId]))
    : undefined
  const leafTab = firstInvalidTabChain?.at(-1)
  return {
    valid: Object.keys(errorsByPath).length === 0,
    errorsByPath,
    ...(leafTab ? { firstInvalidTab: leafTab } : {}),
    ...(firstInvalidTabs ? { firstInvalidTabs } : {})
  }
}

export function hasVisibleA2UIButtons(surface: A2UISurfacePayload, model: A2UIDataModel): boolean {
  let found = false
  walkVisibleNodes(surface.root, model, 'root', [], (node) => {
    if (node.type === 'Button') found = true
  })
  return found
}

function optionLabelsFor(
  options: readonly A2UISelectOption[],
  selectedValues: readonly unknown[]
): string {
  const byVal = new Map(options.map((opt) => [opt.value, opt.label]))
  const labels = selectedValues.map((val) => byVal.get(String(val)) ?? String(val))
  return labels.length > 0 ? labels.join(', ').slice(0, MAX_TEXT_LENGTH) : '—'
}

function normalizeNumberFieldValue(raw: unknown): A2UIDataValue {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (trimmed.length === 0) return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : trimmed
}

function formatVisibleNodeValue(node: A2UINode, raw: unknown): A2UIDataValue {
  switch (node.type) {
    case 'TextField':
      return node.inputType === 'number'
        ? normalizeNumberFieldValue(raw)
        : typeof raw === 'string' || typeof raw === 'number'
          ? String(raw)
          : ''
    case 'CheckboxGroup':
      return sanitizeAllowedStringList(raw, new Set(node.options.map((o) => o.value)))
    case 'SelectableTable':
      return sanitizeAllowedStringList(raw, new Set(node.rows.map((r) => r.id)))
    case 'Select':
      return typeof raw === 'string' && node.options.some((opt) => opt.value === raw) ? raw : ''
    case 'Switch':
      return Boolean(raw)
    case 'Slider':
      return sanitizeSliderValue(node, raw)
    default:
      return ''
  }
}

function formatReceiptValueForNode(node: A2UINode, value: A2UIDataValue): string {
  if (node.type === 'Select') {
    return optionLabelsFor(node.options, value ? [value] : [])
  }
  if (node.type === 'CheckboxGroup') {
    return optionLabelsFor(node.options, Array.isArray(value) ? value : [])
  }
  if (node.type === 'Slider') {
    return node.unit ? `${String(value)} ${node.unit}` : String(value)
  }
  if (Array.isArray(value)) {
    return value.length > 0 ? value.join(', ').slice(0, MAX_TEXT_LENGTH) : '—'
  }
  if (value === null || value === '') return '—'
  return String(value).slice(0, MAX_TEXT_LENGTH)
}

export function buildA2UISubmissionPayload(
  surface: A2UISurfacePayload,
  draftModel: A2UIDataModel
): { dataModel: A2UIDataModel; summaryEntries: A2UIReceiptEntry[] } {
  let pruned: A2UIDataModel = {}
  const summaryEntries: A2UIReceiptEntry[] = []
  walkVisibleNodes(surface.root, draftModel, 'root', [], (node) => {
    if (!('bindPath' in node)) return
    const normalized = formatVisibleNodeValue(node, getA2UIDataValue(draftModel, node.bindPath))
    pruned = setA2UIDataValue(pruned, node.bindPath, normalized)
    const label = 'label' in node ? node.label : (node.title ?? node.bindPath)
    summaryEntries.push({
      path: node.bindPath,
      label,
      value: formatReceiptValueForNode(node, normalized)
    })
  })
  return { dataModel: pruned, summaryEntries }
}

function sanitizePlainPreview(value: unknown, maxLen = 180): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/<[^>]*>/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, maxLen)
}

export function summarizeDegradedA2UIPayload(raw: unknown): {
  title: string
  lines: string[]
} {
  if (!isRecord(raw)) return { title: chatCopy.interactiveFormNeeded, lines: [] }
  const title = sanitizePlainPreview(raw.title, 120) || chatCopy.interactiveFormNeeded
  const lines: string[] = []
  const desc = sanitizePlainPreview(raw.description, 240)
  if (desc) lines.push(desc)
  const queue: unknown[] = isRecord(raw.root) ? [raw.root] : []
  while (queue.length > 0 && lines.length < 12) {
    const current = queue.shift()
    if (!isRecord(current)) continue
    const label =
      sanitizePlainPreview(current.label, 100) ||
      sanitizePlainPreview(current.title, 100) ||
      sanitizePlainPreview(current.text, 140)
    if (label && label !== title && !lines.includes(label)) lines.push(`• ${label}`)
    if (Array.isArray(current.children)) queue.push(...current.children.slice(0, 16))
    if (Array.isArray(current.items)) queue.push(...current.items.slice(0, 8))
  }
  return { title, lines }
}

/** Validates a2ui_receipt tool details in the renderer without loading Zod at startup. */
export function parseA2UIReceiptDetails(raw: unknown): A2UIReceiptDetails | undefined {
  return parseA2UIReceiptDetailsStrict(raw)
}

export function a2uiReceiptFromToolResult(result: unknown): A2UIReceiptDetails | undefined {
  if (!isRecord(result)) return undefined
  return parseA2UIReceiptDetails(result.details ?? result)
}

export type A2UISurfaceDraftState = {
  requestId: string
  dataModel: A2UIDataModel
  errorsByPath: Record<string, A2UIFieldError>
  activeTabsByKey: Record<string, string>
  hasSubmittedAttempt: boolean
}

export function createA2UISurfaceDraft(
  requestId: string,
  surface: A2UISurfacePayload
): A2UISurfaceDraftState {
  return {
    requestId,
    dataModel: buildInitialA2UIDataModel(surface),
    errorsByPath: {},
    activeTabsByKey: {},
    hasSubmittedAttempt: false
  }
}

export function resolveA2UIDraftForRequest(
  requestId: string,
  surface: A2UISurfacePayload,
  currentDraft: A2UISurfaceDraftState | null | undefined
): A2UISurfaceDraftState {
  return currentDraft?.requestId === requestId
    ? currentDraft
    : createA2UISurfaceDraft(requestId, surface)
}

export function reduceA2UIDataChange(
  draft: A2UISurfaceDraftState,
  surface: A2UISurfacePayload,
  bindPath: string,
  value: A2UIDataValue
): A2UISurfaceDraftState {
  const nextModel = setA2UIDataValue(draft.dataModel, bindPath, value)
  if (!draft.hasSubmittedAttempt && !(bindPath in draft.errorsByPath)) {
    return { ...draft, dataModel: nextModel }
  }
  const outcome = validateVisibleA2UISurface(surface, nextModel)
  return {
    ...draft,
    dataModel: nextModel,
    errorsByPath: outcome.errorsByPath
  }
}

export function reduceA2UITabChange(
  draft: A2UISurfaceDraftState,
  tabsPathKey: string,
  tabId: string
): A2UISurfaceDraftState {
  return {
    ...draft,
    activeTabsByKey: {
      ...draft.activeTabsByKey,
      [tabsPathKey]: tabId
    }
  }
}

export type A2UIButtonActionEvaluation =
  | { kind: 'cancel' }
  | { kind: 'invalid'; nextDraft: A2UISurfaceDraftState }
  | {
      kind: 'submit'
      actionId: string
      actionLabel: string
      dataModel: A2UIDataModel
      summaryEntries: A2UIReceiptEntry[]
    }

export function evaluateA2UIButtonAction(
  draft: A2UISurfaceDraftState,
  surface: A2UISurfacePayload,
  button: Pick<Extract<A2UINode, { type: 'Button' }>, 'actionId' | 'label' | 'requiresValid'>
): A2UIButtonActionEvaluation {
  if (button.actionId === 'cancel') {
    return { kind: 'cancel' }
  }
  if (button.requiresValid !== false) {
    const outcome = validateVisibleA2UISurface(surface, draft.dataModel)
    if (!outcome.valid) {
      return {
        kind: 'invalid',
        nextDraft: {
          ...draft,
          hasSubmittedAttempt: true,
          errorsByPath: outcome.errorsByPath,
          activeTabsByKey: outcome.firstInvalidTabs
            ? { ...draft.activeTabsByKey, ...outcome.firstInvalidTabs }
            : draft.activeTabsByKey
        }
      }
    }
  }
  const submission = buildA2UISubmissionPayload(surface, draft.dataModel)
  return {
    kind: 'submit',
    actionId: button.actionId,
    actionLabel: button.label,
    dataModel: submission.dataModel,
    summaryEntries: submission.summaryEntries
  }
}
