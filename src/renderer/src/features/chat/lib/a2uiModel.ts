import type {
  A2UIDataModel,
  A2UIDataValue,
  A2UINode,
  A2UIReceiptDetails,
  A2UIReceiptEntry,
  A2UISurfacePayload,
  A2UITableRow
} from '../../../../../shared/a2uiTypes'
import { isRecord } from '../../../../../shared/guards'
import {
  parseA2UIReceiptDetailsStrict,
  parseA2UISurfacePayload
} from '../../../../../shared/kernel-protocol/a2ui-runtime-validation'
import {
  buildA2UISubmissionPayload,
  buildInitialA2UIDataModel,
  hasReachableA2UISubmitButton,
  isA2UINodeRenderable,
  resolveA2UIFooterSubmitState,
  resolveA2UIFooterSubmitStateWithEffectiveModel,
  sanitizeA2UISliderValue,
  sanitizeAllowedA2UIStringList,
  sanitizeSelectA2UIValue,
  validateVisibleA2UISurface,
  type A2UIFieldError,
  type A2UIFooterSubmitState,
  type A2UIValidationOutcome
} from '../../../../../shared/kernel-protocol/a2ui-submission'
import {
  evaluateA2UIVisibleWhenRule,
  getA2UIValueAtPath,
  resolveVisibleA2UIDataModel,
  setA2UIValueAtPath
} from '../../../../../shared/kernel-protocol/a2ui-visibility'
import { summarizeDegradedA2UIPayload } from './a2uiDraftCache'
import { chatCopy } from './chatCopy'

export {
  buildA2UISubmissionPayload,
  buildInitialA2UIDataModel,
  hasReachableA2UISubmitButton,
  isA2UINodeRenderable,
  resolveA2UIFooterSubmitState,
  resolveA2UIFooterSubmitStateWithEffectiveModel,
  resolveVisibleA2UIDataModel,
  sanitizeAllowedA2UIStringList,
  sanitizeSelectA2UIValue,
  summarizeDegradedA2UIPayload,
  validateVisibleA2UISurface,
  type A2UIFieldError,
  type A2UIFooterSubmitState,
  type A2UIValidationOutcome
}
export const evaluateA2UIVisibleWhen = evaluateA2UIVisibleWhenRule
export const getA2UIDataValue = getA2UIValueAtPath
export const setA2UIDataValue = setA2UIValueAtPath
export const sanitizeSliderValue = sanitizeA2UISliderValue

export type A2UIReceiptStatus = 'cancelled' | 'fallback' | 'submitted'

export function classifyA2UIReceiptStatus(receipt: A2UIReceiptDetails): A2UIReceiptStatus {
  if (receipt.cancelled) return 'cancelled'
  if (receipt.fallbackText || receipt.actionId === 'fallback_submit') return 'fallback'
  return 'submitted'
}

export function formatA2UIReceiptStatusLabel(receipt: A2UIReceiptDetails): string {
  const status = classifyA2UIReceiptStatus(receipt)
  if (status === 'cancelled') return chatCopy.a2uiReceiptCancelled
  return status === 'fallback' ? chatCopy.a2uiReceiptFallback : chatCopy.a2uiReceiptSubmitted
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

const SORTABLE_NUMERIC_STRING_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu

function parseSortableTableNumber(value: string | number | boolean): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    return Object.is(value, -0) ? 0 : value
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!SORTABLE_NUMERIC_STRING_RE.test(trimmed)) return null
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed)) return null
  return Object.is(parsed, -0) ? 0 : parsed
}

function compareNonNullA2UITableValues(
  leftVal: string | number | boolean,
  rightVal: string | number | boolean,
  collator: Intl.Collator
): number {
  const leftNum = parseSortableTableNumber(leftVal)
  const rightNum = parseSortableTableNumber(rightVal)
  if (leftNum !== null || rightNum !== null) {
    if (leftNum === null) return 1
    if (rightNum === null) return -1
    if (leftNum !== rightNum) return leftNum < rightNum ? -1 : 1
    if (typeof leftVal !== typeof rightVal) return typeof leftVal === 'number' ? -1 : 1
    return 0
  }
  if (typeof leftVal === 'boolean' || typeof rightVal === 'boolean') {
    if (typeof leftVal !== 'boolean') return 1
    if (typeof rightVal !== 'boolean') return -1
    return leftVal === rightVal ? 0 : leftVal ? 1 : -1
  }
  return collator.compare(String(leftVal), String(rightVal))
}

export function sortA2UISelectableRows(
  rows: readonly A2UITableRow[],
  key: string,
  direction: 'asc' | 'desc',
  locale?: string
): A2UITableRow[] {
  const collator = new Intl.Collator(locale, {
    numeric: true,
    sensitivity: 'base'
  })
  return [...rows].sort((left, right) => {
    const leftVal = left[key]
    const rightVal = right[key]
    if (leftVal === null || leftVal === undefined) {
      return rightVal === null || rightVal === undefined ? 0 : 1
    }
    if (rightVal === null || rightVal === undefined) return -1
    const cmp = compareNonNullA2UITableValues(leftVal, rightVal, collator)
    return direction === 'asc' ? cmp : -cmp
  })
}
