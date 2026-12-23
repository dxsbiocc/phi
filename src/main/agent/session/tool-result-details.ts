import {
  MAX_DEPTH,
  MAX_FALLBACK_TEXT_LENGTH,
  MAX_TEXT_LENGTH,
  MAX_USER_INPUT_LENGTH,
  a2uiReceiptDetailsSchema,
  getA2UIValueAtPath,
  isForbiddenA2UIKey,
  isSafeA2UIPath,
  setA2UIValueAtPath,
  type A2UIDataModel,
  type A2UIReceiptDetails
} from '../../../shared/a2uiTypes'
import { isRecord } from '../../../shared/guards'
import { uiBlocksDetailsSchema, type UiBlocksDetails } from '../../../shared/uiBlockTypes'
import { ASK_USER_FORM_TOOL_NAME } from '../a2ui-interaction-tool'
import { isSecretMetadataKey, redactSensitiveText } from '../redaction'

export type SessionPersistedToolDetails = UiBlocksDetails | A2UIReceiptDetails

export type SanitizedSessionToolOutcome = {
  output: string
  sessionDetails?: SessionPersistedToolDetails
  liveResult?: Record<string, unknown>
}

const CREDENTIAL_FIELD_PATTERNS = [
  /(?:^|[-_\s])(password|passwd|passphrase|secret)(?:$|[-_\s])/iu,
  /(?:^|[-_\s])(api|private|secret|signing|ssh|access)[-_\s]?key(?:$|[-_\s])/iu,
  /^token$/iu,
  /(?:^|[-_\s])(api|auth|access|refresh|bearer|oauth|session|client|cluster|service|pat|jwt|webhook|github|gitlab|hf)[-_\s]?token(?:$|[-_\s])/iu
]

const MAX_SENSITIVE_TOKEN_CACHE = 512
const SENSITIVE_TOKEN_CACHE = new Map<string, boolean>()
const SENSITIVE_PATH_CACHE = new Map<string, boolean>()

function normalizeIdentifierWords(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replace(/[./]+/gu, ' ')
    .trim()
}

function isSensitiveSingleToken(token: string): boolean {
  if (token.length === 0) return false
  const cached = SENSITIVE_TOKEN_CACHE.get(token)
  if (cached !== undefined) return cached
  const matched =
    isSecretMetadataKey(token) ||
    CREDENTIAL_FIELD_PATTERNS.some((re) => re.test(normalizeIdentifierWords(token)))
  if (SENSITIVE_TOKEN_CACHE.size >= MAX_SENSITIVE_TOKEN_CACHE) {
    const oldest = SENSITIVE_TOKEN_CACHE.keys().next().value
    if (oldest !== undefined) SENSITIVE_TOKEN_CACHE.delete(oldest)
  }
  SENSITIVE_TOKEN_CACHE.set(token, matched)
  return matched
}

function isSensitivePathToken(path: string): boolean {
  const cached = SENSITIVE_PATH_CACHE.get(path)
  if (cached !== undefined) return cached
  const lastDot = path.lastIndexOf('.')
  const matched = isSensitiveSingleToken(lastDot >= 0 ? path.slice(lastDot + 1) : path)
  if (SENSITIVE_PATH_CACHE.size >= MAX_SENSITIVE_TOKEN_CACHE) {
    const oldest = SENSITIVE_PATH_CACHE.keys().next().value
    if (oldest !== undefined) SENSITIVE_PATH_CACHE.delete(oldest)
  }
  SENSITIVE_PATH_CACHE.set(path, matched)
  return matched
}

export function isSensitiveA2UIField(path: string, label: string): boolean {
  return isSensitivePathToken(path) || (label.length > 0 && isSensitiveSingleToken(label))
}

function redactAndClampChromeText(val: string): string {
  if (val.length < 5) return val
  const scrubbed = redactSensitiveText(val)
  return scrubbed.length > MAX_TEXT_LENGTH ? scrubbed.slice(0, MAX_TEXT_LENGTH) : scrubbed
}

function redactA2UIReceiptForPersistence(receipt: A2UIReceiptDetails): A2UIReceiptDetails {
  const title = redactAndClampChromeText(receipt.title)
  const actionLabel =
    receipt.actionLabel !== undefined ? redactAndClampChromeText(receipt.actionLabel) : undefined
  const entries = receipt.entries.map((entry) => {
    const redactedLabel = redactAndClampChromeText(entry.label)
    const rawRedacted = isSensitiveA2UIField(entry.path, entry.label)
      ? '[redacted]'
      : redactSensitiveText(entry.value)
    const redactedValue =
      rawRedacted.length > MAX_USER_INPUT_LENGTH
        ? rawRedacted.slice(0, MAX_USER_INPUT_LENGTH)
        : rawRedacted
    return redactedValue === entry.value && redactedLabel === entry.label
      ? entry
      : { ...entry, label: redactedLabel, value: redactedValue }
  })
  const fallbackText =
    receipt.fallbackText !== undefined
      ? redactSensitiveText(receipt.fallbackText).slice(0, MAX_FALLBACK_TEXT_LENGTH)
      : undefined
  return {
    ...receipt,
    title,
    ...(actionLabel !== undefined ? { actionLabel } : {}),
    entries,
    ...(fallbackText !== undefined ? { fallbackText } : {})
  }
}

function findJsonStringEnd(text: string, openQuoteIndex: number): number {
  let escaped = false
  for (let idx = openQuoteIndex + 1; idx < text.length; idx += 1) {
    const ch = text[idx]
    if (escaped) escaped = false
    else if (ch === '\\') escaped = true
    else if (ch === '"') return idx
  }
  return -1
}

function findJsonObjectEnd(text: string, openBraceIndex: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let idx = openBraceIndex; idx < text.length; idx += 1) {
    const ch = text[idx]
    if (escaped) {
      escaped = false
      continue
    }
    if (inString && ch === '\\') escaped = true
    else if (ch === '"') inString = !inString
    else if (!inString && ch === '{') depth += 1
    else if (!inString && ch === '}') {
      depth -= 1
      if (depth === 0) return idx
    }
  }
  return -1
}

function decodeQuotedToken(slice: string): string {
  try {
    const parsed = JSON.parse(slice) as unknown
    return typeof parsed === 'string' ? parsed : slice.slice(1, -1)
  } catch {
    return slice.slice(1, -1)
  }
}

type ParsedSummaryEntryMatch = {
  endIdx: number
  path: string
  label: string
  rawValueLiteral: string
  decodedValue: string
}

function tryReadSummaryPairAt(text: string, quoteStart: number): ParsedSummaryEntryMatch | null {
  const labelEnd = findJsonStringEnd(text, quoteStart)
  if (labelEnd < 0 || text.slice(labelEnd + 1, labelEnd + 3) !== ' (') return null
  const closeParen = text.indexOf(')="', labelEnd + 3)
  if (closeParen < 0 || closeParen - (labelEnd + 3) > 128) return null
  const path = text.slice(labelEnd + 3, closeParen)
  if (!isSafeA2UIPath(path)) return null
  const valQuoteStart = closeParen + 2
  const valEnd = findJsonStringEnd(text, valQuoteStart)
  if (valEnd < 0) return null
  const rawValueLiteral = text.slice(valQuoteStart, valEnd + 1)
  return {
    endIdx: valEnd,
    path,
    label: decodeQuotedToken(text.slice(quoteStart, labelEnd + 1)),
    rawValueLiteral,
    decodedValue: decodeQuotedToken(rawValueLiteral)
  }
}

function redactSummaryPairsAndCollectPaths(text: string): {
  redactedText: string
  discoveredSensitivePaths: string[]
} {
  const discoveredSensitivePaths: string[] = []
  let out = ''
  let cursor = 0
  while (cursor < text.length) {
    const nextQuote = text.indexOf('"', cursor)
    if (nextQuote < 0) {
      out += text.slice(cursor)
      break
    }
    const match = tryReadSummaryPairAt(text, nextQuote)
    if (!match) {
      out += text.slice(cursor, nextQuote + 1)
      cursor = nextQuote + 1
      continue
    }
    const valStart = match.endIdx - match.rawValueLiteral.length + 1
    out += text.slice(cursor, valStart)
    if (isSensitiveA2UIField(match.path, match.label)) {
      discoveredSensitivePaths.push(match.path)
      out += '"[redacted]"'
    } else {
      const scrubbed = redactSensitiveText(match.decodedValue)
      out += scrubbed === match.decodedValue ? match.rawValueLiteral : JSON.stringify(scrubbed)
    }
    cursor = match.endIdx + 1
  }
  return { redactedText: out, discoveredSensitivePaths }
}

function mapCowList<T>(items: readonly T[], mapper: (item: T) => T): readonly T[] {
  let copy: T[] | null = null
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx]!
    const next = mapper(item)
    if (next !== item) copy ??= items.slice(0, idx)
    if (copy) copy.push(next)
  }
  return copy ?? items
}

function cloneOwnCleanKeysBefore(
  source: Record<string, unknown>,
  stopKey: string
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const existingKey in source) {
    if (!Object.hasOwn(source, existingKey)) continue
    if (existingKey === stopKey) break
    if (!isForbiddenA2UIKey(existingKey)) out[existingKey] = source[existingKey]
  }
  return out
}

function redactDataModelSubtree(value: unknown): unknown {
  if (typeof value === 'string') return redactSensitiveText(value)
  if (Array.isArray(value)) return mapCowList(value, redactDataModelSubtree)
  if (!isRecord(value)) return value
  let out: Record<string, unknown> | null = null
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue
    if (isForbiddenA2UIKey(key)) {
      out ??= cloneOwnCleanKeysBefore(value, key)
      continue
    }
    const item = value[key]
    const nextVal =
      !isRecord(item) && isSensitiveSingleToken(key) ? '[redacted]' : redactDataModelSubtree(item)
    if (nextVal !== item) out ??= cloneOwnCleanKeysBefore(value, key)
    if (out) out[key] = nextVal
  }
  return out ?? value
}

function redactEmbeddedDataModelJson(text: string, sensitivePaths: readonly string[]): string {
  const marker = 'dataModel={'
  const markerIdx = text.indexOf(marker)
  if (markerIdx < 0) return text
  const jsonStart = markerIdx + 'dataModel='.length
  const jsonEnd = findJsonObjectEnd(text, jsonStart)
  if (jsonEnd < 0) return text
  try {
    const parsed = JSON.parse(text.slice(jsonStart, jsonEnd + 1)) as unknown
    if (!isRecord(parsed)) return text
    let sanitizedModel = redactDataModelSubtree(parsed) as A2UIDataModel
    for (const path of sensitivePaths) {
      if (getA2UIValueAtPath(sanitizedModel, path) !== undefined) {
        sanitizedModel = setA2UIValueAtPath(sanitizedModel, path, '[redacted]')
      }
    }
    return `${text.slice(0, jsonStart)}${JSON.stringify(sanitizedModel)}${text.slice(jsonEnd + 1)}`
  } catch {
    return text
  }
}

function redactAskUserFormOutput(
  rawOutput: string,
  rawReceipt: A2UIReceiptDetails | undefined
): string {
  if (!rawOutput) return rawOutput
  const scanned = redactSummaryPairsAndCollectPaths(rawOutput)
  let next = scanned.redactedText
  const sensitivePaths = new Set<string>(scanned.discoveredSensitivePaths)
  if (rawReceipt) {
    for (const entry of rawReceipt.entries) {
      if (!isSensitiveA2UIField(entry.path, entry.label)) continue
      sensitivePaths.add(entry.path)
      next = next.replaceAll(
        `"${entry.label}" (${entry.path})="${entry.value}"`,
        `"${entry.label}" (${entry.path})="[redacted]"`
      )
    }
  }
  return redactSensitiveText(redactEmbeddedDataModelJson(next, [...sensitivePaths]))
}

function isObjectPrototypeClean(): boolean {
  for (const _ in Object.prototype) return false
  return true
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
  const protoClean = isObjectPrototypeClean()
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

function computeRedactedFormArgs(args: Record<string, unknown>): Record<string, unknown> {
  const sensitivePaths: string[] = []
  const nextRoot =
    args.root !== undefined
      ? sanitizeNodeTreeAndCollectSensitivePaths(args.root, 1, [], sensitivePaths)
      : args.root
  const nextTitle = typeof args.title === 'string' ? redactSensitiveText(args.title) : args.title
  const nextDesc =
    typeof args.description === 'string' ? redactSensitiveText(args.description) : args.description
  const nextModel = sanitizeSurfaceDataModel(args.dataModel, sensitivePaths)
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
  const cached = STREAMING_REDACTED_ARGS_CACHE.get(args)
  if (
    cached &&
    cached.root === args.root &&
    cached.dataModel === args.dataModel &&
    cached.title === args.title &&
    cached.description === args.description
  ) {
    return cached.out
  }
  const out = computeRedactedFormArgs(args)
  STREAMING_REDACTED_ARGS_CACHE.set(args, {
    root: args.root,
    dataModel: args.dataModel,
    title: args.title,
    description: args.description,
    out
  })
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
    const parsed = a2uiReceiptDetailsSchema.safeParse(rawDetails)
    return parsed.success ? redactA2UIReceiptForPersistence(parsed.data) : undefined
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
  const parsed = a2uiReceiptDetailsSchema.safeParse(rawDetails)
  const rawReceipt = parsed.success ? parsed.data : undefined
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
