import {
  A2UI_MAX_DATA_MODEL_DEPTH,
  A2UI_MAX_DATA_MODEL_KEYS,
  A2UI_MAX_DEPTH,
  A2UI_MAX_FALLBACK_TEXT_LENGTH,
  A2UI_MAX_NODES,
  A2UI_MAX_TABLE_ROWS,
  A2UI_MAX_TABS,
  A2UI_MAX_TEXT_LENGTH,
  A2UI_MAX_USER_INPUT_LENGTH,
  containsForbiddenHtmlOrScript,
  isForbiddenA2UIKey,
  isPlainA2UIRecord,
  isSafeA2UIIdentifier,
  isSafeA2UIPath,
  isSafeA2UIText,
  isSafeA2UIUserText,
  SAFE_PATH_SEGMENT_RE,
  type A2UIDataModel,
  type A2UINode,
  type A2UIReceiptDetails,
  type A2UIReceiptEntry,
  type A2UISurfacePayload,
  type A2UITabItem,
  type A2UIVisibleWhen
} from './a2ui-guards'
import {
  dispatchA2UILeafNode,
  hasStrictPlainKeys,
  isOptBool,
  isOptEnum,
  isOptIdentifier,
  isOptSafeText,
  omitUndefinedFields,
  readOptionalVisibleWhen,
  type A2UINodeParseResult
} from './a2ui-leaf-parsers'
import {
  findA2UIVisibleWhenCycle,
  isA2UIPathResolvableInSurface,
  isSelfReferentialVisibleWhen
} from './a2ui-visibility'

const SURFACE_KEYS = new Set(['title', 'description', 'root', 'dataModel'])
const RECEIPT_KEYS = new Set([
  'kind',
  'title',
  'cancelled',
  'actionId',
  'actionLabel',
  'entries',
  'fallbackText'
])
const RECEIPT_ENTRY_KEYS = new Set(['path', 'label', 'value'])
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
 * Iterative $O(1)$-stack precheck preventing recursive `z.lazy()` stack overflow
 * on deeply nested or circular untrusted payloads while allowing `.superRefine`
 * to emit human-readable boundary diagnostics at `MAX_DEPTH + 1` / `MAX_NODES + 1`.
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

function isValidStringLeaf(item: string, allowUserMarkup: boolean): boolean {
  if (allowUserMarkup) return isSafeA2UIUserText(item, A2UI_MAX_USER_INPUT_LENGTH)
  return item.length <= A2UI_MAX_TEXT_LENGTH && !containsForbiddenHtmlOrScript(item)
}

function validateDataModelArray(
  value: readonly unknown[],
  allowUserMarkup: boolean
): string | null {
  if (value.length > A2UI_MAX_TABLE_ROWS) return 'Array exceeds max items in dataModel'
  for (const item of value) {
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) return 'Non-finite number in dataModel array'
    } else if (typeof item === 'string') {
      if (!isValidStringLeaf(item, allowUserMarkup)) return 'Invalid string item in dataModel array'
    } else {
      return 'dataModel arrays may contain only strings or finite numbers'
    }
  }
  return null
}

function validateDataModelValue(
  value: unknown,
  depth: number,
  state: { keyCount: number },
  allowUserMarkup: boolean
): string | null {
  if (value === null || typeof value === 'boolean') return null
  if (typeof value === 'number') return Number.isFinite(value) ? null : 'Non-finite number'
  if (typeof value === 'string') {
    return isValidStringLeaf(value, allowUserMarkup) ? null : 'Invalid string in dataModel'
  }
  if (Array.isArray(value)) return validateDataModelArray(value, allowUserMarkup)
  return validateDataModelRecordInternal(value, depth, state, allowUserMarkup)
}

function validateDataModelRecordInternal(
  value: unknown,
  depth: number,
  state: { keyCount: number },
  allowUserMarkup: boolean
): string | null {
  if (!isPlainA2UIRecord(value)) {
    return 'dataModel must contain only plain objects and scalar/array leaves'
  }
  if (depth > A2UI_MAX_DATA_MODEL_DEPTH) return 'dataModel exceeds max nesting depth'
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !SAFE_PATH_SEGMENT_RE.test(key) || isForbiddenA2UIKey(key)) {
      return `Invalid or forbidden key "${String(key)}" in dataModel`
    }
    state.keyCount += 1
    if (state.keyCount > A2UI_MAX_DATA_MODEL_KEYS) return 'dataModel exceeds max key count'
    const childErr = validateDataModelValue(value[key], depth + 1, state, allowUserMarkup)
    if (childErr) return childErr
  }
  return null
}

export function validateA2UIDataModelRecord(
  value: unknown,
  depth = 1,
  state: { keyCount: number } = { keyCount: 0 }
): string | null {
  return validateDataModelRecordInternal(value, depth, state, false)
}

export function validateA2UIUserDataModelRecord(
  value: unknown,
  depth = 1,
  state: { keyCount: number } = { keyCount: 0 }
): string | null {
  return validateDataModelRecordInternal(value, depth, state, true)
}

export function parseA2UISurfacePayload(
  raw: unknown
): { ok: true; data: A2UISurfacePayload } | { ok: false; reason: string } {
  if (!hasStrictPlainKeys(raw, SURFACE_KEYS)) {
    return { ok: false, reason: 'root: Invalid A2UI surface object or unexpected properties' }
  }
  if (!isSafeA2UIText(raw.title, true) || !isOptSafeText(raw.description)) {
    return { ok: false, reason: 'title: Surface title or description is invalid' }
  }
  if (raw.dataModel !== undefined) {
    const dataErr = validateA2UIDataModelRecord(raw.dataModel, 1, { keyCount: 0 })
    if (dataErr) return { ok: false, reason: `dataModel: ${dataErr}` }
  }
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
  for (const ref of state.visibleWhenRefs) {
    if (!isA2UIPathResolvableInSurface(ref.path, state.bindPaths, rawDataModel)) {
      return {
        ok: false,
        reason: `${ref.loc}: visibleWhen path "${ref.path}" does not match any control bindPath or dataModel key`
      }
    }
  }
  const cycleErr = findA2UIVisibleWhenCycle(rootRes.node)
  if (cycleErr) {
    return { ok: false, reason: `root: ${cycleErr}` }
  }
  return {
    ok: true,
    data: omitUndefinedFields({
      title: raw.title,
      description: raw.description as string | undefined,
      root: rootRes.node,
      dataModel: rawDataModel
    })
  }
}

function parseReceiptEntry(raw: unknown): A2UIReceiptEntry | null {
  if (
    !hasStrictPlainKeys(raw, RECEIPT_ENTRY_KEYS) ||
    typeof raw.path !== 'string' ||
    !isSafeA2UIPath(raw.path) ||
    !isSafeA2UIText(raw.label, true) ||
    !isSafeA2UIUserText(raw.value, A2UI_MAX_USER_INPUT_LENGTH)
  ) {
    return null
  }
  return { path: raw.path, label: raw.label, value: raw.value }
}

function isReceiptEnvelopeValid(raw: Record<string, unknown>): boolean {
  return (
    raw.kind === 'a2ui_receipt' &&
    isSafeA2UIText(raw.title, true) &&
    typeof raw.cancelled === 'boolean' &&
    isOptIdentifier(raw.actionId) &&
    isOptSafeText(raw.actionLabel) &&
    (raw.fallbackText === undefined ||
      isSafeA2UIUserText(raw.fallbackText, A2UI_MAX_FALLBACK_TEXT_LENGTH)) &&
    Array.isArray(raw.entries) &&
    raw.entries.length <= A2UI_MAX_NODES
  )
}

export function parseA2UIReceiptDetailsStrict(raw: unknown): A2UIReceiptDetails | undefined {
  if (!hasStrictPlainKeys(raw, RECEIPT_KEYS) || !isReceiptEnvelopeValid(raw)) return undefined
  const entries: A2UIReceiptEntry[] = []
  for (const item of raw.entries as unknown[]) {
    const parsed = parseReceiptEntry(item)
    if (!parsed) return undefined
    entries.push(parsed)
  }
  return omitUndefinedFields({
    kind: 'a2ui_receipt' as const,
    title: raw.title as string,
    cancelled: raw.cancelled as boolean,
    entries,
    actionId: raw.actionId as string | undefined,
    actionLabel: raw.actionLabel as string | undefined,
    fallbackText: raw.fallbackText as string | undefined
  })
}
