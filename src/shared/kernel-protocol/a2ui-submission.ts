import {
  evaluateCompiledChain,
  getAtA2UISegments,
  getCompiledA2UIRootPlan,
  readCompiledControlValue,
  setMutableA2UISegments,
  type CompiledA2UIRootPlan,
  type CompiledBoundControl,
  type CompiledButtonDescriptor
} from './a2ui-compiled-plan'
import {
  buildInitialA2UIDataModel,
  canonicalizeA2UIZero,
  parseExplicitA2UINumericInput,
  sanitizeA2UISliderValue,
  sanitizeAllowedA2UIStringList,
  sanitizeSelectA2UIValue
} from './a2ui-defaults'
import {
  A2UI_MAX_USER_INPUT_LENGTH,
  isSafeA2UIDecimalString,
  type A2UIButtonNode,
  type A2UIDataModel,
  type A2UIDataValue,
  type A2UINode,
  type A2UIReceiptEntry,
  type A2UISurfacePayload,
  type A2UITextFieldNode
} from './a2ui-guards'
import {
  cleanA2UIInputText,
  formatCompiledReceiptValue,
  isBlankA2UIString,
  tryBuildValidA2UISubmissionFast,
  validateAndNormalizeCompiledControl,
  verifyAndCanonicalizeA2UIHostSubmission,
  type A2UIHostVerifiedSubmission
} from './a2ui-host-verification'
import { evaluateA2UIVisibleWhenRule, resolveVisibleA2UIDataModel } from './a2ui-visibility'

export {
  buildInitialA2UIDataModel,
  canonicalizeA2UIZero,
  parseExplicitA2UINumericInput,
  sanitizeA2UISliderValue,
  sanitizeAllowedA2UIStringList,
  sanitizeSelectA2UIValue,
  tryBuildValidA2UISubmissionFast,
  verifyAndCanonicalizeA2UIHostSubmission,
  type A2UIHostVerifiedSubmission
}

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

export type A2UIFooterSubmitState = {
  showFooter: boolean
  submitDisabled: boolean
  targetButton?: A2UIButtonNode
}

const ERR_REQUIRED: A2UIFieldError = Object.freeze({ code: 'required' })
const ERR_INVALID_NUMBER: A2UIFieldError = Object.freeze({ code: 'invalid_number' })
const ERR_MAX_USER_LEN: A2UIFieldError = Object.freeze({
  code: 'max_length',
  max: A2UI_MAX_USER_INPUT_LENGTH
})

function validateNumberBounds(
  node: A2UITextFieldNode,
  num: number | null
): A2UIFieldError | undefined {
  if (num === null) return ERR_INVALID_NUMBER
  if (node.min !== undefined && num < node.min) return { code: 'min', min: node.min }
  if (node.max !== undefined && num > node.max) return { code: 'max', max: node.max }
  return undefined
}

function validateTextFieldValue(node: A2UITextFieldNode, raw: unknown): A2UIFieldError | undefined {
  if (node.inputType === 'number') {
    if (typeof raw === 'number') {
      return validateNumberBounds(node, Number.isFinite(raw) ? canonicalizeA2UIZero(raw) : null)
    }
    if (
      typeof raw === 'string' &&
      raw.length <= A2UI_MAX_USER_INPUT_LENGTH &&
      isSafeA2UIDecimalString(raw)
    ) {
      const parsed = Number(raw)
      return validateNumberBounds(
        node,
        Number.isFinite(parsed) ? canonicalizeA2UIZero(parsed) : null
      )
    }
  }
  const rawStr = cleanA2UIInputText(raw)
  if (rawStr.length > A2UI_MAX_USER_INPUT_LENGTH) return ERR_MAX_USER_LEN
  if (isBlankA2UIString(rawStr)) return node.required ? ERR_REQUIRED : undefined
  if (node.inputType === 'number') {
    return validateNumberBounds(node, parseExplicitA2UINumericInput(rawStr))
  }
  return undefined
}

function validateSelectableTableControl(
  node: Extract<A2UINode, { type: 'SelectableTable' }>,
  allowedSet: ReadonlySet<string>,
  raw: unknown
): A2UIFieldError | undefined {
  if (!node.required && node.maxSelect === undefined) return undefined
  const cap = node.maxSelect !== undefined ? node.maxSelect + 1 : undefined
  const valid = sanitizeAllowedA2UIStringList(raw, allowedSet, cap)
  if (node.required && valid.length === 0) return ERR_REQUIRED
  if (node.maxSelect !== undefined && valid.length > node.maxSelect) {
    return { code: 'max_select', max: node.maxSelect }
  }
  return undefined
}

export function validateCompiledA2UIControl(
  ctrl: CompiledBoundControl,
  raw: unknown
): A2UIFieldError | undefined {
  const { node } = ctrl
  switch (node.type) {
    case 'TextField':
      return validateTextFieldValue(node, raw)
    case 'Select':
      return node.required &&
        !(typeof raw === 'string' && raw.length > 0 && ctrl.allowedSet!.has(raw))
        ? ERR_REQUIRED
        : undefined
    case 'CheckboxGroup':
      return node.required && sanitizeAllowedA2UIStringList(raw, ctrl.allowedSet!, 1).length === 0
        ? ERR_REQUIRED
        : undefined
    case 'SelectableTable':
      return validateSelectableTableControl(node, ctrl.allowedSet!, raw)
    default:
      return undefined
  }
}

export function a2uiFieldErrorsEqual(
  left: A2UIFieldError | undefined,
  right: A2UIFieldError | undefined
): boolean {
  if (left === right) return true
  if (!left || !right || left.code !== right.code) return false
  if ('min' in left && 'min' in right) return left.min === right.min
  if ('max' in left && 'max' in right) return left.max === right.max
  return true
}

function buildInvalidValidationOutcome(
  errorsByPath: Record<string, A2UIFieldError>,
  firstInvalidCtrl: CompiledBoundControl | undefined,
  invalidSectionKeys: ReadonlySet<string> | undefined
): A2UIValidationOutcome {
  const firstInvalidTabs = firstInvalidCtrl?.enclosingTabsRecord
  const leafTab = firstInvalidCtrl?.leafTab
  const firstInvalidSections = invalidSectionKeys
    ? Object.fromEntries([...invalidSectionKeys].map((k) => [k, true]))
    : undefined
  return {
    valid: false,
    errorsByPath,
    ...(leafTab ? { firstInvalidTab: leafTab } : {}),
    ...(firstInvalidTabs ? { firstInvalidTabs } : {}),
    ...(firstInvalidSections ? { firstInvalidSections } : {})
  }
}

export function validateVisibleA2UISurfaceWithEffectiveModel(
  plan: CompiledA2UIRootPlan,
  effectiveModel: A2UIDataModel
): A2UIValidationOutcome {
  const errorsByPath: Record<string, A2UIFieldError> = {}
  let firstInvalidCtrl: CompiledBoundControl | undefined
  let invalidSectionKeys: Set<string> | undefined
  let errorCount = 0

  for (let idx = 0; idx < plan.controls.length; idx += 1) {
    const ctrl = plan.controls[idx]!
    const isVisible =
      ctrl.visibilityChain.length === 0 ||
      evaluateCompiledChain(ctrl.visibilityChain, effectiveModel)
    if (!isVisible) continue
    const err = validateCompiledA2UIControl(ctrl, readCompiledControlValue(ctrl, effectiveModel))
    if (!err) continue
    errorsByPath[ctrl.bindPath] = err
    errorCount += 1
    if (!firstInvalidCtrl && ctrl.enclosingTabChain.length > 0) firstInvalidCtrl = ctrl
    for (const secKey of ctrl.enclosingCollapsibleSections) {
      invalidSectionKeys ??= new Set<string>()
      invalidSectionKeys.add(secKey)
    }
  }
  return errorCount === 0
    ? { valid: true, errorsByPath }
    : buildInvalidValidationOutcome(errorsByPath, firstInvalidCtrl, invalidSectionKeys)
}

export function validateVisibleA2UISurface(
  surface: A2UISurfacePayload,
  model: A2UIDataModel
): A2UIValidationOutcome {
  const plan = getCompiledA2UIRootPlan(surface.root)
  const effectiveModel = resolveVisibleA2UIDataModel(surface.root, model)
  return validateVisibleA2UISurfaceWithEffectiveModel(plan, effectiveModel)
}

const SUBTREE_RENDER_FLAGS = new WeakMap<A2UINode, number>()

function getStaticSubtreeRenderFlags(node: A2UINode): number {
  const cached = SUBTREE_RENDER_FLAGS.get(node)
  if (cached !== undefined) return cached & 8 ? 4 : cached
  SUBTREE_RENDER_FLAGS.set(node, 8)
  let flags = node.visibleWhen ? 4 : 0
  if ('bindPath' in node || node.type === 'Text' || node.type === 'Badge') {
    flags |= 3
  } else if (node.type === 'Button') {
    flags |= 1
  } else if (node.type === 'Stack' || node.type === 'Section') {
    for (let idx = 0; idx < node.children.length; idx += 1) {
      flags |= getStaticSubtreeRenderFlags(node.children[idx]!)
    }
  } else if (node.type === 'Tabs') {
    for (let t = 0; t < node.items.length; t += 1) {
      const children = node.items[t]!.children
      for (let idx = 0; idx < children.length; idx += 1) {
        flags |= getStaticSubtreeRenderFlags(children[idx]!)
      }
    }
  }
  SUBTREE_RENDER_FLAGS.set(node, flags)
  return flags
}

export function isA2UINodeRenderable(
  node: A2UINode,
  effectiveModel: A2UIDataModel,
  includeButtons = true
): boolean {
  const flags = getStaticSubtreeRenderFlags(node)
  if ((flags & 4) === 0) return (flags & (includeButtons ? 1 : 2)) !== 0
  if (!evaluateA2UIVisibleWhenRule(node.visibleWhen, effectiveModel)) return false
  if ('bindPath' in node || node.type === 'Text' || node.type === 'Badge') return true
  if (node.type === 'Button') return includeButtons
  if (node.type === 'Stack' || node.type === 'Section') {
    return node.children.some((child) =>
      isA2UINodeRenderable(child, effectiveModel, includeButtons)
    )
  }
  return node.items.some((tab) =>
    tab.children.some((child) => isA2UINodeRenderable(child, effectiveModel, includeButtons))
  )
}

function isTabRenderable(children: readonly A2UINode[], effectiveModel: A2UIDataModel): boolean {
  for (let idx = 0; idx < children.length; idx += 1) {
    if (isA2UINodeRenderable(children[idx]!, effectiveModel, true)) return true
  }
  return false
}

function isEnclosingTabActive(
  tabRef: CompiledButtonDescriptor['enclosingTabs'][number],
  hasAnyVisibleWhen: boolean,
  effectiveModel: A2UIDataModel,
  activeTabsByKey: Record<string, string>
): boolean {
  const requestedId = activeTabsByKey[tabRef.tabsPathKey]
  if (!hasAnyVisibleWhen) {
    const activeId =
      requestedId !== undefined && tabRef.tabIds.has(requestedId) ? requestedId : tabRef.firstTabId
    return activeId === tabRef.tabId
  }
  if (requestedId === tabRef.tabId) return true
  const items = tabRef.tabsNode.items
  if (requestedId !== undefined) {
    const requestedTab = items.find((item) => item.id === requestedId)
    if (requestedTab && isTabRenderable(requestedTab.children, effectiveModel)) return false
  }
  for (let idx = 0; idx < items.length; idx += 1) {
    const candidate = items[idx]!
    if (candidate.id === tabRef.tabId) return true
    if (isTabRenderable(candidate.children, effectiveModel)) return false
  }
  return false
}

function isCompiledButtonCurrentlyRendered(
  btn: CompiledButtonDescriptor,
  hasAnyVisibleWhen: boolean,
  effectiveModel: A2UIDataModel,
  activeTabsByKey: Record<string, string>,
  expandedSectionsByKey: Record<string, boolean>
): boolean {
  for (let idx = 0; idx < btn.enclosingCollapsibleSections.length; idx += 1) {
    const sec = btn.enclosingCollapsibleSections[idx]!
    if (!(expandedSectionsByKey[sec.key] ?? sec.defaultExpanded)) return false
  }
  for (let idx = 0; idx < btn.enclosingTabs.length; idx += 1) {
    if (
      !isEnclosingTabActive(
        btn.enclosingTabs[idx]!,
        hasAnyVisibleWhen,
        effectiveModel,
        activeTabsByKey
      )
    ) {
      return false
    }
  }
  return true
}

export function resolveA2UIFooterSubmitStateWithEffectiveModel(
  surface: A2UISurfacePayload,
  effectiveModel: A2UIDataModel,
  activeTabsByKey: Record<string, string> = {},
  expandedSectionsByKey: Record<string, boolean> = {}
): A2UIFooterSubmitState {
  const plan = getCompiledA2UIRootPlan(surface.root)
  const buttons = plan.buttons
  if (buttons.length === 0) {
    return { showFooter: true, submitDisabled: false }
  }
  if (!plan.hasTabsOrCollapsibleSections) {
    for (let idx = 0; idx < buttons.length; idx += 1) {
      const btn = buttons[idx]!
      if (
        btn.visibilityChain.length === 0 ||
        evaluateCompiledChain(btn.visibilityChain, effectiveModel)
      ) {
        return { showFooter: false, submitDisabled: false }
      }
    }
    return { showFooter: true, submitDisabled: true }
  }
  let firstVisible: CompiledButtonDescriptor | undefined
  for (let idx = 0; idx < buttons.length; idx += 1) {
    const btn = buttons[idx]!
    if (
      btn.visibilityChain.length > 0 &&
      !evaluateCompiledChain(btn.visibilityChain, effectiveModel)
    ) {
      continue
    }
    firstVisible ??= btn
    if (
      isCompiledButtonCurrentlyRendered(
        btn,
        plan.hasAnyVisibleWhen,
        effectiveModel,
        activeTabsByKey,
        expandedSectionsByKey
      )
    ) {
      return { showFooter: false, submitDisabled: false }
    }
  }
  if (!firstVisible) {
    return { showFooter: true, submitDisabled: true }
  }
  return { showFooter: true, submitDisabled: false, targetButton: firstVisible.node }
}

export function resolveA2UIFooterSubmitState(
  surface: A2UISurfacePayload,
  model: A2UIDataModel,
  activeTabsByKey: Record<string, string> = {},
  expandedSectionsByKey: Record<string, boolean> = {}
): A2UIFooterSubmitState {
  return resolveA2UIFooterSubmitStateWithEffectiveModel(
    surface,
    resolveVisibleA2UIDataModel(surface.root, model),
    activeTabsByKey,
    expandedSectionsByKey
  )
}

export function hasReachableA2UISubmitButton(
  surface: A2UISurfacePayload,
  model: A2UIDataModel,
  activeTabsByKey: Record<string, string> = {},
  expandedSectionsByKey: Record<string, boolean> = {}
): boolean {
  return !resolveA2UIFooterSubmitState(surface, model, activeTabsByKey, expandedSectionsByKey)
    .showFooter
}

export function buildA2UISubmissionPayloadWithEffectiveModel(
  plan: CompiledA2UIRootPlan,
  effectiveModel: A2UIDataModel
): { dataModel: A2UIDataModel; summaryEntries: A2UIReceiptEntry[] } {
  const pruned: A2UIDataModel = {}
  const summaryEntries: A2UIReceiptEntry[] = []
  for (let idx = 0; idx < plan.controls.length; idx += 1) {
    const ctrl = plan.controls[idx]!
    if (
      ctrl.visibilityChain.length > 0 &&
      !evaluateCompiledChain(ctrl.visibilityChain, effectiveModel)
    ) {
      continue
    }
    const rawVal = ctrl.fast2Seg
      ? readCompiledControlValue(ctrl, effectiveModel)
      : getAtA2UISegments(effectiveModel, ctrl.segments)
    const normalized = validateAndNormalizeCompiledControl(ctrl, rawVal, false) as A2UIDataValue
    setMutableA2UISegments(pruned, ctrl.segments, normalized)
    summaryEntries.push({
      path: ctrl.bindPath,
      label: ctrl.label,
      value: formatCompiledReceiptValue(ctrl, normalized)
    })
  }
  return { dataModel: pruned, summaryEntries }
}

export function buildA2UISubmissionPayload(
  surface: A2UISurfacePayload,
  draftModel: A2UIDataModel
): { dataModel: A2UIDataModel; summaryEntries: A2UIReceiptEntry[] } {
  const plan = getCompiledA2UIRootPlan(surface.root)
  const effectiveModel = resolveVisibleA2UIDataModel(surface.root, draftModel)
  return buildA2UISubmissionPayloadWithEffectiveModel(plan, effectiveModel)
}
