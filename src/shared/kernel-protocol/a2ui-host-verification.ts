import {
  HIDDEN_A2UI_CONTROL_VALUE,
  coerceDraftNumberPreviewValue,
  evaluateCompiledChain,
  evaluateCompiledChainFromValues,
  getAtA2UISegments,
  getCompiledA2UIRootPlan,
  readCompiledControlValue,
  setMutableA2UISegments,
  type CompiledA2UIRootPlan,
  type CompiledBoundControl,
  type CompiledButtonDescriptor
} from './a2ui-compiled-plan'
import {
  canonicalizeA2UIZero,
  getCachedInitialSurfaceTemplate,
  mergeSubmittedA2UIModelOverDefaults,
  parseExplicitA2UINumericInput,
  sanitizeA2UISliderValue,
  sanitizeAllowedA2UIStringList,
  sanitizeSelectA2UIValue
} from './a2ui-defaults'
import {
  A2UI_MAX_FALLBACK_TEXT_LENGTH,
  A2UI_MAX_USER_INPUT_LENGTH,
  isSafeA2UIDecimalString,
  type A2UIDataModel,
  type A2UIDataValue,
  type A2UIInteractionResult,
  type A2UIReceiptEntry,
  type A2UISelectableTableNode,
  type A2UISurfacePayload,
  type A2UITextFieldNode
} from './a2ui-guards'
import { resolveVisibleA2UIDataModel } from './a2ui-visibility'

export type A2UIHostVerifiedSubmission =
  | { status: 'cancelled' }
  | { status: 'invalid'; reason: string }
  | { status: 'fallback'; actionId: 'fallback_submit'; fallbackText: string }
  | {
      status: 'submitted'
      actionId: string
      actionLabel?: string
      dataModel: A2UIDataModel
      entries: A2UIReceiptEntry[]
      fallbackText?: string
    }

export function cleanA2UIInputText(raw: unknown): string {
  if (raw === undefined || raw === null) return ''
  const str = typeof raw === 'string' ? raw : String(raw)
  return str.includes('\0') ? str.replace(/\0/gu, '') : str
}

export function isBlankA2UIString(str: string): boolean {
  if (str.length === 0) return true
  const c0 = str.charCodeAt(0)
  return c0 <= 32 || c0 >= 127 ? str.trim().length === 0 : false
}

function clampUserText(str: string): string {
  return str.length > A2UI_MAX_USER_INPUT_LENGTH ? str.slice(0, A2UI_MAX_USER_INPUT_LENGTH) : str
}

function formatOptionLabelsFast(
  labelMap: ReadonlyMap<string, string>,
  selectedValues: readonly string[]
): string {
  const len = selectedValues.length
  if (len === 0) return '—'
  const first = selectedValues[0]!
  if (len === 1) return clampUserText(labelMap.get(first) ?? first)
  let joined = labelMap.get(first) ?? first
  for (let idx = 1; idx < len; idx += 1) {
    const v = selectedValues[idx]!
    joined += `, ${labelMap.get(v) ?? v}`
  }
  return clampUserText(joined)
}

export function formatCompiledReceiptValue(
  ctrl: CompiledBoundControl,
  value: A2UIDataValue
): string {
  const { node } = ctrl
  if (node.type === 'Select') {
    const s = value as string
    return s.length > 0 ? clampUserText(ctrl.optionLabelMap!.get(s) ?? s) : '—'
  }
  if (node.type === 'CheckboxGroup') {
    return formatOptionLabelsFast(ctrl.optionLabelMap!, value as readonly string[])
  }
  if (node.type === 'Slider') return node.unit ? `${value} ${node.unit}` : `${value}`
  if (Array.isArray(value)) {
    if (value.length === 0) return '—'
    return value.length === 1 ? clampUserText(String(value[0])) : clampUserText(value.join(', '))
  }
  if (value === null || value === '') return '—'
  if (typeof value === 'number' || typeof value === 'boolean') return `${value}`
  return clampUserText(cleanA2UIInputText(value))
}

function parseFastUnsignedInt(str: string): number {
  const len = str.length
  if (len === 0 || len > 9) return -1
  let acc = 0
  for (let idx = 0; idx < len; idx += 1) {
    const digit = str.charCodeAt(idx) - 48
    if (digit < 0 || digit > 9) return -1
    acc = acc * 10 + digit
  }
  return acc
}

function parseBoundedNumber(node: A2UITextFieldNode, num: number): number | null {
  if (!Number.isFinite(num)) return null
  const n = canonicalizeA2UIZero(num)
  return (node.min !== undefined && n < node.min) || (node.max !== undefined && n > node.max)
    ? null
    : n
}

function parseStringNumberTextField(
  node: A2UITextFieldNode,
  raw: string
): A2UIDataValue | typeof HIDDEN_A2UI_CONTROL_VALUE {
  const fastInt = parseFastUnsignedInt(raw)
  if (fastInt >= 0) {
    return (node.min !== undefined && fastInt < node.min) ||
      (node.max !== undefined && fastInt > node.max)
      ? HIDDEN_A2UI_CONTROL_VALUE
      : fastInt
  }
  if (raw.length <= A2UI_MAX_USER_INPUT_LENGTH && isSafeA2UIDecimalString(raw)) {
    return parseBoundedNumber(node, Number(raw)) ?? HIDDEN_A2UI_CONTROL_VALUE
  }
  const str = cleanA2UIInputText(raw)
  if (isBlankA2UIString(str)) return node.required ? HIDDEN_A2UI_CONTROL_VALUE : null
  if (str.length > A2UI_MAX_USER_INPUT_LENGTH) return HIDDEN_A2UI_CONTROL_VALUE
  const parsed = parseExplicitA2UINumericInput(str)
  return parsed === null
    ? HIDDEN_A2UI_CONTROL_VALUE
    : (parseBoundedNumber(node, parsed) ?? HIDDEN_A2UI_CONTROL_VALUE)
}

function normalizeValidNumberTextField(
  node: A2UITextFieldNode,
  raw: unknown
): A2UIDataValue | typeof HIDDEN_A2UI_CONTROL_VALUE {
  if (typeof raw === 'number') return parseBoundedNumber(node, raw) ?? HIDDEN_A2UI_CONTROL_VALUE
  if (typeof raw === 'string') return parseStringNumberTextField(node, raw)
  return node.required ? HIDDEN_A2UI_CONTROL_VALUE : null
}

function normalizeTextFieldControl(
  node: A2UITextFieldNode,
  raw: unknown,
  requiresValid: boolean
): A2UIDataValue | typeof HIDDEN_A2UI_CONTROL_VALUE {
  if (node.inputType === 'number') {
    if (requiresValid) return normalizeValidNumberTextField(node, raw)
    const parsed = parseExplicitA2UINumericInput(raw)
    if (parsed !== null) return parsed
    const trimmed = cleanA2UIInputText(raw).trim()
    return trimmed.length === 0 ? null : clampUserText(trimmed)
  }
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    return requiresValid && node.required ? HIDDEN_A2UI_CONTROL_VALUE : ''
  }
  const str = cleanA2UIInputText(raw)
  if (
    requiresValid &&
    (str.length > A2UI_MAX_USER_INPUT_LENGTH || (node.required && isBlankA2UIString(str)))
  ) {
    return HIDDEN_A2UI_CONTROL_VALUE
  }
  return clampUserText(str)
}

function normalizeSelectableTableControl(
  node: A2UISelectableTableNode,
  allowedSet: ReadonlySet<string>,
  raw: unknown,
  requiresValid: boolean
): A2UIDataValue | typeof HIDDEN_A2UI_CONTROL_VALUE {
  const cap = requiresValid && node.maxSelect !== undefined ? node.maxSelect + 1 : node.maxSelect
  const list = sanitizeAllowedA2UIStringList(raw, allowedSet, cap)
  if (!requiresValid) return list
  return (node.required && list.length === 0) ||
    (node.maxSelect !== undefined && list.length > node.maxSelect)
    ? HIDDEN_A2UI_CONTROL_VALUE
    : list
}

export function validateAndNormalizeCompiledControl(
  ctrl: CompiledBoundControl,
  raw: unknown,
  requiresValid: boolean
): A2UIDataValue | typeof HIDDEN_A2UI_CONTROL_VALUE {
  const { node } = ctrl
  switch (node.type) {
    case 'TextField':
      return normalizeTextFieldControl(node, raw, requiresValid)
    case 'Select': {
      const selected = sanitizeSelectA2UIValue(node, raw, ctrl.allowedSet)
      return requiresValid && node.required && selected.length === 0
        ? HIDDEN_A2UI_CONTROL_VALUE
        : selected
    }
    case 'CheckboxGroup': {
      const list = sanitizeAllowedA2UIStringList(raw, ctrl.allowedSet!)
      return requiresValid && node.required && list.length === 0 ? HIDDEN_A2UI_CONTROL_VALUE : list
    }
    case 'SelectableTable':
      return normalizeSelectableTableControl(node, ctrl.allowedSet!, raw, requiresValid)
    case 'Switch':
      return Boolean(raw)
    case 'Slider':
      return sanitizeA2UISliderValue(node, raw)
  }
}

type CompiledHostDefaultSlot = {
  rawTemplateVal: unknown
  previewTemplateVal: unknown
  isArrayNorm: boolean
  validNormalized: A2UIDataValue | typeof HIDDEN_A2UI_CONTROL_VALUE
  unvalidatedNormalized: A2UIDataValue
  validEntry?: A2UIReceiptEntry
  unvalidatedEntry: A2UIReceiptEntry
}
type ArraySlotDescriptor = { seg0: string; seg1: string | null; arr: readonly string[] }
type AllVisibleFastTemplate = {
  baseModel: A2UIDataModel
  entries: readonly A2UIReceiptEntry[]
  isFlat2Level: boolean
  subObjectKeys: readonly string[]
  arrayControls: readonly ArraySlotDescriptor[]
}
type CompiledHostSurfaceDefaults = {
  rawDataModelRef: A2UIDataModel | undefined
  template: A2UIDataModel
  slots: readonly CompiledHostDefaultSlot[]
  allVisible: AllVisibleFastTemplate | null
}

const HOST_DEFAULTS_CACHE = new WeakMap<A2UISurfacePayload, CompiledHostSurfaceDefaults>()
let lastHostSurface: A2UISurfacePayload | null = null
let lastHostDefaults: CompiledHostSurfaceDefaults | null = null
const SCRATCH_EFF_VALS = new Array<unknown>(64)
const SCRATCH_DIFF_IDXS = new Int32Array(64)

function writeControlFast(
  ctrl: CompiledBoundControl,
  target: A2UIDataModel,
  val: A2UIDataValue
): void {
  if (!ctrl.fast2Seg) return setMutableA2UISegments(target, ctrl.segments, val)
  if (ctrl.seg1 === null) {
    target[ctrl.seg0] = val
    return
  }
  let child = target[ctrl.seg0]
  if (typeof child !== 'object' || child === null || Array.isArray(child)) {
    child = {}
    target[ctrl.seg0] = child as A2UIDataModel
  }
  ;(child as A2UIDataModel)[ctrl.seg1] = val
}

function cloneDeepSpread(source: A2UIDataModel): A2UIDataModel {
  const out: A2UIDataModel = { ...source }
  for (const k in out) {
    const v = out[k]
    if (Array.isArray(v)) out[k] = v.slice()
    else if (typeof v === 'object' && v !== null) out[k] = cloneDeepSpread(v as A2UIDataModel)
  }
  return out
}

function cloneFastAllVisibleModel(tpl: AllVisibleFastTemplate): A2UIDataModel {
  if (!tpl.isFlat2Level) return cloneDeepSpread(tpl.baseModel)
  const out: A2UIDataModel = { ...tpl.baseModel }
  for (let idx = 0; idx < tpl.subObjectKeys.length; idx += 1) {
    const k = tpl.subObjectKeys[idx]!
    out[k] = { ...(out[k] as A2UIDataModel) }
  }
  for (let idx = 0; idx < tpl.arrayControls.length; idx += 1) {
    const item = tpl.arrayControls[idx]!
    const copy = item.arr.slice()
    if (item.seg1 === null) out[item.seg0] = copy
    else (out[item.seg0] as A2UIDataModel)[item.seg1] = copy
  }
  return out
}

function buildAllVisibleFastTemplate(
  controls: readonly CompiledBoundControl[],
  slots: readonly CompiledHostDefaultSlot[]
): AllVisibleFastTemplate | null {
  const baseModel: A2UIDataModel = {}
  const entries = new Array<A2UIReceiptEntry>(controls.length)
  const subKeySet = new Set<string>()
  const arrayControls: ArraySlotDescriptor[] = []
  let isFlat2Level = true
  for (let idx = 0; idx < controls.length; idx += 1) {
    const slot = slots[idx]!
    const ctrl = controls[idx]!
    if (slot.validNormalized === HIDDEN_A2UI_CONTROL_VALUE) return null
    if (!ctrl.fast2Seg) isFlat2Level = false
    else if (ctrl.seg1 !== null) subKeySet.add(ctrl.seg0)
    if (Array.isArray(slot.validNormalized)) {
      arrayControls.push({
        seg0: ctrl.seg0,
        seg1: ctrl.seg1,
        arr: slot.validNormalized as readonly string[]
      })
    }
    writeControlFast(ctrl, baseModel, slot.validNormalized)
    entries[idx] = slot.validEntry!
  }
  return { baseModel, entries, isFlat2Level, subObjectKeys: [...subKeySet], arrayControls }
}

function buildDefaultSlot(
  ctrl: CompiledBoundControl,
  template: A2UIDataModel
): CompiledHostDefaultSlot {
  const rawTemplateVal = readCompiledControlValue(ctrl, template)
  const previewTemplateVal =
    ctrl.isNumberTextField && ctrl.isVisibilityTrigger
      ? coerceDraftNumberPreviewValue(rawTemplateVal)
      : rawTemplateVal
  const validNormalized = validateAndNormalizeCompiledControl(ctrl, rawTemplateVal, true)
  const unvalidatedNormalized =
    validNormalized !== HIDDEN_A2UI_CONTROL_VALUE
      ? validNormalized
      : (validateAndNormalizeCompiledControl(ctrl, rawTemplateVal, false) as A2UIDataValue)
  const unvalidatedEntry: A2UIReceiptEntry = {
    path: ctrl.bindPath,
    label: ctrl.label,
    value: formatCompiledReceiptValue(ctrl, unvalidatedNormalized)
  }
  return {
    rawTemplateVal,
    previewTemplateVal,
    isArrayNorm: Array.isArray(unvalidatedNormalized),
    validNormalized,
    unvalidatedNormalized,
    ...(validNormalized !== HIDDEN_A2UI_CONTROL_VALUE ? { validEntry: unvalidatedEntry } : {}),
    unvalidatedEntry
  }
}

function getCompiledHostSurfaceDefaults(
  surface: A2UISurfacePayload,
  plan: CompiledA2UIRootPlan
): CompiledHostSurfaceDefaults {
  if (
    surface === lastHostSurface &&
    lastHostDefaults !== null &&
    lastHostDefaults.rawDataModelRef === surface.dataModel
  ) {
    return lastHostDefaults
  }
  const cached = HOST_DEFAULTS_CACHE.get(surface)
  if (cached && cached.rawDataModelRef === surface.dataModel) {
    lastHostSurface = surface
    lastHostDefaults = cached
    return cached
  }
  const template = getCachedInitialSurfaceTemplate(surface)
  const slots = plan.controls.map((ctrl) => buildDefaultSlot(ctrl, template))
  const entry: CompiledHostSurfaceDefaults = {
    rawDataModelRef: surface.dataModel,
    template,
    slots,
    allVisible: buildAllVisibleFastTemplate(plan.controls, slots)
  }
  HOST_DEFAULTS_CACHE.set(surface, entry)
  lastHostSurface = surface
  lastHostDefaults = entry
  return entry
}

function matchesTemplateValue(rawVal: unknown, templateVal: unknown): boolean {
  if (Object.is(rawVal, templateVal)) return true
  if (
    !Array.isArray(rawVal) ||
    !Array.isArray(templateVal) ||
    rawVal.length !== templateVal.length
  ) {
    return false
  }
  for (let idx = 0; idx < rawVal.length; idx += 1) {
    if (rawVal[idx] !== templateVal[idx]) return false
  }
  return true
}

function findVisibleButton(
  buttons: readonly CompiledButtonDescriptor[],
  actionId: string,
  template: A2UIDataModel,
  cyclicModel: A2UIDataModel | null
): CompiledButtonDescriptor | null | string {
  if (buttons.length === 0) {
    return actionId === 'submit' ? null : `Undeclared button actionId "${actionId}"`
  }
  let anyVisible = false
  for (let idx = 0; idx < buttons.length; idx += 1) {
    const btn = buttons[idx]!
    const vis =
      btn.visibilityChain.length === 0 ||
      (cyclicModel === null
        ? evaluateCompiledChainFromValues(btn.visibilityChain, SCRATCH_EFF_VALS, template)
        : evaluateCompiledChain(btn.visibilityChain, cyclicModel))
    if (vis) anyVisible = true
    if (btn.node.actionId === actionId)
      return vis ? btn : `Action "${actionId}" is currently hidden`
  }
  return anyVisible
    ? `Undeclared button actionId "${actionId}"`
    : 'Submit preconditions are not satisfied'
}

function populateEffectiveAndDiffsPacked(
  plan: CompiledA2UIRootPlan,
  submitted: A2UIDataModel,
  defaults: CompiledHostSurfaceDefaults
): number {
  const ordered = plan.topologicalControls
  const slots = defaults.slots
  let visibleCount = 0
  let diffCount = 0
  for (let idx = 0; idx < ordered.length; idx += 1) {
    const ctrl = ordered[idx]!
    const cIdx = ctrl.ctrlIndex
    if (
      ctrl.visibilityChain.length > 0 &&
      !evaluateCompiledChainFromValues(ctrl.visibilityChain, SCRATCH_EFF_VALS, defaults.template)
    ) {
      SCRATCH_EFF_VALS[cIdx] = HIDDEN_A2UI_CONTROL_VALUE
      continue
    }
    visibleCount += 1
    const slot = slots[cIdx]!
    const subVal = readCompiledControlValue(ctrl, submitted)
    if (subVal === undefined || matchesTemplateValue(subVal, slot.rawTemplateVal)) {
      SCRATCH_EFF_VALS[cIdx] = slot.previewTemplateVal
      continue
    }
    SCRATCH_DIFF_IDXS[diffCount] = cIdx
    diffCount += 1
    SCRATCH_EFF_VALS[cIdx] =
      ctrl.isNumberTextField && ctrl.isVisibilityTrigger
        ? coerceDraftNumberPreviewValue(subVal)
        : subVal
  }
  return (visibleCount << 16) | diffCount
}

type PrunedBuildAccum = { pruned: A2UIDataModel; entries: A2UIReceiptEntry[]; writeIdx: number }

function appendPartialVisibleControl(
  ctrl: CompiledBoundControl,
  slot: CompiledHostDefaultSlot,
  requiresValid: boolean,
  acc: PrunedBuildAccum
): boolean {
  const rawVal = SCRATCH_EFF_VALS[ctrl.ctrlIndex]
  if (matchesTemplateValue(rawVal, slot.previewTemplateVal)) {
    const cachedNorm = requiresValid ? slot.validNormalized : slot.unvalidatedNormalized
    if (cachedNorm === HIDDEN_A2UI_CONTROL_VALUE) return false
    writeControlFast(
      ctrl,
      acc.pruned,
      slot.isArrayNorm ? ((cachedNorm as readonly string[]).slice() as A2UIDataValue) : cachedNorm
    )
    acc.entries[acc.writeIdx] = (requiresValid ? slot.validEntry : slot.unvalidatedEntry)!
    acc.writeIdx += 1
    return true
  }
  const normalized = validateAndNormalizeCompiledControl(ctrl, rawVal, requiresValid)
  if (normalized === HIDDEN_A2UI_CONTROL_VALUE) return false
  writeControlFast(ctrl, acc.pruned, normalized)
  acc.entries[acc.writeIdx] = {
    path: ctrl.bindPath,
    label: ctrl.label,
    value: formatCompiledReceiptValue(ctrl, normalized)
  }
  acc.writeIdx += 1
  return true
}

function finalizeSubmittedOutcome(
  actionId: string,
  actionLabel: string | undefined,
  fallbackText: string | undefined,
  payload: { dataModel: A2UIDataModel; entries: A2UIReceiptEntry[] }
): A2UIHostVerifiedSubmission {
  const out: A2UIHostVerifiedSubmission = { status: 'submitted', actionId, ...payload }
  if (actionLabel !== undefined) out.actionLabel = actionLabel
  if (fallbackText !== undefined) out.fallbackText = fallbackText
  return out
}

function buildAllVisiblePayload(
  controls: readonly CompiledBoundControl[],
  allVis: AllVisibleFastTemplate,
  diffCount: number
): { dataModel: A2UIDataModel; entries: A2UIReceiptEntry[] } | string {
  const pruned = cloneFastAllVisibleModel(allVis)
  const entries = allVis.entries.slice()
  for (let d = 0; d < diffCount; d += 1) {
    const cIdx = SCRATCH_DIFF_IDXS[d]!
    const ctrl = controls[cIdx]!
    const normalized = validateAndNormalizeCompiledControl(ctrl, SCRATCH_EFF_VALS[cIdx], true)
    if (normalized === HIDDEN_A2UI_CONTROL_VALUE) return `Validation failed on "${ctrl.bindPath}"`
    writeControlFast(ctrl, pruned, normalized)
    entries[cIdx] = {
      path: ctrl.bindPath,
      label: ctrl.label,
      value: formatCompiledReceiptValue(ctrl, normalized)
    }
  }
  return { dataModel: pruned, entries }
}

function verifyFastAcyclicHostSubmission(
  plan: CompiledA2UIRootPlan,
  defaults: CompiledHostSurfaceDefaults,
  a2uiResult: A2UIInteractionResult,
  fallbackText: string | undefined
): A2UIHostVerifiedSubmission {
  const packed = populateEffectiveAndDiffsPacked(plan, a2uiResult.dataModel, defaults)
  const btnOrErr = findVisibleButton(plan.buttons, a2uiResult.actionId, defaults.template, null)
  if (typeof btnOrErr === 'string') return { status: 'invalid', reason: btnOrErr }
  const requiresValid = !btnOrErr || btnOrErr.node.requiresValid !== false
  const controls = plan.controls
  const visibleCount = packed >>> 16
  if (requiresValid && visibleCount === controls.length && defaults.allVisible !== null) {
    const res = buildAllVisiblePayload(controls, defaults.allVisible, packed & 0xffff)
    if (typeof res === 'string') return { status: 'invalid', reason: res }
    return finalizeSubmittedOutcome(a2uiResult.actionId, btnOrErr?.node.label, fallbackText, res)
  }
  const acc: PrunedBuildAccum = {
    pruned: {},
    entries: new Array<A2UIReceiptEntry>(visibleCount),
    writeIdx: 0
  }
  for (let idx = 0; idx < controls.length; idx += 1) {
    if (SCRATCH_EFF_VALS[idx] === HIDDEN_A2UI_CONTROL_VALUE) continue
    if (!appendPartialVisibleControl(controls[idx]!, defaults.slots[idx]!, requiresValid, acc)) {
      return { status: 'invalid', reason: `Validation failed on "${controls[idx]!.bindPath}"` }
    }
  }
  return finalizeSubmittedOutcome(a2uiResult.actionId, btnOrErr?.node.label, fallbackText, {
    dataModel: acc.pruned,
    entries: acc.entries
  })
}

function verifyFallbackCyclicHostSubmission(
  surface: A2UISurfacePayload,
  plan: CompiledA2UIRootPlan,
  defaults: CompiledHostSurfaceDefaults,
  a2uiResult: A2UIInteractionResult
): { dataModel: A2UIDataModel; entries: A2UIReceiptEntry[]; actionLabel?: string } | string {
  const effective = resolveVisibleA2UIDataModel(
    surface.root,
    mergeSubmittedA2UIModelOverDefaults(surface.root, a2uiResult.dataModel, defaults.template)
  )
  const btn = findVisibleButton(plan.buttons, a2uiResult.actionId, defaults.template, effective)
  if (typeof btn === 'string') return btn
  const requiresValid = !btn || btn.node.requiresValid !== false
  const pruned: A2UIDataModel = {}
  const entries: A2UIReceiptEntry[] = []
  for (const ctrl of plan.controls) {
    if (ctrl.visibilityChain.length > 0 && !evaluateCompiledChain(ctrl.visibilityChain, effective))
      continue
    const norm = validateAndNormalizeCompiledControl(
      ctrl,
      getAtA2UISegments(effective, ctrl.segments),
      requiresValid
    )
    if (norm === HIDDEN_A2UI_CONTROL_VALUE) return `Validation failed on "${ctrl.bindPath}"`
    writeControlFast(ctrl, pruned, norm)
    entries.push({
      path: ctrl.bindPath,
      label: ctrl.label,
      value: formatCompiledReceiptValue(ctrl, norm)
    })
  }
  return { dataModel: pruned, entries, actionLabel: btn?.node.label }
}

export function verifyAndCanonicalizeA2UIHostSubmission(
  surface: A2UISurfacePayload,
  a2uiResult: A2UIInteractionResult
): A2UIHostVerifiedSubmission {
  if (a2uiResult.actionId === 'cancel') return { status: 'cancelled' }
  const rawFb = a2uiResult.fallbackText
  const fallbackText =
    rawFb !== undefined
      ? (rawFb.includes('\0') ? rawFb.replace(/\0/gu, '') : rawFb)
          .trim()
          .slice(0, A2UI_MAX_FALLBACK_TEXT_LENGTH) || undefined
      : undefined
  if (a2uiResult.actionId === 'fallback_submit') {
    return fallbackText
      ? { status: 'fallback', actionId: 'fallback_submit', fallbackText }
      : { status: 'cancelled' }
  }
  const plan = getCompiledA2UIRootPlan(surface.root)
  const defaults = getCompiledHostSurfaceDefaults(surface, plan)
  if (plan.isAcyclic && !plan.hasPartialPathOverlap) {
    return verifyFastAcyclicHostSubmission(plan, defaults, a2uiResult, fallbackText)
  }
  const cyclic = verifyFallbackCyclicHostSubmission(surface, plan, defaults, a2uiResult)
  return typeof cyclic === 'string'
    ? { status: 'invalid', reason: cyclic }
    : finalizeSubmittedOutcome(a2uiResult.actionId, cyclic.actionLabel, fallbackText, cyclic)
}
