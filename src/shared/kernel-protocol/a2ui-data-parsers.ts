import {
  A2UI_MAX_DATA_MODEL_DEPTH,
  A2UI_MAX_DATA_MODEL_KEYS,
  A2UI_MAX_FALLBACK_TEXT_LENGTH,
  A2UI_MAX_NODES,
  A2UI_MAX_TABLE_ROWS,
  A2UI_MAX_TEXT_LENGTH,
  A2UI_MAX_USER_INPUT_LENGTH,
  containsForbiddenHtmlOrScript,
  isForbiddenA2UIKey,
  isObjectProtoEnumerablyClean,
  isPlainA2UIRecord,
  isSafeA2UIIdentifier,
  isSafeA2UIPath,
  isSafeA2UIText,
  isSafeA2UIUserText,
  SAFE_PATH_SEGMENT_RE,
  type A2UIDataModel,
  type A2UIInteractionResult,
  type A2UIReceiptDetails,
  type A2UIReceiptEntry
} from './a2ui-guards'
import {
  hasStrictPlainKeys,
  isOptIdentifier,
  isOptSafeText,
  omitUndefinedFields
} from './a2ui-leaf-parsers'

const INTERACTION_RESULT_KEYS = new Set([
  'actionId',
  'actionLabel',
  'dataModel',
  'summaryEntries',
  'fallbackText'
])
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

function isValidStringLeaf(item: string, allowUserMarkup: boolean): boolean {
  if (allowUserMarkup) return isSafeA2UIUserText(item, A2UI_MAX_USER_INPUT_LENGTH)
  return item.length <= A2UI_MAX_TEXT_LENGTH && !containsForbiddenHtmlOrScript(item)
}

function validateDataModelArray(
  value: readonly unknown[],
  allowUserMarkup: boolean
): string | null {
  if (value.length > A2UI_MAX_TABLE_ROWS) return 'Array exceeds max items in dataModel'
  for (let idx = 0; idx < value.length; idx += 1) {
    const item = value[idx]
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
  state: { keyCount: number; protoClean: boolean },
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
  state: { keyCount: number; protoClean: boolean },
  allowUserMarkup: boolean
): string | null {
  if (!isPlainA2UIRecord(value)) {
    return 'dataModel must contain only plain objects and scalar/array leaves'
  }
  if (depth > A2UI_MAX_DATA_MODEL_DEPTH) return 'dataModel exceeds max nesting depth'
  const skipHasOwn = state.protoClean || Object.getPrototypeOf(value) === null
  for (const key in value) {
    if (!skipHasOwn && !Object.hasOwn(value, key)) continue
    if (!SAFE_PATH_SEGMENT_RE.test(key) || isForbiddenA2UIKey(key)) {
      return `Invalid or forbidden key "${key}" in dataModel`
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
  const internalState = { keyCount: state.keyCount, protoClean: isObjectProtoEnumerablyClean() }
  const err = validateDataModelRecordInternal(value, depth, internalState, false)
  state.keyCount = internalState.keyCount
  return err
}

export function validateA2UIUserDataModelRecord(
  value: unknown,
  depth = 1,
  state: { keyCount: number } = { keyCount: 0 }
): string | null {
  const internalState = { keyCount: state.keyCount, protoClean: isObjectProtoEnumerablyClean() }
  const err = validateDataModelRecordInternal(value, depth, internalState, true)
  state.keyCount = internalState.keyCount
  return err
}

export function parseA2UIReceiptEntryStrict(
  raw: unknown,
  protoClean = isObjectProtoEnumerablyClean()
): A2UIReceiptEntry | undefined {
  if (
    !hasStrictPlainKeys(raw, RECEIPT_ENTRY_KEYS, protoClean) ||
    typeof raw.path !== 'string' ||
    !isSafeA2UIPath(raw.path) ||
    !isSafeA2UIText(raw.label, true) ||
    !isSafeA2UIUserText(raw.value, A2UI_MAX_USER_INPUT_LENGTH)
  ) {
    return undefined
  }
  return { path: raw.path, label: raw.label, value: raw.value }
}

function parseReceiptEntryList(
  rawEntries: unknown,
  protoClean: boolean
): A2UIReceiptEntry[] | null {
  if (!Array.isArray(rawEntries) || rawEntries.length > A2UI_MAX_NODES) return null
  const entries = new Array<A2UIReceiptEntry>(rawEntries.length)
  for (let idx = 0; idx < rawEntries.length; idx += 1) {
    const parsed = parseA2UIReceiptEntryStrict(rawEntries[idx], protoClean)
    if (!parsed) return null
    entries[idx] = parsed
  }
  return entries
}

export function parseA2UIInteractionResultStrict(
  raw: unknown
): { ok: true; data: A2UIInteractionResult } | { ok: false; reason: string } {
  const protoClean = isObjectProtoEnumerablyClean()
  if (!hasStrictPlainKeys(raw, INTERACTION_RESULT_KEYS, protoClean)) {
    return { ok: false, reason: 'Invalid A2UI interaction result object' }
  }
  if (typeof raw.actionId !== 'string' || !isSafeA2UIIdentifier(raw.actionId)) {
    return { ok: false, reason: 'actionId: Invalid identifier' }
  }
  if (!isOptSafeText(raw.actionLabel)) {
    return { ok: false, reason: 'actionLabel: Invalid label text' }
  }
  if (
    raw.fallbackText !== undefined &&
    !isSafeA2UIUserText(raw.fallbackText, A2UI_MAX_FALLBACK_TEXT_LENGTH)
  ) {
    return { ok: false, reason: 'fallbackText: Invalid fallback text' }
  }
  const modelErr = validateA2UIUserDataModelRecord(raw.dataModel, 1, { keyCount: 0 })
  if (modelErr) return { ok: false, reason: `dataModel: ${modelErr}` }
  let summaryEntries: A2UIReceiptEntry[] | undefined
  if (raw.summaryEntries !== undefined) {
    const parsedEntries = parseReceiptEntryList(raw.summaryEntries, protoClean)
    if (!parsedEntries) return { ok: false, reason: 'summaryEntries: Invalid receipt entries' }
    summaryEntries = parsedEntries
  }
  return {
    ok: true,
    data: omitUndefinedFields({
      actionId: raw.actionId,
      actionLabel: raw.actionLabel,
      dataModel: raw.dataModel as A2UIDataModel,
      summaryEntries,
      fallbackText: raw.fallbackText
    })
  }
}

function isReceiptEnvelopeValid(raw: Record<string, unknown>): boolean {
  if (
    raw.kind !== 'a2ui_receipt' ||
    !isSafeA2UIText(raw.title, true) ||
    typeof raw.cancelled !== 'boolean' ||
    !isOptIdentifier(raw.actionId) ||
    !isOptSafeText(raw.actionLabel) ||
    (raw.fallbackText !== undefined &&
      !isSafeA2UIUserText(raw.fallbackText, A2UI_MAX_FALLBACK_TEXT_LENGTH)) ||
    !Array.isArray(raw.entries) ||
    raw.entries.length > A2UI_MAX_NODES
  ) {
    return false
  }
  if (raw.cancelled) {
    return raw.entries.length === 0 && raw.fallbackText === undefined
  }
  return raw.actionId !== 'cancel'
}

export function parseA2UIReceiptDetailsStrict(raw: unknown): A2UIReceiptDetails | undefined {
  const protoClean = isObjectProtoEnumerablyClean()
  if (!hasStrictPlainKeys(raw, RECEIPT_KEYS, protoClean) || !isReceiptEnvelopeValid(raw)) {
    return undefined
  }
  const entries = parseReceiptEntryList(raw.entries, protoClean)
  if (!entries) return undefined
  const out: A2UIReceiptDetails = {
    kind: 'a2ui_receipt',
    title: raw.title as string,
    cancelled: raw.cancelled as boolean,
    entries
  }
  if (raw.actionId !== undefined) out.actionId = raw.actionId as string
  if (raw.actionLabel !== undefined) out.actionLabel = raw.actionLabel as string
  if (raw.fallbackText !== undefined) out.fallbackText = raw.fallbackText as string
  return out
}
