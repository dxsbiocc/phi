import type {
  A2UIDataModel,
  A2UIDataValue,
  A2UINode,
  A2UIReceiptDetails,
  A2UIReceiptEntry,
  A2UISurfacePayload
} from '../../../../../shared/a2uiTypes'
import { isRecord } from '../../../../../shared/guards'
import {
  evaluateCompiledChain,
  getCachedNodeAllowedSet,
  getCompiledA2UIRootPlan,
  isA2UIVisibilityTriggerPath,
  normalizeDraftNumberFieldsFast,
  readCompiledControlValue,
  type CompiledA2UIRootPlan,
  type CompiledBoundControl
} from '../../../../../shared/kernel-protocol/a2ui-compiled-plan'
import {
  parseA2UIReceiptDetailsStrict,
  parseA2UISurfacePayload
} from '../../../../../shared/kernel-protocol/a2ui-runtime-validation'
import {
  a2uiFieldErrorsEqual,
  buildA2UISubmissionPayload,
  buildA2UISubmissionPayloadWithEffectiveModel,
  buildInitialA2UIDataModel,
  hasReachableA2UISubmitButton,
  isA2UINodeRenderable,
  resolveA2UIFooterSubmitState,
  resolveA2UIFooterSubmitStateWithEffectiveModel,
  sanitizeA2UISliderValue,
  sanitizeAllowedA2UIStringList,
  sanitizeSelectA2UIValue,
  tryBuildValidA2UISubmissionFast,
  validateCompiledA2UIControl,
  validateVisibleA2UISurface,
  validateVisibleA2UISurfaceWithEffectiveModel,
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
import { sortA2UISelectableRows } from './a2uiTableSort'
import { chatCopy } from './chatCopy'

export {
  a2uiFieldErrorsEqual,
  buildA2UISubmissionPayload,
  buildA2UISubmissionPayloadWithEffectiveModel,
  buildInitialA2UIDataModel,
  getCachedNodeAllowedSet,
  getCompiledA2UIRootPlan,
  hasReachableA2UISubmitButton,
  isA2UINodeRenderable,
  isA2UIVisibilityTriggerPath,
  readCompiledControlValue,
  resolveA2UIFooterSubmitState,
  resolveA2UIFooterSubmitStateWithEffectiveModel,
  resolveVisibleA2UIDataModel,
  sanitizeAllowedA2UIStringList,
  sanitizeSelectA2UIValue,
  sortA2UISelectableRows,
  summarizeDegradedA2UIPayload,
  validateVisibleA2UISurface,
  validateVisibleA2UISurfaceWithEffectiveModel,
  type A2UIFieldError,
  type A2UIFooterSubmitState,
  type A2UIValidationOutcome,
  type CompiledA2UIRootPlan
}
export const evaluateA2UIVisibleWhen = evaluateA2UIVisibleWhenRule
export const getA2UIDataValue = getA2UIValueAtPath
export const setA2UIDataValue = setA2UIValueAtPath
export const sanitizeSliderValue = sanitizeA2UISliderValue

export const EMPTY_A2UI_ERRORS: Record<string, A2UIFieldError> = Object.freeze({})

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

export type A2UITableSortState = {
  key: string | null
  direction: 'asc' | 'desc'
}

/** Plane 1 & 2: Domain Form Data + Validation Feedback State (strictly free of view layout state). */
export type A2UISurfaceFormState = {
  requestId: string
  dataModel: A2UIDataModel
  errorsByPath: Record<string, A2UIFieldError>
  hasSubmittedAttempt: boolean
}

/** Plane 3: Ephemeral UI Presentation View State (active tabs, expanded sections, table column sorts). */
export type A2UISurfaceViewState = {
  requestId: string
  activeTabsByKey: Record<string, string>
  expandedSectionsByKey: Record<string, boolean>
  tableSortByKey: Record<string, A2UITableSortState>
}

export type A2UISurfaceDraftState = A2UISurfaceFormState & {
  activeTabsByKey: Record<string, string>
  expandedSectionsByKey: Record<string, boolean>
  tableSortByKey?: Record<string, A2UITableSortState>
}

export function createA2UISurfaceFormState(
  requestId: string,
  surface: A2UISurfacePayload
): A2UISurfaceFormState {
  return {
    requestId,
    dataModel: buildInitialA2UIDataModel(surface),
    errorsByPath: EMPTY_A2UI_ERRORS,
    hasSubmittedAttempt: false
  }
}

export function createA2UISurfaceViewState(requestId: string): A2UISurfaceViewState {
  return {
    requestId,
    activeTabsByKey: {},
    expandedSectionsByKey: {},
    tableSortByKey: {}
  }
}

export function resolveA2UIFormStateForRequest(
  requestId: string,
  surface: A2UISurfacePayload,
  current: A2UISurfaceFormState | null | undefined
): A2UISurfaceFormState {
  return current?.requestId === requestId ? current : createA2UISurfaceFormState(requestId, surface)
}

export function resolveA2UIViewStateForRequest(
  requestId: string,
  current: A2UISurfaceViewState | null | undefined
): A2UISurfaceViewState {
  return current?.requestId === requestId ? current : createA2UISurfaceViewState(requestId)
}

export function splitA2UISurfaceDraft(draft: A2UISurfaceDraftState): {
  formState: A2UISurfaceFormState
  viewState: A2UISurfaceViewState
} {
  return {
    formState: {
      requestId: draft.requestId,
      dataModel: draft.dataModel,
      errorsByPath: draft.errorsByPath,
      hasSubmittedAttempt: draft.hasSubmittedAttempt
    },
    viewState: {
      requestId: draft.requestId,
      activeTabsByKey: draft.activeTabsByKey,
      expandedSectionsByKey: draft.expandedSectionsByKey,
      tableSortByKey: draft.tableSortByKey ?? {}
    }
  }
}

export function combineA2UISurfaceDraft(
  formState: A2UISurfaceFormState,
  viewState: A2UISurfaceViewState
): A2UISurfaceDraftState {
  return {
    requestId: formState.requestId,
    dataModel: formState.dataModel,
    errorsByPath: formState.errorsByPath,
    hasSubmittedAttempt: formState.hasSubmittedAttempt,
    activeTabsByKey: viewState.activeTabsByKey,
    expandedSectionsByKey: viewState.expandedSectionsByKey,
    tableSortByKey: viewState.tableSortByKey
  }
}

export function createA2UISurfaceDraft(
  requestId: string,
  surface: A2UISurfacePayload
): A2UISurfaceDraftState {
  return combineA2UISurfaceDraft(
    createA2UISurfaceFormState(requestId, surface),
    createA2UISurfaceViewState(requestId)
  )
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

function updateSinglePathError(
  prevErrors: Record<string, A2UIFieldError>,
  bindPath: string,
  nextErr: A2UIFieldError | undefined
): Record<string, A2UIFieldError> {
  if (prevErrors === EMPTY_A2UI_ERRORS) {
    return nextErr === undefined ? EMPTY_A2UI_ERRORS : { [bindPath]: nextErr }
  }
  const prevErr = Object.hasOwn(prevErrors, bindPath) ? prevErrors[bindPath] : undefined
  if (a2uiFieldErrorsEqual(prevErr, nextErr)) return prevErrors
  if (nextErr !== undefined) return { ...prevErrors, [bindPath]: nextErr }
  const copy = { ...prevErrors }
  delete copy[bindPath]
  return Object.keys(copy).length === 0 ? EMPTY_A2UI_ERRORS : copy
}

function computeSingleNonTriggerError(
  ctrl: CompiledBoundControl,
  value: A2UIDataValue,
  nextModel: A2UIDataModel,
  numberFields: readonly CompiledBoundControl[]
): A2UIFieldError | undefined {
  if (ctrl.visibilityChain.length > 0) {
    const evalModel =
      numberFields.length > 0 ? normalizeDraftNumberFieldsFast(nextModel, numberFields) : nextModel
    if (!evaluateCompiledChain(ctrl.visibilityChain, evalModel)) return undefined
  }
  return validateCompiledA2UIControl(ctrl, value)
}

export function reduceA2UIFormDataChange(
  formState: A2UISurfaceFormState,
  surface: A2UISurfacePayload,
  bindPath: string,
  value: A2UIDataValue
): A2UISurfaceFormState {
  const plan = getCompiledA2UIRootPlan(surface.root)
  const ctrl = plan.controlLookup[bindPath]
  const nextModel = ctrl
    ? ctrl.setValue(formState.dataModel, value)
    : setA2UIDataValue(formState.dataModel, bindPath, value)
  if (nextModel === formState.dataModel) return formState
  if (
    !formState.hasSubmittedAttempt &&
    (formState.errorsByPath === EMPTY_A2UI_ERRORS ||
      !Object.hasOwn(formState.errorsByPath, bindPath))
  ) {
    return { ...formState, dataModel: nextModel }
  }
  if (ctrl && !ctrl.isVisibilityTrigger) {
    const nextErr = computeSingleNonTriggerError(ctrl, value, nextModel, plan.numberTextFields)
    return {
      ...formState,
      dataModel: nextModel,
      errorsByPath: updateSinglePathError(formState.errorsByPath, bindPath, nextErr)
    }
  }
  const outcome = validateVisibleA2UISurface(surface, nextModel)
  return {
    ...formState,
    dataModel: nextModel,
    errorsByPath: outcome.valid ? EMPTY_A2UI_ERRORS : outcome.errorsByPath
  }
}

export function reduceA2UIViewTabChange(
  viewState: A2UISurfaceViewState,
  tabsPathKey: string,
  tabId: string
): A2UISurfaceViewState {
  if (viewState.activeTabsByKey[tabsPathKey] === tabId) return viewState
  return {
    ...viewState,
    activeTabsByKey: {
      ...viewState.activeTabsByKey,
      [tabsPathKey]: tabId
    }
  }
}

export function reduceA2UIViewSectionToggle(
  viewState: A2UISurfaceViewState,
  sectionKey: string,
  expanded: boolean
): A2UISurfaceViewState {
  if (viewState.expandedSectionsByKey[sectionKey] === expanded) return viewState
  return {
    ...viewState,
    expandedSectionsByKey: {
      ...viewState.expandedSectionsByKey,
      [sectionKey]: expanded
    }
  }
}

export function reduceA2UIViewTableSort(
  viewState: A2UISurfaceViewState,
  tableKey: string,
  columnKey: string
): A2UISurfaceViewState {
  const prev = viewState.tableSortByKey[tableKey]
  const nextSort: A2UITableSortState =
    prev?.key === columnKey
      ? { key: columnKey, direction: prev.direction === 'asc' ? 'desc' : 'asc' }
      : { key: columnKey, direction: 'asc' }
  return {
    ...viewState,
    tableSortByKey: {
      ...viewState.tableSortByKey,
      [tableKey]: nextSort
    }
  }
}

export function applyA2UIInvalidFocusToViewState(
  viewState: A2UISurfaceViewState,
  outcome: A2UIValidationOutcome
): A2UISurfaceViewState {
  if (!outcome.firstInvalidTabs && !outcome.firstInvalidSections) return viewState
  return {
    ...viewState,
    activeTabsByKey: outcome.firstInvalidTabs
      ? { ...viewState.activeTabsByKey, ...outcome.firstInvalidTabs }
      : viewState.activeTabsByKey,
    expandedSectionsByKey: outcome.firstInvalidSections
      ? { ...viewState.expandedSectionsByKey, ...outcome.firstInvalidSections }
      : viewState.expandedSectionsByKey
  }
}

export function reduceA2UIDataChange(
  draft: A2UISurfaceDraftState,
  surface: A2UISurfacePayload,
  bindPath: string,
  value: A2UIDataValue
): A2UISurfaceDraftState {
  const nextForm = reduceA2UIFormDataChange(draft, surface, bindPath, value)
  if (nextForm === draft) return draft
  return {
    ...draft,
    dataModel: nextForm.dataModel,
    errorsByPath: nextForm.errorsByPath,
    hasSubmittedAttempt: nextForm.hasSubmittedAttempt
  }
}

export function reduceA2UITabChange(
  draft: A2UISurfaceDraftState,
  tabsPathKey: string,
  tabId: string
): A2UISurfaceDraftState {
  if (draft.activeTabsByKey[tabsPathKey] === tabId) return draft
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
  if (draft.expandedSectionsByKey[sectionKey] === expanded) return draft
  return {
    ...draft,
    expandedSectionsByKey: {
      ...draft.expandedSectionsByKey,
      [sectionKey]: expanded
    }
  }
}

export type A2UIFormButtonActionEvaluation =
  | { kind: 'cancel' }
  | {
      kind: 'invalid'
      nextFormState: A2UISurfaceFormState
      nextViewState: A2UISurfaceViewState
    }
  | {
      kind: 'submit'
      actionId: string
      actionLabel: string
      dataModel: A2UIDataModel
      summaryEntries: A2UIReceiptEntry[]
    }

export function evaluateA2UIFormButtonAction(
  formState: A2UISurfaceFormState,
  viewState: A2UISurfaceViewState,
  surface: A2UISurfacePayload,
  button: Pick<Extract<A2UINode, { type: 'Button' }>, 'actionId' | 'label' | 'requiresValid'>
): A2UIFormButtonActionEvaluation {
  if (button.actionId === 'cancel') return { kind: 'cancel' }
  const requiresValid = button.requiresValid !== false
  const fast = tryBuildValidA2UISubmissionFast(surface, formState.dataModel, requiresValid)
  if (fast !== null) {
    return {
      kind: 'submit',
      actionId: button.actionId,
      actionLabel: button.label,
      dataModel: fast.dataModel,
      summaryEntries: fast.summaryEntries
    }
  }
  const plan = getCompiledA2UIRootPlan(surface.root)
  const effectiveModel =
    !plan.hasAnyVisibleWhen && plan.numberTextFields.length === 0
      ? formState.dataModel
      : resolveVisibleA2UIDataModel(surface.root, formState.dataModel)
  if (requiresValid) {
    const outcome = validateVisibleA2UISurfaceWithEffectiveModel(plan, effectiveModel)
    if (!outcome.valid) {
      return {
        kind: 'invalid',
        nextFormState: {
          ...formState,
          hasSubmittedAttempt: true,
          errorsByPath: outcome.errorsByPath
        },
        nextViewState: applyA2UIInvalidFocusToViewState(viewState, outcome)
      }
    }
  }
  const submission = buildA2UISubmissionPayloadWithEffectiveModel(plan, effectiveModel)
  return {
    kind: 'submit',
    actionId: button.actionId,
    actionLabel: button.label,
    dataModel: submission.dataModel,
    summaryEntries: submission.summaryEntries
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
  const { formState, viewState } = splitA2UISurfaceDraft(draft)
  const outcome = evaluateA2UIFormButtonAction(formState, viewState, surface, button)
  if (outcome.kind === 'invalid') {
    return {
      kind: 'invalid',
      nextDraft: combineA2UISurfaceDraft(outcome.nextFormState, outcome.nextViewState)
    }
  }
  return outcome
}
