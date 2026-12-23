import packageJson from '../../package.json' with { type: 'json' }

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[]
export type JsonObject = { [key: string]: JsonValue }

export interface ManagedNotebookEnvironmentProvenance {
  managed: true
  envId: string
  lockSha256: string
  ref: string
  interpreterVersion: string
  phiVersion: string
}

export interface UnmanagedNotebookEnvironmentProvenance {
  managed: false
  kernelName: string
  displayName: string
  interpreterVersion: string
  phiVersion: string
}

export type NotebookEnvironmentProvenance =
  ManagedNotebookEnvironmentProvenance | UnmanagedNotebookEnvironmentProvenance

export interface NotebookExecutionKernelInfo {
  name: string
  displayName?: string
  language?: string
  rawLanguage?: string
  source?: 'managed' | 'host'
  environment?: {
    ref?: string
    envId?: string
    lockSha256?: string
  }
}

export interface BuildNotebookEnvironmentProvenanceInput {
  kernelName?: string
  kernelDisplayName?: string
  kernel?: NotebookExecutionKernelInfo
  kernels?: readonly NotebookExecutionKernelInfo[]
  interpreterVersion?: string
  documentMetadata?: JsonObject
  phiVersion?: string
}

const PHI_NOTEBOOK_VERSION =
  typeof packageJson.version === 'string' && packageJson.version.trim()
    ? packageJson.version.trim()
    : 'unknown'

export type NotebookCellType = 'code' | 'markdown' | 'raw'

export interface NotebookGeneratedCell {
  cellType: Extract<NotebookCellType, 'code' | 'markdown'>
  source: string
  language?: string
}

export interface NotebookOutput {
  outputType: string
  data: JsonObject
  metadata: JsonObject
  name?: string
  text?: string
  executionCount?: number | null
  ename?: string
  evalue?: string
  traceback?: string[]
  extra: JsonObject
}

export interface NotebookCell {
  id: string
  cellType: NotebookCellType
  source: string
  metadata: JsonObject
  executionCount: number | null
  outputs: NotebookOutput[]
  extra: JsonObject
  contentHash: string
}

export interface NotebookDocument {
  nbformat: number
  nbformatMinor: number
  metadata: JsonObject
  cells: NotebookCell[]
  extra: JsonObject
  revision: string
}

export interface NotebookCellInput {
  id?: string
  cellType: NotebookCellType
  source?: string
  metadata?: JsonObject
  executionCount?: number | null
  outputs?: NotebookOutput[]
  extra?: JsonObject
}

type RawNotebookCell = JsonObject & {
  id?: JsonValue
  cell_type?: JsonValue
  source?: JsonValue
  metadata?: JsonValue
  execution_count?: JsonValue
  outputs?: JsonValue
}

const NOTEBOOK_KEYS = new Set(['nbformat', 'nbformat_minor', 'metadata', 'cells'])
const CELL_KEYS = new Set(['id', 'cell_type', 'source', 'metadata', 'execution_count', 'outputs'])
const OUTPUT_KEYS = new Set([
  'output_type',
  'data',
  'metadata',
  'name',
  'text',
  'execution_count',
  'ename',
  'evalue',
  'traceback'
])

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function numberValue(value: JsonValue | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nullableNumberValue(value: JsonValue | undefined): number | null {
  if (value === null || value === undefined) return null
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function stringArrayValue(value: JsonValue | undefined): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const strings = value.filter((item): item is string => typeof item === 'string')
  return strings.length === value.length ? strings : undefined
}

function cloneJsonObject(input: JsonObject | undefined): JsonObject {
  return input ? (structuredClone(input) as JsonObject) : {}
}

function pickExtra(input: JsonObject, knownKeys: Set<string>): JsonObject {
  const extra: JsonObject = {}
  for (const [key, value] of Object.entries(input)) {
    if (!knownKeys.has(key)) {
      extra[key] = value
    }
  }
  return extra
}

function normalizeSource(source: JsonValue | undefined): string {
  if (typeof source === 'string') return source
  if (Array.isArray(source)) {
    return source.map((item) => (typeof item === 'string' ? item : '')).join('')
  }
  return ''
}

function serializeSource(source: string): string[] {
  if (source.length === 0) return []
  const lines = source.match(/[^\n]*\n|[^\n]+/g)
  return lines ?? []
}

function normalizeCellType(value: JsonValue | undefined): NotebookCellType {
  if (value === 'code' || value === 'markdown' || value === 'raw') return value
  return 'code'
}

function normalizeCellId(rawId: JsonValue | undefined, index: number, seen: Set<string>): string {
  const candidate = typeof rawId === 'string' && rawId.trim() ? rawId : `phi-cell-${index + 1}`
  if (!seen.has(candidate)) {
    seen.add(candidate)
    return candidate
  }

  let suffix = 2
  while (seen.has(`${candidate}-${suffix}`)) {
    suffix += 1
  }
  const next = `${candidate}-${suffix}`
  seen.add(next)
  return next
}

function normalizeOutput(input: JsonValue): NotebookOutput {
  const raw = isJsonObject(input) ? input : {}
  const traceback = stringArrayValue(raw.traceback)
  const output: NotebookOutput = {
    outputType: stringValue(raw.output_type) ?? 'unknown',
    data: isJsonObject(raw.data) ? cloneJsonObject(raw.data) : {},
    metadata: isJsonObject(raw.metadata) ? cloneJsonObject(raw.metadata) : {},
    extra: pickExtra(raw, OUTPUT_KEYS)
  }
  const name = stringValue(raw.name)
  const text = normalizeSource(raw.text)
  const executionCount = nullableNumberValue(raw.execution_count)
  const ename = stringValue(raw.ename)
  const evalue = stringValue(raw.evalue)

  if (name !== undefined) output.name = name
  if (text.length > 0 || raw.text !== undefined) output.text = text
  if (raw.execution_count !== undefined) output.executionCount = executionCount
  if (ename !== undefined) output.ename = ename
  if (evalue !== undefined) output.evalue = evalue
  if (traceback !== undefined) output.traceback = traceback
  return output
}

function serializeOutput(output: NotebookOutput): JsonObject {
  const raw: JsonObject = {
    ...cloneJsonObject(output.extra),
    output_type: output.outputType
  }
  if (
    Object.keys(output.data).length > 0 ||
    output.outputType === 'display_data' ||
    output.outputType === 'execute_result' ||
    output.outputType === 'update_display_data'
  ) {
    raw.data = cloneJsonObject(output.data)
  }
  if (Object.keys(output.metadata).length > 0 || raw.data !== undefined) {
    raw.metadata = cloneJsonObject(output.metadata)
  }
  if (output.name !== undefined) raw.name = output.name
  if (output.text !== undefined) raw.text = serializeSource(output.text)
  if (output.executionCount !== undefined) raw.execution_count = output.executionCount
  if (output.ename !== undefined) raw.ename = output.ename
  if (output.evalue !== undefined) raw.evalue = output.evalue
  if (output.traceback !== undefined) raw.traceback = [...output.traceback]
  return raw
}

function serializedOutputView(output: NotebookOutput): JsonObject {
  const raw: JsonObject = {
    ...pickExtra(output.extra, OUTPUT_KEYS),
    output_type: output.outputType
  }
  if (
    Object.keys(output.data).length > 0 ||
    output.outputType === 'display_data' ||
    output.outputType === 'execute_result' ||
    output.outputType === 'update_display_data'
  ) {
    raw.data = output.data
  }
  if (Object.keys(output.metadata).length > 0 || raw.data !== undefined) {
    raw.metadata = output.metadata
  }
  if (output.name !== undefined) raw.name = output.name
  if (output.text !== undefined) raw.text = serializeSource(output.text)
  if (output.executionCount !== undefined) raw.execution_count = output.executionCount
  if (output.ename !== undefined) raw.ename = output.ename
  if (output.evalue !== undefined) raw.evalue = output.evalue
  if (output.traceback !== undefined) raw.traceback = output.traceback
  return raw
}

const outputsHashCache = new WeakMap<readonly NotebookOutput[], string>()

function outputsContentHash(outputs: readonly NotebookOutput[]): string {
  if (outputs.length === 0) return 'nb-00000000'
  const cached = outputsHashCache.get(outputs)
  if (cached !== undefined) return cached
  const computed = hashNotebookValue(outputs.map(serializedOutputView))
  outputsHashCache.set(outputs, computed)
  return computed
}

function cloneNotebookOutput(output: NotebookOutput): NotebookOutput {
  return {
    ...output,
    data: cloneJsonObject(output.data),
    metadata: cloneJsonObject(output.metadata),
    traceback: output.traceback ? [...output.traceback] : undefined,
    extra: pickExtra(cloneJsonObject(output.extra), OUTPUT_KEYS)
  }
}

function createCell(input: NotebookCellInput, index: number, seen: Set<string>): NotebookCell {
  const cell: Omit<NotebookCell, 'contentHash'> = {
    id: normalizeCellId(input.id, index, seen),
    cellType: input.cellType,
    source: input.source ?? '',
    metadata: cloneJsonObject(input.metadata),
    executionCount: input.cellType === 'code' ? (input.executionCount ?? null) : null,
    outputs:
      input.cellType === 'code'
        ? input.outputs && input.outputs.length > 0
          ? input.outputs.map(cloneNotebookOutput)
          : []
        : [],
    extra: pickExtra(cloneJsonObject(input.extra), CELL_KEYS)
  }
  return { ...cell, contentHash: cellContentHash(cell) }
}

function normalizeCell(input: JsonValue, index: number, seen: Set<string>): NotebookCell {
  const raw: RawNotebookCell = isJsonObject(input) ? input : {}
  const cellType = normalizeCellType(raw.cell_type)
  return createCell(
    {
      id: stringValue(raw.id),
      cellType,
      source: normalizeSource(raw.source),
      metadata: isJsonObject(raw.metadata) ? raw.metadata : {},
      executionCount: cellType === 'code' ? nullableNumberValue(raw.execution_count) : null,
      outputs:
        cellType === 'code' && Array.isArray(raw.outputs) ? raw.outputs.map(normalizeOutput) : [],
      extra: pickExtra(raw, CELL_KEYS)
    },
    index,
    seen
  )
}

function serializeCell(cell: NotebookCell): JsonObject {
  const raw: JsonObject = {
    ...cloneJsonObject(cell.extra),
    id: cell.id,
    cell_type: cell.cellType,
    metadata: cloneJsonObject(cell.metadata),
    source: serializeSource(cell.source)
  }
  if (cell.cellType === 'code') {
    raw.execution_count = cell.executionCount
    raw.outputs = cell.outputs.map(serializeOutput)
  }
  return raw
}

function ensureCellsContentHashes(cells: NotebookCell[]): NotebookCell[] {
  let copied: NotebookCell[] | null = null
  for (let index = 0; index < cells.length; index += 1) {
    const cell = cells[index]
    if (typeof cell.contentHash === 'string' && cell.contentHash.length > 0) {
      if (copied) copied.push(cell)
      continue
    }
    if (!copied) copied = cells.slice(0, index)
    copied.push({ ...cell, contentHash: cellContentHash(cell) })
  }
  return copied ?? cells
}

function computeNotebookRevision(document: Omit<NotebookDocument, 'revision'>): string {
  return hashNotebookValue({
    ...pickExtra(document.extra, NOTEBOOK_KEYS),
    nbformat: document.nbformat,
    nbformat_minor: document.nbformatMinor,
    metadata: document.metadata,
    cells: document.cells.map((cell) => `${cell.id}:${cell.contentHash}`)
  })
}

function withRevision(input: Omit<NotebookDocument, 'revision'>): NotebookDocument {
  const cells = ensureCellsContentHashes(input.cells)
  const document = cells === input.cells ? input : { ...input, cells }
  return { ...document, revision: computeNotebookRevision(document) }
}

function serializeNotebookBody(document: Omit<NotebookDocument, 'revision'>): JsonObject {
  return {
    ...cloneJsonObject(document.extra),
    nbformat: document.nbformat,
    nbformat_minor: document.nbformatMinor,
    metadata: cloneJsonObject(document.metadata),
    cells: document.cells.map(serializeCell)
  }
}

export function parseNotebook(input: unknown): NotebookDocument {
  if (!isJsonObject(input)) {
    throw new Error('Notebook must be a JSON object')
  }
  const cellsRaw = input.cells
  if (!Array.isArray(cellsRaw)) {
    throw new Error('Notebook cells must be an array')
  }
  const seen = new Set<string>()
  return withRevision({
    nbformat: numberValue(input.nbformat) ?? 4,
    nbformatMinor: numberValue(input.nbformat_minor) ?? 5,
    metadata: isJsonObject(input.metadata) ? cloneJsonObject(input.metadata) : {},
    cells: cellsRaw.map((cell, index) => normalizeCell(cell, index, seen)),
    extra: pickExtra(input, NOTEBOOK_KEYS)
  })
}

export function serializeNotebook(document: NotebookDocument): JsonObject {
  return serializeNotebookBody(document)
}

export function updateNotebookMetadata(
  document: NotebookDocument,
  metadata: JsonObject
): NotebookDocument {
  return withRevision({ ...document, metadata: cloneJsonObject(metadata) })
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function normalizeInterpreterLanguage(
  value: string | undefined
): 'python' | 'r' | 'julia' | undefined {
  const normalized = value?.trim().toLowerCase()
  if (!normalized) return undefined
  if (normalized === 'python' || normalized.startsWith('python')) return 'python'
  if (normalized === 'r' || normalized === 'ir' || normalized === 'rscript') return 'r'
  if (normalized === 'julia' || normalized.startsWith('julia')) return 'julia'
  return undefined
}

function interpreterLabel(language: 'python' | 'r' | 'julia'): string {
  if (language === 'python') return 'Python'
  if (language === 'r') return 'R'
  return 'Julia'
}

function interpreterVersionFromDisplayName(displayName: string | undefined): string | undefined {
  const text = nonEmptyString(displayName)
  if (!text) return undefined
  const match = text.match(/\b(python|r|julia)\s+(\d+(?:\.\d+)*)\b/i)
  if (!match) return undefined
  const language = normalizeInterpreterLanguage(match[1])
  return language ? `${interpreterLabel(language)} ${match[2]}` : `${match[1]} ${match[2]}`
}

function interpreterVersionFromDocumentMetadata(
  documentMetadata: JsonObject | undefined,
  kernelLanguage: string | undefined
): string | undefined {
  if (!documentMetadata || !isJsonObject(documentMetadata.language_info)) return undefined
  const info = documentMetadata.language_info
  const version = nonEmptyString(info.version)
  if (!version) return undefined
  const infoLanguage = normalizeInterpreterLanguage(nonEmptyString(info.name))
  const expectedLanguage = normalizeInterpreterLanguage(kernelLanguage)
  if (expectedLanguage && infoLanguage && infoLanguage !== expectedLanguage) return undefined
  if (/^(python|r|julia)\s+\d/i.test(version)) return version
  const labelLanguage = infoLanguage ?? expectedLanguage
  return labelLanguage ? `${interpreterLabel(labelLanguage)} ${version}` : version
}

function resolveExecutionKernel(input: BuildNotebookEnvironmentProvenanceInput): {
  kernel?: NotebookExecutionKernelInfo
  kernelName?: string
} {
  const kernelName = nonEmptyString(input.kernelName) ?? nonEmptyString(input.kernel?.name)
  const kernel =
    input.kernel ??
    (kernelName ? input.kernels?.find((candidate) => candidate.name === kernelName) : undefined)
  return { kernel, kernelName }
}

function resolveInterpreterVersion(
  input: BuildNotebookEnvironmentProvenanceInput,
  kernel: NotebookExecutionKernelInfo | undefined
): string {
  return (
    nonEmptyString(input.interpreterVersion) ??
    interpreterVersionFromDisplayName(kernel?.displayName) ??
    interpreterVersionFromDisplayName(input.kernelDisplayName) ??
    interpreterVersionFromDocumentMetadata(
      input.documentMetadata,
      kernel?.language ?? kernel?.rawLanguage
    ) ??
    'unknown'
  )
}

function buildManagedEnvironmentProvenance(
  kernel: NotebookExecutionKernelInfo,
  interpreterVersion: string,
  phiVersion: string
): ManagedNotebookEnvironmentProvenance {
  const env = kernel.environment
  return {
    managed: true,
    envId: nonEmptyString(env?.envId) ?? 'unknown',
    lockSha256: nonEmptyString(env?.lockSha256) ?? 'unknown',
    ref: nonEmptyString(env?.ref) ?? 'unknown',
    interpreterVersion,
    phiVersion
  }
}

function buildUnmanagedEnvironmentProvenance(
  kernel: NotebookExecutionKernelInfo | undefined,
  kernelName: string | undefined,
  kernelDisplayName: string | undefined,
  interpreterVersion: string,
  phiVersion: string
): UnmanagedNotebookEnvironmentProvenance {
  const resolvedKernelName = nonEmptyString(kernel?.name) ?? kernelName ?? 'unknown'
  const resolvedDisplayName =
    nonEmptyString(kernel?.displayName) ?? nonEmptyString(kernelDisplayName) ?? resolvedKernelName
  return {
    managed: false,
    kernelName: resolvedKernelName,
    displayName: resolvedDisplayName,
    interpreterVersion,
    phiVersion
  }
}

export function buildNotebookEnvironmentProvenance(
  input: BuildNotebookEnvironmentProvenanceInput
): NotebookEnvironmentProvenance | undefined {
  const { kernel, kernelName } = resolveExecutionKernel(input)
  if (!kernel && !kernelName) return undefined

  const phiVersion = nonEmptyString(input.phiVersion) ?? PHI_NOTEBOOK_VERSION
  const interpreterVersion = resolveInterpreterVersion(input, kernel)

  if (kernel?.source === 'managed') {
    return buildManagedEnvironmentProvenance(kernel, interpreterVersion, phiVersion)
  }
  return buildUnmanagedEnvironmentProvenance(
    kernel,
    kernelName,
    input.kernelDisplayName,
    interpreterVersion,
    phiVersion
  )
}

export function notebookMetadataWithEnvironmentProvenance(
  metadata: JsonObject,
  environment: NotebookEnvironmentProvenance
): JsonObject {
  const cloned = cloneJsonObject(metadata)
  const phiMetadata = isJsonObject(cloned.phi) ? cloned.phi : {}
  const serialized: JsonObject = environment.managed
    ? {
        managed: true,
        envId: environment.envId,
        lockSha256: environment.lockSha256,
        ref: environment.ref,
        interpreterVersion: environment.interpreterVersion,
        phiVersion: environment.phiVersion
      }
    : {
        managed: false,
        kernelName: environment.kernelName,
        displayName: environment.displayName,
        interpreterVersion: environment.interpreterVersion,
        phiVersion: environment.phiVersion
      }
  return {
    ...cloned,
    phi: {
      ...phiMetadata,
      environment: serialized
    }
  }
}

export function createNotebookCell(
  input: NotebookCellInput,
  existingIds: Iterable<string> = []
): NotebookCell {
  return createCell(input, 0, new Set(existingIds))
}

export function insertNotebookCell(
  document: NotebookDocument,
  index: number,
  input: NotebookCellInput
): NotebookDocument {
  const nextCells = [...document.cells]
  const boundedIndex = Math.max(0, Math.min(index, nextCells.length))
  nextCells.splice(
    boundedIndex,
    0,
    createNotebookCell(
      input,
      nextCells.map((cell) => cell.id)
    )
  )
  return withRevision({ ...document, cells: nextCells })
}

export function updateNotebookCell(
  document: NotebookDocument,
  cellId: string,
  patch: Partial<
    Pick<NotebookCell, 'source' | 'metadata' | 'cellType' | 'executionCount' | 'outputs'>
  >
): NotebookDocument {
  let changed = false
  const cells = document.cells.map((cell) => {
    if (cell.id !== cellId) return cell
    changed = true
    const cellType = patch.cellType ?? cell.cellType
    const outputs =
      cellType === 'code'
        ? patch.outputs !== undefined
          ? patch.outputs.map(cloneNotebookOutput)
          : cell.cellType === 'code'
            ? cell.outputs
            : []
        : cell.outputs.length === 0
          ? cell.outputs
          : []
    const nextCell: Omit<NotebookCell, 'contentHash'> = {
      id: cell.id,
      cellType,
      source: patch.source ?? cell.source,
      metadata: patch.metadata ? cloneJsonObject(patch.metadata) : cell.metadata,
      executionCount:
        cellType === 'code'
          ? 'executionCount' in patch
            ? (patch.executionCount ?? null)
            : cell.executionCount
          : null,
      outputs,
      extra: cell.extra
    }
    return { ...nextCell, contentHash: cellContentHash(nextCell) }
  })
  if (!changed) {
    throw new Error(`Notebook cell not found: ${cellId}`)
  }
  return withRevision({ ...document, cells })
}

export function moveNotebookCell(
  document: NotebookDocument,
  cellId: string,
  targetIndex: number
): NotebookDocument {
  const fromIndex = document.cells.findIndex((cell) => cell.id === cellId)
  if (fromIndex < 0) {
    throw new Error(`Notebook cell not found: ${cellId}`)
  }
  const cells = [...document.cells]
  const [cell] = cells.splice(fromIndex, 1)
  const boundedIndex = Math.max(0, Math.min(targetIndex, cells.length))
  cells.splice(boundedIndex, 0, cell)
  return withRevision({ ...document, cells })
}

export function deleteNotebookCell(document: NotebookDocument, cellId: string): NotebookDocument {
  const cells = document.cells.filter((cell) => cell.id !== cellId)
  if (cells.length === document.cells.length) {
    throw new Error(`Notebook cell not found: ${cellId}`)
  }
  return withRevision({ ...document, cells })
}

export function clearNotebookCellOutput(
  document: NotebookDocument,
  cellId: string
): NotebookDocument {
  const metadata = cloneJsonObject(document.cells.find((cell) => cell.id === cellId)?.metadata)
  if (isJsonObject(metadata.phi)) {
    delete metadata.phi.executionStartedAt
    delete metadata.phi.executionCompletedAt
    delete metadata.phi.executionDurationMs
    delete metadata.phi.executionEnvironment
  }
  return updateNotebookCell(document, cellId, { executionCount: null, outputs: [], metadata })
}

export function cellContentHash(cell: Omit<NotebookCell, 'contentHash'>): string {
  return hashNotebookValue({
    cell_type: cell.cellType,
    source: cell.source,
    metadata: cell.metadata,
    execution_count: cell.cellType === 'code' ? cell.executionCount : null,
    outputs: cell.cellType === 'code' ? outputsContentHash(cell.outputs) : 'nb-00000000',
    extra: pickExtra(cell.extra, CELL_KEYS)
  })
}

function stableStringify(value: unknown): string {
  if (value === undefined) return '"__undefined__"'
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`
  }
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function hashNotebookValue(value: unknown): string {
  const text = stableStringify(value)
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return `nb-${(hash >>> 0).toString(16).padStart(8, '0')}`
}
