import {
  isPlainA2UIRecord,
  isSafeA2UIDecimalString,
  type A2UIButtonNode,
  type A2UIDataModel,
  type A2UIDataValue,
  type A2UINode,
  type A2UIScalarComparison,
  type A2UIVisibleWhen
} from './a2ui-guards'
import {
  buildCompiledSegmentSetter,
  compileSafePathSegments,
  deleteAtA2UISegments,
  getAtA2UISegments,
  pathsOverlapFast,
  setAtA2UISegments,
  setMutableA2UISegments
} from './a2ui-segments'

export {
  compileSafePathSegments,
  deleteAtA2UISegments,
  getAtA2UISegments,
  pathsOverlapFast,
  setAtA2UISegments,
  setMutableA2UISegments
}

export type BoundA2UIControlNode = Extract<A2UINode, { bindPath: string }>
export type EnclosingA2UITabRef = { tabsPathKey: string; tabId: string }
export type EnclosingButtonSectionRef = { key: string; defaultExpanded: boolean }
export type EnclosingButtonTabRef = {
  tabsPathKey: string
  tabId: string
  firstTabId: string
  tabIds: ReadonlySet<string>
  tabsNode: Extract<A2UINode, { type: 'Tabs' }>
}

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
  enclosingCollapsibleSections: readonly EnclosingButtonSectionRef[]
  enclosingTabs: readonly EnclosingButtonTabRef[]
}

export type CompiledA2UIRootPlan = {
  controls: readonly CompiledBoundControl[]
  topologicalControls: readonly CompiledBoundControl[]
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

function compileRule(rule: A2UIVisibleWhen): CompiledVisibilityRule | null {
  const segments = compileSafePathSegments(rule.path)
  if (!segments) return null
  const base = { path: rule.path, segments, boundControlIndex: -1 }
  if ('equals' in rule) return { ...base, op: 'equals', expected: rule.equals }
  if ('in' in rule)
    return { ...base, op: 'in', candidates: rule.in, candidateSet: new Set(rule.in) }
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
  return rule.truthy === (Array.isArray(actual) ? actual.length > 0 : Boolean(actual))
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
  buttonTabs: readonly EnclosingButtonTabRef[]
  sections: readonly string[]
  buttonSections: readonly EnclosingButtonSectionRef[]
}

function isFast2SegmentPath(
  segments: readonly string[],
  seg0: string,
  seg1: string | null
): boolean {
  return (
    segments.length <= 2 &&
    !(seg0 in Object.prototype) &&
    (seg1 === null || !(seg1 in Object.prototype))
  )
}

function resolveControlChoiceCaches(node: BoundA2UIControlNode): {
  allowedSet?: ReadonlySet<string>
  optionLabelMap?: ReadonlyMap<string, string>
} {
  if (node.type === 'SelectableTable') return { allowedSet: getCachedNodeAllowedSet(node) }
  if (node.type === 'Select' || node.type === 'CheckboxGroup') {
    return {
      allowedSet: getCachedNodeAllowedSet(node),
      optionLabelMap: new Map(node.options.map((opt) => [opt.value, opt.label]))
    }
  }
  return {}
}

function buildControlDescriptor(
  ctrlIndex: number,
  node: BoundA2UIControlNode,
  segments: readonly string[],
  anc: CompileAncestors
): CompiledBoundControl {
  const seg0 = segments[0]!
  const seg1 = segments.length === 2 ? segments[1]! : null
  const tabMeta =
    anc.tabs.length > 0
      ? {
          enclosingTabsRecord: Object.fromEntries(anc.tabs.map((t) => [t.tabsPathKey, t.tabId])),
          leafTab: anc.tabs[anc.tabs.length - 1]!
        }
      : {}
  return {
    ctrlIndex,
    node,
    bindPath: node.bindPath,
    segments,
    seg0,
    seg1,
    fast2Seg: isFast2SegmentPath(segments, seg0, seg1),
    setValue: buildCompiledSegmentSetter(segments),
    label: 'label' in node ? node.label : (node.title ?? node.bindPath),
    isNumberTextField: node.type === 'TextField' && node.inputType === 'number',
    isVisibilityTrigger: false,
    ...resolveControlChoiceCaches(node),
    visibilityChain: anc.rules,
    enclosingTabChain: anc.tabs,
    ...tabMeta,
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

function walkCompileContainerNode(
  node: Extract<A2UINode, { type: 'Stack' | 'Section' | 'Tabs' }>,
  nodeKey: string,
  nextAnc: CompileAncestors,
  acc: CompileWalkAcc
): void {
  if (node.type === 'Stack') return walkCompileChildren(node.children, nodeKey, nextAnc, acc)
  if (node.type === 'Section') {
    if (!node.collapsible) return walkCompileChildren(node.children, nodeKey, nextAnc, acc)
    acc.hasTabsOrCollapsibleSections = true
    const defaultExpanded = node.defaultExpanded ?? true
    return walkCompileChildren(
      node.children,
      nodeKey,
      {
        ...nextAnc,
        sections: [...nextAnc.sections, nodeKey],
        buttonSections: [...nextAnc.buttonSections, { key: nodeKey, defaultExpanded }]
      },
      acc
    )
  }
  acc.hasTabsOrCollapsibleSections = true
  const firstTabId = node.items[0]?.id ?? ''
  const tabIds = new Set(node.items.map((item) => item.id))
  for (const tab of node.items) {
    walkCompileChildren(
      tab.children,
      `${nodeKey}.${tab.id}`,
      {
        ...nextAnc,
        tabs: [...nextAnc.tabs, { tabsPathKey: nodeKey, tabId: tab.id }],
        buttonTabs: [
          ...nextAnc.buttonTabs,
          { tabsPathKey: nodeKey, tabId: tab.id, firstTabId, tabIds, tabsNode: node }
        ]
      },
      acc
    )
  }
}

function walkCompileNode(
  node: A2UINode,
  nodeKey: string,
  anc: CompileAncestors,
  acc: CompileWalkAcc
): void {
  let nextAnc = anc
  if (node.visibleWhen) {
    acc.hasAnyVisibleWhen = true
    acc.triggerSet.add(node.visibleWhen.path)
    const compiled = compileRule(node.visibleWhen)
    if (compiled) {
      acc.allRules.push(compiled)
      nextAnc = { ...anc, rules: [...anc.rules, compiled] }
    }
  }
  if ('bindPath' in node) {
    const segs = compileSafePathSegments(node.bindPath)
    if (segs) acc.controls.push(buildControlDescriptor(acc.controls.length, node, segs, nextAnc))
  } else if (node.type === 'Button') {
    if (node.actionId !== 'cancel') {
      acc.buttons.push({
        node,
        nodeKey,
        visibilityChain: nextAnc.rules,
        enclosingCollapsibleSections: nextAnc.buttonSections,
        enclosingTabs: nextAnc.buttonTabs
      })
    }
  } else if (node.type === 'Stack' || node.type === 'Section' || node.type === 'Tabs') {
    walkCompileContainerNode(node, nodeKey, nextAnc, acc)
  }
}

function addTargetControlEdges(
  controls: readonly CompiledBoundControl[],
  targetIdx: number,
  dependents: number[][],
  inDegree: Int32Array
): boolean {
  const chain = controls[targetIdx]!.visibilityChain
  if (chain.length === 0) return true
  for (let srcIdx = 0; srcIdx < controls.length; srcIdx += 1) {
    const srcPath = controls[srcIdx]!.bindPath
    if (!chain.some((rule) => pathsOverlapFast(rule.path, srcPath))) continue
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
  for (let idx = 0; idx < n; idx += 1) {
    if (!addTargetControlEdges(controls, idx, dependents, inDegree)) {
      return { ordered: controls, isAcyclic: false }
    }
  }
  const queue: number[] = []
  for (let idx = 0; idx < n; idx += 1) if (inDegree[idx] === 0) queue.push(idx)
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
  for (const rule of allRules) {
    const exact = controlLookup[rule.path]
    if (exact !== undefined) rule.boundControlIndex = exact.ctrlIndex
    else if (controls.some((c) => pathsOverlapFast(rule.path, c.bindPath))) {
      hasPartialPathOverlap = true
    }
  }
  for (const ctrl of controls) {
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
  walkCompileNode(
    root,
    'root',
    { rules: [], tabs: [], buttonTabs: [], sections: [], buttonSections: [] },
    acc
  )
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
  for (const item of numberFields) {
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
  for (const item of plan.numberTextFields) {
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
