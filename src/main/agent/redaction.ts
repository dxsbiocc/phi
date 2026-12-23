const OPENAI_STYLE_KEY = /\bsk-[A-Za-z0-9_-]{8,}\b/g
const ACCOUNT_KEY_FRAGMENT = /\borg-[A-Za-z0-9_-]+(?:<[^>\s]+>)?/g
const API_KEY_FRAGMENT = /\bak-[A-Za-z0-9_-]{8,}\b/g
const BEARER_TOKEN = /\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi
const KEY_VALUE_SECRET =
  /\b([A-Za-z0-9_-]*(?:api[-_]?key|token|secret|password))(\s*[:=]\s*)(["']?)[^\s"',;)]+/gi
const SECRET_METADATA_KEY_RE = /^(?:secret|token|password|api[-_]?key)$/i

function mayContainBearerOrBasic(text: string): boolean {
  const limit = text.length - 14
  for (let idx = 0; idx <= limit; idx += 1) {
    if ((text.charCodeAt(idx) | 32) !== 98) continue
    const c1 = text.charCodeAt(idx + 1) | 32
    const c2 = text.charCodeAt(idx + 2) | 32
    if ((c1 === 101 && c2 === 97) || (c1 === 97 && c2 === 115)) return true
  }
  return false
}

export function mayContainCredentialKeyword(text: string): boolean {
  const limit = text.length - 3
  for (let idx = 0; idx <= limit; idx += 1) {
    const c0 = text.charCodeAt(idx) | 32
    if (c0 === 107) {
      if ((text.charCodeAt(idx + 1) | 32) === 101 && (text.charCodeAt(idx + 2) | 32) === 121) {
        return true
      }
    } else if (c0 === 116) {
      if ((text.charCodeAt(idx + 1) | 32) === 111 && (text.charCodeAt(idx + 2) | 32) === 107) {
        return true
      }
    } else if (c0 === 115) {
      if ((text.charCodeAt(idx + 1) | 32) === 101 && (text.charCodeAt(idx + 2) | 32) === 99) {
        return true
      }
    } else if (
      c0 === 112 &&
      (text.charCodeAt(idx + 1) | 32) === 97 &&
      (text.charCodeAt(idx + 2) | 32) === 115
    ) {
      return true
    }
  }
  return false
}

export function redactSensitiveText(text: string): string {
  const len = text.length
  if (len < 5) return text
  let out = text
  if (out.includes('-')) {
    if (len >= 11 && out.includes('sk-')) out = out.replace(OPENAI_STYLE_KEY, '[redacted]')
    if (out.includes('org-')) out = out.replace(ACCOUNT_KEY_FRAGMENT, '[redacted]')
    if (len >= 11 && out.includes('ak-')) out = out.replace(API_KEY_FRAGMENT, '[redacted]')
  }
  if (out.length >= 14 && mayContainBearerOrBasic(out)) {
    out = out.replace(BEARER_TOKEN, '$1[redacted]')
  }
  if (
    out.length >= 7 &&
    (out.includes('=') || out.includes(':')) &&
    mayContainCredentialKeyword(out)
  ) {
    out = out.replace(KEY_VALUE_SECRET, '$1$2$3[redacted]')
  }
  return out
}

export function isSecretMetadataKey(key: string): boolean {
  return (
    key.length >= 5 &&
    key.length <= 8 &&
    mayContainCredentialKeyword(key) &&
    SECRET_METADATA_KEY_RE.test(key)
  )
}
