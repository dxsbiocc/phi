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
  A2UITextFieldNode
} from '../../../../../shared/a2uiTypes'
import { isRecord } from '../../../../../shared/guards'
import {
  A2UI_MAX_USER_INPUT_LENGTH,
  isSafeA2UIDecimalString
} from '../../../../../shared/kernel-protocol/a2ui-guards'
import {
  parseA2UIReceiptDetailsStrict,
  parseA2UISurfacePayload
} from '../../../../../shared/kernel-protocol/a2ui-runtime-validation'
import {
  clonePlainA2UIDataModel,
  evaluateA2UIVisibleWhenRule,
  getA2UIValueAtPath,
  resolveVisibleA2UIDataModel,
  setA2UIValueAtPath
} from '../../../../../shared/kernel-protocol/a2ui-visibility'
import { chatCopy } from './chatCopy'

export { resolveVisibleA2UIDataModel }
export const evaluateA2UIVisibleWhen = evaluateA2UIVisibleWhenRule
export const getA2UIDataValue = getA2UIValueAtPath
export const setA2UIDataValue = setA2UIValueAtPath

export type A2UIFieldError =
  | { code: 'required' }
  | { code: 'invalid_number' }
  | { code: 'min'; min: number }
  | { code: 'max'; max: number }
  | { code: 'max_length'; max: number }
  | { code: 'max_select'; max: number }

export type A2UIValidationOutcome = {
  valid: boolean
  errorsByPath: Record<string, A2UIFieldError>
  firstInvalidTab?: { tabsPathKey: string; tabId: string }
  firstInvalidTabs?: Record<string, string>
  firstInvalidSections?: Record<string, boolean>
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
    case 'max_length':
      return chatCopy.a2uiTextMaxLengthValue(error.max)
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

function canonicalizeZero(num: number): number {
  return Object.is(num, -0) ? 0 : num
}

function sanitizeSelectValue(node: A2UISelectNode, existing: unknown): string {
  if (typeof existing === 'string' && node.options.some((opt) => opt.value === existing)) {
    return existing
  }
  return ''
}

function sanitizeAllowedStringList(
  existing: unknown,
  allowed: ReadonlySet<string>,
  maxSelect?: number
): string[] {
  if (!Array.isArray(existing)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of existing) {
    const str = String(item)
    if (allowed.has(str) && !seen.has(str)) {
      seen.add(str)
      result.push(str)
      if (maxSelect !== undefined && result.length >= maxSelect) break
    }
  }
  return result
}

function stepDecimalPlaces(step: number): number {
  const text = String(step).toLowerCase()
  const expIdx = text.indexOf('e-')
  if (expIdx >= 0) {
    const mantissa = text.slice(0, expIdx)
    const dotIdx = mantissa.indexOf('.')
    const mantissaFrac = dotIdx >= 0 ? mantissa.length - dotIdx - 1 : 0
    const expVal = Number(text.slice(expIdx + 2)) || 0
    return Math.min(12, Math.max(0, expVal + mantissaFrac))
  }
  const dotIdx = text.indexOf('.')
  return dotIdx >= 0 ? Math.min(12, text.length - dotIdx - 1) : 0
}

function parseExplicitNumericInput(existing: unknown): number | null {
  if (typeof existing === 'number') {
    return Number.isFinite(existing) ? canonicalizeZero(existing) : null
  }
  if (typeof existing === 'string' && isSafeA2UIDecimalString(existing)) {
    const parsed = Number(existing.trim())
    return Number.isFinite(parsed) ? canonicalizeZero(parsed) : null
  }
  return null
}

export function sanitizeSliderValue(node: A2UISliderNode, existing: unknown): number {
  const num = parseExplicitNumericInput(existing)
  if (num === null) return canonicalizeZero(node.min)
  const clamped = Math.min(node.max, Math.max(node.min, num))
  const ticks = node.step > 0 ? (clamped - node.min) / node.step : Number.NaN
  const stepped =
    Number.isFinite(ticks) && Math.abs(ticks) <= Number.MAX_SAFE_INTEGER
      ? node.min + Math.round(ticks) * node.step
      : clamped
  const bounded = Number.isFinite(stepped)
    ? Math.min(node.max, Math.max(node.min, stepped))
    : clamped
  const decimals = Math.max(stepDecimalPlaces(node.step), stepDecimalPlaces(node.min))
  const rounded =
    decimals > 0 && Math.abs(bounded) < 1e15 ? Number(bounded.toFixed(decimals)) : bounded
  return canonicalizeZero(rounded)
}

function normalizeInitialTextFieldValue(
  node: A2UITextFieldNode,
  existing: unknown
): string | number {
  if (existing === undefined || existing === null) return ''
  if (node.inputType === 'number') {
    if (typeof existing === 'number') {
      return Number.isFinite(existing) ? canonicalizeZero(existing) : ''
    }
    if (typeof existing === 'string' && isSafeA2UIDecimalString(existing)) {
      return existing.trim()
    }
    return ''
  }
  if (typeof existing === 'string') {
    return existing.replace(/\0/gu, '').slice(0, A2UI_MAX_USER_INPUT_LENGTH)
  }
  if (typeof existing === 'number' && Number.isFinite(existing)) {
    return String(canonicalizeZero(existing))
  }
  return ''
}

function normalizeInitialBoundValue(node: A2UINode, existing: unknown): A2UIDataValue | undefined {
  switch (node.type) {
    case 'Switch':
      return typeof existing === 'boolean' ? existing : false
    case 'CheckboxGroup':
      return sanitizeAllowedStringList(existing, new Set(node.options.map((o) => o.value)))
    case 'SelectableTable':
      return sanitizeAllowedStringList(
        existing,
        new Set(node.rows.map((r) => r.id)),
        node.maxSelect
      )
    case 'Slider':
      return sanitizeSliderValue(node, existing)
    case 'Select':
      return sanitizeSelectValue(node, existing)
    case 'TextField':
      return normalizeInitialTextFieldValue(node, existing)
    default:
      return undefined
  }
}

function populateDefaultNodeValues(node: A2UINode, state: { model: A2UIDataModel }): void {
  if ('bindPath' in node) {
    const existing = getA2UIValueAtPath(state.model, node.bindPath)
    const normalized = normalizeInitialBoundValue(node, existing)
    if (normalized !== undefined) {
      state.model = setA2UIValueAtPath(state.model, node.bindPath, normalized)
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
  const state = { model: clonePlainA2UIDataModel(surface.dataModel) }
  populateDefaultNodeValues(surface.root, state)
  return state.model
}

function validateTextFieldValue(node: A2UITextFieldNode, raw: unknown): A2UIFieldError | undefined {
  const rawStr = raw === undefined || raw === null ? '' : String(raw)
  if (rawStr.length > A2UI_MAX_USER_INPUT_LENGTH) {
    return { code: 'max_length', max: A2UI_MAX_USER_INPUT_LENGTH }
  }
  const text = rawStr.trim()
  if (text.length === 0) {
    return node.required ? { code: 'required' } : undefined
  }
  if (node.inputType === 'number') {
    const num = parseExplicitNumericInput(raw)
    if (num === null) return { code: 'invalid_number' }
    if (node.min !== undefined && num < node.min) return { code: 'min', min: node.min }
    if (node.max !== undefined && num > node.max) return { code: 'max', max: node.max }
  }
  return undefined
}

function validateSelectNodeValue(node: A2UISelectNode, raw: unknown): A2UIFieldError | undefined {
  const isValidOption =
    typeof raw === 'string' && raw.length > 0 && node.options.some((opt) => opt.value === raw)
  return node.required && !isValidOption ? { code: 'required' } : undefined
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
type WalkAncestors = {
  tabs: readonly EnclosingTabRef[]
  sections: readonly string[]
}

function walkVisibleNodes(
  node: A2UINode,
  effectiveModel: A2UIDataModel,
  nodeKey: string,
  ancestors: WalkAncestors,
  onVisibleNode: (n: A2UINode, anc: WalkAncestors) => void
): void {
  if (!evaluateA2UIVisibleWhen(node.visibleWhen, effectiveModel)) return
  onVisibleNode(node, ancestors)
  if (node.type === 'Stack') {
    node.children.forEach((child, idx) =>
      walkVisibleNodes(child, effectiveModel, `${nodeKey}.${idx}`, ancestors, onVisibleNode)
    )
  } else if (node.type === 'Section') {
    const nextAnc: WalkAncestors = node.collapsible
      ? { ...ancestors, sections: [...ancestors.sections, nodeKey] }
      : ancestors
    node.children.forEach((child, idx) =>
      walkVisibleNodes(child, effectiveModel, `${nodeKey}.${idx}`, nextAnc, onVisibleNode)
    )
  } else if (node.type === 'Tabs') {
    node.items.forEach((tab) => {
      const nextAnc: WalkAncestors = {
        ...ancestors,
        tabs: [...ancestors.tabs, { tabsPathKey: nodeKey, tabId: tab.id }]
      }
      tab.children.forEach((child, idx) =>
        walkVisibleNodes(
          child,
          effectiveModel,
          `${nodeKey}.${tab.id}.${idx}`,
          nextAnc,
          onVisibleNode
        )
      )
    })
  }
}

export function validateVisibleA2UISurface(
  surface: A2UISurfacePayload,
  model: A2UIDataModel
): A2UIValidationOutcome {
  const effectiveModel = resolveVisibleA2UIDataModel(surface.root, model)
  const errorsByPath: Record<string, A2UIFieldError> = {}
  let firstInvalidTabChain: readonly EnclosingTabRef[] | undefined
  const invalidSectionKeys = new Set<string>()
  walkVisibleNodes(
    surface.root,
    effectiveModel,
    'root',
    { tabs: [], sections: [] },
    (node, { tabs, sections }) => {
      if (!('bindPath' in node)) return
      const err = validateInputNode(node, effectiveModel)
      if (!err) return
      errorsByPath[node.bindPath] = err
      if (!firstInvalidTabChain && tabs.length > 0) firstInvalidTabChain = tabs
      for (const secKey of sections) invalidSectionKeys.add(secKey)
    }
  )
  const firstInvalidTabs = firstInvalidTabChain
    ? Object.fromEntries(firstInvalidTabChain.map((t) => [t.tabsPathKey, t.tabId]))
    : undefined
  const firstInvalidSections =
    invalidSectionKeys.size > 0
      ? Object.fromEntries([...invalidSectionKeys].map((k) => [k, true]))
      : undefined
  const leafTab = firstInvalidTabChain?.at(-1)
  return {
    valid: Object.keys(errorsByPath).length === 0,
    errorsByPath,
    ...(leafTab ? { firstInvalidTab: leafTab } : {}),
    ...(firstInvalidTabs ? { firstInvalidTabs } : {}),
    ...(firstInvalidSections ? { firstInvalidSections } : {})
  }
}

/**
 * Checks whether the currently active tab(s) and expanded collapsible section(s)
 * display at least one non-cancel submit Button so the user is never stranded without
 * an actionable submit button on the currently open tab.
 */
export function hasReachableA2UISubmitButton(
  surface: A2UISurfacePayload,
  model: A2UIDataModel,
  activeTabsByKey: Record<string, string> = {},
  expandedSectionsByKey: Record<string, boolean> = {}
): boolean {
  const effectiveModel = resolveVisibleA2UIDataModel(surface.root, model)
  function scanRendered(node: A2UINode, nodeKey: string): boolean {
    if (!evaluateA2UIVisibleWhen(node.visibleWhen, effectiveModel)) return false
    if (node.type === 'Button') return node.actionId !== 'cancel'
    if (node.type === 'Stack') {
      return node.children.some((child, idx) => scanRendered(child, `${nodeKey}.${idx}`))
    }
    if (node.type === 'Section') {
      const isExpanded = expandedSectionsByKey[nodeKey] ?? node.defaultExpanded ?? true
      if (node.collapsible && !isExpanded) return false
      return node.children.some((child, idx) => scanRendered(child, `${nodeKey}.${idx}`))
    }
    if (node.type === 'Tabs') {
      const controlledId = activeTabsByKey[nodeKey]
      const activeTab = node.items.find((item) => item.id === controlledId) ?? node.items[0]
      if (!activeTab) return false
      return activeTab.children.some((child, idx) =>
        scanRendered(child, `${nodeKey}.${activeTab.id}.${idx}`)
      )
    }
    return false
  }
  return scanRendered(surface.root, 'root')
}

export function hasVisibleA2UIButtons(surface: A2UISurfacePayload, model: A2UIDataModel): boolean {
  return hasReachableA2UISubmitButton(surface, model)
}

function optionLabelsFor(
  options: readonly A2UISelectOption[],
  selectedValues: readonly unknown[]
): string {
  const byVal = new Map(options.map((opt) => [opt.value, opt.label]))
  const labels = selectedValues.map((val) => byVal.get(String(val)) ?? String(val))
  return labels.length > 0 ? labels.join(', ').slice(0, A2UI_MAX_USER_INPUT_LENGTH) : '—'
}

function normalizeNumberFieldValue(raw: unknown): A2UIDataValue {
  const parsed = parseExplicitNumericInput(raw)
  if (parsed !== null) return parsed
  const trimmed = typeof raw === 'string' ? raw.replace(/\0/gu, '').trim() : ''
  return trimmed.length === 0 ? null : trimmed.slice(0, A2UI_MAX_USER_INPUT_LENGTH)
}

function sanitizeUserTextValue(raw: unknown): string {
  if (typeof raw !== 'string' && typeof raw !== 'number') return ''
  return String(raw).replace(/\0/gu, '').slice(0, A2UI_MAX_USER_INPUT_LENGTH)
}

function formatVisibleNodeValue(node: A2UINode, raw: unknown): A2UIDataValue {
  switch (node.type) {
    case 'TextField':
      return node.inputType === 'number'
        ? normalizeNumberFieldValue(raw)
        : sanitizeUserTextValue(raw)
    case 'CheckboxGroup':
      return sanitizeAllowedStringList(raw, new Set(node.options.map((o) => o.value)))
    case 'SelectableTable':
      return sanitizeAllowedStringList(raw, new Set(node.rows.map((r) => r.id)), node.maxSelect)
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
  if (node.type === 'Select') return optionLabelsFor(node.options, value ? [value] : [])
  if (node.type === 'CheckboxGroup') {
    return optionLabelsFor(node.options, Array.isArray(value) ? value : [])
  }
  if (node.type === 'Slider') {
    return node.unit ? `${String(value)} ${node.unit}` : String(value)
  }
  if (Array.isArray(value)) {
    return value.length > 0 ? value.join(', ').slice(0, A2UI_MAX_USER_INPUT_LENGTH) : '—'
  }
  if (value === null || value === '') return '—'
  return String(value).replace(/\0/gu, '').slice(0, A2UI_MAX_USER_INPUT_LENGTH)
}

export function buildA2UISubmissionPayload(
  surface: A2UISurfacePayload,
  draftModel: A2UIDataModel
): { dataModel: A2UIDataModel; summaryEntries: A2UIReceiptEntry[] } {
  const effectiveModel = resolveVisibleA2UIDataModel(surface.root, draftModel)
  let pruned: A2UIDataModel = {}
  const summaryEntries: A2UIReceiptEntry[] = []
  walkVisibleNodes(surface.root, effectiveModel, 'root', { tabs: [], sections: [] }, (node) => {
    if (!('bindPath' in node)) return
    const normalized = formatVisibleNodeValue(node, getA2UIDataValue(effectiveModel, node.bindPath))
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

export { summarizeDegradedA2UIPayload } from './a2uiDraftCache'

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
  expandedSectionsByKey: Record<string, boolean>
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
    expandedSectionsByKey: {},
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

export function reduceA2UISectionToggle(
  draft: A2UISurfaceDraftState,
  sectionKey: string,
  expanded: boolean
): A2UISurfaceDraftState {
  return {
    ...draft,
    expandedSectionsByKey: {
      ...draft.expandedSectionsByKey,
      [sectionKey]: expanded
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
            : draft.activeTabsByKey,
          expandedSectionsByKey: outcome.firstInvalidSections
            ? { ...draft.expandedSectionsByKey, ...outcome.firstInvalidSections }
            : draft.expandedSectionsByKey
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
