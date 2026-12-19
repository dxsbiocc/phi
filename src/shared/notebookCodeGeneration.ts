export type AnalysisNotebookGeneratedCell = {
  cellType: 'code' | 'markdown'
  source: string
  language?: string
}

const markdownLanguages = new Set(['markdown', 'md'])
const NOTEBOOK_CELLS_COMPLETION_DATA_TYPES = new Set([
  'data-notebook-cells-completion',
  'notebook-cells-completion'
])
const CELL_COMPLETION_DATA_TYPES = new Set(['data-cell-completion', 'cell-completion'])
const NON_COMPLETION_CONTENT_TYPES = new Set([
  'thinking',
  'thinking_delta',
  'reasoning',
  'reasoning_delta',
  'tool_call',
  'tool_use',
  'tool_result',
  'error',
  'log'
])

type NotebookGenerationParseOptions = {
  allowOpenFence?: boolean
  allowPartialJson?: boolean
  allowProseAroundFences?: boolean
  allowRawCode?: boolean
}

export function normalizeNotebookGenerationLanguage(language: string): string {
  const normalized = language.trim().toLowerCase()
  if (normalized === 'py') return 'python'
  if (normalized === 'md') return 'markdown'
  return normalized || 'python'
}

export function parseGeneratedNotebookCells(
  assistantText: string,
  defaultLanguage: string,
  options: NotebookGenerationParseOptions = {}
): AnalysisNotebookGeneratedCell[] {
  const jsonCells = parseGeneratedNotebookJsonCells(assistantText, defaultLanguage)
  if (jsonCells.length > 0) return jsonCells

  if (options.allowPartialJson) {
    const partialJsonCells = parsePartialGeneratedNotebookJsonCells(assistantText, defaultLanguage)
    if (partialJsonCells.length > 0) return partialJsonCells
  }

  const fencedCells = parseFencedNotebookCells(assistantText, defaultLanguage, options)
  if (fencedCells.length > 0) return fencedCells

  if (options.allowProseAroundFences) {
    const embeddedFencedCells = parseEmbeddedFencedNotebookCells(assistantText, defaultLanguage)
    if (embeddedFencedCells.length > 0) return embeddedFencedCells
  }

  if (options.allowRawCode) {
    const rawCodeCells = parseRawCodeNotebookCell(assistantText, defaultLanguage)
    if (rawCodeCells.length > 0) return rawCodeCells
  }

  return []
}

export function parseGeneratedNotebookCompletion(
  completion: unknown,
  defaultLanguage: string
): AnalysisNotebookGeneratedCell[] {
  const structuredCells = parseStructuredNotebookCompletion(completion, defaultLanguage)
  if (structuredCells.length > 0) return structuredCells

  const text = completionText(completion)
  return text ? parseGeneratedNotebookCells(text, defaultLanguage) : []
}

export function parseGeneratedNotebookCompletionSnapshot(
  completion: unknown,
  defaultLanguage: string
): AnalysisNotebookGeneratedCell[] {
  const structuredCells = parseStructuredNotebookCompletion(completion, defaultLanguage)
  if (structuredCells.length > 0) return structuredCells

  const text = completionText(completion)
  return text
    ? parseGeneratedNotebookCells(text, defaultLanguage, {
        allowOpenFence: true,
        allowPartialJson: true
      })
    : []
}

export function parseFinalGeneratedNotebookCompletion(
  completion: unknown,
  defaultLanguage: string
): AnalysisNotebookGeneratedCell[] {
  const options: NotebookGenerationParseOptions = {
    allowProseAroundFences: true,
    allowRawCode: true
  }
  const structuredCells = parseStructuredNotebookCompletion(completion, defaultLanguage, options)
  if (structuredCells.length > 0) return structuredCells

  const text = completionText(completion)
  return text
    ? parseGeneratedNotebookCells(text, defaultLanguage, {
        allowOpenFence: false,
        allowPartialJson: false,
        allowProseAroundFences: true,
        allowRawCode: true
      })
    : []
}

export function generatedNotebookCellsSource(cells: AnalysisNotebookGeneratedCell[]): string {
  return cells.map((cell) => cell.source).join('\n\n')
}

export function notebookGenerationEmptyResultMessage(assistantText: string): string {
  const preview = truncateNotebookPromptText(assistantText, 500)
  return preview ? `AI 没有生成可插入内容。返回片段: ${preview}` : 'AI 没有生成可插入内容'
}

function truncateNotebookPromptText(value: string, maxLength: number): string {
  const trimmed = value.trim()
  if (trimmed.length <= maxLength) return trimmed
  return `${trimmed.slice(0, maxLength).trimEnd()}\n...`
}

function parseGeneratedNotebookJsonCells(
  assistantText: string,
  defaultLanguage: string
): AnalysisNotebookGeneratedCell[] {
  for (const jsonText of notebookJsonCandidates(assistantText)) {
    try {
      const parsed = JSON.parse(jsonText) as unknown
      const cells = cellsFromParsedNotebookGeneration(parsed, defaultLanguage)
      if (cells.length > 0) return cells
    } catch {
      // Try the next candidate, then fall through to fenced/raw parsing.
    }
  }
  return []
}

function tryParseJsonCandidate(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

function advanceStringScan(
  state: { inString: boolean; quote: string; escaping: boolean },
  char: string
): boolean {
  if (state.inString) {
    if (state.escaping) state.escaping = false
    else if (char === '\\') state.escaping = true
    else if (char === state.quote) {
      state.inString = false
      state.quote = ''
    }
    return true
  }
  if (char === '"' || char === "'") {
    state.inString = true
    state.quote = char
    return true
  }
  return false
}

function parsePartialGeneratedNotebookJsonCells(
  assistantText: string,
  defaultLanguage: string
): AnalysisNotebookGeneratedCell[] {
  const cellsStart = /["']cells["']\s*:\s*\[/.exec(assistantText)
  if (!cellsStart) return []
  const arrayStart = assistantText.indexOf('[', cellsStart.index)
  if (arrayStart < 0) return []
  const rawCells: unknown[] = []
  let objectStart = -1
  let objectDepth = 0
  const scan = { inString: false, quote: '', escaping: false }
  for (let index = arrayStart + 1; index < assistantText.length; index += 1) {
    const char = assistantText[index]
    if (advanceStringScan(scan, char)) continue
    if (char === '{') {
      if (objectDepth === 0) objectStart = index
      objectDepth += 1
      continue
    }
    if (char !== '}') continue
    objectDepth -= 1
    if (objectDepth !== 0 || objectStart < 0) continue
    const parsed = tryParseJsonCandidate(assistantText.slice(objectStart, index + 1))
    if (parsed !== undefined) rawCells.push(parsed)
    objectStart = -1
  }
  return rawCells.length > 0 ? normalizeGeneratedNotebookCells(rawCells, defaultLanguage) : []
}

const STRUCTURED_NESTED_KEYS = ['content', 'delta', 'data', 'value', 'result', 'message'] as const

function parseTypedNotebookRecord(
  type: string,
  record: Record<string, unknown>,
  defaultLanguage: string,
  options: NotebookGenerationParseOptions
): AnalysisNotebookGeneratedCell[] | undefined {
  if (type === 'text' || type === 'output_text' || type === 'input_text') return []
  if (NOTEBOOK_CELLS_COMPLETION_DATA_TYPES.has(type)) {
    return cellsFromParsedNotebookGeneration(
      record.data ?? record.value ?? record.content ?? record,
      defaultLanguage,
      options
    )
  }
  if (CELL_COMPLETION_DATA_TYPES.has(type)) {
    return normalizeGeneratedNotebookCells(
      [record.data ?? record.value ?? record],
      defaultLanguage,
      options
    )
  }
  return undefined
}

function parseStructuredNotebookRecord(
  record: Record<string, unknown>,
  defaultLanguage: string,
  options: NotebookGenerationParseOptions
): AnalysisNotebookGeneratedCell[] {
  if (isNonCompletionContent(record)) return []
  const type = stringField(record.type)
  if (type) {
    const typed = parseTypedNotebookRecord(type, record, defaultLanguage, options)
    if (typed) return typed
  }
  const direct = cellsFromParsedNotebookGeneration(record, defaultLanguage, options)
  if (direct.length > 0) return direct
  for (const key of STRUCTURED_NESTED_KEYS) {
    const nested = parseStructuredNotebookCompletion(record[key], defaultLanguage, options)
    if (nested.length > 0) return nested
  }
  return []
}

function parseStructuredNotebookCompletion(
  completion: unknown,
  defaultLanguage: string,
  options: NotebookGenerationParseOptions = {}
): AnalysisNotebookGeneratedCell[] {
  if (!completion || typeof completion === 'string') return []
  if (Array.isArray(completion)) {
    if (completion.every((item) => typeof item === 'string')) return []
    const directCells = normalizeGeneratedNotebookCells(completion, defaultLanguage, options)
    if (directCells.length > 0) return directCells
    return completion.flatMap((item) =>
      parseStructuredNotebookCompletion(item, defaultLanguage, options)
    )
  }
  if (typeof completion !== 'object') return []
  return parseStructuredNotebookRecord(
    completion as Record<string, unknown>,
    defaultLanguage,
    options
  )
}

function cellsFromParsedNotebookGeneration(
  parsed: unknown,
  defaultLanguage: string,
  options: NotebookGenerationParseOptions = {}
): AnalysisNotebookGeneratedCell[] {
  if (!parsed || typeof parsed !== 'object') return []
  if (Array.isArray(parsed)) {
    return normalizeGeneratedNotebookCells(parsed, defaultLanguage, options)
  }

  const record = parsed as Record<string, unknown>
  if (Array.isArray(record.cells)) {
    return normalizeGeneratedNotebookCells(record.cells, defaultLanguage, options)
  }
  if (Array.isArray(record.cellUpdates)) {
    return normalizeGeneratedNotebookCells(record.cellUpdates, defaultLanguage, options)
  }
  if (Array.isArray(record.data)) {
    return normalizeGeneratedNotebookCells(record.data, defaultLanguage, options)
  }
  return []
}

const TEXT_COMPLETION_TYPES = new Set([undefined, 'text', 'output_text', 'input_text', 'markdown'])
const COMPLETION_TEXT_NESTED_KEYS = [
  'content',
  'delta',
  'data',
  'value',
  'result',
  'output',
  'outputs',
  'message'
] as const

function completionText(completion: unknown): string {
  if (typeof completion === 'string') return completion
  if (!completion || typeof completion !== 'object') return ''
  if (Array.isArray(completion)) return completion.map(completionText).join('')
  const record = completion as Record<string, unknown>
  if (isNonCompletionContent(record)) return ''
  const type = stringField(record.type)
  if (TEXT_COMPLETION_TYPES.has(type) && typeof record.text === 'string') return record.text
  if (type === undefined && typeof record.output_text === 'string') return record.output_text
  if (typeof record.content === 'string') return record.content
  for (const key of COMPLETION_TEXT_NESTED_KEYS) {
    const nested = completionText(record[key])
    if (nested) return nested
  }
  return ''
}

function isNonCompletionContent(record: Record<string, unknown>): boolean {
  const role = stringField(record.role)
  const type = stringField(record.type)
  return Boolean(
    (role !== undefined && role !== 'assistant') ||
    (type !== undefined && NON_COMPLETION_CONTENT_TYPES.has(type))
  )
}

function normalizeGeneratedNotebookCells(
  rawCells: unknown[],
  defaultLanguage: string,
  options: NotebookGenerationParseOptions = {}
): AnalysisNotebookGeneratedCell[] {
  return rawCells.flatMap((cell) =>
    normalizeGeneratedNotebookCellWithNestedContent(cell, defaultLanguage, options)
  )
}

function rawNotebookCellMeta(
  record: Record<string, unknown>,
  defaultLanguage: string
): { rawCellType: string | undefined; rawSource: string; language: string } | null {
  const marimoCode = sourceField(record.code)
  const ipynbSource =
    stringField(record.cell_type) !== undefined ? sourceField(record.source) : undefined
  const internalSource =
    stringField(record.cellType) !== undefined ? sourceField(record.source) : undefined
  const rawSource = marimoCode ?? ipynbSource ?? internalSource
  if (rawSource === undefined) return null
  const language = normalizeNotebookGenerationLanguage(
    stringField(record.language) ?? stringField(record.lang) ?? defaultLanguage
  )
  const rawCellType =
    (internalSource !== undefined ? stringField(record.cellType) : undefined) ??
    (ipynbSource !== undefined ? stringField(record.cell_type) : undefined) ??
    stringField(record.type) ??
    stringField(record.kind)
  return { rawCellType, rawSource, language }
}

function normalizeGeneratedNotebookCell(
  input: unknown,
  defaultLanguage: string
): AnalysisNotebookGeneratedCell | null {
  if (!input || typeof input !== 'object') return null
  const meta = rawNotebookCellMeta(input as Record<string, unknown>, defaultLanguage)
  if (!meta) return null
  const cellType = normalizeGeneratedCellType(meta.rawCellType, meta.language)
  if (cellType === 'code' && containsMixedMarkdownFence(meta.rawSource)) return null
  const source = cleanGeneratedCellSource(meta.rawSource, cellType)
  if (!source.trim() || looksLikeIncompleteGeneratedCellSource(source, cellType)) return null
  return cellType === 'code' ? { cellType, source, language: meta.language } : { cellType, source }
}

function normalizeGeneratedNotebookCellWithNestedContent(
  input: unknown,
  defaultLanguage: string,
  options: NotebookGenerationParseOptions = {}
): AnalysisNotebookGeneratedCell[] {
  const cell = normalizeGeneratedNotebookCell(input, defaultLanguage)
  if (cell) {
    const nestedCells = nestedGeneratedNotebookCellsFromCell(cell, defaultLanguage, options)
    return nestedCells.length > 0 ? nestedCells : [cell]
  }

  if (options.allowProseAroundFences) {
    const rawSource = sourceFromGeneratedNotebookInput(input)
    const embeddedCells = rawSource
      ? parseGeneratedNotebookCells(rawSource, defaultLanguage, {
          allowOpenFence: false,
          allowPartialJson: false,
          allowProseAroundFences: true,
          allowRawCode: true
        })
      : []
    if (embeddedCells.length > 0) return embeddedCells
  }

  return []
}

function nestedGeneratedNotebookCellsFromCell(
  cell: AnalysisNotebookGeneratedCell,
  defaultLanguage: string,
  options: NotebookGenerationParseOptions = {}
): AnalysisNotebookGeneratedCell[] {
  if (cell.cellType !== 'code') return []
  return parseGeneratedNotebookCells(cell.source, cell.language ?? defaultLanguage, {
    allowOpenFence: false,
    allowPartialJson: false,
    allowProseAroundFences: Boolean(options.allowProseAroundFences),
    allowRawCode: Boolean(options.allowRawCode)
  })
}

function looksLikeIncompleteGeneratedCellSource(
  source: string,
  cellType: 'code' | 'markdown'
): boolean {
  const trimmed = source.trim()
  if (/^(?:\.{3}|…)$/.test(trimmed)) return true
  if (/(?:^|\n)\s*(?:\.{3}|…)\s*(?:\n|$)/.test(trimmed)) return true
  if (cellType === 'markdown' && /^#{1,6}\s*$/.test(trimmed)) return true
  return false
}

function appendFencedCell(
  cells: AnalysisNotebookGeneratedCell[],
  infoString: string,
  body: string,
  defaultLanguage: string
): boolean {
  const language = normalizeNotebookGenerationLanguage(infoString.trim() || defaultLanguage)
  if (language.startsWith('json') || NOTEBOOK_CELLS_COMPLETION_DATA_TYPES.has(language)) {
    return false
  }
  const cellType = markdownLanguages.has(language) ? 'markdown' : 'code'
  pushGeneratedNotebookCell(
    cells,
    cellType,
    cleanGeneratedCellSource(body.trimEnd(), cellType),
    language
  )
  return true
}

function parseFencedNotebookCells(
  assistantText: string,
  defaultLanguage: string,
  options: { allowOpenFence?: boolean } = {}
): AnalysisNotebookGeneratedCell[] {
  const trimmed = assistantText.trim()
  const fencePattern = /```([^\n`]*)\n([\s\S]*?)```/g
  const cells: AnalysisNotebookGeneratedCell[] = []
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = fencePattern.exec(trimmed))) {
    if (trimmed.slice(lastIndex, match.index).trim()) return []
    if (!appendFencedCell(cells, match[1], match[2], defaultLanguage)) return []
    lastIndex = fencePattern.lastIndex
  }

  const trailing = trimmed.slice(lastIndex).trim()
  if (options.allowOpenFence && cells.length === 0) {
    const openFence = trimmed.match(/^```([^\n`]*)\n([\s\S]*)$/)
    if (openFence) {
      return appendFencedCell(cells, openFence[1], openFence[2], defaultLanguage) ? cells : []
    }
  }
  return trailing ? [] : cells
}

function parseEmbeddedFencedNotebookCells(
  assistantText: string,
  defaultLanguage: string
): AnalysisNotebookGeneratedCell[] {
  const trimmed = assistantText.trim()
  if (!trimmed || looksLikeGenerationTranscript(trimmed)) return []

  const fencePattern = /```([^\n`]*)\n([\s\S]*?)```/g
  const matches = [...trimmed.matchAll(fencePattern)].filter((match) => {
    const language = normalizeNotebookGenerationLanguage(match[1].trim() || defaultLanguage)
    return !language.startsWith('json') && !NOTEBOOK_CELLS_COMPLETION_DATA_TYPES.has(language)
  })
  if (matches.length !== 1) return []

  const [match] = matches
  const language = normalizeNotebookGenerationLanguage(match[1].trim() || defaultLanguage)
  const cellType = markdownLanguages.has(language) ? 'markdown' : 'code'
  const source = cleanGeneratedCellSource(match[2].trimEnd(), cellType)
  const cells: AnalysisNotebookGeneratedCell[] = []
  pushGeneratedNotebookCell(cells, cellType, source, language)
  return cells
}

function parseRawCodeNotebookCell(
  assistantText: string,
  defaultLanguage: string
): AnalysisNotebookGeneratedCell[] {
  if (markdownLanguages.has(normalizeNotebookGenerationLanguage(defaultLanguage))) return []
  const source = cleanGeneratedCellSource(assistantText, 'code')
  if (!source.trim()) return []
  if (source.includes('```')) return []
  if (looksLikeGenerationTranscript(source)) return []
  if (!looksLikeRawNotebookCode(source, defaultLanguage)) return []
  return [
    { cellType: 'code', source, language: normalizeNotebookGenerationLanguage(defaultLanguage) }
  ]
}

function looksLikeRawNotebookCode(source: string, defaultLanguage: string): boolean {
  const trimmed = source.trim()
  if (!trimmed) return false
  if (/^(?:\{|\[)/.test(trimmed)) return false
  if (/^(?:sure|certainly|here is|下面|可以|好的|当然|无法|抱歉)\b/i.test(trimmed)) return false
  if (/^(?:下面|可以|好的|当然|无法|抱歉|这里)/.test(trimmed)) return false

  const language = normalizeNotebookGenerationLanguage(defaultLanguage)
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return false
  const codeLineCount = lines.filter((line) => looksLikeCodeLine(line, language)).length
  if (codeLineCount === 0) return false
  if (lines.length === 1) return codeLineCount === 1

  const proseLineCount = lines.filter((line) => looksLikePlainProseLine(line, language)).length
  return codeLineCount >= Math.max(1, Math.ceil(lines.length / 3)) && proseLineCount <= 1
}

const R_CODE_PATTERNS = [
  /^\w[\w.]*\s*(?:<-|=)\s*\S/,
  /(?:%>%|\|>|\$|::)/,
  /^\w[\w.]*\s*\([^)]*\)/,
  /^(?:library|require|if|for|while|function)\b/
]

const PYTHON_CODE_PATTERNS = [
  /^(?:import\s+\w[\w.]*|from\s+[\w.]+\s+import\s+\S)/,
  /^(?:async\s+)?def\s+\w+\s*\(.*\)\s*(?:->\s*.+)?\s*:/,
  /^class\s+\w+\s*(?:\(.*\))?\s*:/,
  /^(?:async\s+)?for\s+.+\s+in\s+.+:/,
  /^(?:(?:async\s+)?with|while|if|elif)\s+.+:/,
  /^(?:else|try|finally)\s*:/,
  /^except(?:\s+.+)?\s*:/,
  /^(?:return|raise|assert)(?:\s|$)/,
  /^\w[\w.]*\s*(?:=|\+=|-=|\*=|\/=|:=)\s*\S/,
  /^(?:\w+\.)*\w+\s*\([^)]*\)/,
  /^\w[\w.]*\[[^\]]+\]\s*(?:=|\+=|-=|\*=|\/=)\s*\S/
]

function looksLikeCodeLine(line: string, language: string): boolean {
  if (!line || /^#/.test(line)) return false
  if (language === 'r') return R_CODE_PATTERNS.some((pattern) => pattern.test(line))
  if (language === 'sql') {
    return /^(?:select|with|insert|update|delete|create|alter|drop)\b/i.test(line)
  }
  return PYTHON_CODE_PATTERNS.some((pattern) => pattern.test(line))
}

function looksLikePlainProseLine(line: string, language: string): boolean {
  if (looksLikeCodeLine(line, language)) return false
  if (/^[-*]\s+/.test(line)) return true
  if (/[。！？；]/.test(line)) return true
  if (
    /^(?:sure|certainly|here is|this|that|the|下面|可以|好的|当然|这里|然后|接着)\b/i.test(line)
  ) {
    return true
  }
  return false
}

function looksLikeGenerationTranscript(source: string): boolean {
  return [
    /\bI need to\b/i,
    /\bI should\b/i,
    /\bLet's\b/i,
    /\bNow I can\b/i,
    /\bneed to inspect\b/i,
    /(?:我需要|我应该|先检查|让我|接下来|现在我可以|思考过程|规则要求)/
  ].some((pattern) => pattern.test(source))
}

function pushGeneratedNotebookCell(
  cells: AnalysisNotebookGeneratedCell[],
  cellType: 'code' | 'markdown',
  source: string,
  language?: string
): void {
  if (!source.trim()) return
  if (looksLikeIncompleteGeneratedCellSource(source, cellType)) return
  cells.push(cellType === 'code' ? { cellType, source, language } : { cellType, source })
}

function notebookJsonCandidates(source: string): string[] {
  const candidates: string[] = []
  const trimmed = source.trim()
  if (trimmed) candidates.push(trimmed)

  const fencePattern =
    /```(?:json|notebook-cells-completion|data-notebook-cells-completion)?\s*\n([\s\S]*?)\n?```/gi
  for (const fence of trimmed.matchAll(fencePattern)) {
    candidates.push(fence[1].trim())
  }

  candidates.push(...balancedJsonCandidates(trimmed))
  return [...new Set(candidates.filter(Boolean))]
}

function balancedJsonCandidates(source: string): string[] {
  const candidates: string[] = []
  for (let start = 0; start < source.length; start += 1) {
    const opening = source[start]
    if (opening !== '{' && opening !== '[') continue
    const closing = opening === '{' ? '}' : ']'
    const candidate = balancedJsonCandidateFrom(source, start, closing)
    if (!candidate) continue
    if (!/"(?:cells|cellUpdates|code|source)"\s*:/.test(candidate)) continue
    candidates.push(candidate)
    start += candidate.length - 1
  }
  return candidates
}

function balancedJsonCandidateFrom(
  source: string,
  start: number,
  closing: '}' | ']'
): string | null {
  const stack: string[] = []
  let inString = false
  let escaping = false

  for (let index = start; index < source.length; index += 1) {
    const char = source[index]
    if (inString) {
      if (escaping) {
        escaping = false
      } else if (char === '\\') {
        escaping = true
      } else if (char === '"') {
        inString = false
      }
      continue
    }

    if (char === '"') {
      inString = true
      continue
    }

    if (char === '{') {
      stack.push('}')
      continue
    }
    if (char === '[') {
      stack.push(']')
      continue
    }
    if (char !== '}' && char !== ']') continue

    if (stack.at(-1) !== char) return null
    stack.pop()
    if (stack.length === 0 && char === closing) {
      return source.slice(start, index + 1)
    }
  }

  return null
}

function stripGeneratedNotebookCode(source: string): string {
  const trimmed = source.trim()
  const fence = trimmed.match(/```(?:[A-Za-z0-9_+-]+)?\s*\n([\s\S]*?)```/)
  if (!fence) return trimmed
  const before = trimmed.slice(0, fence.index).trim()
  const after = trimmed.slice((fence.index ?? 0) + fence[0].length).trim()
  return before || after ? trimmed : fence[1].trimEnd()
}

function cleanGeneratedCellSource(source: string, cellType: 'code' | 'markdown'): string {
  const trimmed = stripGeneratedNotebookCode(source).trimEnd()
  return cellType === 'markdown' ? unwrapMarimoMarkdown(trimmed) : trimmed
}

function containsMixedMarkdownFence(source: string): boolean {
  const trimmed = source.trim()
  if (!trimmed.includes('```')) return false
  return !/^```[^\n`]*\n[\s\S]*?```\s*$/.test(trimmed)
}

function unwrapMarimoMarkdown(source: string): string {
  const match = source.match(/^mo\.md\(\s*(?:r|f|fr|rf)?("""|''')([\s\S]*)\1\s*\)$/)
  return match ? match[2].trim() : source
}

function normalizeGeneratedCellType(
  rawCellType: string | undefined,
  language: string
): 'code' | 'markdown' {
  const normalized = rawCellType?.trim().toLowerCase()
  if (normalized === 'markdown' || normalized === 'md') return 'markdown'
  if (
    normalized === 'code' ||
    normalized === 'python' ||
    normalized === 'r' ||
    normalized === 'sql'
  ) {
    return 'code'
  }
  if (markdownLanguages.has(language)) return 'markdown'
  return 'code'
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function sourceField(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value.join('')
  }
  return undefined
}

function sourceFromGeneratedNotebookInput(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const record = input as Record<string, unknown>
  return sourceField(record.code) ?? sourceField(record.source)
}
