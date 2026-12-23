import {
  MAX_DEPTH,
  getA2UIValueAtPath,
  isForbiddenA2UIKey,
  isObjectProtoEnumerablyClean,
  isSafeA2UIPath,
  parseA2UIReceiptDetailsStrict,
  setA2UIValueAtPath,
  type A2UIDataModel,
  type A2UIReceiptDetails
} from '../../../shared/a2uiTypes'
import { isRecord } from '../../../shared/guards'
import { uiBlocksDetailsSchema, type UiBlocksDetails } from '../../../shared/uiBlockTypes'
import { ASK_USER_FORM_TOOL_NAME, unwrapA2UIJsonObjectString } from '../a2ui-interaction-tool'
import { redactSensitiveText } from '../redaction'
import {
  cloneOwnCleanKeysBefore,
  isSensitiveA2UIField,
  isSensitiveSingleToken,
  mapCowList,
  redactA2UIReceiptForPersistence,
  redactAndClampChromeText,
  redactAskUserFormOutput,
  redactDataModelSubtree
} from './a2ui-output-redaction'

export { isSensitiveA2UIField }

export type SessionPersistedToolDetails = UiBlocksDetails | A2UIReceiptDetails

export type SanitizedSessionToolOutcome = {
  output: string
  sessionDetails?: SessionPersistedToolDetails
  liveResult?: Record<string, unknown>
}

function buildTableKeySensitivityLookup(columns: unknown): Record<string, boolean> {
  const keySens: Record<string, boolean> = Object.create(null) as Record<string, boolean>
  keySens.id = false
  if (!Array.isArray(columns)) return keySens
  for (let idx = 0; idx < columns.length; idx += 1) {
    const col = columns[idx]
    if (!isRecord(col) || typeof col.key !== 'string') continue
    const label = typeof col.label === 'string' ? col.label : ''
    keySens[col.key] = isSensitiveA2UIField(col.key, label)
  }
  return keySens
}

function resolveTableKeySensitivity(keySens: Record<string, boolean>, key: string): boolean {
  const existing = keySens[key]
  if (existing !== undefined) return existing
  const computed = isSensitiveSingleToken(key)
  keySens[key] = computed
  return computed
}

function scrubTableCellFast(keySens: Record<string, boolean>, key: string, val: unknown): unknown {
  if (key === 'id') return val
  if (resolveTableKeySensitivity(keySens, key)) {
    return val !== null && val !== undefined ? '[redacted]' : val
  }
  return typeof val === 'string' && val.length >= 5 ? redactAndClampChromeText(val) : val
}

function asPlainRowRecord(
  row: unknown,
  protoClean: boolean
): { rec: Record<string, unknown>; skipHasOwn: boolean } | null {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return null
  const proto = Object.getPrototypeOf(row)
  if (proto !== Object.prototype && proto !== null) return null
  return { rec: row as Record<string, unknown>, skipHasOwn: protoClean || proto === null }
}

function redactSingleTableRowFast(
  row: unknown,
  keySens: Record<string, boolean>,
  protoClean: boolean
): unknown {
  const plain = asPlainRowRecord(row, protoClean)
  if (!plain) return row
  const { rec, skipHasOwn } = plain
  let copy: Record<string, unknown> | null = null
  for (const key in rec) {
    if (!skipHasOwn && !Object.hasOwn(rec, key)) continue
    if (isForbiddenA2UIKey(key)) {
      copy ??= cloneOwnCleanKeysBefore(rec, key)
      continue
    }
    const val = rec[key]
    const nextVal = scrubTableCellFast(keySens, key, val)
    if (nextVal !== val) copy ??= cloneOwnCleanKeysBefore(rec, key)
    if (copy) copy[key] = nextVal
  }
  return copy ?? rec
}

function redactSelectableTableRows(rows: readonly unknown[], columns: unknown): readonly unknown[] {
  const keySens = buildTableKeySensitivityLookup(columns)
  const protoClean = isObjectProtoEnumerablyClean()
  return mapCowList(rows, (item) => redactSingleTableRowFast(item, keySens, protoClean))
}

function sanitizeNodeChildrenList(
  rawChildren: readonly unknown[],
  depth: number,
  ancestors: object[],
  sensitivePaths: string[]
): readonly unknown[] {
  return mapCowList(rawChildren, (child) =>
    sanitizeNodeTreeAndCollectSensitivePaths(child, depth + 1, ancestors, sensitivePaths)
  )
}

function sanitizeTabsItemsList(
  rawItems: readonly unknown[],
  depth: number,
  ancestors: object[],
  sensitivePaths: string[]
): readonly unknown[] {
  return mapCowList(rawItems, (tab) => {
    if (!isRecord(tab)) return tab
    const nextLabel =
      typeof tab.label === 'string' ? redactAndClampChromeText(tab.label) : tab.label
    const nextChildren = Array.isArray(tab.children)
      ? sanitizeNodeChildrenList(tab.children, depth, ancestors, sensitivePaths)
      : tab.children
    if (nextLabel === tab.label && nextChildren === tab.children) return tab
    return {
      ...tab,
      ...(nextLabel !== tab.label ? { label: nextLabel } : {}),
      ...(nextChildren !== tab.children ? { children: nextChildren } : {})
    }
  })
}

function redactTableColumnsList(rawColumns: readonly unknown[]): readonly unknown[] {
  return mapCowList(rawColumns, (col) => {
    if (!isRecord(col) || typeof col.label !== 'string') return col
    const scrubbed = redactAndClampChromeText(col.label)
    return scrubbed === col.label ? col : { ...col, label: scrubbed }
  })
}

function recordSensitiveBindPath(
  rawNode: Record<string, unknown>,
  sensitivePaths: string[]
): boolean {
  const bindPath = rawNode.bindPath
  if (typeof bindPath !== 'string' || bindPath.length === 0) return false
  const label =
    typeof rawNode.label === 'string'
      ? rawNode.label
      : typeof rawNode.title === 'string'
        ? rawNode.title
        : ''
  if (!isSensitiveA2UIField(bindPath, label)) return sensitivePaths.includes(bindPath)
  if (!isSafeA2UIPath(bindPath)) return false
  if (!sensitivePaths.includes(bindPath)) sensitivePaths.push(bindPath)
  return true
}

const REDACTABLE_NODE_TEXT_KEYS = [
  'title',
  'description',
  'text',
  'label',
  'placeholder',
  'helperText'
] as const

function redactNodeTextFieldsCow(
  rawNode: Record<string, unknown>,
  isSens: boolean
): Record<string, unknown> | null {
  let patched: Record<string, unknown> | null = null
  for (let idx = 0; idx < REDACTABLE_NODE_TEXT_KEYS.length; idx += 1) {
    const key = REDACTABLE_NODE_TEXT_KEYS[idx]!
    const val = rawNode[key]
    if (typeof val !== 'string' || val.length === 0) continue
    const scrubbed = key === 'placeholder' && isSens ? '[redacted]' : redactAndClampChromeText(val)
    if (scrubbed !== val) {
      patched ??= { ...rawNode }
      patched[key] = scrubbed
    }
  }
  return patched
}

function redactSingleSelectOption(item: unknown, isSens: boolean): unknown {
  if (!isRecord(item)) return item
  let copy: Record<string, unknown> | null = null
  for (const key of ['value', 'label', 'description'] as const) {
    const val = item[key]
    if (typeof val !== 'string' || val.length === 0) continue
    const scrubbed = key === 'value' && isSens ? '[redacted]' : redactAndClampChromeText(val)
    if (scrubbed !== val) {
      copy ??= { ...item }
      copy[key] = scrubbed
    }
  }
  return copy ?? item
}

function redactNodeLocalPayloadsCow(
  rawNode: Record<string, unknown>,
  isSens: boolean
): Record<string, unknown> | null {
  let patched = redactNodeTextFieldsCow(rawNode, isSens)
  if (Array.isArray(rawNode.options)) {
    const nextOpts = mapCowList(rawNode.options, (opt) => redactSingleSelectOption(opt, isSens))
    if (nextOpts !== rawNode.options) patched = { ...(patched ?? rawNode), options: nextOpts }
  }
  if (rawNode.type !== 'SelectableTable') return patched
  if (Array.isArray(rawNode.columns)) {
    const nextCols = redactTableColumnsList(rawNode.columns)
    if (nextCols !== rawNode.columns) patched = { ...(patched ?? rawNode), columns: nextCols }
  }
  if (Array.isArray(rawNode.rows)) {
    const nextRows = redactSelectableTableRows(rawNode.rows, rawNode.columns)
    if (nextRows !== rawNode.rows) patched = { ...(patched ?? rawNode), rows: nextRows }
  }
  return patched
}

function sanitizeNodeTreeAndCollectSensitivePaths(
  rawNode: unknown,
  depth: number,
  ancestors: object[],
  sensitivePaths: string[]
): unknown {
  if (!isRecord(rawNode) || depth > MAX_DEPTH + 3 || ancestors.includes(rawNode)) return rawNode
  ancestors.push(rawNode)
  const isSens = recordSensitiveBindPath(rawNode, sensitivePaths)
  let patched = redactNodeLocalPayloadsCow(rawNode, isSens)
  if (Array.isArray(rawNode.children)) {
    const next = sanitizeNodeChildrenList(rawNode.children, depth, ancestors, sensitivePaths)
    if (next !== rawNode.children) patched = { ...(patched ?? rawNode), children: next }
  }
  if (Array.isArray(rawNode.items)) {
    const next = sanitizeTabsItemsList(rawNode.items, depth, ancestors, sensitivePaths)
    if (next !== rawNode.items) patched = { ...(patched ?? rawNode), items: next }
  }
  ancestors.pop()
  return patched ?? rawNode
}

function sanitizeSurfaceDataModel(
  rawDataModel: unknown,
  sensitivePaths: readonly string[]
): A2UIDataModel | undefined {
  if (!isRecord(rawDataModel)) return undefined
  let sanitizedModel = redactDataModelSubtree(rawDataModel) as A2UIDataModel
  for (let idx = 0; idx < sensitivePaths.length; idx += 1) {
    const path = sensitivePaths[idx]!
    const current = getA2UIValueAtPath(sanitizedModel, path)
    if (current !== undefined && current !== '[redacted]') {
      sanitizedModel = setA2UIValueAtPath(sanitizedModel, path, '[redacted]')
    }
  }
  return sanitizedModel === rawDataModel ? undefined : sanitizedModel
}

type RedactedArgsCacheEntry = {
  root: unknown
  dataModel: unknown
  title: unknown
  description: unknown
  out: unknown
}

const STREAMING_REDACTED_ARGS_CACHE = new WeakMap<object, RedactedArgsCacheEntry>()
let lastRedactedArgsKey: Record<string, unknown> | null = null
let lastRedactedArgsEntry: RedactedArgsCacheEntry | null = null

function matchesRedactedArgsEntry(
  entry: RedactedArgsCacheEntry,
  args: Record<string, unknown>
): boolean {
  return (
    entry.root === args.root &&
    entry.dataModel === args.dataModel &&
    entry.title === args.title &&
    entry.description === args.description
  )
}

function sanitizeRawRootArg(
  rawRoot: unknown,
  sensitivePaths: string[]
): unknown {
  if (rawRoot === undefined) return undefined
  if (typeof rawRoot === 'string') {
    const unwrapped = unwrapA2UIJsonObjectString(rawRoot)
    if (unwrapped !== rawRoot) {
      return sanitizeNodeTreeAndCollectSensitivePaths(unwrapped, 1, [], sensitivePaths)
    }
    return redactSensitiveText(rawRoot)
  }
  return sanitizeNodeTreeAndCollectSensitivePaths(rawRoot, 1, [], sensitivePaths)
}

function sanitizeRawDataModelArg(
  rawDataModel: unknown,
  sensitivePaths: readonly string[]
): unknown {
  if (typeof rawDataModel === 'string') {
    const unwrapped = unwrapA2UIJsonObjectString(rawDataModel)
    if (unwrapped !== rawDataModel) {
      return sanitizeSurfaceDataModel(unwrapped, sensitivePaths) ?? unwrapped
    }
    const scrubbed = redactSensitiveText(rawDataModel)
    return scrubbed === rawDataModel ? undefined : scrubbed
  }
  return sanitizeSurfaceDataModel(rawDataModel, sensitivePaths)
}

function computeRedactedFormArgs(args: Record<string, unknown>): Record<string, unknown> {
  const sensitivePaths: string[] = []
  const nextRoot = sanitizeRawRootArg(args.root, sensitivePaths)
  const nextTitle =
    typeof args.title === 'string' ? redactAndClampChromeText(args.title) : args.title
  const nextDesc =
    typeof args.description === 'string'
      ? redactAndClampChromeText(args.description)
      : args.description
  const nextModel = sanitizeRawDataModelArg(args.dataModel, sensitivePaths)
  if (
    nextModel === undefined &&
    nextRoot === args.root &&
    nextTitle === args.title &&
    nextDesc === args.description
  ) {
    return args
  }
  const copy: Record<string, unknown> = { ...args }
  if (nextTitle !== args.title) copy.title = nextTitle
  if (nextDesc !== args.description) copy.description = nextDesc
  if (nextRoot !== args.root) copy.root = nextRoot
  if (nextModel !== undefined) copy.dataModel = nextModel
  return copy
}

export function redactAskUserFormArgsForPersistence(args: unknown): unknown {
  if (!isRecord(args)) return args
  if (
    args === lastRedactedArgsKey &&
    lastRedactedArgsEntry !== null &&
    matchesRedactedArgsEntry(lastRedactedArgsEntry, args)
  ) {
    return lastRedactedArgsEntry.out
  }
  const cached = STREAMING_REDACTED_ARGS_CACHE.get(args)
  if (cached && matchesRedactedArgsEntry(cached, args)) {
    lastRedactedArgsKey = args
    lastRedactedArgsEntry = cached
    return cached.out
  }
  const out = computeRedactedFormArgs(args)
  const entry: RedactedArgsCacheEntry = {
    root: args.root,
    dataModel: args.dataModel,
    title: args.title,
    description: args.description,
    out
  }
  STREAMING_REDACTED_ARGS_CACHE.set(args, entry)
  lastRedactedArgsKey = args
  lastRedactedArgsEntry = entry
  return out
}

export function toolResultDetailsForSession(
  toolName: unknown,
  result: unknown
): SessionPersistedToolDetails | undefined {
  if (!isRecord(result)) return undefined
  const rawDetails = result.details
  if (toolName === 'render_blocks') {
    const parsed = uiBlocksDetailsSchema.safeParse(rawDetails)
    return parsed.success ? parsed.data : undefined
  }
  if (toolName === ASK_USER_FORM_TOOL_NAME) {
    const parsed = parseA2UIReceiptDetailsStrict(rawDetails)
    return parsed ? redactA2UIReceiptForPersistence(parsed) : undefined
  }
  return undefined
}

export function sanitizeToolResultForSession(
  toolName: unknown,
  result: unknown,
  rawOutput: string
): SanitizedSessionToolOutcome {
  if (toolName !== ASK_USER_FORM_TOOL_NAME) {
    const sessionDetails = toolResultDetailsForSession(toolName, result)
    return { output: rawOutput, ...(sessionDetails ? { sessionDetails } : {}) }
  }
  const rawDetails = isRecord(result) ? result.details : undefined
  const rawReceipt = parseA2UIReceiptDetailsStrict(rawDetails)
  const sessionDetails = rawReceipt ? redactA2UIReceiptForPersistence(rawReceipt) : undefined
  const output = redactAskUserFormOutput(rawOutput, rawReceipt)
  const liveResult = isRecord(result)
    ? {
        ...result,
        content: [{ type: 'text' as const, text: output }],
        ...(sessionDetails ? { details: sessionDetails } : {})
      }
    : undefined
  return {
    output,
    ...(sessionDetails ? { sessionDetails } : {}),
    ...(liveResult ? { liveResult } : {})
  }
}
