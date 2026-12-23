import {
  A2UI_MAX_DEPTH,
  A2UI_MAX_NODES,
  A2UI_MAX_TABS,
  isPlainA2UIRecord,
  isSafeA2UIIdentifier,
  isSafeA2UIText,
  type A2UIDataModel,
  type A2UINode,
  type A2UISurfacePayload,
  type A2UITabItem,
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
  hasStrictPlainKeys,
  isOptBool,
  isOptEnum,
  isOptSafeText,
  omitUndefinedFields,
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
 * Iterative $O(1)$-stack precheck preventing recursive stack overflow on deeply nested
 * or circular untrusted payloads while allowing `parseA2UINodeTree` to emit precise
 * boundary diagnostics at `MAX_DEPTH + 1` / `MAX_NODES + 1`.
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
  return existing.some(
    (prev) =>
      prev === candidate || prev.startsWith(`${candidate}.`) || candidate.startsWith(`${prev}.`)
  )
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
  const children: A2UINode[] = []
  for (let idx = 0; idx < rawChildren.length; idx += 1) {
    const childRes = parseA2UINodeTree(rawChildren[idx], depth, state, `${loc}.${idx}`)
    if (!childRes.ok) return childRes
    children.push(childRes.node)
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
  return {
    ok: true,
    node: omitUndefinedFields({
      type: 'Stack' as const,
      children: childrenRes.children,
      direction: rec.direction,
      gap: rec.gap,
      visibleWhen
    })
  }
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
  return {
    ok: true,
    node: omitUndefinedFields({
      type: 'Section' as const,
      title: rec.title,
      children: childrenRes.children,
      description: rec.description,
      collapsible: rec.collapsible,
      defaultExpanded: rec.defaultExpanded,
      visibleWhen
    })
  }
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
  const seenTabIds = new Set<string>()
  const items: A2UITabItem[] = []
  for (let idx = 0; idx < rec.items.length; idx += 1) {
    const item = rec.items[idx]
    const itemLoc = `${loc}.items.${idx}`
    if (
      !hasStrictPlainKeys(item, TAB_ITEM_KEYS) ||
      typeof item.id !== 'string' ||
      !isSafeA2UIIdentifier(item.id) ||
      !isSafeA2UIText(item.label, true)
    ) {
      return { ok: false, reason: `${itemLoc}: Invalid Tab item` }
    }
    if (seenTabIds.has(item.id)) {
      return { ok: false, reason: `${itemLoc}.id: Duplicate tab id "${item.id}"` }
    }
    seenTabIds.add(item.id)
    const childrenRes = parseChildNodeList(item.children, depth + 1, state, `${itemLoc}.children`)
    if (!childrenRes.ok) return childrenRes
    items.push({ id: item.id, label: item.label, children: childrenRes.children })
  }
  return { ok: true, node: omitUndefinedFields({ type: 'Tabs' as const, items, visibleWhen }) }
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

function parseA2UINodeTree(
  raw: unknown,
  depth: number,
  state: A2UITreeAuditState,
  loc: string
): A2UINodeParseResult {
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
  const allowedKeys = NODE_ALLOWED_KEYS[raw.type]
  if (!allowedKeys || !hasStrictPlainKeys(raw, allowedKeys)) {
    return { ok: false, reason: `${loc}: Unknown component type or unexpected properties` }
  }
  const visRes = readOptionalVisibleWhen(raw, loc)
  if (!visRes.ok) return visRes
  const visErr = recordParsedVisibleWhen(raw, visRes.value, state, loc)
  if (visErr) return { ok: false, reason: visErr }
  if (raw.type === 'Stack') return parseStackNode(raw, visRes.value, depth, state, loc)
  if (raw.type === 'Section') return parseSectionNode(raw, visRes.value, depth, state, loc)
  if (raw.type === 'Tabs') return parseTabsNode(raw, visRes.value, depth, state, loc)

  const leafRes = dispatchA2UILeafNode(raw, visRes.value, loc)
  if (!leafRes.ok) return leafRes
  const auditErr = registerAuditNode(leafRes.node, state, loc)
  return auditErr ? { ok: false, reason: auditErr } : leafRes
}

export function parseA2UINode(
  raw: unknown
): { ok: true; data: A2UINode } | { ok: false; reason: string } {
  if (!withinA2UITreePrecheckBounds(raw)) {
    return {
      ok: false,
      reason: `root: A2UI surface exceeds maximum nesting depth (${A2UI_MAX_DEPTH}) or maximum node count (${A2UI_MAX_NODES})`
    }
  }
  const state: A2UITreeAuditState = {
    nodeCount: 0,
    interactiveCount: 0,
    actionIds: new Set(),
    bindPaths: [],
    visibleWhenRefs: []
  }
  const rootRes = parseA2UINodeTree(raw, 1, state, 'root')
  if (!rootRes.ok) return rootRes
  const cycleErr = findA2UIVisibleWhenCycle(rootRes.node)
  if (cycleErr) return { ok: false, reason: `root: ${cycleErr}` }
  return { ok: true, data: rootRes.node }
}

function checkSurfaceHeaderFields(raw: Record<string, unknown>): string | null {
  if (!isSafeA2UIText(raw.title, true)) return 'title: Surface title is invalid'
  if (!isOptSafeText(raw.description)) return 'description: Surface description is invalid'
  if (raw.dataModel !== undefined) {
    const dataErr = validateA2UIDataModelRecord(raw.dataModel, 1, { keyCount: 0 })
    if (dataErr) return `dataModel: ${dataErr}`
  }
  if (!withinA2UITreePrecheckBounds(raw.root)) {
    return `root: A2UI surface exceeds maximum nesting depth (${A2UI_MAX_DEPTH}) or maximum node count (${A2UI_MAX_NODES})`
  }
  return null
}

function checkSingleBindPathInDataModel(model: A2UIDataModel, bp: string): string | null {
  if (isPlainA2UIRecord(getA2UIValueAtPath(model, bp))) {
    return `dataModel.${bp}: Control bindPath "${bp}" cannot point to a nested plain object in dataModel`
  }
  const parts = bp.split('.')
  for (let idx = 1; idx < parts.length; idx += 1) {
    const prefix = parts.slice(0, idx).join('.')
    const ancestor = getA2UIValueAtPath(model, prefix)
    if (ancestor !== undefined && !isPlainA2UIRecord(ancestor)) {
      return `dataModel.${prefix}: Ancestor of bindPath "${bp}" in dataModel must be a plain object`
    }
  }
  return null
}

function checkDataModelBindPathCompatibility(
  model: A2UIDataModel | undefined,
  bindPaths: readonly string[]
): string | null {
  if (!model) return null
  for (const bp of bindPaths) {
    const err = checkSingleBindPathInDataModel(model, bp)
    if (err) return err
  }
  return null
}

export function parseA2UISurfacePayload(
  raw: unknown
): { ok: true; data: A2UISurfacePayload } | { ok: false; reason: string } {
  if (!hasStrictPlainKeys(raw, SURFACE_KEYS)) {
    return { ok: false, reason: 'root: Invalid A2UI surface object or unexpected properties' }
  }
  const headerErr = checkSurfaceHeaderFields(raw)
  if (headerErr) return { ok: false, reason: headerErr }

  const state: A2UITreeAuditState = {
    nodeCount: 0,
    interactiveCount: 0,
    actionIds: new Set(),
    bindPaths: [],
    visibleWhenRefs: []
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
  for (const ref of state.visibleWhenRefs) {
    if (!isA2UIPathResolvableInSurface(ref.path, state.bindPaths, rawDataModel)) {
      return {
        ok: false,
        reason: `${ref.loc}: visibleWhen path "${ref.path}" does not match any control bindPath or dataModel key`
      }
    }
  }
  const cycleErr = findA2UIVisibleWhenCycle(rootRes.node)
  if (cycleErr) return { ok: false, reason: `root: ${cycleErr}` }
  return {
    ok: true,
    data: omitUndefinedFields({
      title: raw.title as string,
      description: raw.description as string | undefined,
      root: rootRes.node,
      dataModel: rawDataModel
    })
  }
}
