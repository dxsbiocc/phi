import {
  isForbiddenA2UIKey,
  isPlainA2UIRecord,
  isSafeA2UIPath,
  type A2UIDataModel,
  type A2UIDataValue,
  type A2UINode,
  type A2UIVisibleWhen
} from './a2ui-guards'

export function getA2UIValueAtPath(model: A2UIDataModel, path: string): unknown {
  if (!isSafeA2UIPath(path)) return undefined
  let cursor: unknown = model
  for (const segment of path.split('.')) {
    if (
      !isPlainA2UIRecord(cursor) ||
      isForbiddenA2UIKey(segment) ||
      !Object.hasOwn(cursor, segment)
    ) {
      return undefined
    }
    cursor = cursor[segment]
  }
  return cursor
}

function setNestedPathSegment(
  current: A2UIDataModel,
  segments: readonly string[],
  index: number,
  value: A2UIDataValue
): A2UIDataModel {
  const key = segments[index]
  if (!key || isForbiddenA2UIKey(key)) return current
  if (index === segments.length - 1) return { ...current, [key]: value }
  const existing = current[key]
  const childRecord = isPlainA2UIRecord(existing) ? (existing as A2UIDataModel) : {}
  return { ...current, [key]: setNestedPathSegment(childRecord, segments, index + 1, value) }
}

export function setA2UIValueAtPath(
  model: A2UIDataModel,
  path: string,
  value: A2UIDataValue
): A2UIDataModel {
  if (!isSafeA2UIPath(path)) return model
  return setNestedPathSegment(model, path.split('.'), 0, value)
}

export function clonePlainA2UIDataModel(source: A2UIDataModel | undefined): A2UIDataModel {
  if (!source || !isPlainA2UIRecord(source)) return {}
  const copy: A2UIDataModel = {}
  for (const key of Object.keys(source)) {
    if (isForbiddenA2UIKey(key)) continue
    const val = source[key]
    if (Array.isArray(val)) copy[key] = [...val]
    else if (isPlainA2UIRecord(val)) copy[key] = clonePlainA2UIDataModel(val as A2UIDataModel)
    else copy[key] = val
  }
  return copy
}

export function hasA2UIPathDefined(model: A2UIDataModel | undefined, path: string): boolean {
  if (!model || !isSafeA2UIPath(path)) return false
  return getA2UIValueAtPath(model, path) !== undefined
}

export function isA2UIPathResolvableInSurface(
  path: string,
  bindPaths: readonly string[],
  dataModel: A2UIDataModel | undefined
): boolean {
  if (!isSafeA2UIPath(path)) return false
  if (bindPaths.some((bp) => bp === path || bp.startsWith(`${path}.`))) return true
  return hasA2UIPathDefined(dataModel, path)
}

export function isSelfReferentialVisibleWhen(
  bindPath: string | undefined,
  rule: A2UIVisibleWhen | undefined
): boolean {
  if (!bindPath || !rule) return false
  return (
    rule.path === bindPath ||
    rule.path.startsWith(`${bindPath}.`) ||
    bindPath.startsWith(`${rule.path}.`)
  )
}

export function evaluateA2UIVisibleWhenRule(
  rule: A2UIVisibleWhen | undefined,
  model: A2UIDataModel
): boolean {
  if (!rule) return true
  const actual = getA2UIValueAtPath(model, rule.path)
  if ('equals' in rule) return actual === rule.equals
  if ('in' in rule) return rule.in.some((candidate) => candidate === actual)
  const isTruthy = Array.isArray(actual) ? actual.length > 0 : Boolean(actual)
  return rule.truthy ? isTruthy : !isTruthy
}

function deleteNestedPathSegments(
  current: A2UIDataModel,
  segments: readonly string[],
  index: number
): A2UIDataModel {
  const key = segments[index]
  if (!key || isForbiddenA2UIKey(key) || !Object.hasOwn(current, key)) return current
  if (index === segments.length - 1) {
    const next: A2UIDataModel = { ...current }
    delete next[key]
    return next
  }
  const existing = current[key]
  if (!isPlainA2UIRecord(existing)) return current
  const updatedChild = deleteNestedPathSegments(existing as A2UIDataModel, segments, index + 1)
  if (updatedChild === existing) return current
  const next: A2UIDataModel = { ...current }
  if (Object.keys(updatedChild).length === 0) {
    delete next[key]
  } else {
    next[key] = updatedChild
  }
  return next
}

export function deleteA2UIValueAtPath(model: A2UIDataModel, path: string): A2UIDataModel {
  if (!isSafeA2UIPath(path)) return model
  return deleteNestedPathSegments(model, path.split('.'), 0)
}

function collectAllBoundPaths(node: A2UINode, out: string[]): void {
  if ('bindPath' in node) out.push(node.bindPath)
  if (node.type === 'Stack' || node.type === 'Section') {
    for (const child of node.children) collectAllBoundPaths(child, out)
  } else if (node.type === 'Tabs') {
    for (const tab of node.items) {
      for (const child of tab.children) collectAllBoundPaths(child, out)
    }
  }
}

function collectVisibleBoundPaths(
  node: A2UINode,
  model: A2UIDataModel,
  visible: Set<string>
): void {
  if (!evaluateA2UIVisibleWhenRule(node.visibleWhen, model)) return
  if ('bindPath' in node) visible.add(node.bindPath)
  if (node.type === 'Stack' || node.type === 'Section') {
    for (const child of node.children) collectVisibleBoundPaths(child, model, visible)
  } else if (node.type === 'Tabs') {
    for (const tab of node.items) {
      for (const child of tab.children) collectVisibleBoundPaths(child, model, visible)
    }
  }
}

/**
 * Projects `rawModel` onto the fixed-point effective model of currently visible controls.
 * Hidden bound fields remain intact in `rawModel` (so toggling controls off/on preserves user typing)
 * while resolving to `undefined` for downstream `visibleWhen` rules, validation, and submission.
 */
export function resolveVisibleA2UIDataModel(
  root: A2UINode,
  rawModel: A2UIDataModel
): A2UIDataModel {
  const allBoundPaths: string[] = []
  collectAllBoundPaths(root, allBoundPaths)
  if (allBoundPaths.length === 0) return rawModel

  let effective = rawModel
  let prevHiddenKey = ''
  const maxPasses = allBoundPaths.length + 1
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const visible = new Set<string>()
    collectVisibleBoundPaths(root, effective, visible)
    const hiddenPaths = allBoundPaths.filter((bp) => !visible.has(bp))
    if (pass === 0 && hiddenPaths.length === 0) return rawModel
    const hiddenKey = hiddenPaths.join('\0')
    if (pass > 0 && hiddenKey === prevHiddenKey) return effective
    prevHiddenKey = hiddenKey
    let nextModel = rawModel
    for (const hiddenPath of hiddenPaths) {
      nextModel = deleteA2UIValueAtPath(nextModel, hiddenPath)
    }
    effective = nextModel
  }
  return effective
}
