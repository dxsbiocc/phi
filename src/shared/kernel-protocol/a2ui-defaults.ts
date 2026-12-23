import {
  getAtA2UISegments,
  getCachedNodeAllowedSet,
  getCompiledA2UIRootPlan,
  readCompiledControlValue,
  setAtA2UISegments,
  setMutableA2UISegments,
  type CompiledBoundControl
} from './a2ui-compiled-plan'
import {
  A2UI_MAX_USER_INPUT_LENGTH,
  isSafeA2UIDecimalString,
  type A2UIDataModel,
  type A2UIDataValue,
  type A2UINode,
  type A2UISelectNode,
  type A2UISliderNode,
  type A2UISurfacePayload,
  type A2UITextFieldNode
} from './a2ui-guards'
import { clonePlainA2UIDataModel } from './a2ui-visibility'

export function canonicalizeA2UIZero(num: number): number {
  return Object.is(num, -0) ? 0 : num
}

export function parseExplicitA2UINumericInput(existing: unknown): number | null {
  if (typeof existing === 'number') {
    return Number.isFinite(existing) ? canonicalizeA2UIZero(existing) : null
  }
  if (typeof existing !== 'string' || existing.length === 0) return null
  const cleaned = existing.includes('\0') ? existing.replace(/\0/gu, '') : existing
  if (!isSafeA2UIDecimalString(cleaned)) return null
  const parsed = Number(cleaned)
  return Number.isFinite(parsed) ? canonicalizeA2UIZero(parsed) : null
}

export function sanitizeSelectA2UIValue(
  node: A2UISelectNode,
  existing: unknown,
  allowedSet?: ReadonlySet<string>
): string {
  if (typeof existing !== 'string' || existing.length === 0) return ''
  const set = allowedSet ?? getCachedNodeAllowedSet(node)
  return set.has(existing) ? existing : ''
}

function cleanListItemString(item: unknown): string {
  if (typeof item === 'string') return item.includes('\0') ? item.replace(/\0/gu, '') : item
  const rawStr = String(item)
  return rawStr.includes('\0') ? rawStr.replace(/\0/gu, '') : rawStr
}

function dedupLargeAllowedStringList(
  existing: readonly unknown[],
  allowed: ReadonlySet<string>,
  maxSelect?: number
): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (let idx = 0; idx < existing.length; idx += 1) {
    const str = cleanListItemString(existing[idx])
    if (!allowed.has(str) || seen.has(str)) continue
    seen.add(str)
    result.push(str)
    if (maxSelect !== undefined && result.length >= maxSelect) break
  }
  return result
}

export function sanitizeAllowedA2UIStringList(
  existing: unknown,
  allowed: ReadonlySet<string>,
  maxSelect?: number
): string[] {
  if (!Array.isArray(existing) || existing.length === 0 || maxSelect === 0) return []
  if (existing.length > 16) return dedupLargeAllowedStringList(existing, allowed, maxSelect)
  const result: string[] = []
  for (let idx = 0; idx < existing.length; idx += 1) {
    const str = cleanListItemString(existing[idx])
    if (!allowed.has(str) || result.includes(str)) continue
    result.push(str)
    if (maxSelect !== undefined && result.length >= maxSelect) break
  }
  return result
}

function stripSliderFloatDrift(bounded: number, min: number, max: number, step: number): number {
  if (Number.isInteger(bounded)) return bounded
  for (let scale = 10; scale <= 10000; scale *= 10) {
    const scaledMin = min * scale
    const scaledStep = step * scale
    if (Number.isInteger(scaledMin) && Number.isInteger(scaledStep)) {
      const exact = Math.round(bounded * scale) / scale
      return Math.min(max, Math.max(min, exact))
    }
  }
  const stripped =
    Number.isFinite(bounded) && bounded !== 0 ? Number(bounded.toPrecision(15)) : bounded
  return Number.isFinite(stripped) ? Math.min(max, Math.max(min, stripped)) : bounded
}

export function sanitizeA2UISliderValue(node: A2UISliderNode, existing: unknown): number {
  const num = parseExplicitA2UINumericInput(existing)
  if (num === null) return canonicalizeA2UIZero(node.min)
  const clamped = Math.min(node.max, Math.max(node.min, num))
  const ticks = node.step > 0 ? (clamped - node.min) / node.step : Number.NaN
  const stepped =
    Number.isFinite(ticks) && Math.abs(ticks) <= Number.MAX_SAFE_INTEGER
      ? node.min + Math.round(ticks) * node.step
      : clamped
  const bounded = Number.isFinite(stepped)
    ? Math.min(node.max, Math.max(node.min, stepped))
    : clamped
  return canonicalizeA2UIZero(stripSliderFloatDrift(bounded, node.min, node.max, node.step))
}

function normalizeInitialTextFieldValue(
  node: A2UITextFieldNode,
  existing: unknown
): string | number {
  if (existing === undefined || existing === null) return ''
  if (node.inputType === 'number') {
    if (typeof existing === 'number') {
      return Number.isFinite(existing) ? canonicalizeA2UIZero(existing) : ''
    }
    const cleaned = typeof existing === 'string' ? existing.replace(/\0/gu, '').trim() : ''
    return isSafeA2UIDecimalString(cleaned) ? cleaned : ''
  }
  if (typeof existing === 'string') {
    return existing.replace(/\0/gu, '').slice(0, A2UI_MAX_USER_INPUT_LENGTH)
  }
  return typeof existing === 'number' && Number.isFinite(existing)
    ? String(canonicalizeA2UIZero(existing))
    : ''
}

function normalizeInitialCompiledControl(
  ctrl: CompiledBoundControl,
  existing: unknown
): A2UIDataValue {
  const { node } = ctrl
  switch (node.type) {
    case 'Switch':
      return typeof existing === 'boolean' ? existing : false
    case 'CheckboxGroup':
      return sanitizeAllowedA2UIStringList(existing, ctrl.allowedSet!)
    case 'SelectableTable':
      return sanitizeAllowedA2UIStringList(existing, ctrl.allowedSet!, node.maxSelect)
    case 'Slider':
      return sanitizeA2UISliderValue(node, existing)
    case 'Select':
      return sanitizeSelectA2UIValue(node, existing, ctrl.allowedSet)
    case 'TextField':
      return normalizeInitialTextFieldValue(node, existing)
  }
}

export function forEachA2UINode(node: A2UINode, visit: (current: A2UINode) => void): void {
  visit(node)
  if (node.type === 'Stack' || node.type === 'Section') {
    for (const child of node.children) forEachA2UINode(child, visit)
  } else if (node.type === 'Tabs') {
    for (const tab of node.items) {
      for (const child of tab.children) forEachA2UINode(child, visit)
    }
  }
}

type CachedInitialSurfaceEntry = {
  rawDataModelRef: A2UIDataModel | undefined
  template: A2UIDataModel
}

const INITIAL_SURFACE_MODEL_CACHE = new WeakMap<A2UISurfacePayload, CachedInitialSurfaceEntry>()

export function getCachedInitialSurfaceTemplate(surface: A2UISurfacePayload): A2UIDataModel {
  const cached = INITIAL_SURFACE_MODEL_CACHE.get(surface)
  if (cached && cached.rawDataModelRef === surface.dataModel) {
    return cached.template
  }
  const plan = getCompiledA2UIRootPlan(surface.root)
  const model = clonePlainA2UIDataModel(surface.dataModel)
  for (let idx = 0; idx < plan.controls.length; idx += 1) {
    const ctrl = plan.controls[idx]!
    const normalized = normalizeInitialCompiledControl(ctrl, readCompiledControlValue(ctrl, model))
    setMutableA2UISegments(model, ctrl.segments, normalized)
  }
  INITIAL_SURFACE_MODEL_CACHE.set(surface, {
    rawDataModelRef: surface.dataModel,
    template: model
  })
  return model
}

export function buildInitialA2UIDataModel(surface: A2UISurfacePayload): A2UIDataModel {
  return clonePlainA2UIDataModel(getCachedInitialSurfaceTemplate(surface))
}

export function mergeSubmittedA2UIModelOverDefaults(
  root: A2UINode,
  submitted: A2UIDataModel,
  initialTemplate: A2UIDataModel
): A2UIDataModel {
  const plan = getCompiledA2UIRootPlan(root)
  let model = initialTemplate
  for (let idx = 0; idx < plan.controls.length; idx += 1) {
    const ctrl = plan.controls[idx]!
    const incoming = getAtA2UISegments(submitted, ctrl.segments)
    if (incoming !== undefined) {
      model = setAtA2UISegments(model, ctrl.segments, incoming as A2UIDataValue)
    }
  }
  return model
}
