import {
  MAX_FALLBACK_TEXT_LENGTH,
  MAX_TEXT_LENGTH,
  MAX_USER_INPUT_LENGTH,
  getA2UIValueAtPath,
  isForbiddenA2UIKey,
  isSafeA2UIPath,
  setA2UIValueAtPath,
  type A2UIDataModel,
  type A2UIReceiptDetails,
  type A2UIReceiptEntry
} from '../../../shared/a2uiTypes'
import { isRecord } from '../../../shared/guards'
import { isSecretMetadataKey, mayContainCredentialKeyword, redactSensitiveText } from '../redaction'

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

export function isSensitiveSingleToken(token: string): boolean {
  if (token.length < 3 || !mayContainCredentialKeyword(token)) return false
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

export function redactAndClampChromeText(val: string): string {
  if (val.length < 5) return val
  const scrubbed = redactSensitiveText(val)
  return scrubbed.length > MAX_TEXT_LENGTH ? scrubbed.slice(0, MAX_TEXT_LENGTH) : scrubbed
}

export function mapCowList<T>(items: readonly T[], mapper: (item: T) => T): readonly T[] {
  let copy: T[] | null = null
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx]!
    const next = mapper(item)
    if (next !== item) copy ??= items.slice(0, idx)
    if (copy) copy.push(next)
  }
  return copy ?? items
}

export function cloneOwnCleanKeysBefore(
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

export function redactDataModelSubtree(value: unknown): unknown {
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

function redactReceiptEntryCow(entry: A2UIReceiptEntry): A2UIReceiptEntry {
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
}

export function redactA2UIReceiptForPersistence(receipt: A2UIReceiptDetails): A2UIReceiptDetails {
  const title = redactAndClampChromeText(receipt.title)
  const actionLabel =
    receipt.actionLabel !== undefined ? redactAndClampChromeText(receipt.actionLabel) : undefined
  const entries = mapCowList(receipt.entries, redactReceiptEntryCow)
  const fallbackText =
    receipt.fallbackText !== undefined
      ? redactSensitiveText(receipt.fallbackText).slice(0, MAX_FALLBACK_TEXT_LENGTH)
      : undefined
  if (
    title === receipt.title &&
    actionLabel === receipt.actionLabel &&
    entries === receipt.entries &&
    fallbackText === receipt.fallbackText
  ) {
    return receipt
  }
  return {
    ...receipt,
    title,
    ...(actionLabel !== undefined ? { actionLabel } : {}),
    entries: entries as A2UIReceiptEntry[],
    ...(fallbackText !== undefined ? { fallbackText } : {})
  }
}

function findJsonStringEnd(text: string, openQuoteIndex: number): number {
  let escaped = false
  for (let idx = openQuoteIndex + 1; idx < text.length; idx += 1) {
    const ch = text.charCodeAt(idx)
    if (escaped) escaped = false
    else if (ch === 0x5c) escaped = true
    else if (ch === 0x22) return idx
  }
  return -1
}

function findJsonObjectEnd(text: string, openBraceIndex: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let idx = openBraceIndex; idx < text.length; idx += 1) {
    const ch = text.charCodeAt(idx)
    if (escaped) {
      escaped = false
      continue
    }
    if (inString && ch === 0x5c) escaped = true
    else if (ch === 0x22) inString = !inString
    else if (!inString && ch === 0x7b) depth += 1
    else if (!inString && ch === 0x7d) {
      depth -= 1
      if (depth === 0) return idx
    }
  }
  return -1
}

function decodeQuotedToken(slice: string): string {
  if (slice.indexOf('\\') < 0) return slice.slice(1, -1)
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

function tryReadSummaryPairAfterLabel(
  text: string,
  quoteStart: number,
  labelEnd: number
): ParsedSummaryEntryMatch | null {
  if (text.charCodeAt(labelEnd + 1) !== 0x20 || text.charCodeAt(labelEnd + 2) !== 0x28) {
    return null
  }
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

function redactSummaryPairsInto(text: string, discoveredSensitivePaths: string[]): string {
  if (text.indexOf(')="') < 0) return text
  let out = ''
  let emitStart = 0
  let cursor = 0
  while (cursor < text.length) {
    const nextQuote = text.indexOf('"', cursor)
    if (nextQuote < 0) break
    const labelEnd = findJsonStringEnd(text, nextQuote)
    if (labelEnd < 0) break
    const match = tryReadSummaryPairAfterLabel(text, nextQuote, labelEnd)
    if (!match) {
      cursor = labelEnd + 1
      continue
    }
    const valStart = match.endIdx - match.rawValueLiteral.length + 1
    if (isSensitiveA2UIField(match.path, match.label)) {
      if (!discoveredSensitivePaths.includes(match.path)) discoveredSensitivePaths.push(match.path)
      out += `${text.slice(emitStart, valStart)}"[redacted]"`
      emitStart = match.endIdx + 1
    } else {
      const scrubbed = redactSensitiveText(match.decodedValue)
      if (scrubbed !== match.decodedValue) {
        out += `${text.slice(emitStart, valStart)}${JSON.stringify(scrubbed)}`
        emitStart = match.endIdx + 1
      }
    }
    cursor = match.endIdx + 1
  }
  return emitStart === 0 ? text : out + text.slice(emitStart)
}

function applyReceiptSensitiveReplacements(
  rawReceipt: A2UIReceiptDetails | undefined,
  sensitivePaths: string[],
  text: string
): string {
  if (!rawReceipt) return text
  let next = text
  for (let idx = 0; idx < rawReceipt.entries.length; idx += 1) {
    const entry = rawReceipt.entries[idx]!
    if (!isSensitiveA2UIField(entry.path, entry.label)) continue
    if (!sensitivePaths.includes(entry.path)) sensitivePaths.push(entry.path)
    const target = `"${entry.label}" (${entry.path})="${entry.value}"`
    if (next.indexOf(target) >= 0) {
      next = next.replaceAll(target, `"${entry.label}" (${entry.path})="[redacted]"`)
    }
  }
  return next
}

function isCleanModelJsonFast(modelJson: string, sensitivePaths: readonly string[]): boolean {
  return (
    sensitivePaths.length === 0 &&
    !mayContainCredentialKeyword(modelJson) &&
    !modelJson.includes('__') &&
    !modelJson.includes('prototype') &&
    !modelJson.includes('constructor') &&
    redactSensitiveText(modelJson) === modelJson
  )
}

function redactModelJsonSliceCow(
  modelJson: string,
  sensitivePaths: readonly string[]
): string | null {
  if (isCleanModelJsonFast(modelJson, sensitivePaths)) return modelJson
  try {
    const parsed = JSON.parse(modelJson) as unknown
    if (!isRecord(parsed)) return null
    let sanitizedModel = redactDataModelSubtree(parsed) as A2UIDataModel
    for (let idx = 0; idx < sensitivePaths.length; idx += 1) {
      const path = sensitivePaths[idx]!
      const current = getA2UIValueAtPath(sanitizedModel, path)
      if (current !== undefined && current !== '[redacted]') {
        sanitizedModel = setA2UIValueAtPath(sanitizedModel, path, '[redacted]')
      }
    }
    return sanitizedModel === parsed ? modelJson : JSON.stringify(sanitizedModel)
  } catch {
    return null
  }
}

export function redactAskUserFormOutput(
  rawOutput: string,
  rawReceipt: A2UIReceiptDetails | undefined
): string {
  if (!rawOutput) return rawOutput
  const sensitivePaths: string[] = []
  const markerIdx = rawOutput.indexOf('dataModel={')
  const jsonStart = markerIdx >= 0 ? markerIdx + 10 : -1
  const jsonEnd = jsonStart >= 0 ? findJsonObjectEnd(rawOutput, jsonStart) : -1
  if (jsonStart < 0 || jsonEnd < 0) {
    const pairs = redactSummaryPairsInto(rawOutput, sensitivePaths)
    return redactSensitiveText(applyReceiptSensitiveReplacements(rawReceipt, sensitivePaths, pairs))
  }
  const rawPrefix = rawOutput.slice(0, jsonStart)
  const rawModelJson = rawOutput.slice(jsonStart, jsonEnd + 1)
  const rawSuffix = rawOutput.slice(jsonEnd + 1)
  const cleanPrefix = redactSensitiveText(
    applyReceiptSensitiveReplacements(
      rawReceipt,
      sensitivePaths,
      redactSummaryPairsInto(rawPrefix, sensitivePaths)
    )
  )
  const cleanSuffix = redactSensitiveText(
    applyReceiptSensitiveReplacements(
      rawReceipt,
      sensitivePaths,
      redactSummaryPairsInto(rawSuffix, sensitivePaths)
    )
  )
  const cleanModelJson =
    redactModelJsonSliceCow(rawModelJson, sensitivePaths) ?? redactSensitiveText(rawModelJson)
  return cleanPrefix === rawPrefix && cleanModelJson === rawModelJson && cleanSuffix === rawSuffix
    ? rawOutput
    : `${cleanPrefix}${cleanModelJson}${cleanSuffix}`
}
