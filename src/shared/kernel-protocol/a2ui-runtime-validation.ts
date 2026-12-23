import { pathsOverlapFast } from './a2ui-compiled-plan'
import {
  A2UI_COMPONENT_TYPES,
  A2UI_MAX_DEPTH,
  A2UI_MAX_NODES,
  A2UI_MAX_TABS,
  isObjectProtoEnumerablyClean,
  isPlainA2UIRecord,
  isSafeA2UIIdentifier,
  isSafeA2UIText,
  type A2UIDataModel,
  type A2UINode,
  type A2UISectionNode,
  type A2UIStackNode,
  type A2UISurfacePayload,
  type A2UITabItem,
  type A2UITabsNode,
  type A2UIVisibleWhen
} from './a2ui-guards'
import {
  parseA2UIInteractionResultStrict,
  parseA2UIReceiptDetailsStrict,
  parseA2UIReceiptEntryStrict,
  validateA2UIDataModelRecord,
  validateA2UIUserDataModelRecord
} from './a2ui-data-parsers'
import {
  dispatchA2UILeafNode,
  formatUnexpectedA2UIKeysReason,
  hasStrictPlainKeys,
  isOptBool,
  isOptEnum,
  isOptSafeText,
  readOptionalVisibleWhen,
  type A2UINodeParseResult
} from './a2ui-leaf-parsers'
import {
  findA2UIVisibleWhenCycle,
  getA2UIValueAtPath,
  isA2UIPathResolvableInSurface,
  isSelfReferentialVisibleWhen
} from './a2ui-visibility'

export {
  parseA2UIInteractionResultStrict,
  parseA2UIReceiptDetailsStrict,
  parseA2UIReceiptEntryStrict,
  validateA2UIDataModelRecord,
  validateA2UIUserDataModelRecord
}

const SURFACE_KEYS = new Set(['title', 'description', 'root', 'dataModel'])
const TAB_ITEM_KEYS = new Set(['id', 'label', 'children'])
const STACK_DIRECTIONS = new Set(['row', 'column'])
const STACK_GAPS = new Set(['sm', 'md', 'lg'])

const NODE_ALLOWED_KEYS: Record<string, ReadonlySet<string>> = {
  Stack: new Set(['type', 'direction', 'gap', 'children', 'visibleWhen']),
  Section: new Set([
    'type',
    'title',
    'description',
    'collapsible',
    'defaultExpanded',
    'children',
    'visibleWhen'
  ]),
  Tabs: new Set(['type', 'items', 'visibleWhen']),
  Text: new Set(['type', 'text', 'variant', 'tone', 'visibleWhen']),
  Badge: new Set(['type', 'label', 'status', 'visibleWhen']),
  SelectableTable: new Set([
    'type',
    'title',
    'columns',
    'rows',
    'bindPath',
    'maxSelect',
    'required',
    'helperText',
    'visibleWhen'
  ]),
  TextField: new Set([
    'type',
    'bindPath',
    'label',
    'inputType',
    'placeholder',
    'helperText',
    'required',
    'min',
    'max',
    'visibleWhen'
  ]),
  Slider: new Set([
    'type',
    'bindPath',
    'label',
    'min',
    'max',
    'step',
    'unit',
    'helperText',
    'visibleWhen'
  ]),
  Select: new Set([
    'type',
    'bindPath',
    'label',
    'options',
    'presentation',
    'required',
    'helperText',
    'visibleWhen'
  ]),
  CheckboxGroup: new Set([
    'type',
    'bindPath',
    'label',
    'options',
    'required',
    'helperText',
    'visibleWhen'
  ]),
  Switch: new Set(['type', 'bindPath', 'label', 'helperText', 'visibleWhen']),
  Button: new Set(['type', 'actionId', 'label', 'variant', 'requiresValid', 'visibleWhen'])
}

export type A2UITreeAuditState = {
  nodeCount: number
  interactiveCount: number
  actionIds: Set<string>
  bindPaths: string[]
  visibleWhenRefs: Array<{ path: string; loc: string }>
  protoClean: boolean
}

export function splitA2UIReasonIntoIssue(
  reason: string,
  stripLeadingSegment?: string
): { path: Array<string | number>; message: string } {
  const sep = reason.indexOf(': ')
  if (sep < 0) return { path: [], message: reason }
  const rawLoc = reason.slice(0, sep)
  const message = reason.slice(sep + 2)
  const segments = rawLoc
    .split('.')
    .filter((seg) => seg.length > 0)
    .map((seg) => (/^\d+$/u.test(seg) ? Number(seg) : seg))
  if (stripLeadingSegment !== undefined && segments[0] === stripLeadingSegment) {
    segments.shift()
  }
  return { path: segments, message }
}

function pushPrecheckChildren(
  rec: Record<string, unknown>,
  nextDepth: number,
  maxChildren: number,
  stack: Array<{ node: unknown; depth: number }>
): boolean {
  if (Array.isArray(rec.children)) {
    if (rec.children.length > maxChildren) return false
    for (const child of rec.children) stack.push({ node: child, depth: nextDepth })
  }
  if (!Array.isArray(rec.items)) return true
  if (rec.items.length > A2UI_MAX_TABS + 2) return false
  for (const tab of rec.items) {
    if (!isPlainA2UIRecord(tab) || !Array.isArray(tab.children)) continue
    if (tab.children.length > maxChildren) return false
    for (const child of tab.children) stack.push({ node: child, depth: nextDepth })
  }
  return true
}

/**
 * Iterative $O(1)$-stack precheck exported for standalone tree bounds checks.
 * Note: `parseA2UINodeTree` itself already caps recursion strictly at `A2UI_MAX_DEPTH + 1` (6 frames)
 * and `A2UI_MAX_NODES + 1` (41 nodes) before visiting children, so `parseA2UISurfacePayload`
 * validates in a single tree pass without running a separate pre-traversal.
 */
export function withinA2UITreePrecheckBounds(rawRoot: unknown): boolean {
  if (!isPlainA2UIRecord(rawRoot)) return false
  const stack: Array<{ node: unknown; depth: number }> = [{ node: rawRoot, depth: 1 }]
  let count = 0
  const maxPrecheckDepth = A2UI_MAX_DEPTH + 2
  const maxPrecheckNodes = A2UI_MAX_NODES + 4
  while (stack.length > 0) {
    const current = stack.pop()!
    count += 1
    if (count > maxPrecheckNodes || current.depth > maxPrecheckDepth) return false
    if (!isPlainA2UIRecord(current.node)) continue
    if (!pushPrecheckChildren(current.node, current.depth + 1, maxPrecheckNodes, stack)) {
      return false
    }
  }
  return true
}

export function hasA2UIBindPathConflict(existing: readonly string[], candidate: string): boolean {
  for (let idx = 0; idx < existing.length; idx += 1) {
    if (pathsOverlapFast(existing[idx]!, candidate)) return true
  }
  return false
}

function registerAuditNode(node: A2UINode, state: A2UITreeAuditState, loc: string): string | null {
  if ('bindPath' in node) {
    state.interactiveCount += 1
    if (hasA2UIBindPathConflict(state.bindPaths, node.bindPath)) {
      return `${loc}.bindPath: Conflicting nested bindPath "${node.bindPath}"`
    }
    state.bindPaths.push(node.bindPath)
  } else if (node.type === 'Button') {
    if (node.actionId !== 'cancel') state.interactiveCount += 1
    if (state.actionIds.has(node.actionId)) {
      return `${loc}.actionId: Duplicate Button actionId "${node.actionId}"`
    }
    state.actionIds.add(node.actionId)
  }
  return null
}

function parseChildNodeList(
  rawChildren: unknown,
  depth: number,
  state: A2UITreeAuditState,
  loc: string
): { ok: true; children: A2UINode[] } | { ok: false; reason: string } {
  if (
    !Array.isArray(rawChildren) ||
    rawChildren.length < 1 ||
    rawChildren.length > A2UI_MAX_NODES
  ) {
    return { ok: false, reason: `${loc}: Must contain 1-${A2UI_MAX_NODES} child nodes` }
  }
  const children = new Array<A2UINode>(rawChildren.length)
  for (let idx = 0; idx < rawChildren.length; idx += 1) {
    const childRes = parseA2UINodeTree(rawChildren[idx], depth, state, `${loc}.${idx}`)
    if (!childRes.ok) return childRes
    children[idx] = childRes.node
  }
  return { ok: true, children }
}

function parseStackNode(
  rec: Record<string, unknown>,
  visibleWhen: A2UIVisibleWhen | undefined,
  depth: number,
  state: A2UITreeAuditState,
  loc: string
): A2UINodeParseResult {
  if (
    !isOptEnum<'row' | 'column'>(rec.direction, STACK_DIRECTIONS) ||
    !isOptEnum<'sm' | 'md' | 'lg'>(rec.gap, STACK_GAPS)
  ) {
    return { ok: false, reason: `${loc}: Invalid Stack attributes` }
  }
  const childrenRes = parseChildNodeList(rec.children, depth + 1, state, `${loc}.children`)
  if (!childrenRes.ok) return childrenRes
  const node: A2UIStackNode = { type: 'Stack', children: childrenRes.children }
  if (rec.direction !== undefined) node.direction = rec.direction
  if (rec.gap !== undefined) node.gap = rec.gap
  if (visibleWhen !== undefined) node.visibleWhen = visibleWhen
  return { ok: true, node }
}

function parseSectionNode(
  rec: Record<string, unknown>,
  visibleWhen: A2UIVisibleWhen | undefined,
  depth: number,
  state: A2UITreeAuditState,
  loc: string
): A2UINodeParseResult {
  if (
    !isSafeA2UIText(rec.title, true) ||
    !isOptSafeText(rec.description) ||
    !isOptBool(rec.collapsible) ||
    !isOptBool(rec.defaultExpanded)
  ) {
    return { ok: false, reason: `${loc}: Invalid Section attributes` }
  }
  const childrenRes = parseChildNodeList(rec.children, depth + 1, state, `${loc}.children`)
  if (!childrenRes.ok) return childrenRes
  const node: A2UISectionNode = {
    type: 'Section',
    title: rec.title,
    children: childrenRes.children
  }
  if (rec.description !== undefined) node.description = rec.description
  if (rec.collapsible !== undefined) node.collapsible = rec.collapsible
  if (rec.defaultExpanded !== undefined) node.defaultExpanded = rec.defaultExpanded
  if (visibleWhen !== undefined) node.visibleWhen = visibleWhen
  return { ok: true, node }
}

function parseTabsNode(
  rec: Record<string, unknown>,
  visibleWhen: A2UIVisibleWhen | undefined,
  depth: number,
  state: A2UITreeAuditState,
  loc: string
): A2UINodeParseResult {
  if (!Array.isArray(rec.items) || rec.items.length < 1 || rec.items.length > A2UI_MAX_TABS) {
    return { ok: false, reason: `${loc}.items: Tabs must contain 1-${A2UI_MAX_TABS} items` }
  }
  const seenTabIds = Object.create(null) as Record<string, true | undefined>
  const items = new Array<A2UITabItem>(rec.items.length)
  for (let idx = 0; idx < rec.items.length; idx += 1) {
    const item = rec.items[idx]
    const itemLoc = `${loc}.items.${idx}`
    if (
      !hasStrictPlainKeys(item, TAB_ITEM_KEYS, state.protoClean) ||
      typeof item.id !== 'string' ||
      !isSafeA2UIIdentifier(item.id) ||
      !isSafeA2UIText(item.label, true)
    ) {
      return {
        ok: false,
        reason: formatUnexpectedA2UIKeysReason(itemLoc, {
          subject: 'Tab item',
          raw: item,
          allowed: TAB_ITEM_KEYS,
          protoClean: state.protoClean,
          fallback: 'Invalid Tab item (requires id, label, children)'
        })
      }
    }
    if (seenTabIds[item.id]) {
      return { ok: false, reason: `${itemLoc}.id: Duplicate tab id "${item.id}"` }
    }
    seenTabIds[item.id] = true
    const childrenRes = parseChildNodeList(item.children, depth + 1, state, `${itemLoc}.children`)
    if (!childrenRes.ok) return childrenRes
    items[idx] = { id: item.id, label: item.label, children: childrenRes.children }
  }
  const node: A2UITabsNode = { type: 'Tabs', items }
  if (visibleWhen !== undefined) node.visibleWhen = visibleWhen
  return { ok: true, node }
}

function recordParsedVisibleWhen(
  raw: Record<string, unknown>,
  vis: A2UIVisibleWhen | undefined,
  state: A2UITreeAuditState,
  loc: string
): string | null {
  if (!vis) return null
  if (typeof raw.bindPath === 'string' && isSelfReferentialVisibleWhen(raw.bindPath, vis)) {
    return `${loc}.visibleWhen.path: Component cannot depend on its own bindPath "${raw.bindPath}"`
  }
  state.visibleWhenRefs.push({ path: vis.path, loc: `${loc}.visibleWhen.path` })
  return null
}

function validateA2UINodeEnvelope(
  raw: unknown,
  depth: number,
  state: A2UITreeAuditState,
  loc: string
): { ok: true; record: Record<string, unknown>; nodeType: string } | { ok: false; reason: string } {
  state.nodeCount += 1
  if (state.nodeCount > A2UI_MAX_NODES) {
    return {
      ok: false,
      reason: `${loc}: A2UI surface exceeds maximum node count (${A2UI_MAX_NODES})`
    }
  }
  if (depth > A2UI_MAX_DEPTH) {
    return {
      ok: false,
      reason: `${loc}: A2UI surface exceeds maximum nesting depth (${A2UI_MAX_DEPTH})`
    }
  }
  if (!isPlainA2UIRecord(raw) || typeof raw.type !== 'string') {
    return { ok: false, reason: `${loc}: Node must be a plain object with a valid type` }
  }
  const nodeType = raw.type
  const allowedKeys = Object.hasOwn(NODE_ALLOWED_KEYS, nodeType)
    ? NODE_ALLOWED_KEYS[nodeType]
    : undefined
  if (!allowedKeys) {
    const cleanType = nodeType.replace(/[\0\r\n]/gu, ' ')
    const safeType = cleanType.length > 32 ? `${cleanType.slice(0, 32)}…` : cleanType
    return {
      ok: false,
      reason: `${loc}: Unknown component type "${safeType}" (allowed: ${A2UI_COMPONENT_TYPES.join(', ')})`
    }
  }
  if (!hasStrictPlainKeys(raw, allowedKeys, state.protoClean)) {
    return {
      ok: false,
      reason: formatUnexpectedA2UIKeysReason(loc, {
        subject: nodeType,
        raw,
        allowed: allowedKeys,
        protoClean: state.protoClean,
        fallback: 'Unknown component type or unexpected properties'
      })
    }
  }
  return { ok: true, record: raw, nodeType }
}

function parseA2UINodeTree(
  raw: unknown,
  depth: number,
  state: A2UITreeAuditState,
  loc: string
): A2UINodeParseResult {
  const env = validateA2UINodeEnvelope(raw, depth, state, loc)
  if (!env.ok) return env
  const { record, nodeType } = env
  const visRes = readOptionalVisibleWhen(record, loc, state.protoClean)
  if (!visRes.ok) return visRes
  const visErr = recordParsedVisibleWhen(record, visRes.value, state, loc)
  if (visErr) return { ok: false, reason: visErr }
  if (nodeType === 'Stack') return parseStackNode(record, visRes.value, depth, state, loc)
  if (nodeType === 'Section') return parseSectionNode(record, visRes.value, depth, state, loc)
  if (nodeType === 'Tabs') return parseTabsNode(record, visRes.value, depth, state, loc)

  const leafRes = dispatchA2UILeafNode(record, visRes.value, loc, state.protoClean)
  if (!leafRes.ok) return leafRes
  const auditErr = registerAuditNode(leafRes.node, state, loc)
  return auditErr ? { ok: false, reason: auditErr } : leafRes
}

export function parseA2UINode(
  raw: unknown
): { ok: true; data: A2UINode } | { ok: false; reason: string } {
  const state: A2UITreeAuditState = {
    nodeCount: 0,
    interactiveCount: 0,
    actionIds: new Set(),
    bindPaths: [],
    visibleWhenRefs: [],
    protoClean: isObjectProtoEnumerablyClean()
  }
  const rootRes = parseA2UINodeTree(raw, 1, state, 'root')
  if (!rootRes.ok) return rootRes
  if (state.visibleWhenRefs.length > 0) {
    const cycleErr = findA2UIVisibleWhenCycle(rootRes.node)
    if (cycleErr) return { ok: false, reason: `root: ${cycleErr}` }
  }
  return { ok: true, data: rootRes.node }
}

function checkSurfaceHeaderFields(raw: Record<string, unknown>): string | null {
  if (!isSafeA2UIText(raw.title, true)) return 'title: Surface title is invalid'
  if (!isOptSafeText(raw.description)) return 'description: Surface description is invalid'
  if (raw.dataModel !== undefined) {
    const dataErr = validateA2UIDataModelRecord(raw.dataModel, 1, { keyCount: 0 })
    if (dataErr) return `dataModel: ${dataErr}`
  }
  if (!isPlainA2UIRecord(raw.root)) {
    return 'root: Node must be a plain object with a valid type'
  }
  return null
}

function checkSingleBindPathInDataModel(model: A2UIDataModel, bp: string): string | null {
  if (!bp.includes('.')) {
    const direct = Object.hasOwn(model, bp) ? model[bp] : undefined
    return isPlainA2UIRecord(direct)
      ? `dataModel.${bp}: Control bindPath "${bp}" cannot point to a nested plain object in dataModel`
      : null
  }
  if (isPlainA2UIRecord(getA2UIValueAtPath(model, bp))) {
    return `dataModel.${bp}: Control bindPath "${bp}" cannot point to a nested plain object in dataModel`
  }
  let dotIdx = bp.indexOf('.')
  while (dotIdx > 0) {
    const prefix = bp.slice(0, dotIdx)
    const ancestor = getA2UIValueAtPath(model, prefix)
    if (ancestor !== undefined && !isPlainA2UIRecord(ancestor)) {
      return `dataModel.${prefix}: Ancestor of bindPath "${bp}" in dataModel must be a plain object`
    }
    dotIdx = bp.indexOf('.', dotIdx + 1)
  }
  return null
}

function checkDataModelBindPathCompatibility(
  model: A2UIDataModel | undefined,
  bindPaths: readonly string[]
): string | null {
  if (!model) return null
  for (let idx = 0; idx < bindPaths.length; idx += 1) {
    const err = checkSingleBindPathInDataModel(model, bindPaths[idx]!)
    if (err) return err
  }
  return null
}

function verifyVisibleWhenReferences(
  state: A2UITreeAuditState,
  rootNode: A2UINode,
  rawDataModel: A2UIDataModel | undefined
): string | null {
  if (state.visibleWhenRefs.length === 0) return null
  for (let idx = 0; idx < state.visibleWhenRefs.length; idx += 1) {
    const ref = state.visibleWhenRefs[idx]!
    if (!isA2UIPathResolvableInSurface(ref.path, state.bindPaths, rawDataModel)) {
      return `${ref.loc}: visibleWhen path "${ref.path}" does not match any control bindPath or dataModel key`
    }
  }
  const cycleErr = findA2UIVisibleWhenCycle(rootNode)
  return cycleErr ? `root: ${cycleErr}` : null
}

export function parseA2UISurfacePayload(
  raw: unknown
): { ok: true; data: A2UISurfacePayload } | { ok: false; reason: string } {
  const protoClean = isObjectProtoEnumerablyClean()
  if (!hasStrictPlainKeys(raw, SURFACE_KEYS, protoClean)) {
    return {
      ok: false,
      reason: formatUnexpectedA2UIKeysReason('root', {
        subject: 'A2UI surface',
        raw,
        allowed: SURFACE_KEYS,
        protoClean,
        fallback: 'Invalid A2UI surface object or unexpected properties'
      })
    }
  }
  const headerErr = checkSurfaceHeaderFields(raw)
  if (headerErr) return { ok: false, reason: headerErr }

  const state: A2UITreeAuditState = {
    nodeCount: 0,
    interactiveCount: 0,
    actionIds: new Set(),
    bindPaths: [],
    visibleWhenRefs: [],
    protoClean
  }
  const rootRes = parseA2UINodeTree(raw.root, 1, state, 'root')
  if (!rootRes.ok) return rootRes
  if (state.interactiveCount === 0) {
    return {
      ok: false,
      reason:
        'root: Interactive A2UI surface must include at least one input field, SelectableTable, or Button'
    }
  }
  const rawDataModel = raw.dataModel as A2UIDataModel | undefined
  const compatErr = checkDataModelBindPathCompatibility(rawDataModel, state.bindPaths)
  if (compatErr) return { ok: false, reason: compatErr }
  const visErr = verifyVisibleWhenReferences(state, rootRes.node, rawDataModel)
  if (visErr) return { ok: false, reason: visErr }

  const data: A2UISurfacePayload = { title: raw.title as string, root: rootRes.node }
  if (raw.description !== undefined) data.description = raw.description as string
  if (rawDataModel !== undefined) data.dataModel = rawDataModel
  return { ok: true, data }
}
