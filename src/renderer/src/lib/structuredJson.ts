export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonObject | JsonArray
export type JsonObject = { [key: string]: JsonValue }
export type JsonArray = JsonValue[]
export type JsonContainer = JsonObject | JsonArray

export function isJsonContainer(value: JsonValue): value is JsonContainer {
  return value !== null && typeof value === 'object'
}

/**
 * Parses raw text as a structured JSON object or array.
 * Returns null for primitives, prose, markdown, or incomplete/truncated JSON.
 */
export function parseStructuredJson(text: string): JsonContainer | null {
  const trimmed = text.trim()
  if (trimmed.length < 2) return null
  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  const isObjectShape = first === '{' && last === '}'
  const isArrayShape = first === '[' && last === ']'
  if (!isObjectShape && !isArrayShape) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object') {
      return parsed as JsonContainer
    }
    return null
  } catch {
    return null
  }
}

export function jsonContainerSummary(value: JsonContainer): {
  kind: 'object' | 'array'
  count: number
} {
  if (Array.isArray(value)) return { kind: 'array', count: value.length }
  return { kind: 'object', count: Object.keys(value).length }
}

export function hasNestedContainers(value: JsonContainer): boolean {
  const values = Array.isArray(value) ? value : Object.values(value)
  return values.some((item) => {
    if (!isJsonContainer(item)) return false
    return Array.isArray(item) ? item.length > 0 : Object.keys(item).length > 0
  })
}
