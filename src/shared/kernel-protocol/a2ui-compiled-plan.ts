import {
  isForbiddenA2UIKey,
  isPlainA2UIRecord,
  isSafeA2UIDecimalString,
  isSafeA2UIPath,
  type A2UIButtonNode,
  type A2UIDataModel,
  type A2UIDataValue,
  type A2UINode,
  type A2UIScalarComparison,
  type A2UIVisibleWhen
} from './a2ui-guards'

export type BoundA2UIControlNode = Extract<A2UINode, { bindPath: string }>
export type EnclosingA2UITabRef = { tabsPathKey: string; tabId: string }

type RuleBase = { path: string; segments: readonly string[]; boundControlIndex: number }

export type CompiledVisibilityRule =
  | (RuleBase & { op: 'equals'; expected: A2UIScalarComparison })
  | (RuleBase & {
      op: 'in'
      candidates: readonly A2UIScalarComparison[]
      candidateSet: ReadonlySet<A2UIScalarComparison>
    })
  | (RuleBase & { op: 'truthy'; truthy: boolean })

export type CompiledBoundControl = {
  ctrlIndex: number
  node: BoundA2UIControlNode
  bindPath: string
  segments: readonly string[]
  seg0: string
  seg1: string | null
  fast2Seg: boolean
  setValue: (model: A2UIDataModel, value: A2UIDataValue) => A2UIDataModel
  label: string
  isNumberTextField: boolean
  isVisibilityTrigger: boolean
  allowedSet?: ReadonlySet<string>
  optionLabelMap?: ReadonlyMap<string, string>
  visibilityChain: readonly CompiledVisibilityRule[]
  enclosingTabChain: readonly EnclosingA2UITabRef[]
  enclosingTabsRecord?: Record<string, string>
  leafTab?: EnclosingA2UITabRef
  enclosingCollapsibleSections: readonly string[]
}

export type CompiledButtonDescriptor = {
  node: A2UIButtonNode
  nodeKey: string
  visibilityChain: readonly CompiledVisibilityRule[]
}

export type CompiledA2UIRootPlan = {
  controls: readonly CompiledBoundControl[]
  topologicalControls: readonly CompiledBoundControl[]
  controlByPath: ReadonlyMap<string, CompiledBoundControl>
  controlLookup: Readonly<Record<string, CompiledBoundControl | undefined>>
  numberTextFields: readonly CompiledBoundControl[]
  buttons: readonly CompiledButtonDescriptor[]
  hasAnyVisibleWhen: boolean
  hasTabsOrCollapsibleSections: boolean
  hasPartialPathOverlap: boolean
  isAcyclic: boolean
  triggerPaths: ReadonlySet<string>
  triggerList: readonly string[]
}

const ROOT_PLAN_CACHE = new WeakMap<A2UINode, CompiledA2UIRootPlan>()
const ALLOWED_SET_CACHE = new WeakMap<object, ReadonlySet<string>>()
let lastPlanRoot: A2UINode | null = null
let lastCompiledPlan: CompiledA2UIRootPlan | null = null

export const HIDDEN_A2UI_CONTROL_VALUE = Symbol('hidden_a2ui_control')

const EMPTY_LOOKUP = Object.freeze(
  Object.create(null) as Record<string, CompiledBoundControl | undefined>
)
const EMPTY_CYCLIC_PLAN: CompiledA2UIRootPlan = {
  controls: [],
  topologicalControls: [],
  controlByPath: new Map(),
  controlLookup: EMPTY_LOOKUP,
  numberTextFields: [],
  buttons: [],
  hasAnyVisibleWhen: false,
  hasTabsOrCollapsibleSections: false,
  hasPartialPathOverlap: false,
  isAcyclic: false,
  triggerPaths: new Set(),
  triggerList: []
}

export function getCachedNodeAllowedSet(
  node: Extract<A2UINode, { type: 'Select' | 'CheckboxGroup' | 'SelectableTable' }>
): ReadonlySet<string> {
  const cached = ALLOWED_SET_CACHE.get(node)
  if (cached) return cached
  const set =
    node.type === 'SelectableTable'
      ? new Set(node.rows.map((r) => r.id))
      : new Set(node.options.map((o) => o.value))
  ALLOWED_SET_CACHE.set(node, set)
  return set
}

export function compileSafePathSegments(path: string): readonly string[] | null {
  if (!isSafeA2UIPath(path)) return null
  return path.includes('.') ? path.split('.') : [path]
}

export function getAtA2UISegments(model: A2UIDataModel, segs: readonly string[]): unknown {
  if (segs.length === 1) {
    const s0 = segs[0]!
    const v0 = model[s0]
    return v0 !== undefined || Object.hasOwn(model, s0) ? v0 : undefined
  }
  let cursor: unknown = model
  for (let idx = 0; idx < segs.length; idx += 1) {
    const seg = segs[idx]!
    if (!isPlainA2UIRecord(cursor) || !Object.hasOwn(cursor, seg)) return undefined
    cursor = cursor[seg]
  }
  return cursor
}

export function readCompiledControlValue(
  ctrl: CompiledBoundControl,
  model: A2UIDataModel
): unknown {
  if (!ctrl.fast2Seg) return getAtA2UISegments(model, ctrl.segments)
  const v0 = model[ctrl.seg0]
  if (ctrl.seg1 === null) return v0
  return typeof v0 === 'object' && v0 !== null && !Array.isArray(v0)
    ? (v0 as Record<string, unknown>)[ctrl.seg1]
    : undefined
}

function setNestedSegments(
  current: A2UIDataModel,
  segs: readonly string[],
  idx: number,
  value: A2UIDataValue
): A2UIDataModel {
  const key = segs[idx]!
  if (isForbiddenA2UIKey(key)) return current
  if (idx === segs.length - 1) {
    const prev = current[key]
    return Object.is(prev, value) && (prev !== undefined || Object.hasOwn(current, key))
      ? current
      : { ...current, [key]: value }
  }
  const existing = Object.hasOwn(current, key) ? current[key] : undefined
  const childRec = isPlainA2UIRecord(existing) ? (existing as A2UIDataModel) : {}
  const nextChild = setNestedSegments(childRec, segs, idx + 1, value)
  return nextChild === existing ? current : { ...current, [key]: nextChild }
}

export function setAtA2UISegments(
  model: A2UIDataModel,
  segs: readonly string[],
  value: A2UIDataValue
): A2UIDataModel {
  return setNestedSegments(model, segs, 0, value)
}

function buildCompiledSegmentSetter(
  segs: readonly string[]
): (model: A2UIDataModel, value: A2UIDataValue) => A2UIDataModel {
  if (segs.length === 1) {
    const s0 = segs[0]!
    return (model, value) => {
      const prev = model[s0]
      return Object.is(prev, value) && (prev !== undefined || Object.hasOwn(model, s0))
        ? model
        : { ...model, [s0]: value }
    }
  }
  if (segs.length === 2) {
    const s0 = segs[0]!
    const s1 = segs[1]!
    return (model, value) => {
      const c1 = model[s0]
      if (typeof c1 === 'object' && c1 !== null && !Array.isArray(c1)) {
        const rec = c1 as A2UIDataModel
        const prev = rec[s1]
        if (Object.is(prev, value) && (prev !== undefined || Object.hasOwn(rec, s1))) return model
        return { ...model, [s0]: { ...rec, [s1]: value } }
      }
      return { ...model, [s0]: { [s1]: value } }
    }
  }
  return (model, value) => setNestedSegments(model, segs, 0, value)
}

export function setMutableA2UISegments(
  target: A2UIDataModel,
  segs: readonly string[],
  value: A2UIDataValue
): void {
  const len = segs.length
  if (len === 1) {
    target[segs[0]!] = value
    return
  }
  let cursor = target
  for (let idx = 0; idx < len - 1; idx += 1) {
    const key = segs[idx]!
    let next = cursor[key]
    if (typeof next !== 'object' || next === null || Array.isArray(next)) {
      next = {}
      cursor[key] = next as A2UIDataModel
    }
    cursor = next as A2UIDataModel
  }
  cursor[segs[len - 1]!] = value
}

function deleteNestedSegments(
  current: A2UIDataModel,
  segs: readonly string[],
  idx: number
): A2UIDataModel {
  const key = segs[idx]!
  if (!Object.hasOwn(current, key)) return current
  if (idx === segs.length - 1) {
    const next: A2UIDataModel = { ...current }
    delete next[key]
    return next
  }
  const existing = current[key]
  if (!isPlainA2UIRecord(existing)) return current
  const updatedChild = deleteNestedSegments(existing as A2UIDataModel, segs, idx + 1)
  if (updatedChild === existing) return current
  const next: A2UIDataModel = { ...current }
  if (Object.keys(updatedChild).length === 0) delete next[key]
  else next[key] = updatedChild
  return next
}

export function deleteAtA2UISegments(model: A2UIDataModel, segs: readonly string[]): A2UIDataModel {
  return deleteNestedSegments(model, segs, 0)
}

export function pathsOverlapFast(a: string, b: string): boolean {
  if (a === b) return true
  if (a.length > b.length) return a.charCodeAt(b.length) === 46 && a.startsWith(b)
  return b.length > a.length && b.charCodeAt(a.length) === 46 && b.startsWith(a)
}

function compileRule(rule: A2UIVisibleWhen): CompiledVisibilityRule | null {
  const segments = compileSafePathSegments(rule.path)
  if (!segments) return null
  const base = { path: rule.path, segments, boundControlIndex: -1 }
  if ('equals' in rule) return { ...base, op: 'equals', expected: rule.equals }
  if ('in' in rule) {
    return { ...base, op: 'in', candidates: rule.in, candidateSet: new Set(rule.in) }
  }
  return { ...base, op: 'truthy', truthy: rule.truthy }
}

function matchCompiledRuleValue(rule: CompiledVisibilityRule, actual: unknown): boolean {
  if (rule.op === 'equals') {
    return Array.isArray(actual)
      ? actual.includes(rule.expected as never)
      : actual === rule.expected
  }
  if (rule.op === 'in') {
    return Array.isArray(actual)
      ? actual.some((item) => rule.candidateSet.has(item))
      : rule.candidateSet.has(actual as A2UIScalarComparison)
  }
  const isTruthy = Array.isArray(actual) ? actual.length > 0 : Boolean(actual)
  return rule.truthy ? isTruthy : !isTruthy
}

export function evaluateCompiledRule(rule: CompiledVisibilityRule, model: A2UIDataModel): boolean {
  return matchCompiledRuleValue(rule, getAtA2UISegments(model, rule.segments))
}

export function evaluateCompiledChain(
  chain: readonly CompiledVisibilityRule[],
  model: A2UIDataModel
): boolean {
  for (let idx = 0; idx < chain.length; idx += 1) {
    if (!evaluateCompiledRule(chain[idx]!, model)) return false
  }
  return true
}

export function evaluateCompiledChainFromValues(
  chain: readonly CompiledVisibilityRule[],
  effectiveValues: readonly unknown[],
  fallbackModel: A2UIDataModel
): boolean {
  for (let idx = 0; idx < chain.length; idx += 1) {
    const rule = chain[idx]!
    const srcIdx = rule.boundControlIndex
    const raw =
      srcIdx >= 0 ? effectiveValues[srcIdx] : getAtA2UISegments(fallbackModel, rule.segments)
    if (!matchCompiledRuleValue(rule, raw === HIDDEN_A2UI_CONTROL_VALUE ? undefined : raw)) {
      return false
    }
  }
  return true
}

type CompileWalkAcc = {
  controls: CompiledBoundControl[]
  allRules: CompiledVisibilityRule[]
  buttons: CompiledButtonDescriptor[]
  triggerSet: Set<string>
  hasAnyVisibleWhen: boolean
  hasTabsOrCollapsibleSections: boolean
}

type CompileAncestors = {
  rules: readonly CompiledVisibilityRule[]
  tabs: readonly EnclosingA2UITabRef[]
  sections: readonly string[]
}

function resolveFast2SegInfo(segments: readonly string[]): {
  seg0: string
  seg1: string | null
  fast2Seg: boolean
} {
  const seg0 = segments[0]!
  const seg1 = segments.length === 2 ? segments[1]! : null
  const fast2Seg =
    segments.length <= 2 &&
    !(seg0 in Object.prototype) &&
    (seg1 === null || !(seg1 in Object.prototype))
  return { seg0, seg1, fast2Seg }
}

function resolveControlNodeMeta(node: BoundA2UIControlNode): {
  label: string
  isNumberTextField: boolean
  allowedSet?: ReadonlySet<string>
  optionLabelMap?: ReadonlyMap<string, string>
} {
  const allowedSet =
    node.type === 'Select' || node.type === 'CheckboxGroup' || node.type === 'SelectableTable'
      ? getCachedNodeAllowedSet(node)
      : undefined
  const optionLabelMap =
    node.type === 'Select' || node.type === 'CheckboxGroup'
      ? new Map(node.options.map((opt) => [opt.value, opt.label]))
      : undefined
  return {
    label: 'label' in node ? node.label : (node.title ?? node.bindPath),
    isNumberTextField: node.type === 'TextField' && node.inputType === 'number',
    ...(allowedSet ? { allowedSet } : {}),
    ...(optionLabelMap ? { optionLabelMap } : {})
  }
}

function buildControlDescriptor(
  ctrlIndex: number,
  node: BoundA2UIControlNode,
  segments: readonly string[],
  anc: CompileAncestors
): CompiledBoundControl {
  const hasTabs = anc.tabs.length > 0
  return {
    ctrlIndex,
    node,
    bindPath: node.bindPath,
    segments,
    ...resolveFast2SegInfo(segments),
    setValue: buildCompiledSegmentSetter(segments),
    ...resolveControlNodeMeta(node),
    isVisibilityTrigger: false,
    visibilityChain: anc.rules,
    enclosingTabChain: anc.tabs,
    ...(hasTabs
      ? {
          enclosingTabsRecord: Object.fromEntries(anc.tabs.map((t) => [t.tabsPathKey, t.tabId])),
          leafTab: anc.tabs[anc.tabs.length - 1]!
        }
      : {}),
    enclosingCollapsibleSections: anc.sections
  }
}

function walkCompileChildren(
  children: readonly A2UINode[],
  prefix: string,
  anc: CompileAncestors,
  acc: CompileWalkAcc
): void {
  for (let idx = 0; idx < children.length; idx += 1) {
    walkCompileNode(children[idx]!, `${prefix}.${idx}`, anc, acc)
  }
}

function walkCompileNode(
  node: A2UINode,
  nodeKey: string,
  anc: CompileAncestors,
  acc: CompileWalkAcc
): void {
  let rules = anc.rules
  if (node.visibleWhen) {
    acc.hasAnyVisibleWhen = true
    acc.triggerSet.add(node.visibleWhen.path)
    const compiled = compileRule(node.visibleWhen)
    if (compiled) {
      acc.allRules.push(compiled)
      rules = [...anc.rules, compiled]
    }
  }
  const nextAnc: CompileAncestors = rules === anc.rules ? anc : { ...anc, rules }
  if ('bindPath' in node) {
    const segs = compileSafePathSegments(node.bindPath)
    if (segs) acc.controls.push(buildControlDescriptor(acc.controls.length, node, segs, nextAnc))
    return
  }
  if (node.type === 'Button') {
    if (node.actionId !== 'cancel') {
      acc.buttons.push({ node, nodeKey, visibilityChain: nextAnc.rules })
    }
    return
  }
  if (node.type === 'Stack') {
    walkCompileChildren(node.children, nodeKey, nextAnc, acc)
  } else if (node.type === 'Section') {
    const secAnc = node.collapsible
      ? ((acc.hasTabsOrCollapsibleSections = true),
        { ...nextAnc, sections: [...nextAnc.sections, nodeKey] })
      : nextAnc
    walkCompileChildren(node.children, nodeKey, secAnc, acc)
  } else if (node.type === 'Tabs') {
    acc.hasTabsOrCollapsibleSections = true
    for (const tab of node.items) {
      const tabAnc = {
        ...nextAnc,
        tabs: [...nextAnc.tabs, { tabsPathKey: nodeKey, tabId: tab.id }]
      }
      walkCompileChildren(tab.children, `${nodeKey}.${tab.id}`, tabAnc, acc)
    }
  }
}

function addTargetControlEdges(
  controls: readonly CompiledBoundControl[],
  targetIdx: number,
  dependents: number[][],
  inDegree: Int32Array
): boolean {
  const target = controls[targetIdx]!
  if (target.visibilityChain.length === 0) return true
  for (let srcIdx = 0; srcIdx < controls.length; srcIdx += 1) {
    const srcPath = controls[srcIdx]!.bindPath
    if (!target.visibilityChain.some((rule) => pathsOverlapFast(rule.path, srcPath))) continue
    if (srcIdx === targetIdx) return false
    dependents[srcIdx]!.push(targetIdx)
    inDegree[targetIdx] += 1
  }
  return true
}

function sortControlsTopologically(controls: readonly CompiledBoundControl[]): {
  ordered: readonly CompiledBoundControl[]
  isAcyclic: boolean
} {
  const n = controls.length
  if (n <= 1) {
    const selfCycle =
      n === 1 &&
      controls[0]!.visibilityChain.some((r) => pathsOverlapFast(r.path, controls[0]!.bindPath))
    return { ordered: controls, isAcyclic: !selfCycle }
  }
  const inDegree = new Int32Array(n)
  const dependents: number[][] = Array.from({ length: n }, () => [])
  for (let targetIdx = 0; targetIdx < n; targetIdx += 1) {
    if (!addTargetControlEdges(controls, targetIdx, dependents, inDegree)) {
      return { ordered: controls, isAcyclic: false }
    }
  }
  const queue: number[] = []
  for (let idx = 0; idx < n; idx += 1) {
    if (inDegree[idx] === 0) queue.push(idx)
  }
  const ordered: CompiledBoundControl[] = []
  for (let head = 0; head < queue.length; head += 1) {
    const curr = queue[head]!
    ordered.push(controls[curr]!)
    for (const nextIdx of dependents[curr]!) {
      inDegree[nextIdx] -= 1
      if (inDegree[nextIdx] === 0) queue.push(nextIdx)
    }
  }
  return { ordered: ordered.length === n ? ordered : controls, isAcyclic: ordered.length === n }
}

function linkRulesAndTriggers(
  controls: CompiledBoundControl[],
  allRules: CompiledVisibilityRule[],
  controlLookup: Readonly<Record<string, CompiledBoundControl | undefined>>,
  triggerList: readonly string[]
): boolean {
  let hasPartialPathOverlap = false
  for (let idx = 0; idx < allRules.length; idx += 1) {
    const rule = allRules[idx]!
    const exact = controlLookup[rule.path]
    if (exact !== undefined) rule.boundControlIndex = exact.ctrlIndex
    else if (controls.some((c) => pathsOverlapFast(rule.path, c.bindPath))) {
      hasPartialPathOverlap = true
    }
  }
  for (let idx = 0; idx < controls.length; idx += 1) {
    const ctrl = controls[idx]!
    ctrl.isVisibilityTrigger = triggerList.some((tp) => pathsOverlapFast(tp, ctrl.bindPath))
  }
  return hasPartialPathOverlap
}

function hasCyclicAst(curr: unknown, visited: Set<object>): boolean {
  if (!isPlainA2UIRecord(curr)) return false
  if (visited.has(curr)) return true
  visited.add(curr)
  const childCycle =
    (Array.isArray(curr.children) && curr.children.some((c) => hasCyclicAst(c, visited))) ||
    (Array.isArray(curr.items) &&
      curr.items.some(
        (t) =>
          isPlainA2UIRecord(t) &&
          Array.isArray(t.children) &&
          t.children.some((c) => hasCyclicAst(c, visited))
      ))
  visited.delete(curr)
  return childCycle
}

export function getCompiledA2UIRootPlan(root: A2UINode): CompiledA2UIRootPlan {
  if (root === lastPlanRoot) return lastCompiledPlan!
  const cached = ROOT_PLAN_CACHE.get(root)
  if (cached) {
    lastPlanRoot = root
    lastCompiledPlan = cached
    return cached
  }
  if (hasCyclicAst(root, new Set())) return EMPTY_CYCLIC_PLAN
  const acc: CompileWalkAcc = {
    controls: [],
    allRules: [],
    buttons: [],
    triggerSet: new Set(),
    hasAnyVisibleWhen: false,
    hasTabsOrCollapsibleSections: false
  }
  walkCompileNode(root, 'root', { rules: [], tabs: [], sections: [] }, acc)
  const controlLookup = Object.create(null) as Record<string, CompiledBoundControl | undefined>
  for (const ctrl of acc.controls) controlLookup[ctrl.bindPath] = ctrl
  const triggerList = [...acc.triggerSet]
  const hasPartialPathOverlap = acc.hasAnyVisibleWhen
    ? linkRulesAndTriggers(acc.controls, acc.allRules, controlLookup, triggerList)
    : false
  const topo = acc.hasAnyVisibleWhen
    ? sortControlsTopologically(acc.controls)
    : { ordered: acc.controls, isAcyclic: true }
  const plan: CompiledA2UIRootPlan = {
    controls: acc.controls,
    topologicalControls: topo.ordered,
    controlByPath: new Map(acc.controls.map((c) => [c.bindPath, c])),
    controlLookup,
    numberTextFields: acc.controls.filter((c) => c.isNumberTextField),
    buttons: acc.buttons,
    hasAnyVisibleWhen: acc.hasAnyVisibleWhen,
    hasTabsOrCollapsibleSections: acc.hasTabsOrCollapsibleSections,
    hasPartialPathOverlap,
    isAcyclic: topo.isAcyclic,
    triggerPaths: acc.triggerSet,
    triggerList
  }
  ROOT_PLAN_CACHE.set(root, plan)
  lastPlanRoot = root
  lastCompiledPlan = plan
  return plan
}

export function isA2UIVisibilityTriggerPath(plan: CompiledA2UIRootPlan, bindPath: string): boolean {
  if (!plan.hasAnyVisibleWhen) return false
  const ctrl = plan.controlLookup[bindPath]
  if (ctrl !== undefined) return ctrl.isVisibilityTrigger
  return (
    plan.triggerPaths.has(bindPath) || plan.triggerList.some((tp) => pathsOverlapFast(tp, bindPath))
  )
}

export function coerceDraftNumberPreviewValue(val: unknown): unknown {
  if (typeof val === 'number') return Object.is(val, -0) ? 0 : val
  if (typeof val !== 'string') return val
  const cleaned = val.includes('\0') ? val.replace(/\0/gu, '').trim() : val.trim()
  if (cleaned.length === 0) return null
  if (!isSafeA2UIDecimalString(cleaned)) return val
  const parsed = Number(cleaned)
  return Number.isFinite(parsed) ? (Object.is(parsed, -0) ? 0 : parsed) : val
}

export function normalizeDraftNumberFieldsFast(
  rawModel: A2UIDataModel,
  numberFields: readonly CompiledBoundControl[]
): A2UIDataModel {
  let normalized = rawModel
  for (let idx = 0; idx < numberFields.length; idx += 1) {
    const item = numberFields[idx]!
    if (!item.isVisibilityTrigger) continue
    const prev = readCompiledControlValue(item, normalized)
    const next = coerceDraftNumberPreviewValue(prev)
    if (!Object.is(prev, next)) normalized = item.setValue(normalized, next as A2UIDataValue)
  }
  return normalized
}

export function resolveAcyclicEffectiveA2UIDataModel(
  plan: CompiledA2UIRootPlan,
  rawModel: A2UIDataModel
): A2UIDataModel {
  if (!plan.hasAnyVisibleWhen && plan.numberTextFields.length === 0) return rawModel
  let effective = rawModel
  for (let idx = 0; idx < plan.numberTextFields.length; idx += 1) {
    const item = plan.numberTextFields[idx]!
    const prev = readCompiledControlValue(item, effective)
    const next = coerceDraftNumberPreviewValue(prev)
    if (!Object.is(prev, next)) effective = item.setValue(effective, next as A2UIDataValue)
  }
  if (!plan.hasAnyVisibleWhen) return effective
  for (const ctrl of plan.topologicalControls) {
    if (
      ctrl.visibilityChain.length > 0 &&
      !evaluateCompiledChain(ctrl.visibilityChain, effective)
    ) {
      effective = deleteAtA2UISegments(effective, ctrl.segments)
    }
  }
  return effective
}
