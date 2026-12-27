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

export function extractTypedToolContentText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === 'string') return part
        if (!isRecord(part)) return ''
        if (part.type === 'text' && typeof part.text === 'string') return part.text
        return ''
      })
      .filter((part) => part.trim().length > 0)
      .join('\n')
  }
  if (!isRecord(value)) return ''
  if (Array.isArray(value.content)) {
    const content = extractTypedToolContentText(value.content)
    if (content) return content
  }
  if (typeof value.output === 'string') return value.output
  if (typeof value.text === 'string') return value.text
  return ''
}

export function extractToolOutputText(value: unknown): string {
  const direct = extractTypedToolContentText(value)
  if (direct) return direct
  if (!isRecord(value) || !isRecord(value.details)) return ''
  const data = value.details.data
  if (typeof data === 'string') return data
  if (data === undefined) return ''
  try {
    return JSON.stringify(data, null, 2) ?? ''
  } catch {
    return String(data)
  }
}
