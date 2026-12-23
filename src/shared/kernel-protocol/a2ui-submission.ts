import {
  A2UI_MAX_FALLBACK_TEXT_LENGTH,
  A2UI_MAX_USER_INPUT_LENGTH,
  type A2UIButtonNode,
  type A2UICheckboxGroupNode,
  type A2UIDataModel,
  type A2UIDataValue,
  type A2UIInteractionResult,
  type A2UINode,
  type A2UIReceiptEntry,
  type A2UISelectableTableNode,
  type A2UISelectNode,
  type A2UISelectOption,
  type A2UISurfacePayload,
  type A2UITextFieldNode
} from './a2ui-guards'
import {
  buildInitialA2UIDataModel,
  canonicalizeA2UIZero,
  mergeSubmittedA2UIModelOverDefaults,
  parseExplicitA2UINumericInput,
  sanitizeA2UISliderValue,
  sanitizeAllowedA2UIStringList,
  sanitizeSelectA2UIValue
} from './a2ui-defaults'
import {
  evaluateA2UIVisibleWhenRule,
  getA2UIValueAtPath,
  resolveVisibleA2UIDataModel,
  setA2UIValueAtPath
} from './a2ui-visibility'

export {
  buildInitialA2UIDataModel,
  canonicalizeA2UIZero,
  parseExplicitA2UINumericInput,
  sanitizeA2UISliderValue,
  sanitizeAllowedA2UIStringList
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

export type A2UIHostVerifiedSubmission =
  | { status: 'cancelled' }
  | { status: 'invalid'; reason: string }
  | { status: 'fallback'; actionId: 'fallback_submit'; actionLabel?: string; fallbackText: string }
  | {
      status: 'submitted'
      actionId: string
      actionLabel?: string
      dataModel: A2UIDataModel
      entries: A2UIReceiptEntry[]
      fallbackText?: string
    }

function validateTextFieldValue(node: A2UITextFieldNode, raw: unknown): A2UIFieldError | undefined {
  const rawStr = raw === undefined || raw === null ? '' : String(raw).replace(/\0/gu, '')
  if (rawStr.length > A2UI_MAX_USER_INPUT_LENGTH) {
    return { code: 'max_length', max: A2UI_MAX_USER_INPUT_LENGTH }
  }
  if (rawStr.trim().length === 0) return node.required ? { code: 'required' } : undefined
  if (node.inputType === 'number') {
    const num = parseExplicitA2UINumericInput(rawStr)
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
  const validItems = sanitizeAllowedA2UIStringList(raw, new Set(node.options.map((o) => o.value)))
  return node.required && validItems.length === 0 ? { code: 'required' } : undefined
}

function validateSelectableTableValue(
  node: A2UISelectableTableNode,
  raw: unknown
): A2UIFieldError | undefined {
  const validItems = sanitizeAllowedA2UIStringList(raw, new Set(node.rows.map((r) => r.id)))
  if (node.required && validItems.length === 0) return { code: 'required' }
  if (node.maxSelect !== undefined && validItems.length > node.maxSelect) {
    return { code: 'max_select', max: node.maxSelect }
  }
  return undefined
}

function validateInputNode(node: A2UINode, model: A2UIDataModel): A2UIFieldError | undefined {
  if (!('bindPath' in node)) return undefined
  const raw = getA2UIValueAtPath(model, node.bindPath)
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
type WalkAncestors = { tabs: readonly EnclosingTabRef[]; sections: readonly string[] }
type VisibleWalkCtx = {
  effectiveModel: A2UIDataModel
  onVisibleNode: (n: A2UINode, anc: WalkAncestors) => void
}

function walkVisibleNodes(
  node: A2UINode,
  nodeKey: string,
  ancestors: WalkAncestors,
  ctx: VisibleWalkCtx
): void {
  if (!evaluateA2UIVisibleWhenRule(node.visibleWhen, ctx.effectiveModel)) return
  ctx.onVisibleNode(node, ancestors)
  if (node.type === 'Stack') {
    node.children.forEach((child, idx) =>
      walkVisibleNodes(child, `${nodeKey}.${idx}`, ancestors, ctx)
    )
  } else if (node.type === 'Section') {
    const nextAnc: WalkAncestors = node.collapsible
      ? { ...ancestors, sections: [...ancestors.sections, nodeKey] }
      : ancestors
    node.children.forEach((child, idx) =>
      walkVisibleNodes(child, `${nodeKey}.${idx}`, nextAnc, ctx)
    )
  } else if (node.type === 'Tabs') {
    node.items.forEach((tab) => {
      const nextAnc: WalkAncestors = {
        ...ancestors,
        tabs: [...ancestors.tabs, { tabsPathKey: nodeKey, tabId: tab.id }]
      }
      tab.children.forEach((child, idx) =>
        walkVisibleNodes(child, `${nodeKey}.${tab.id}.${idx}`, nextAnc, ctx)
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
    'root',
    { tabs: [], sections: [] },
    {
      effectiveModel,
      onVisibleNode: (node, { tabs, sections }) => {
        if (!('bindPath' in node)) return
        const err = validateInputNode(node, effectiveModel)
        if (!err) return
        errorsByPath[node.bindPath] = err
        if (!firstInvalidTabChain && tabs.length > 0) firstInvalidTabChain = tabs
        for (const secKey of sections) invalidSectionKeys.add(secKey)
      }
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

export function isA2UINodeRenderable(
  node: A2UINode,
  effectiveModel: A2UIDataModel,
  includeButtons = true
): boolean {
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

type DeclaredButtonInfo = { node: A2UIButtonNode; visible: boolean; depPaths: readonly string[] }
type ButtonCatalogWalkCtx = {
  effectiveModel: A2UIDataModel
  boundPaths: Set<string>
  buttons: DeclaredButtonInfo[]
}

function collectButtonCatalog(
  node: A2UINode,
  ancestorsVisible: boolean,
  inheritedDeps: readonly string[],
  ctx: ButtonCatalogWalkCtx
): void {
  const ownVisible =
    ancestorsVisible && evaluateA2UIVisibleWhenRule(node.visibleWhen, ctx.effectiveModel)
  const nextDeps = node.visibleWhen ? [...inheritedDeps, node.visibleWhen.path] : inheritedDeps
  if ('bindPath' in node) ctx.boundPaths.add(node.bindPath)
  if (node.type === 'Button' && node.actionId !== 'cancel') {
    ctx.buttons.push({ node, visible: ownVisible, depPaths: nextDeps })
  }
  if (node.type === 'Stack' || node.type === 'Section') {
    for (const child of node.children) collectButtonCatalog(child, ownVisible, nextDeps, ctx)
  } else if (node.type === 'Tabs') {
    for (const tab of node.items) {
      for (const child of tab.children) collectButtonCatalog(child, ownVisible, nextDeps, ctx)
    }
  }
}

type RenderedButtonScanCtx = {
  effectiveModel: A2UIDataModel
  activeTabsByKey: Record<string, string>
  expandedSectionsByKey: Record<string, boolean>
}

function hasRenderedSubmitButton(
  node: A2UINode,
  nodeKey: string,
  ctx: RenderedButtonScanCtx
): boolean {
  if (!evaluateA2UIVisibleWhenRule(node.visibleWhen, ctx.effectiveModel)) return false
  if (node.type === 'Button') return node.actionId !== 'cancel'
  if (node.type === 'Stack') {
    return node.children.some((child, idx) =>
      hasRenderedSubmitButton(child, `${nodeKey}.${idx}`, ctx)
    )
  }
  if (node.type === 'Section') {
    const isExpanded = ctx.expandedSectionsByKey[nodeKey] ?? node.defaultExpanded ?? true
    if (node.collapsible && !isExpanded) return false
    return node.children.some((child, idx) =>
      hasRenderedSubmitButton(child, `${nodeKey}.${idx}`, ctx)
    )
  }
  if (node.type === 'Tabs') {
    const visibleTabs = node.items.filter((tab) =>
      tab.children.some((child) => isA2UINodeRenderable(child, ctx.effectiveModel, true))
    )
    const activeTab =
      visibleTabs.find((item) => item.id === ctx.activeTabsByKey[nodeKey]) ?? visibleTabs[0]
    return activeTab
      ? activeTab.children.some((child, idx) =>
          hasRenderedSubmitButton(child, `${nodeKey}.${activeTab.id}.${idx}`, ctx)
        )
      : false
  }
  return false
}

export function resolveA2UIFooterSubmitStateWithEffectiveModel(
  surface: A2UISurfacePayload,
  effectiveModel: A2UIDataModel,
  activeTabsByKey: Record<string, string> = {},
  expandedSectionsByKey: Record<string, boolean> = {}
): A2UIFooterSubmitState {
  if (
    hasRenderedSubmitButton(surface.root, 'root', {
      effectiveModel,
      activeTabsByKey,
      expandedSectionsByKey
    })
  ) {
    return { showFooter: false, submitDisabled: false }
  }
  const catalog: ButtonCatalogWalkCtx = { effectiveModel, boundPaths: new Set(), buttons: [] }
  collectButtonCatalog(surface.root, true, [], catalog)
  const firstVisible = catalog.buttons.find((b) => b.visible)
  if (firstVisible) {
    return { showFooter: true, submitDisabled: false, targetButton: firstVisible.node }
  }
  const gatedByInteractiveControl =
    catalog.buttons.length > 0 &&
    catalog.buttons.some((b) => b.depPaths.some((dep) => catalog.boundPaths.has(dep)))
  return { showFooter: true, submitDisabled: gatedByInteractiveControl }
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

function optionLabelsFor(
  options: readonly A2UISelectOption[],
  selectedValues: readonly unknown[]
): string {
  const byVal = new Map(options.map((opt) => [opt.value, opt.label]))
  const labels = selectedValues.map((val) => byVal.get(String(val)) ?? String(val))
  return labels.length > 0 ? labels.join(', ').slice(0, A2UI_MAX_USER_INPUT_LENGTH) : '—'
}

function normalizeNumberFieldValue(raw: unknown): A2UIDataValue {
  const parsed = parseExplicitA2UINumericInput(raw)
  if (parsed !== null) return parsed
  const trimmed = typeof raw === 'string' ? raw.replace(/\0/gu, '').trim() : ''
  return trimmed.length === 0 ? null : trimmed.slice(0, A2UI_MAX_USER_INPUT_LENGTH)
}

function formatVisibleNodeValue(node: A2UINode, raw: unknown): A2UIDataValue {
  switch (node.type) {
    case 'TextField':
      return node.inputType === 'number'
        ? normalizeNumberFieldValue(raw)
        : typeof raw === 'string' || typeof raw === 'number'
          ? String(raw).replace(/\0/gu, '').slice(0, A2UI_MAX_USER_INPUT_LENGTH)
          : ''
    case 'CheckboxGroup':
      return sanitizeAllowedA2UIStringList(raw, new Set(node.options.map((o) => o.value)))
    case 'SelectableTable':
      return sanitizeAllowedA2UIStringList(raw, new Set(node.rows.map((r) => r.id)), node.maxSelect)
    case 'Select':
      return sanitizeSelectA2UIValue(node, raw)
    case 'Switch':
      return Boolean(raw)
    case 'Slider':
      return sanitizeA2UISliderValue(node, raw)
    default:
      return ''
  }
}

function formatReceiptValueForNode(node: A2UINode, value: A2UIDataValue): string {
  if (node.type === 'Select') return optionLabelsFor(node.options, value ? [value] : [])
  if (node.type === 'CheckboxGroup') {
    return optionLabelsFor(node.options, Array.isArray(value) ? value : [])
  }
  if (node.type === 'Slider') return node.unit ? `${String(value)} ${node.unit}` : String(value)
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
  walkVisibleNodes(
    surface.root,
    'root',
    { tabs: [], sections: [] },
    {
      effectiveModel,
      onVisibleNode: (node) => {
        if (!('bindPath' in node)) return
        const normalized = formatVisibleNodeValue(
          node,
          getA2UIValueAtPath(effectiveModel, node.bindPath)
        )
        pruned = setA2UIValueAtPath(pruned, node.bindPath, normalized)
        const label = 'label' in node ? node.label : (node.title ?? node.bindPath)
        summaryEntries.push({
          path: node.bindPath,
          label,
          value: formatReceiptValueForNode(node, normalized)
        })
      }
    }
  )
  return { dataModel: pruned, summaryEntries }
}

function verifyUnmatchedDefaultSubmitAction(
  actionId: string,
  catalog: ButtonCatalogWalkCtx
): string | null {
  if (catalog.buttons.some((b) => b.visible)) return `Undeclared button actionId "${actionId}"`
  const gatedOff =
    catalog.buttons.length > 0 &&
    catalog.buttons.some((b) => b.depPaths.some((dep) => catalog.boundPaths.has(dep)))
  if (gatedOff) return 'Submit preconditions are not satisfied'
  return actionId === 'submit' ? null : `Undeclared button actionId "${actionId}"`
}

function checkHostButtonAndValidity(
  surface: A2UISurfacePayload,
  mergedModel: A2UIDataModel,
  actionId: string
): { ok: true; matched?: DeclaredButtonInfo } | { ok: false; reason: string } {
  const effectiveModel = resolveVisibleA2UIDataModel(surface.root, mergedModel)
  const catalog: ButtonCatalogWalkCtx = { effectiveModel, boundPaths: new Set(), buttons: [] }
  collectButtonCatalog(surface.root, true, [], catalog)
  const matched = catalog.buttons.find((b) => b.node.actionId === actionId)
  if (matched) {
    if (!matched.visible) return { ok: false, reason: `Action "${actionId}" is currently hidden` }
  } else {
    const unmatchedErr = verifyUnmatchedDefaultSubmitAction(actionId, catalog)
    if (unmatchedErr) return { ok: false, reason: unmatchedErr }
  }
  if (!matched || matched.node.requiresValid !== false) {
    const check = validateVisibleA2UISurface(surface, mergedModel)
    if (!check.valid) {
      return {
        ok: false,
        reason: `Validation failed on "${Object.keys(check.errorsByPath)[0] ?? 'form'}"`
      }
    }
  }
  return { ok: true, matched }
}

export function verifyAndCanonicalizeA2UIHostSubmission(
  surface: A2UISurfacePayload,
  a2uiResult: A2UIInteractionResult
): A2UIHostVerifiedSubmission {
  if (a2uiResult.actionId === 'cancel') return { status: 'cancelled' }
  const cleanedFallback = a2uiResult.fallbackText
    ?.replace(/\0/gu, '')
    .trim()
    .slice(0, A2UI_MAX_FALLBACK_TEXT_LENGTH)
  if (a2uiResult.actionId === 'fallback_submit') {
    if (!cleanedFallback) return { status: 'cancelled' }
    return {
      status: 'fallback',
      actionId: 'fallback_submit',
      ...(a2uiResult.actionLabel ? { actionLabel: a2uiResult.actionLabel } : {}),
      fallbackText: cleanedFallback
    }
  }
  const mergedModel = mergeSubmittedA2UIModelOverDefaults(
    surface.root,
    a2uiResult.dataModel,
    buildInitialA2UIDataModel(surface)
  )
  const gate = checkHostButtonAndValidity(surface, mergedModel, a2uiResult.actionId)
  if (!gate.ok) return { status: 'invalid', reason: gate.reason }
  const canonical = buildA2UISubmissionPayload(surface, mergedModel)
  const actionLabel = gate.matched ? gate.matched.node.label : a2uiResult.actionLabel?.trim()
  return {
    status: 'submitted',
    actionId: a2uiResult.actionId,
    ...(actionLabel ? { actionLabel } : {}),
    dataModel: canonical.dataModel,
    entries: canonical.summaryEntries,
    ...(cleanedFallback ? { fallbackText: cleanedFallback } : {})
  }
}
