import type { JsonObject, JsonValue, NotebookOutput } from '../../../../../shared/notebookDocument'
import { stripHtmlPreview } from '../lib/notebookViewModel'

const displayMimePriority = [
  'application/vnd.vegalite+json',
  'application/vnd.vega-lite+json',
  'application/vnd.vega+json',
  'application/vnd.vegalite.v6+json',
  'application/vnd.vega-lite.v6+json',
  'application/vnd.vega.v6+json',
  'application/vnd.vegalite.v5+json',
  'application/vnd.vega-lite.v5+json',
  'application/vnd.vega.v5+json',
  'application/vnd.vegalite.v4+json',
  'application/vnd.vega-lite.v4+json',
  'application/vnd.vega.v4+json',
  'application/vnd.plotly.v1+json',
  'text/html',
  'application/javascript',
  'text/javascript',
  'image/svg+xml',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/avif',
  'image/bmp',
  'image/tiff',
  'application/pdf',
  'text/markdown',
  'text/latex',
  'text/csv',
  'application/json',
  'text/plain',
  'video/mp4',
  'video/mpeg'
]

const imageFallbackMimes = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/avif',
  'image/bmp',
  'image/tiff'
])
const metadataMime = '__metadata__'
const mimePrecedence = new Map(displayMimePriority.map((mime, index) => [mime, index]))

const PREFERRED_TEXT_MIMES = [
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/latex',
  'application/json',
  'text/html'
] as const

export type NotebookMimeEntry<T = JsonValue> = [string, T]

export type ProcessedNotebookMimeBundle<T = JsonValue> = {
  entries: NotebookMimeEntry<T>[]
  hidden: string[]
}

export type NotebookMimeMetadata = {
  width?: number
  height?: number
}

export function zoomNumericDomain(
  domain: readonly number[],
  factor: number
): [number, number] | null {
  if (domain.length < 2) return null
  const start = domain[0]
  const end = domain[1]
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return null
  const anchor = (start + end) / 2
  return [anchor + (start - anchor) * factor, anchor + (end - anchor) * factor]
}

export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isVegaMime(mime: string): boolean {
  return /^application\/vnd\.vega(?:-?lite)?(?:\.v\d+)?\+json$/i.test(mime)
}

export function vegaMode(mime: string): 'vega' | 'vega-lite' {
  const normalizedMime = mime.toLowerCase()
  return normalizedMime.includes('vegalite') || normalizedMime.includes('vega-lite')
    ? 'vega-lite'
    : 'vega'
}

export type ExtractedVegaSpec = {
  mime: string
  spec: JsonObject
}

export function isPlotlyMime(mime: string): boolean {
  return mime === 'application/vnd.plotly.v1+json'
}

export function isImageMime(mime: string): boolean {
  return mime.startsWith('image/')
}

export function isVideoMime(mime: string): boolean {
  return mime === 'video/mp4' || mime === 'video/mpeg'
}

export function isJavaScriptMime(mime: string): boolean {
  return mime === 'application/javascript' || mime === 'text/javascript'
}

export function textFromValue(value: JsonValue | undefined): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'string' ? item : '')).join('')
  }
  return undefined
}

export function prettyJson(value: JsonValue): string {
  if (typeof value === 'string') return value
  return JSON.stringify(value, null, 2)
}

interface CachedSingleOutputText {
  readonly text: string
  readonly streamName?: string
}

const singleOutputTextCache = new WeakMap<NotebookOutput, CachedSingleOutputText>()
const outputsArrayTextCache = new WeakMap<readonly NotebookOutput[], string>()

function isCopyableRichMime(candidate: string, payload: JsonValue | undefined): boolean {
  if (payload === undefined) return false
  return (
    candidate.startsWith('text/') ||
    isJavaScriptMime(candidate) ||
    isJsonObject(payload) ||
    candidate === 'application/json' ||
    candidate.endsWith('+json')
  )
}

function selectTextMimeFromData(data: JsonObject): string | undefined {
  for (const preferred of PREFERRED_TEXT_MIMES) {
    if (isCopyableRichMime(preferred, data[preferred])) return preferred
  }
  for (const candidate of cachedDisplayMimes(data)) {
    if (isCopyableRichMime(candidate, data[candidate])) return candidate
  }
  return undefined
}

function extractSingleOutputText(output: NotebookOutput): CachedSingleOutputText {
  const cached = singleOutputTextCache.get(output)
  if (cached) return cached

  let text = ''
  let streamName: string | undefined
  if (output.outputType === 'stream') {
    text = output.text ?? ''
    streamName = output.name ?? 'stdout'
  } else if (output.outputType === 'error') {
    const header = [output.ename, output.evalue].filter(Boolean).join(': ')
    const trace = output.traceback?.join('\n')
    text = header && trace ? `${header}\n${trace}` : header || trace || ''
  } else {
    // MIME bundles are alternative representations of the same result.
    // Prefer its plain text and never copy binary/base64 media payloads.
    const mime = selectTextMimeFromData(output.data)
    if (mime) {
      const payload = output.data[mime]
      const raw =
        mime === 'application/json' || mime.endsWith('+json')
          ? prettyJson(payload)
          : (textFromValue(payload) ?? prettyJson(payload))
      text = mime === 'text/html' ? stripHtmlPreview(raw) : raw
    }
  }

  const entry: CachedSingleOutputText = { text, streamName }
  singleOutputTextCache.set(output, entry)
  return entry
}

export function hasNotebookOutputText(outputs: readonly NotebookOutput[]): boolean {
  for (let i = 0; i < outputs.length; i += 1) {
    const output = outputs[i]
    if (output.outputType === 'stream') {
      if (output.text) return true
      continue
    }
    if (output.outputType === 'error') {
      if (output.ename || output.evalue || output.traceback?.length) return true
      continue
    }
    if (selectTextMimeFromData(output.data) !== undefined) return true
  }
  return false
}

export function notebookOutputText(outputs: readonly NotebookOutput[]): string {
  if (outputs.length === 0) return ''
  const arrayCached = outputsArrayTextCache.get(outputs)
  if (arrayCached !== undefined) return arrayCached

  const chunks: { text: string; streamName?: string }[] = []
  for (const output of outputs) {
    const { text, streamName } = extractSingleOutputText(output)
    if (!text) continue
    const previous = chunks[chunks.length - 1]
    if (streamName && previous?.streamName === streamName) {
      previous.text += text
    } else {
      chunks.push({ text, streamName })
    }
  }
  const joined = chunks.map((chunk) => chunk.text).join('\n\n')
  outputsArrayTextCache.set(outputs, joined)
  return joined
}

export function normalizeLatexDelimiters(latex: string): string {
  const trimmed = latex.trim()
  if (!trimmed) return trimmed

  if (/\\\[|\\\(/.test(trimmed) && !trimmed.includes('$')) {
    return trimmed
      .replace(/\\\[([\s\S]*?)\\\]/g, (_match, inner: string) => `$$${inner}$$`)
      .replace(/\\\(([\s\S]*?)\\\)/g, (_match, inner: string) => `$$${inner}$$`)
  }

  if (trimmed.startsWith('$$') && trimmed.endsWith('$$')) return trimmed

  const singleDollarMatch = trimmed.match(/^\$([^$]+)\$$/)
  if (singleDollarMatch) return `$$${singleDollarMatch[1]}$$`

  return trimmed.includes('$') ? trimmed : `$$${trimmed}$$`
}

function finitePositiveNumber(value: JsonValue | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return value
}

function collectSizeMetadata(value: JsonValue | undefined): NotebookMimeMetadata {
  if (!isJsonObject(value)) return {}
  return {
    width: finitePositiveNumber(value.width),
    height: finitePositiveNumber(value.height)
  }
}

export function metadataForMime({
  data,
  metadata,
  mime
}: {
  data: JsonObject
  metadata: JsonObject
  mime: string
}): NotebookMimeMetadata {
  const inlineMetadata = isJsonObject(data[metadataMime]) ? data[metadataMime] : {}
  return {
    ...collectSizeMetadata(inlineMetadata[mime]),
    ...collectSizeMetadata(metadata),
    ...collectSizeMetadata(metadata[mime])
  }
}

function advanceJsonQuoteState(
  char: string,
  quote: '"' | "'" | null,
  isEscaped: boolean
): { quote: '"' | "'" | null; isEscaped: boolean; inString: boolean } {
  if (quote) {
    if (isEscaped) return { quote, isEscaped: false, inString: true }
    if (char === '\\') return { quote, isEscaped: true, inString: true }
    if (char === quote) return { quote: null, isEscaped: false, inString: true }
    return { quote, isEscaped: false, inString: true }
  }
  if (char === '"' || char === "'") {
    return { quote: char, isEscaped: false, inString: true }
  }
  return { quote: null, isEscaped: false, inString: false }
}

function parseBalancedJsonObject(source: string, objectStart: number): JsonObject | null {
  if (source[objectStart] !== '{') return null

  let depth = 0
  let quote: '"' | "'" | null = null
  let isEscaped = false

  for (let index = objectStart; index < source.length; index += 1) {
    const char = source[index]
    const state = advanceJsonQuoteState(char, quote, isEscaped)
    quote = state.quote
    isEscaped = state.isEscaped
    if (state.inString) continue

    if (char === '{') {
      depth += 1
    } else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        try {
          const parsed = JSON.parse(source.slice(objectStart, index + 1)) as JsonValue
          return isJsonObject(parsed) ? parsed : null
        } catch {
          return null
        }
      }
    }
  }

  return null
}

function schemaMime(spec: JsonObject): string | null {
  const schema = typeof spec.$schema === 'string' ? spec.$schema.toLowerCase() : ''
  if (schema.includes('vega-lite')) return 'application/vnd.vegalite+json'
  if (schema.includes('vega')) return 'application/vnd.vega+json'
  if (spec.mark !== undefined || spec.encoding !== undefined) return 'application/vnd.vegalite+json'
  if (spec.marks !== undefined || spec.signals !== undefined) return 'application/vnd.vega+json'
  return null
}

function specFromScriptTag(html: string): ExtractedVegaSpec | null {
  if (html.indexOf('<script') === -1 && html.indexOf('<SCRIPT') === -1) return null
  const scriptPattern = /<script\b[^>]*type=["']([^"']+)["'][^>]*>([\s\S]*?)<\/script>/gi
  for (const match of html.matchAll(scriptPattern)) {
    const type = match[1]?.toLowerCase()
    if (!type || (!isVegaMime(type) && type !== 'application/json')) continue
    try {
      const parsed = JSON.parse(match[2]?.trim() ?? '') as JsonValue
      if (!isJsonObject(parsed)) continue
      const mime = isVegaMime(type) ? type : schemaMime(parsed)
      if (mime) return { mime, spec: parsed }
    } catch {
      // Keep scanning; Altair HTML often stores the spec in ordinary JavaScript instead.
    }
  }
  return null
}

function specFromJavaScriptAssignment(html: string): ExtractedVegaSpec | null {
  const assignmentPattern = /\b(?:const|let|var)\s+\w*spec\w*\s*=\s*\{/gi
  for (const match of html.matchAll(assignmentPattern)) {
    const objectStart = match.index + match[0].lastIndexOf('{')
    const spec = parseBalancedJsonObject(html, objectStart)
    if (!spec) continue
    const mime = schemaMime(spec)
    if (mime) return { mime, spec }
  }
  return null
}

function specFromVegaEmbedCall(html: string): ExtractedVegaSpec | null {
  const embedPattern = /\bvegaEmbed\s*\(/gi
  for (const match of html.matchAll(embedPattern)) {
    const objectStart = html.indexOf('{', match.index)
    if (objectStart < 0) continue
    const spec = parseBalancedJsonObject(html, objectStart)
    if (!spec) continue
    const mime = schemaMime(spec)
    if (mime) return { mime, spec }
  }
  return null
}

// Altair 6 passes the spec as the first argument of an inline loader:
// `(function (spec, embedOpt) { ... })({...spec...}, {"mode":"vega-lite"})`.
function specFromRuntimeArgument(html: string): ExtractedVegaSpec | null {
  if (html.indexOf('})') === -1) return null
  const callPattern = /\}\s*\)\s*\(\s*\{/g
  for (const match of html.matchAll(callPattern)) {
    const objectStart = match.index + match[0].lastIndexOf('{')
    const spec = parseBalancedJsonObject(html, objectStart)
    if (!spec) continue
    const mime = schemaMime(spec)
    if (mime) return { mime, spec }
  }
  return null
}

const MAX_VEGA_HTML_CACHE_ENTRIES = 128
const MAX_CACHEABLE_VEGA_HTML_CHARS = 2_097_152
const vegaHtmlSpecCache = new Map<string, ExtractedVegaSpec | null>()
const VEGA_HINT_RE = /vega(?:-lite|-embed|Embed)|application\/vnd\.vega/i

function mayContainVegaMarker(html: string): boolean {
  if (html.length < 12) return false
  if (html.indexOf('vega') === -1 && html.indexOf('Vega') === -1 && html.indexOf('VEGA') === -1) {
    return false
  }
  return VEGA_HINT_RE.test(html)
}

export function extractVegaSpecFromHtml(html: string): ExtractedVegaSpec | null {
  const cacheable = html.length <= MAX_CACHEABLE_VEGA_HTML_CHARS
  if (cacheable && vegaHtmlSpecCache.has(html)) {
    const hit = vegaHtmlSpecCache.get(html) ?? null
    vegaHtmlSpecCache.delete(html)
    vegaHtmlSpecCache.set(html, hit)
    return hit
  }

  const extracted = mayContainVegaMarker(html)
    ? (specFromScriptTag(html) ??
      specFromJavaScriptAssignment(html) ??
      specFromVegaEmbedCall(html) ??
      specFromRuntimeArgument(html))
    : null

  if (cacheable) {
    if (vegaHtmlSpecCache.size >= MAX_VEGA_HTML_CACHE_ENTRIES) {
      const oldestKey = vegaHtmlSpecCache.keys().next().value
      if (oldestKey !== undefined) vegaHtmlSpecCache.delete(oldestKey)
    }
    vegaHtmlSpecCache.set(html, extracted)
  }
  return extracted
}

function shouldHideImageFallbacks(mime: string): boolean {
  return mime === 'text/html' || isVegaMime(mime) || isPlotlyMime(mime)
}

function priorityForMime(mime: string): number {
  const known = mimePrecedence.get(mime)
  if (known !== undefined) return known
  if (isVegaMime(mime)) return mimePrecedence.get('application/vnd.vegalite+json') ?? 0
  return displayMimePriority.length
}

export function processNotebookMimeBundle<T = JsonValue>(
  entries: NotebookMimeEntry<T>[]
): ProcessedNotebookMimeBundle<T> {
  const cleanEntries: NotebookMimeEntry<T>[] = []
  let hideImageFallbacks = false
  let hasNonPlain = false

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    const mime = entry[0]
    if (mime === metadataMime || entry[1] === undefined) continue
    cleanEntries.push(entry)
    if (mime !== 'text/plain') hasNonPlain = true
    if (!hideImageFallbacks && shouldHideImageFallbacks(mime)) {
      hideImageFallbacks = true
    }
  }

  if (cleanEntries.length === 0) {
    return { entries: [], hidden: [] }
  }
  if (cleanEntries.length === 1) {
    return { entries: cleanEntries, hidden: [] }
  }

  const hiddenSet = new Set<string>()
  const visibleIndexed: Array<{ mime: string; value: T; index: number; priority: number }> = []
  for (let index = 0; index < cleanEntries.length; index += 1) {
    const [mime, value] = cleanEntries[index]
    const isHidden =
      (hasNonPlain && mime === 'text/plain') || (hideImageFallbacks && imageFallbackMimes.has(mime))
    if (isHidden) {
      hiddenSet.add(mime)
      continue
    }
    visibleIndexed.push({ mime, value, index, priority: priorityForMime(mime) })
  }

  visibleIndexed.sort((left, right) => {
    const delta = left.priority - right.priority
    return delta === 0 ? left.index - right.index : delta
  })

  // Preserve original hidden array ordering (image fallbacks in imageFallbackMimes order, then text/plain)
  const hidden: string[] = []
  if (hideImageFallbacks && hiddenSet.size > 0) {
    for (const fallback of imageFallbackMimes) {
      if (hiddenSet.has(fallback)) hidden.push(fallback)
    }
  }
  if (hiddenSet.has('text/plain')) {
    hidden.push('text/plain')
  }

  return {
    entries: visibleIndexed.map(({ mime, value }) => [mime, value]),
    hidden
  }
}

const displayMimesCache = new WeakMap<JsonObject, readonly string[]>()

function cachedDisplayMimes(data: JsonObject): readonly string[] {
  const cached = displayMimesCache.get(data)
  if (cached) return cached
  const computed = processNotebookMimeBundle(
    Object.entries(data) as NotebookMimeEntry[]
  ).entries.map(([mime]) => mime)
  displayMimesCache.set(data, computed)
  return computed
}

export function firstDisplayMime(data: JsonObject): string | undefined {
  return cachedDisplayMimes(data)[0]
}

export function displayMimes(data: JsonObject): string[] {
  return cachedDisplayMimes(data).slice()
}

export function hasHtmlTable(html: string): boolean {
  if (html.indexOf('<table') === -1 && html.indexOf('<TABLE') === -1) return false
  return /<table[\s>]/i.test(html)
}
