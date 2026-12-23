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

function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`)
}

export function isSelfReferentialVisibleWhen(
  bindPath: string | undefined,
  rule: A2UIVisibleWhen | undefined
): boolean {
  if (!bindPath || !rule) return false
  return pathsOverlap(bindPath, rule.path)
}

function collectChildrenVisibilityDeps(
  children: readonly A2UINode[],
  inherited: readonly string[],
  out: Map<string, Set<string>>
): string | null {
  for (const child of children) {
    const err = collectNodeVisibilityDeps(child, inherited, out)
    if (err) return err
  }
  return null
}

function registerBoundVisibilityDeps(
  bindPath: string,
  ownRule: A2UIVisibleWhen | undefined,
  effectiveDeps: readonly string[],
  out: Map<string, Set<string>>
): string | null {
  if (ownRule && pathsOverlap(bindPath, ownRule.path)) {
    return `Component "${bindPath}" cannot depend on its own bindPath`
  }
  const selfAncestor = effectiveDeps.find((dep) => pathsOverlap(bindPath, dep))
  if (selfAncestor) {
    return `Component "${bindPath}" cannot be nested inside a container whose visibleWhen depends on "${selfAncestor}"`
  }
  const set = out.get(bindPath) ?? new Set<string>()
  for (const dep of effectiveDeps) set.add(dep)
  out.set(bindPath, set)
  return null
}

function collectNodeVisibilityDeps(
  node: A2UINode,
  inherited: readonly string[],
  out: Map<string, Set<string>>
): string | null {
  const effective = node.visibleWhen ? [...inherited, node.visibleWhen.path] : inherited
  if ('bindPath' in node) {
    const err = registerBoundVisibilityDeps(node.bindPath, node.visibleWhen, effective, out)
    if (err) return err
  }
  if (node.type === 'Stack' || node.type === 'Section') {
    return collectChildrenVisibilityDeps(node.children, effective, out)
  }
  if (node.type === 'Tabs') {
    for (const tab of node.items) {
      const err = collectChildrenVisibilityDeps(tab.children, effective, out)
      if (err) return err
    }
  }
  return null
}

function buildBoundDependencyGraph(
  rawDepsByPath: ReadonlyMap<string, ReadonlySet<string>>
): Map<string, string[]> {
  const boundPaths = [...rawDepsByPath.keys()]
  const graph = new Map<string, string[]>()
  for (const [source, deps] of rawDepsByPath.entries()) {
    const targets: string[] = []
    for (const candidate of boundPaths) {
      if ([...deps].some((dep) => pathsOverlap(dep, candidate))) {
        targets.push(candidate)
      }
    }
    graph.set(source, targets)
  }
  return graph
}

function dfsDetectVisibilityCycle(
  current: string,
  graph: ReadonlyMap<string, readonly string[]>,
  visitState: Map<string, 1 | 2>,
  trail: string[]
): string | null {
  visitState.set(current, 1)
  trail.push(current)
  for (const neighbor of graph.get(current) ?? []) {
    const state = visitState.get(neighbor)
    if (state === 1) {
      const startIdx = trail.indexOf(neighbor)
      const loop = [...trail.slice(startIdx >= 0 ? startIdx : 0), neighbor].join(' -> ')
      return `Circular visibleWhen dependency detected: ${loop}`
    }
    if (!state) {
      const err = dfsDetectVisibilityCycle(neighbor, graph, visitState, trail)
      if (err) return err
    }
  }
  trail.pop()
  visitState.set(current, 2)
  return null
}

/**
 * Detects direct self-references, ancestor-container self-references (e.g. a Section whose
 * `visibleWhen` depends on a descendant control's `bindPath`), and multi-control `visibleWhen`
 * cycles across an A2UI node tree.
 */
export function findA2UIVisibleWhenCycle(root: A2UINode): string | null {
  const rawDepsByPath = new Map<string, Set<string>>()
  const directErr = collectNodeVisibilityDeps(root, [], rawDepsByPath)
  if (directErr) return directErr
  const graph = buildBoundDependencyGraph(rawDepsByPath)
  const visitState = new Map<string, 1 | 2>()
  for (const boundPath of graph.keys()) {
    if (!visitState.has(boundPath)) {
      const cycleErr = dfsDetectVisibilityCycle(boundPath, graph, visitState, [])
      if (cycleErr) return cycleErr
    }
  }
  return null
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

function pruneHiddenPaths(rawModel: A2UIDataModel, hiddenPaths: Iterable<string>): A2UIDataModel {
  let nextModel = rawModel
  for (const hiddenPath of hiddenPaths) {
    nextModel = deleteA2UIValueAtPath(nextModel, hiddenPath)
  }
  return nextModel
}

function collectCycleHiddenPaths(
  history: ReadonlyArray<{ key: string; hidden: readonly string[] }>,
  repeatIdx: number,
  currentHidden: readonly string[]
): Set<string> {
  const cycleHidden = new Set<string>(currentHidden)
  for (let idx = repeatIdx; idx < history.length; idx += 1) {
    for (const p of history[idx]!.hidden) cycleHidden.add(p)
  }
  return cycleHidden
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
  const history: Array<{ key: string; hidden: readonly string[] }> = []
  const maxPasses = allBoundPaths.length + 2
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const visible = new Set<string>()
    collectVisibleBoundPaths(root, effective, visible)
    const hiddenPaths = allBoundPaths.filter((bp) => !visible.has(bp))
    if (pass === 0 && hiddenPaths.length === 0) return rawModel
    const hiddenKey = hiddenPaths.join('\0')
    if (history.length > 0 && history[history.length - 1]?.key === hiddenKey) return effective
    const repeatIdx = history.findIndex((entry) => entry.key === hiddenKey)
    if (repeatIdx >= 0) {
      return pruneHiddenPaths(rawModel, collectCycleHiddenPaths(history, repeatIdx, hiddenPaths))
    }
    history.push({ key: hiddenKey, hidden: hiddenPaths })
    effective = pruneHiddenPaths(rawModel, hiddenPaths)
  }
  return effective
}
