const OPENAI_STYLE_KEY = /\bsk-[A-Za-z0-9_-]{8,}\b/g
const ACCOUNT_KEY_FRAGMENT = /\borg-[A-Za-z0-9_-]+(?:<[^>\s]+>)?/g
const API_KEY_FRAGMENT = /\bak-[A-Za-z0-9_-]{8,}\b/g
const BEARER_TOKEN = /\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi
const KEY_VALUE_SECRET =
  /\b([A-Za-z0-9_-]*(?:api[-_]?key|token|secret|password))(\s*[:=]\s*)(["']?)[^\s"',;)]+/gi
const SECRET_METADATA_KEY_RE = /^(?:secret|token|password|api[-_]?key)$/i

export function redactSensitiveText(text: string): string {
  const len = text.length
  if (len < 5) return text
  let out = text
  if (out.includes('-')) {
    if (len >= 11 && out.includes('sk-')) out = out.replace(OPENAI_STYLE_KEY, '[redacted]')
    if (out.includes('org-')) out = out.replace(ACCOUNT_KEY_FRAGMENT, '[redacted]')
    if (len >= 11 && out.includes('ak-')) out = out.replace(API_KEY_FRAGMENT, '[redacted]')
  }
  if (out.length >= 14 && (out.includes('b') || out.includes('B'))) {
    out = out.replace(BEARER_TOKEN, '$1[redacted]')
  }
  if (out.length >= 7 && (out.includes(':') || out.includes('='))) {
    out = out.replace(KEY_VALUE_SECRET, '$1$2$3[redacted]')
  }
  return out
}

export function isSecretMetadataKey(key: string): boolean {
  return key.length >= 5 && key.length <= 8 && SECRET_METADATA_KEY_RE.test(key)
}
