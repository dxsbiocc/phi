import {
  compileSafePathSegments,
  deleteAtA2UISegments,
  getAtA2UISegments,
  getCompiledA2UIRootPlan,
  normalizeDraftNumberFieldsFast,
  pathsOverlapFast,
  resolveAcyclicEffectiveA2UIDataModel,
  setAtA2UISegments
} from './a2ui-compiled-plan'
import {
  isForbiddenA2UIKey,
  isObjectProtoEnumerablyClean,
  isPlainA2UIRecord,
  isSafeA2UIPath,
  type A2UIDataModel,
  type A2UIDataValue,
  type A2UINode,
  type A2UIVisibleWhen
} from './a2ui-guards'

export function getA2UIValueAtPath(model: A2UIDataModel, path: string): unknown {
  if (!path.includes('.')) {
    if (!isSafeA2UIPath(path)) return undefined
    return Object.hasOwn(model, path) ? model[path] : undefined
  }
  const segs = compileSafePathSegments(path)
  return segs ? getAtA2UISegments(model, segs) : undefined
}

export function setA2UIValueAtPath(
  model: A2UIDataModel,
  path: string,
  value: A2UIDataValue
): A2UIDataModel {
  if (!path.includes('.')) {
    if (!isSafeA2UIPath(path)) return model
    if (Object.hasOwn(model, path) && Object.is(model[path], value)) return model
    return { ...model, [path]: value }
  }
  const segs = compileSafePathSegments(path)
  return segs ? setAtA2UISegments(model, segs, value) : model
}

export function deleteA2UIValueAtPath(model: A2UIDataModel, path: string): A2UIDataModel {
  const segs = compileSafePathSegments(path)
  return segs ? deleteAtA2UISegments(model, segs) : model
}

function clonePlainA2UIDataModelInternal(
  source: A2UIDataModel,
  protoClean: boolean
): A2UIDataModel {
  const copy: A2UIDataModel = {}
  const skipHasOwn = protoClean || Object.getPrototypeOf(source) === null
  for (const key in source) {
    if (!skipHasOwn && !Object.hasOwn(source, key)) continue
    if (isForbiddenA2UIKey(key)) continue
    const val = source[key]
    if (Array.isArray(val)) copy[key] = val.slice()
    else if (isPlainA2UIRecord(val)) {
      copy[key] = clonePlainA2UIDataModelInternal(val as A2UIDataModel, protoClean)
    } else {
      copy[key] = val
    }
  }
  return copy
}

export function clonePlainA2UIDataModel(source: A2UIDataModel | undefined): A2UIDataModel {
  if (!source || !isPlainA2UIRecord(source)) return {}
  return clonePlainA2UIDataModelInternal(source, isObjectProtoEnumerablyClean())
}

export function hasA2UIPathDefined(model: A2UIDataModel | undefined, path: string): boolean {
  if (!model) return false
  return getA2UIValueAtPath(model, path) !== undefined
}

export function isA2UIPathResolvableInSurface(
  path: string,
  bindPaths: readonly string[],
  dataModel: A2UIDataModel | undefined
): boolean {
  if (!isSafeA2UIPath(path)) return false
  const prefix = `${path}.`
  for (let idx = 0; idx < bindPaths.length; idx += 1) {
    const bp = bindPaths[idx]!
    if (bp === path) return true
    if (bp.startsWith(prefix)) return false
  }
  const existing = dataModel ? getA2UIValueAtPath(dataModel, path) : undefined
  return existing !== undefined && !isPlainA2UIRecord(existing)
}

export function isSelfReferentialVisibleWhen(
  bindPath: string | undefined,
  rule: A2UIVisibleWhen | undefined
): boolean {
  if (!bindPath || !rule) return false
  return pathsOverlapFast(bindPath, rule.path)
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
  if (ownRule && pathsOverlapFast(bindPath, ownRule.path)) {
    return `Component "${bindPath}" cannot depend on its own bindPath`
  }
  const selfAncestor = effectiveDeps.find((dep) => pathsOverlapFast(bindPath, dep))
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

function hasAnyOverlappingDep(deps: ReadonlySet<string>, candidate: string): boolean {
  for (const dep of deps) {
    if (pathsOverlapFast(dep, candidate)) return true
  }
  return false
}

function buildBoundDependencyGraph(
  rawDepsByPath: ReadonlyMap<string, ReadonlySet<string>>
): Map<string, string[]> {
  const boundPaths = [...rawDepsByPath.keys()]
  const graph = new Map<string, string[]>()
  for (const [source, deps] of rawDepsByPath.entries()) {
    const targets: string[] = []
    for (let idx = 0; idx < boundPaths.length; idx += 1) {
      const candidate = boundPaths[idx]!
      if (hasAnyOverlappingDep(deps, candidate)) targets.push(candidate)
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
  if ('equals' in rule) {
    return Array.isArray(actual)
      ? actual.some((item) => item === rule.equals)
      : actual === rule.equals
  }
  if ('in' in rule) {
    return Array.isArray(actual)
      ? actual.some((item) => rule.in.some((candidate) => candidate === item))
      : rule.in.some((candidate) => candidate === actual)
  }
  const isTruthy = Array.isArray(actual) ? actual.length > 0 : Boolean(actual)
  return rule.truthy ? isTruthy : !isTruthy
}

function collectVisibleBoundPathsFallback(
  node: A2UINode,
  model: A2UIDataModel,
  visible: Set<string>
): void {
  if (!evaluateA2UIVisibleWhenRule(node.visibleWhen, model)) return
  if ('bindPath' in node) visible.add(node.bindPath)
  if (node.type === 'Stack' || node.type === 'Section') {
    for (const child of node.children) collectVisibleBoundPathsFallback(child, model, visible)
  } else if (node.type === 'Tabs') {
    for (const tab of node.items) {
      for (const child of tab.children) collectVisibleBoundPathsFallback(child, model, visible)
    }
  }
}

function pruneHiddenPathsFallback(
  rawModel: A2UIDataModel,
  hiddenPaths: Iterable<string>
): A2UIDataModel {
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

function resolveCyclicFallbackModel(root: A2UINode, rawModel: A2UIDataModel): A2UIDataModel {
  const plan = getCompiledA2UIRootPlan(root)
  if (plan.controls.length === 0) return rawModel
  const baseModel = normalizeDraftNumberFieldsFast(rawModel, plan.numberTextFields)
  const allBoundPaths = plan.controls.map((c) => c.bindPath)
  let effective = baseModel
  const history: Array<{ key: string; hidden: readonly string[] }> = []
  const maxPasses = allBoundPaths.length + 2
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const visible = new Set<string>()
    collectVisibleBoundPathsFallback(root, effective, visible)
    const hiddenPaths = allBoundPaths.filter((bp) => !visible.has(bp))
    if (pass === 0 && hiddenPaths.length === 0) return baseModel
    const hiddenKey = hiddenPaths.join('\0')
    if (history.length > 0 && history[history.length - 1]?.key === hiddenKey) return effective
    const repeatIdx = history.findIndex((entry) => entry.key === hiddenKey)
    if (repeatIdx >= 0) {
      return pruneHiddenPathsFallback(
        baseModel,
        collectCycleHiddenPaths(history, repeatIdx, hiddenPaths)
      )
    }
    history.push({ key: hiddenKey, hidden: hiddenPaths })
    effective = pruneHiddenPathsFallback(baseModel, hiddenPaths)
  }
  return effective
}

/**
 * Projects `rawModel` onto the fixed-point effective model of currently visible controls.
 * Validated acyclic surfaces execute in a single compiled topological pass (`O(B)` with zero
 * AST traversals or `Set` allocations); unvalidated cyclic ASTs fall back to cycle convergence.
 */
export function resolveVisibleA2UIDataModel(
  root: A2UINode,
  rawModel: A2UIDataModel
): A2UIDataModel {
  const plan = getCompiledA2UIRootPlan(root)
  if (plan.isAcyclic) {
    return resolveAcyclicEffectiveA2UIDataModel(plan, rawModel)
  }
  return resolveCyclicFallbackModel(root, rawModel)
}
