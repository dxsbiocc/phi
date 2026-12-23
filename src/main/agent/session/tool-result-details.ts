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

function normalizeIdentifierWords(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replace(/[./]+/gu, ' ')
    .trim()
}

export function isSensitiveA2UIField(path: string, label: string): boolean {
  const leafKey = path.split('.').at(-1) ?? path
  if (isSecretMetadataKey(leafKey)) return true
  const candidates = [normalizeIdentifierWords(leafKey), normalizeIdentifierWords(label)]
  return candidates.some((text) => CREDENTIAL_FIELD_PATTERNS.some((re) => re.test(text)))
}

function redactA2UIReceiptForPersistence(receipt: A2UIReceiptDetails): A2UIReceiptDetails {
  const title = redactSensitiveText(receipt.title).slice(0, MAX_TEXT_LENGTH)
  const actionLabel =
    receipt.actionLabel !== undefined
      ? redactSensitiveText(receipt.actionLabel).slice(0, MAX_TEXT_LENGTH)
      : undefined
  const entries = receipt.entries.map((entry) => {
    const redactedLabel = redactSensitiveText(entry.label).slice(0, MAX_TEXT_LENGTH)
    const rawRedacted = isSensitiveA2UIField(entry.path, entry.label)
      ? '[redacted]'
      : redactSensitiveText(entry.value)
    const redactedValue = rawRedacted.slice(0, MAX_USER_INPUT_LENGTH)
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
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (ch === '"') return idx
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
    if (inString && ch === '\\') {
      escaped = true
      continue
    }
    if (ch === '"') {
      inString = !inString
      continue
    }
    if (inString) continue
    if (ch === '{') depth += 1
    else if (ch === '}') {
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

/**
 * Scans `"<json-label>" (<bindPath>)="<json-value>"` pairs without relying on `rawReceipt`,
 * properly handling embedded escaped quotes, newlines, parentheses, and semicolons.
 */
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

function redactDataModelSubtree(value: unknown, parentPath = ''): unknown {
  if (typeof value === 'string') return redactSensitiveText(value)
  if (Array.isArray(value)) return value.map((item) => redactDataModelSubtree(item, parentPath))
  if (!isRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (isForbiddenA2UIKey(key)) continue
    const dotPath = parentPath ? `${parentPath}.${key}` : key
    if (!isRecord(item) && isSensitiveA2UIField(dotPath, key)) {
      out[key] = '[redacted]'
    } else {
      out[key] = redactDataModelSubtree(item, dotPath)
    }
  }
  return out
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
      const legacyPair = `"${entry.label}" (${entry.path})="${entry.value}"`
      const maskedLegacy = `"${entry.label}" (${entry.path})="[redacted]"`
      next = next.replaceAll(legacyPair, maskedLegacy)
    }
  }
  next = redactEmbeddedDataModelJson(next, [...sensitivePaths])
  return redactSensitiveText(next)
}

function extractNodeLabelCandidate(rawNode: Record<string, unknown>): string {
  if (typeof rawNode.label === 'string') return rawNode.label
  return typeof rawNode.title === 'string' ? rawNode.title : ''
}

function collectSensitiveTableColumns(columns: unknown): Set<string> {
  const sensitiveCols = new Set<string>()
  if (!Array.isArray(columns)) return sensitiveCols
  for (const col of columns) {
    if (!isRecord(col) || typeof col.key !== 'string') continue
    const label = typeof col.label === 'string' ? col.label : ''
    if (isSensitiveA2UIField(col.key, label)) sensitiveCols.add(col.key)
  }
  return sensitiveCols
}

function redactSingleTableRow(
  row: unknown,
  sensitiveCols: ReadonlySet<string>
): { row: unknown; changed: boolean } {
  if (!isRecord(row)) return { row, changed: false }
  let changed = false
  const copy: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(row)) {
    if (isForbiddenA2UIKey(key)) continue
    if (key !== 'id' && sensitiveCols.has(key) && val !== null && val !== undefined) {
      if (val !== '[redacted]') changed = true
      copy[key] = '[redacted]'
    } else if (key !== 'id' && typeof val === 'string') {
      const scrubbed = redactSensitiveText(val).slice(0, MAX_TEXT_LENGTH)
      if (scrubbed !== val) changed = true
      copy[key] = scrubbed
    } else {
      copy[key] = val
    }
  }
  return changed ? { row: copy, changed: true } : { row, changed: false }
}

function redactSelectableTableRows(
  rows: readonly unknown[],
  sensitiveCols: ReadonlySet<string>
): { rows: unknown[]; changed: boolean } {
  let changed = false
  const nextRows = rows.map((item) => {
    const res = redactSingleTableRow(item, sensitiveCols)
    if (res.changed) changed = true
    return res.row
  })
  return { rows: changed ? nextRows : (rows as unknown[]), changed }
}

function sanitizeNodeChildrenList(
  rawChildren: readonly unknown[],
  depth: number,
  seen: Set<object>,
  sensitivePaths: Set<string>
): { children: unknown[]; changed: boolean } {
  let changed = false
  const nextChildren = rawChildren.map((child) => {
    const next = sanitizeNodeTreeAndCollectSensitivePaths(child, depth + 1, seen, sensitivePaths)
    if (next !== child) changed = true
    return next
  })
  return { children: changed ? nextChildren : (rawChildren as unknown[]), changed }
}

function sanitizeTabsItemsList(
  rawItems: readonly unknown[],
  depth: number,
  seen: Set<object>,
  sensitivePaths: Set<string>
): { items: unknown[]; changed: boolean } {
  let changed = false
  const nextItems = rawItems.map((tab) => {
    if (!isRecord(tab)) return tab
    const nextLabel =
      typeof tab.label === 'string'
        ? redactSensitiveText(tab.label).slice(0, MAX_TEXT_LENGTH)
        : tab.label
    const sub = Array.isArray(tab.children)
      ? sanitizeNodeChildrenList(tab.children, depth, seen, sensitivePaths)
      : { children: tab.children, changed: false }
    if (nextLabel === tab.label && !sub.changed) return tab
    changed = true
    return {
      ...tab,
      ...(nextLabel !== tab.label ? { label: nextLabel } : {}),
      ...(sub.changed ? { children: sub.children } : {})
    }
  })
  return { items: changed ? nextItems : (rawItems as unknown[]), changed }
}

function redactTableColumnsList(rawColumns: readonly unknown[]): {
  columns: unknown[]
  changed: boolean
} {
  let changed = false
  const nextColumns = rawColumns.map((col) => {
    if (!isRecord(col) || typeof col.label !== 'string') return col
    const scrubbed = redactSensitiveText(col.label).slice(0, MAX_TEXT_LENGTH)
    if (scrubbed === col.label) return col
    changed = true
    return { ...col, label: scrubbed }
  })
  return { columns: changed ? nextColumns : (rawColumns as unknown[]), changed }
}

function recordSensitiveBindPath(
  rawNode: Record<string, unknown>,
  sensitivePaths: Set<string>
): boolean {
  const bindPath = typeof rawNode.bindPath === 'string' ? rawNode.bindPath : undefined
  if (
    bindPath &&
    isSafeA2UIPath(bindPath) &&
    isSensitiveA2UIField(bindPath, extractNodeLabelCandidate(rawNode))
  ) {
    sensitivePaths.add(bindPath)
  }
  return Boolean(bindPath && sensitivePaths.has(bindPath))
}

const REDACTABLE_NODE_TEXT_KEYS = [
  'title',
  'description',
  'text',
  'label',
  'placeholder',
  'helperText'
] as const

function redactNodeTextFieldsInPlace(
  rawNode: Record<string, unknown>,
  patched: Record<string, unknown>,
  isSensitiveControl: boolean
): boolean {
  let changed = false
  for (const key of REDACTABLE_NODE_TEXT_KEYS) {
    const val = rawNode[key]
    if (typeof val !== 'string' || val.length === 0) continue
    const scrubbed =
      key === 'placeholder' && isSensitiveControl
        ? '[redacted]'
        : redactSensitiveText(val).slice(0, MAX_TEXT_LENGTH)
    if (scrubbed !== val) {
      patched[key] = scrubbed
      changed = true
    }
  }
  return changed
}

function redactSelectOptionsList(
  rawOptions: readonly unknown[],
  isSensitiveControl: boolean
): { options: unknown[]; changed: boolean } {
  let changed = false
  const nextOptions = rawOptions.map((item) => {
    if (!isRecord(item)) return item
    let optChanged = false
    const copy: Record<string, unknown> = { ...item }
    for (const key of ['value', 'label', 'description'] as const) {
      const val = item[key]
      if (typeof val !== 'string' || val.length === 0) continue
      const scrubbed =
        key === 'value' && isSensitiveControl
          ? '[redacted]'
          : redactSensitiveText(val).slice(0, MAX_TEXT_LENGTH)
      if (scrubbed !== val) {
        copy[key] = scrubbed
        optChanged = true
      }
    }
    if (optChanged) changed = true
    return optChanged ? copy : item
  })
  return { options: changed ? nextOptions : (rawOptions as unknown[]), changed }
}

function redactNodeLocalPayloadsInPlace(
  rawNode: Record<string, unknown>,
  patched: Record<string, unknown>,
  isSens: boolean
): boolean {
  let changed = redactNodeTextFieldsInPlace(rawNode, patched, isSens)
  if (Array.isArray(rawNode.options)) {
    const redactedOpts = redactSelectOptionsList(rawNode.options, isSens)
    if (redactedOpts.changed) {
      patched.options = redactedOpts.options
      changed = true
    }
  }
  if (rawNode.type === 'SelectableTable') {
    if (Array.isArray(rawNode.columns)) {
      const redactedCols = redactTableColumnsList(rawNode.columns)
      if (redactedCols.changed) {
        patched.columns = redactedCols.columns
        changed = true
      }
    }
    if (Array.isArray(rawNode.rows)) {
      const redactedRows = redactSelectableTableRows(
        rawNode.rows,
        collectSensitiveTableColumns(rawNode.columns)
      )
      if (redactedRows.changed) {
        patched.rows = redactedRows.rows
        changed = true
      }
    }
  }
  return changed
}

function sanitizeNodeTreeAndCollectSensitivePaths(
  rawNode: unknown,
  depth: number,
  seen: Set<object>,
  sensitivePaths: Set<string>
): unknown {
  if (!isRecord(rawNode) || depth > MAX_DEPTH + 3 || seen.has(rawNode)) return rawNode
  seen.add(rawNode)
  try {
    const isSens = recordSensitiveBindPath(rawNode, sensitivePaths)
    const patched: Record<string, unknown> = { ...rawNode }
    let changed = redactNodeLocalPayloadsInPlace(rawNode, patched, isSens)
    if (Array.isArray(rawNode.children)) {
      const sub = sanitizeNodeChildrenList(rawNode.children, depth, seen, sensitivePaths)
      if (sub.changed) {
        patched.children = sub.children
        changed = true
      }
    }
    if (Array.isArray(rawNode.items)) {
      const subTabs = sanitizeTabsItemsList(rawNode.items, depth, seen, sensitivePaths)
      if (subTabs.changed) {
        patched.items = subTabs.items
        changed = true
      }
    }
    return changed ? patched : rawNode
  } finally {
    seen.delete(rawNode)
  }
}

function sanitizeSurfaceDataModel(
  rawDataModel: unknown,
  sensitivePaths: ReadonlySet<string>
): A2UIDataModel | undefined {
  if (!isRecord(rawDataModel)) return undefined
  let sanitizedModel = redactDataModelSubtree(rawDataModel) as A2UIDataModel
  for (const path of sensitivePaths) {
    if (getA2UIValueAtPath(sanitizedModel, path) !== undefined) {
      sanitizedModel = setA2UIValueAtPath(sanitizedModel, path, '[redacted]')
    }
  }
  return sanitizedModel
}

function scrubOptionalHeaderText(value: unknown): unknown {
  return typeof value === 'string' ? redactSensitiveText(value) : value
}

/**
 * Redacts pre-filled default credentials inside `ask_user_form` `args.dataModel`,
 * `SelectableTable.rows`, and surface/node chrome strings before persistence or IPC forwarding.
 */
export function redactAskUserFormArgsForPersistence(args: unknown): unknown {
  if (!isRecord(args)) return args
  const sensitivePaths = new Set<string>()
  const sanitizedRoot =
    args.root !== undefined
      ? sanitizeNodeTreeAndCollectSensitivePaths(args.root, 1, new Set(), sensitivePaths)
      : undefined
  const nextTitle = scrubOptionalHeaderText(args.title)
  const nextDesc = scrubOptionalHeaderText(args.description)
  const sanitizedModel = sanitizeSurfaceDataModel(args.dataModel, sensitivePaths)
  if (
    sanitizedModel === undefined &&
    sanitizedRoot === args.root &&
    nextTitle === args.title &&
    nextDesc === args.description
  ) {
    return args
  }
  return {
    ...args,
    ...(nextTitle !== args.title ? { title: nextTitle } : {}),
    ...(nextDesc !== args.description ? { description: nextDesc } : {}),
    ...(sanitizedRoot !== undefined && sanitizedRoot !== args.root ? { root: sanitizedRoot } : {}),
    ...(sanitizedModel !== undefined ? { dataModel: sanitizedModel } : {})
  }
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
    return {
      output: rawOutput,
      ...(sessionDetails ? { sessionDetails } : {})
    }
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
