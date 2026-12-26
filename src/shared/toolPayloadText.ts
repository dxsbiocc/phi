import { isRecord } from './guards'

export function textFromToolContentParts(content: readonly unknown[]): string {
  return content
    .map((part) => {
      if (!isRecord(part)) return ''
      return typeof part.text === 'string' ? part.text : ''
    })
    .join('')
}

export function extractToolText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return textFromToolContentParts(value)
  if (isRecord(value)) {
    if (Array.isArray(value.content)) {
      const text = textFromToolContentParts(value.content)
      if (text) return text
    }
    if (typeof value.output === 'string') return value.output
    if (typeof value.text === 'string') return value.text
    try {
      return JSON.stringify(value, null, 2)
    } catch {
      return String(value)
    }
  }
  return value == null ? '' : String(value)
}
