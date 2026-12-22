import { a2uiReceiptDetailsSchema, type A2UIReceiptDetails } from '../../../shared/a2uiTypes'
import { uiBlocksDetailsSchema, type UiBlocksDetails } from '../../../shared/uiBlockTypes'
import { ASK_USER_FORM_TOOL_NAME } from '../a2ui-interaction-tool'
import { isSecretMetadataKey, redactSensitiveText } from '../redaction'

export type SessionPersistedToolDetails = UiBlocksDetails | A2UIReceiptDetails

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
    const redactedValue = isSensitiveA2UIField(entry.path, entry.label)
      ? '[redacted]'
      : redactSensitiveText(entry.value)
    return redactedValue === entry.value ? entry : { ...entry, value: redactedValue }
  })
  const fallbackText =
    receipt.fallbackText !== undefined ? redactSensitiveText(receipt.fallbackText) : undefined
  return {
    ...receipt,
    entries,
    ...(fallbackText !== undefined ? { fallbackText } : {})
  }
}

export function toolResultDetailsForSession(
  toolName: unknown,
  result: unknown
): SessionPersistedToolDetails | undefined {
  if (!result || typeof result !== 'object') return undefined
  const rawDetails = (result as { details?: unknown }).details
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
