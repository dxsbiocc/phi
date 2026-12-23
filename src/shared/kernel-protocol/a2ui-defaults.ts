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
import { clonePlainA2UIDataModel, getA2UIValueAtPath, setA2UIValueAtPath } from './a2ui-visibility'

export function canonicalizeA2UIZero(num: number): number {
  return Object.is(num, -0) ? 0 : num
}

export function parseExplicitA2UINumericInput(existing: unknown): number | null {
  if (typeof existing === 'number') {
    return Number.isFinite(existing) ? canonicalizeA2UIZero(existing) : null
  }
  if (typeof existing !== 'string') return null
  const cleaned = existing.replace(/\0/gu, '').trim()
  if (!isSafeA2UIDecimalString(cleaned)) return null
  const parsed = Number(cleaned)
  return Number.isFinite(parsed) ? canonicalizeA2UIZero(parsed) : null
}

export function sanitizeSelectA2UIValue(node: A2UISelectNode, existing: unknown): string {
  return typeof existing === 'string' && node.options.some((opt) => opt.value === existing)
    ? existing
    : ''
}

export function sanitizeAllowedA2UIStringList(
  existing: unknown,
  allowed: ReadonlySet<string>,
  maxSelect?: number
): string[] {
  if (!Array.isArray(existing)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of existing) {
    const str = String(item).replace(/\0/gu, '')
    if (!allowed.has(str) || seen.has(str)) continue
    seen.add(str)
    result.push(str)
    if (maxSelect !== undefined && result.length >= maxSelect) break
  }
  return result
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
  const stripped =
    Number.isFinite(bounded) && bounded !== 0 ? Number(bounded.toPrecision(15)) : bounded
  const safeRounded = Number.isFinite(stripped)
    ? Math.min(node.max, Math.max(node.min, stripped))
    : bounded
  return canonicalizeA2UIZero(safeRounded)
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

function normalizeInitialBoundValue(node: A2UINode, existing: unknown): A2UIDataValue | undefined {
  switch (node.type) {
    case 'Switch':
      return typeof existing === 'boolean' ? existing : false
    case 'CheckboxGroup':
      return sanitizeAllowedA2UIStringList(existing, new Set(node.options.map((o) => o.value)))
    case 'SelectableTable':
      return sanitizeAllowedA2UIStringList(
        existing,
        new Set(node.rows.map((r) => r.id)),
        node.maxSelect
      )
    case 'Slider':
      return sanitizeA2UISliderValue(node, existing)
    case 'Select':
      return sanitizeSelectA2UIValue(node, existing)
    case 'TextField':
      return normalizeInitialTextFieldValue(node, existing)
    default:
      return undefined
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

export function buildInitialA2UIDataModel(surface: A2UISurfacePayload): A2UIDataModel {
  let model = clonePlainA2UIDataModel(surface.dataModel)
  forEachA2UINode(surface.root, (node) => {
    if (!('bindPath' in node)) return
    const normalized = normalizeInitialBoundValue(node, getA2UIValueAtPath(model, node.bindPath))
    if (normalized !== undefined) model = setA2UIValueAtPath(model, node.bindPath, normalized)
  })
  return model
}

export function mergeSubmittedA2UIModelOverDefaults(
  root: A2UINode,
  submitted: A2UIDataModel,
  initialModel: A2UIDataModel
): A2UIDataModel {
  let model = initialModel
  forEachA2UINode(root, (node) => {
    if (!('bindPath' in node)) return
    const incoming = getA2UIValueAtPath(submitted, node.bindPath)
    if (incoming !== undefined) {
      model = setA2UIValueAtPath(model, node.bindPath, incoming as A2UIDataValue)
    }
  })
  return model
}
