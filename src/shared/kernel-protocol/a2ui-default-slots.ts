import {
  HIDDEN_A2UI_CONTROL_VALUE,
  coerceDraftNumberPreviewValue,
  readCompiledControlValue,
  setMutableA2UISegments,
  type CompiledA2UIRootPlan,
  type CompiledBoundControl
} from './a2ui-compiled-plan'
import { getCachedInitialSurfaceTemplate } from './a2ui-defaults'
import type {
  A2UIDataModel,
  A2UIDataValue,
  A2UIReceiptEntry,
  A2UISurfacePayload
} from './a2ui-guards'

export type CompiledControlNormalizer = (
  ctrl: CompiledBoundControl,
  raw: unknown,
  requiresValid: boolean
) => A2UIDataValue | typeof HIDDEN_A2UI_CONTROL_VALUE

export type CompiledReceiptFormatter = (ctrl: CompiledBoundControl, value: A2UIDataValue) => string

export type CompiledHostDefaultSlot = {
  rawTemplateVal: unknown
  previewTemplateVal: unknown
  isArrayNorm: boolean
  validNormalized: A2UIDataValue | typeof HIDDEN_A2UI_CONTROL_VALUE
  unvalidatedNormalized: A2UIDataValue
  validEntry?: A2UIReceiptEntry
  unvalidatedEntry: A2UIReceiptEntry
}

export type ArraySlotDescriptor = {
  seg0: string
  seg1: string | null
  arr: readonly string[]
}

export type AllVisibleFastTemplate = {
  baseModel: A2UIDataModel
  entries: readonly A2UIReceiptEntry[]
  isFlat2Level: boolean
  subObjectKeys: readonly string[]
  arrayControls: readonly ArraySlotDescriptor[]
}

export type CompiledHostSurfaceDefaults = {
  rawDataModelRef: A2UIDataModel | undefined
  template: A2UIDataModel
  slots: readonly CompiledHostDefaultSlot[]
  allVisible: AllVisibleFastTemplate | null
}

const HOST_DEFAULTS_CACHE = new WeakMap<A2UISurfacePayload, CompiledHostSurfaceDefaults>()
let lastHostSurface: A2UISurfacePayload | null = null
let lastHostDefaults: CompiledHostSurfaceDefaults | null = null

export function writeControlFast(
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

export function cloneFastAllVisibleModel(tpl: AllVisibleFastTemplate): A2UIDataModel {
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
  template: A2UIDataModel,
  normalize: CompiledControlNormalizer,
  formatReceipt: CompiledReceiptFormatter
): CompiledHostDefaultSlot {
  const rawTemplateVal = readCompiledControlValue(ctrl, template)
  const previewTemplateVal =
    ctrl.isNumberTextField && ctrl.isVisibilityTrigger
      ? coerceDraftNumberPreviewValue(rawTemplateVal)
      : rawTemplateVal
  const validNormalized = normalize(ctrl, rawTemplateVal, true)
  const unvalidatedNormalized =
    validNormalized !== HIDDEN_A2UI_CONTROL_VALUE
      ? validNormalized
      : (normalize(ctrl, rawTemplateVal, false) as A2UIDataValue)
  const unvalidatedEntry: A2UIReceiptEntry = {
    path: ctrl.bindPath,
    label: ctrl.label,
    value: formatReceipt(ctrl, unvalidatedNormalized)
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

export function getCompiledHostSurfaceDefaults(
  surface: A2UISurfacePayload,
  plan: CompiledA2UIRootPlan,
  normalize: CompiledControlNormalizer,
  formatReceipt: CompiledReceiptFormatter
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
  const slots = plan.controls.map((ctrl) =>
    buildDefaultSlot(ctrl, template, normalize, formatReceipt)
  )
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

export function matchesTemplateValue(rawVal: unknown, templateVal: unknown): boolean {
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
