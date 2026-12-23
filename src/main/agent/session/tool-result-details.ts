import {
  MAX_FALLBACK_TEXT_LENGTH,
  MAX_USER_INPUT_LENGTH,
  a2uiReceiptDetailsSchema,
  getA2UIValueAtPath,
  isForbiddenA2UIKey,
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

function isSensitiveA2UIField(path: string, label: string): boolean {
  const leafKey = path.split('.').at(-1) ?? path
  if (isSecretMetadataKey(leafKey)) return true
  const candidates = [normalizeIdentifierWords(leafKey), normalizeIdentifierWords(label)]
  return candidates.some((text) => CREDENTIAL_FIELD_PATTERNS.some((re) => re.test(text)))
}

function redactA2UIReceiptForPersistence(receipt: A2UIReceiptDetails): A2UIReceiptDetails {
  const entries = receipt.entries.map((entry) => {
    const rawRedacted = isSensitiveA2UIField(entry.path, entry.label)
      ? '[redacted]'
      : redactSensitiveText(entry.value)
    const redactedValue = rawRedacted.slice(0, MAX_USER_INPUT_LENGTH)
    return redactedValue === entry.value ? entry : { ...entry, value: redactedValue }
  })
  const fallbackText =
    receipt.fallbackText !== undefined
      ? redactSensitiveText(receipt.fallbackText).slice(0, MAX_FALLBACK_TEXT_LENGTH)
      : undefined
  return {
    ...receipt,
    entries,
    ...(fallbackText !== undefined ? { fallbackText } : {})
  }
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

function redactDataModelLeaves(value: unknown): unknown {
  if (typeof value === 'string') return redactSensitiveText(value)
  if (Array.isArray(value)) return value.map(redactDataModelLeaves)
  if (!isRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (isForbiddenA2UIKey(key)) continue
    out[key] = redactDataModelLeaves(item)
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
    let sanitizedModel = redactDataModelLeaves(parsed) as A2UIDataModel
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
  let next = rawOutput
  const sensitivePaths: string[] = []
  if (rawReceipt) {
    for (const entry of rawReceipt.entries) {
      if (!isSensitiveA2UIField(entry.path, entry.label)) continue
      sensitivePaths.push(entry.path)
      const exactPair = `"${entry.label}" (${entry.path})="${entry.value}"`
      const maskedPair = `"${entry.label}" (${entry.path})="[redacted]"`
      next = next.replaceAll(exactPair, maskedPair)
    }
  }
  next = redactEmbeddedDataModelJson(next, sensitivePaths)
  return redactSensitiveText(next)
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
