import packageJson from '../../package.json' with { type: 'json' }

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[]
export type JsonObject = { [key: string]: JsonValue }

export interface NotebookSourcePackageProvenance {
  name: string
  source: string
  ref: string
  sha256?: string
}

export interface NotebookExecutionHostProvenance {
  kind: 'local' | 'remote'
  hostId?: string
}

export interface ManagedNotebookEnvironmentProvenance {
  managed: true
  envId: string
  lockSha256: string
  ref: string
  interpreterVersion: string
  phiVersion: string
  host?: NotebookExecutionHostProvenance
  sourcePackages?: NotebookSourcePackageProvenance[]
}

export interface UnmanagedNotebookEnvironmentProvenance {
  managed: false
  kernelName: string
  displayName: string
  interpreterVersion: string
  phiVersion: string
  host?: NotebookExecutionHostProvenance
}

export type NotebookEnvironmentProvenance =
  ManagedNotebookEnvironmentProvenance | UnmanagedNotebookEnvironmentProvenance

export interface NotebookExecutionKernelInfo {
  name: string
  displayName?: string
  language?: string
  rawLanguage?: string
  source?: 'managed' | 'host'
  host?: NotebookExecutionHostProvenance
  environment?: {
    ref?: string
    envId?: string
    lockSha256?: string
    sourcePackages?: readonly NotebookSourcePackageProvenance[]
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

const FNV_OFFSET_BASIS = 0x811c9dc5
const FNV_PRIME = 0x01000193
const REVISION_BLOCK_STRIDE = 16

const EMPTY_OWNED_JSON: JsonObject = Object.freeze({})

const ownedImmutableJsonObjects = new WeakSet<JsonObject>([EMPTY_OWNED_JSON])
const ownedCanonicalObjectTextCache = new WeakMap<JsonObject, string>([[EMPTY_OWNED_JSON, '{}']])
const ownedNotebookOutputs = new WeakSet<NotebookOutput>()
const ownedOutputCanonicalTextCache = new WeakMap<NotebookOutput, string>()
const outputsHashCache = new WeakMap<readonly NotebookOutput[], string>()

interface CachedCellPrefixHash {
  readonly extraRef: JsonObject
  readonly cellType: NotebookCellType
  readonly executionCount: number | null
  readonly outputsHash: string
  readonly prefixHash: number
}

const cellPrefixHashCache = new WeakMap<JsonObject, CachedCellPrefixHash>()
const cellPrefixHashByOwnedCell = new WeakMap<NotebookCell, number>()
const notebookRevisionSuffixCache = new WeakMap<
  JsonObject,
  { readonly nbformat: number; readonly nbformatMinor: number; readonly suffixCodes: Uint16Array }
>()

interface CellsArrayMeta {
  idMap?: Map<string, number>
  /** Cached FNV-1a states right after each cell `i` (`0..prefixValidCount-1`) for O(N-idx) incremental suffix hashing. */
  prefixHashes?: Int32Array
  prefixValidCount?: number
}

const cellsArrayMetaCache = new WeakMap<readonly NotebookCell[], CellsArrayMeta>()

/**
 * 1-slot MRU register caches avoid ephemeron `WeakMap` hash probes and writes during
 * consecutive keystrokes on the active cell / active notebook, spilling evicted entries
 * to `WeakMap` only when switching cells or documents.
 */
let mruOwnedCellRef: NotebookCell | null = null
let mruOwnedCellPrefixHash = 0
let mruOwnedCellPersisted = true
let mruSourceCellPrefixHash = 0
let mruSourceText: string | null = null
let mruSourceBodyHash = 0
let mruCellsRef: readonly NotebookCell[] | null = null
let mruCellsMeta: CellsArrayMeta | null = null
let mruCellsPersisted = true
let mruMetadataRef: JsonObject | null = null
let mruMetadataNbformat = -1
let mruMetadataNbformatMinor = -1
let mruMetadataSuffixCodes: Uint16Array | null = null

function spillMruOwnedCellIfNeeded(): void {
  if (!mruOwnedCellPersisted && mruOwnedCellRef !== null) {
    cellPrefixHashByOwnedCell.set(mruOwnedCellRef, mruOwnedCellPrefixHash)
    mruOwnedCellPersisted = true
  }
}

function spillMruCellsIfNeeded(): void {
  if (!mruCellsPersisted && mruCellsRef !== null && mruCellsMeta !== null) {
    cellsArrayMetaCache.set(mruCellsRef, mruCellsMeta)
    mruCellsPersisted = true
  }
}

function rememberOwnedCellPrefix(cell: NotebookCell, prefixHash: number): void {
  spillMruOwnedCellIfNeeded()
  mruOwnedCellRef = cell
  mruOwnedCellPrefixHash = prefixHash
  mruOwnedCellPersisted = true
  cellPrefixHashByOwnedCell.set(cell, prefixHash)
}

function setTransientMruOwnedCellPrefix(cell: NotebookCell, prefixHash: number): void {
  mruOwnedCellRef = cell
  mruOwnedCellPrefixHash = prefixHash
  mruOwnedCellPersisted = false
}

function getOwnedCellPrefix(cell: NotebookCell): number | undefined {
  if (cell === mruOwnedCellRef) return mruOwnedCellPrefixHash
  const hit = cellPrefixHashByOwnedCell.get(cell)
  if (hit !== undefined) {
    spillMruOwnedCellIfNeeded()
    mruOwnedCellRef = cell
    mruOwnedCellPrefixHash = hit
    mruOwnedCellPersisted = true
  }
  return hit
}

function setTransientMruCellsMeta(cells: readonly NotebookCell[], meta: CellsArrayMeta): void {
  mruCellsRef = cells
  mruCellsMeta = meta
  mruCellsPersisted = false
}

function getCellsArrayMeta(cells: readonly NotebookCell[]): CellsArrayMeta | undefined {
  if (cells === mruCellsRef && mruCellsMeta) return mruCellsMeta
  const hit = cellsArrayMetaCache.get(cells)
  if (hit) {
    spillMruCellsIfNeeded()
    mruCellsRef = cells
    mruCellsMeta = hit
    mruCellsPersisted = true
  }
  return hit
}

function getOrCreateCellsArrayMeta(cells: readonly NotebookCell[]): CellsArrayMeta {
  const existing = getCellsArrayMeta(cells)
  if (existing) return existing
  spillMruCellsIfNeeded()
  const created: CellsArrayMeta = {}
  cellsArrayMetaCache.set(cells, created)
  mruCellsRef = cells
  mruCellsMeta = created
  mruCellsPersisted = true
  return created
}

function markOwnedJsonObject(obj: JsonObject): JsonObject {
  ownedImmutableJsonObjects.add(obj)
  return obj
}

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
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== 'string') return undefined
  }
  return value.slice() as string[]
}

function cloneJsonObject(input: JsonObject | undefined): JsonObject {
  if (!input) return markOwnedJsonObject({})
  const keys = Object.keys(input)
  if (keys.length === 0) return markOwnedJsonObject({})
  return markOwnedJsonObject(structuredClone(input) as JsonObject)
}

function pickExtra(input: JsonObject, knownKeys: Set<string>): JsonObject {
  const extra: JsonObject = {}
  const keys = Object.keys(input)
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!
    if (!knownKeys.has(key)) {
      extra[key] = input[key]!
    }
  }
  return extra
}

function pickClonedExtra(input: JsonObject | undefined, knownKeys: Set<string>): JsonObject {
  if (!input) return EMPTY_OWNED_JSON
  const extra: JsonObject = {}
  let hasExtra = false
  const keys = Object.keys(input)
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!
    if (!knownKeys.has(key)) {
      extra[key] = structuredClone(input[key]) as JsonValue
      hasExtra = true
    }
  }
  return hasExtra ? markOwnedJsonObject(extra) : EMPTY_OWNED_JSON
}

function hasExtraKeysOutside(input: JsonObject, knownKeys: Set<string>): boolean {
  if (input === EMPTY_OWNED_JSON) return false
  const keys = Object.keys(input)
  for (let i = 0; i < keys.length; i += 1) {
    if (!knownKeys.has(keys[i]!)) return true
  }
  return false
}

function normalizeSource(source: JsonValue | undefined): string {
  if (typeof source === 'string') return source
  if (Array.isArray(source)) {
    if (source.length === 0) return ''
    if (source.length === 1) return typeof source[0] === 'string' ? source[0] : ''
    let result = ''
    for (let i = 0; i < source.length; i += 1) {
      const item = source[i]
      if (typeof item === 'string') result += item
    }
    return result
  }
  return ''
}

function serializeSource(source: string): string[] {
  const len = source.length
  if (len === 0) return []
  const lines: string[] = []
  let start = 0
  while (start < len) {
    const nl = source.indexOf('\n', start)
    if (nl === -1) {
      lines.push(source.slice(start))
      break
    }
    lines.push(source.slice(start, nl + 1))
    start = nl + 1
  }
  return lines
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
    data: isJsonObject(raw.data) ? cloneJsonObject(raw.data) : markOwnedJsonObject({}),
    metadata: isJsonObject(raw.metadata) ? cloneJsonObject(raw.metadata) : markOwnedJsonObject({}),
    extra: pickClonedExtra(raw, OUTPUT_KEYS)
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
  ownedNotebookOutputs.add(output)
  return output
}

function serializeOutput(output: NotebookOutput): JsonObject {
  const raw: JsonObject = {
    ...cloneJsonObject(output.extra === EMPTY_OWNED_JSON ? undefined : output.extra),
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
  const extraPart =
    output.extra === EMPTY_OWNED_JSON || ownedImmutableJsonObjects.has(output.extra)
      ? output.extra
      : pickExtra(output.extra, OUTPUT_KEYS)
  const raw: JsonObject = {
    ...extraPart,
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

function fnvFeedChar(hash: number, code: number): number {
  return Math.imul(hash ^ code, FNV_PRIME)
}

function fnvFeedRaw(hash: number, text: string): number {
  let h = hash
  for (let index = 0; index < text.length; index += 1) {
    h = Math.imul(h ^ text.charCodeAt(index), FNV_PRIME)
  }
  return h
}

function fnvFeedCodes(hash: number, codes: Uint16Array): number {
  let h = hash
  const len = codes.length
  for (let index = 0; index < len; index += 1) {
    h = Math.imul(h ^ codes[index]!, FNV_PRIME)
  }
  return h
}

function encodeStringCodes(text: string): Uint16Array {
  const out = new Uint16Array(text.length)
  for (let i = 0; i < text.length; i += 1) {
    out[i] = text.charCodeAt(i)
  }
  return out
}

/** Feeds `str[startIndex..str.length-1]` as JSON-escaped characters; sets `fnvBodyBailedOut` if control/surrogate chars need full `JSON.stringify`. */
let fnvBodyBailedOut = false
function fnvFeedJsonStringBody(hash: number, str: string, startIndex: number): number {
  fnvBodyBailedOut = false
  let h = hash
  for (let i = startIndex; i < str.length; i += 1) {
    const code = str.charCodeAt(i)
    if (code >= 32 && code !== 34 && code !== 92 && (code < 0xd800 || code > 0xdfff)) {
      h = Math.imul(h ^ code, FNV_PRIME)
      continue
    }
    if (code === 10) {
      h = Math.imul(Math.imul(h ^ 92, FNV_PRIME) ^ 110, FNV_PRIME)
    } else if (code === 34) {
      h = Math.imul(Math.imul(h ^ 92, FNV_PRIME) ^ 34, FNV_PRIME)
    } else if (code === 92) {
      h = Math.imul(Math.imul(h ^ 92, FNV_PRIME) ^ 92, FNV_PRIME)
    } else if (code === 9) {
      h = Math.imul(Math.imul(h ^ 92, FNV_PRIME) ^ 116, FNV_PRIME)
    } else if (code === 13) {
      h = Math.imul(Math.imul(h ^ 92, FNV_PRIME) ^ 114, FNV_PRIME)
    } else if (code === 8) {
      h = Math.imul(Math.imul(h ^ 92, FNV_PRIME) ^ 98, FNV_PRIME)
    } else if (code === 12) {
      h = Math.imul(Math.imul(h ^ 92, FNV_PRIME) ^ 102, FNV_PRIME)
    } else {
      fnvBodyBailedOut = true
      return 0
    }
  }
  return h
}

function fnvFeedJsonString(hash: number, str: string): number {
  const openQuoteHash = Math.imul(hash ^ 34, FNV_PRIME)
  const bodyHash = fnvFeedJsonStringBody(openQuoteHash, str, 0)
  if (fnvBodyBailedOut) {
    return fnvFeedRaw(hash, JSON.stringify(str))
  }
  return Math.imul(bodyHash ^ 34, FNV_PRIME)
}

function fnvFeedCellIdHashPair(hash: number, id: string, contentHash: string): number {
  let h = Math.imul(hash ^ 34, FNV_PRIME) // '"'
  for (let i = 0; i < id.length; i += 1) {
    const code = id.charCodeAt(i)
    if (code >= 32 && code !== 34 && code !== 92 && (code < 0xd800 || code > 0xdfff)) {
      h = Math.imul(h ^ code, FNV_PRIME)
      continue
    }
    return fnvFeedRaw(hash, JSON.stringify(`${id}:${contentHash}`))
  }
  h = Math.imul(h ^ 58, FNV_PRIME) // ':'
  for (let i = 0; i < contentHash.length; i += 1) {
    const code = contentHash.charCodeAt(i)
    if (code >= 32 && code !== 34 && code !== 92 && (code < 0xd800 || code > 0xdfff)) {
      h = Math.imul(h ^ code, FNV_PRIME)
      continue
    }
    return fnvFeedRaw(hash, JSON.stringify(`${id}:${contentHash}`))
  }
  return Math.imul(h ^ 34, FNV_PRIME) // '"'
}

const HEX_BYTES = Array.from({ length: 256 }, (_, idx) => idx.toString(16).padStart(2, '0'))

function formatFnvHash(hash: number): string {
  const u = hash >>> 0
  return (
    'nb-' +
    HEX_BYTES[(u >>> 24) & 0xff]! +
    HEX_BYTES[(u >>> 16) & 0xff]! +
    HEX_BYTES[(u >>> 8) & 0xff]! +
    HEX_BYTES[u & 0xff]!
  )
}

function canonicalOwnedObjectText(object: JsonObject): string {
  const cached = ownedCanonicalObjectTextCache.get(object)
  if (cached !== undefined) return cached
  const text = stableStringify(object)
  ownedCanonicalObjectTextCache.set(object, text)
  return text
}

function fnvFeedCanonicalValue(hash: number, value: unknown): number {
  if (value === undefined) return fnvFeedRaw(hash, '"__undefined__"')
  if (value === null) return fnvFeedRaw(hash, 'null')
  if (typeof value === 'boolean') return fnvFeedRaw(hash, value ? 'true' : 'false')
  if (typeof value === 'string') return fnvFeedJsonString(hash, value)
  if (typeof value === 'number') return fnvFeedRaw(hash, JSON.stringify(value) ?? 'null')
  if (Array.isArray(value)) {
    let h = fnvFeedChar(hash, 91) // '['
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) h = fnvFeedChar(h, 44) // ','
      h = fnvFeedCanonicalValue(h, value[i])
    }
    return fnvFeedChar(h, 93) // ']'
  }
  if (typeof value === 'object') {
    const obj = value as JsonObject
    if (obj === EMPTY_OWNED_JSON) return fnvFeedRaw(hash, '{}')
    if (ownedImmutableJsonObjects.has(obj)) {
      return fnvFeedRaw(hash, canonicalOwnedObjectText(obj))
    }
    const keys = Object.keys(obj)
    if (keys.length === 0) return fnvFeedRaw(hash, '{}')
    if (keys.length > 1) keys.sort()
    let h = fnvFeedChar(hash, 123) // '{'
    for (let i = 0; i < keys.length; i += 1) {
      if (i > 0) h = fnvFeedChar(h, 44) // ','
      const key = keys[i]!
      h = fnvFeedJsonString(h, key)
      h = fnvFeedChar(h, 58) // ':'
      h = fnvFeedCanonicalValue(h, obj[key])
    }
    return fnvFeedChar(h, 125) // '}'
  }
  return fnvFeedRaw(hash, JSON.stringify(value) ?? 'null')
}

function fnvFeedSingleOutput(hash: number, output: NotebookOutput): number {
  if (ownedNotebookOutputs.has(output)) {
    let cached = ownedOutputCanonicalTextCache.get(output)
    if (cached === undefined) {
      const view = serializedOutputView(output)
      if (output.text === undefined || output.text.length <= 32_768) {
        cached = stableStringify(view)
        ownedOutputCanonicalTextCache.set(output, cached)
      } else {
        return fnvFeedCanonicalValue(hash, view)
      }
    }
    return fnvFeedRaw(hash, cached)
  }
  return fnvFeedCanonicalValue(hash, serializedOutputView(output))
}

function outputsContentHash(outputs: readonly NotebookOutput[]): string {
  if (outputs.length === 0) return 'nb-00000000'
  const cached = outputsHashCache.get(outputs)
  if (cached !== undefined) return cached
  let h = fnvFeedChar(FNV_OFFSET_BASIS, 91) // '['
  for (let i = 0; i < outputs.length; i += 1) {
    if (i > 0) h = fnvFeedChar(h, 44) // ','
    h = fnvFeedSingleOutput(h, outputs[i]!)
  }
  h = fnvFeedChar(h, 93) // ']'
  const computed = formatFnvHash(h)
  outputsHashCache.set(outputs, computed)
  return computed
}

function cloneNotebookOutput(output: NotebookOutput): NotebookOutput {
  const cloned: NotebookOutput = {
    ...output,
    data: cloneJsonObject(output.data),
    metadata: cloneJsonObject(output.metadata),
    traceback: output.traceback ? [...output.traceback] : undefined,
    extra: pickClonedExtra(output.extra, OUTPUT_KEYS)
  }
  ownedNotebookOutputs.add(cloned)
  if (ownedNotebookOutputs.has(output)) {
    const cachedCanonical = ownedOutputCanonicalTextCache.get(output)
    if (cachedCanonical !== undefined) {
      ownedOutputCanonicalTextCache.set(cloned, cachedCanonical)
    }
  }
  return cloned
}

function computeCellPrefixHash(cell: Omit<NotebookCell, 'contentHash'>): number {
  const execCount = cell.cellType === 'code' ? cell.executionCount : null
  const outputsHash = cell.cellType === 'code' ? outputsContentHash(cell.outputs) : 'nb-00000000'
  const canUseMetadataCache =
    ownedImmutableJsonObjects.has(cell.metadata) &&
    (cell.extra === EMPTY_OWNED_JSON || ownedImmutableJsonObjects.has(cell.extra))

  const cachedPrefix = canUseMetadataCache ? cellPrefixHashCache.get(cell.metadata) : undefined
  if (
    cachedPrefix &&
    cachedPrefix.extraRef === cell.extra &&
    cachedPrefix.cellType === cell.cellType &&
    cachedPrefix.executionCount === execCount &&
    cachedPrefix.outputsHash === outputsHash
  ) {
    return cachedPrefix.prefixHash
  }

  let h = fnvFeedRaw(FNV_OFFSET_BASIS, '{"cell_type":')
  h = fnvFeedJsonString(h, cell.cellType)
  h = fnvFeedRaw(h, ',"execution_count":')
  h = execCount === null ? fnvFeedRaw(h, 'null') : fnvFeedCanonicalValue(h, execCount)
  h = fnvFeedRaw(h, ',"extra":')
  const extraObj =
    cell.extra === EMPTY_OWNED_JSON || ownedImmutableJsonObjects.has(cell.extra)
      ? cell.extra
      : pickExtra(cell.extra, CELL_KEYS)
  h = fnvFeedCanonicalValue(h, extraObj)
  h = fnvFeedRaw(h, ',"metadata":')
  h = fnvFeedCanonicalValue(h, cell.metadata)
  h = fnvFeedRaw(h, ',"outputs":')
  h = fnvFeedJsonString(h, outputsHash)
  h = fnvFeedRaw(h, ',"source":')
  if (canUseMetadataCache) {
    cellPrefixHashCache.set(cell.metadata, {
      extraRef: cell.extra,
      cellType: cell.cellType,
      executionCount: execCount,
      outputsHash,
      prefixHash: h
    })
  }
  return h
}

function finalizeCellHashFromPrefix(prefixHash: number, source: string): string {
  let bodyHash: number
  if (
    mruSourceText !== null &&
    mruSourceCellPrefixHash === prefixHash &&
    source.length >= mruSourceText.length &&
    source.startsWith(mruSourceText)
  ) {
    bodyHash = fnvFeedJsonStringBody(mruSourceBodyHash, source, mruSourceText.length)
    if (fnvBodyBailedOut) {
      mruSourceText = null
      return formatFnvHash(fnvFeedChar(fnvFeedRaw(prefixHash, JSON.stringify(source)), 125))
    }
  } else {
    const openQuoteHash = Math.imul(prefixHash ^ 34, FNV_PRIME)
    bodyHash = fnvFeedJsonStringBody(openQuoteHash, source, 0)
    if (fnvBodyBailedOut) {
      mruSourceText = null
      return formatFnvHash(fnvFeedChar(fnvFeedRaw(prefixHash, JSON.stringify(source)), 125))
    }
  }
  mruSourceCellPrefixHash = prefixHash
  mruSourceText = source
  mruSourceBodyHash = bodyHash
  const closedQuote = Math.imul(bodyHash ^ 34, FNV_PRIME)
  return formatFnvHash(Math.imul(closedQuote ^ 125, FNV_PRIME))
}

function createOwnedCell(input: {
  id: string
  cellType: NotebookCellType
  source: string
  metadata: JsonObject
  executionCount: number | null
  outputs: NotebookOutput[]
  extra: JsonObject
}): NotebookCell {
  const prefixHash = computeCellPrefixHash(input)
  const cell: NotebookCell = {
    ...input,
    contentHash: finalizeCellHashFromPrefix(prefixHash, input.source)
  }
  rememberOwnedCellPrefix(cell, prefixHash)
  return cell
}

function createCell(input: NotebookCellInput, index: number, seen: Set<string>): NotebookCell {
  return createOwnedCell({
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
    extra: pickClonedExtra(input.extra, CELL_KEYS)
  })
}

function normalizeCell(input: JsonValue, index: number, seen: Set<string>): NotebookCell {
  const raw: RawNotebookCell = isJsonObject(input) ? input : {}
  const cellType = normalizeCellType(raw.cell_type)
  return createOwnedCell({
    id: normalizeCellId(raw.id, index, seen),
    cellType,
    source: normalizeSource(raw.source),
    metadata: isJsonObject(raw.metadata) ? cloneJsonObject(raw.metadata) : markOwnedJsonObject({}),
    executionCount: cellType === 'code' ? nullableNumberValue(raw.execution_count) : null,
    outputs:
      cellType === 'code' && Array.isArray(raw.outputs) ? raw.outputs.map(normalizeOutput) : [],
    extra: pickClonedExtra(raw, CELL_KEYS)
  })
}

function serializeCell(cell: NotebookCell): JsonObject {
  const raw: JsonObject = {
    ...cloneJsonObject(cell.extra === EMPTY_OWNED_JSON ? undefined : cell.extra),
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
    const cell = cells[index]!
    if (typeof cell.contentHash === 'string' && cell.contentHash.length > 0) {
      if (copied) copied.push(cell)
      continue
    }
    if (!copied) copied = cells.slice(0, index)
    copied.push({ ...cell, contentHash: cellContentHash(cell) })
  }
  return copied ?? cells
}

function findCellIndexById(cells: readonly NotebookCell[], cellId: string): number {
  if (cells.length >= 32) {
    const meta = getOrCreateCellsArrayMeta(cells)
    if (!meta.idMap) {
      const map = new Map<string, number>()
      for (let i = 0; i < cells.length; i += 1) {
        map.set(cells[i]!.id, i)
      }
      meta.idMap = map
    }
    return meta.idMap.get(cellId) ?? -1
  }
  for (let i = 0; i < cells.length; i += 1) {
    if (cells[i]!.id === cellId) return i
  }
  return -1
}

function getNotebookRevisionSuffix(
  document: Omit<NotebookDocument, 'revision'>
): Uint16Array | null {
  if (
    document.metadata === mruMetadataRef &&
    mruMetadataSuffixCodes !== null &&
    mruMetadataNbformat === document.nbformat &&
    mruMetadataNbformatMinor === document.nbformatMinor
  ) {
    return mruMetadataSuffixCodes
  }
  if (!ownedImmutableJsonObjects.has(document.metadata)) return null
  const cached = notebookRevisionSuffixCache.get(document.metadata)
  if (
    cached &&
    cached.nbformat === document.nbformat &&
    cached.nbformatMinor === document.nbformatMinor
  ) {
    mruMetadataRef = document.metadata
    mruMetadataNbformat = document.nbformat
    mruMetadataNbformatMinor = document.nbformatMinor
    mruMetadataSuffixCodes = cached.suffixCodes
    return cached.suffixCodes
  }
  const suffix = `],"metadata":${canonicalOwnedObjectText(document.metadata)},"nbformat":${JSON.stringify(document.nbformat) ?? 'null'},"nbformat_minor":${JSON.stringify(document.nbformatMinor) ?? 'null'}}`
  const suffixCodes = encodeStringCodes(suffix)
  notebookRevisionSuffixCache.set(document.metadata, {
    nbformat: document.nbformat,
    nbformatMinor: document.nbformatMinor,
    suffixCodes
  })
  mruMetadataRef = document.metadata
  mruMetadataNbformat = document.nbformat
  mruMetadataNbformatMinor = document.nbformatMinor
  mruMetadataSuffixCodes = suffixCodes
  return suffixCodes
}

const FNV_CELLS_HEADER = fnvFeedRaw(FNV_OFFSET_BASIS, '{"cells":[')

function computeNotebookRevision(
  document: Omit<NotebookDocument, 'revision'>,
  prevMeta?: CellsArrayMeta,
  minChangedIndex = 0,
  targetCellsMeta?: CellsArrayMeta
): string {
  const hasExtra =
    document.extra !== EMPTY_OWNED_JSON &&
    (ownedImmutableJsonObjects.has(document.extra)
      ? Object.keys(document.extra).length > 0
      : hasExtraKeysOutside(document.extra, NOTEBOOK_KEYS))
  if (hasExtra) {
    return hashNotebookValue({
      ...pickExtra(document.extra, NOTEBOOK_KEYS),
      nbformat: document.nbformat,
      nbformat_minor: document.nbformatMinor,
      metadata: document.metadata,
      cells: document.cells.map((cell) => `${cell.id}:${cell.contentHash}`)
    })
  }

  const cells = document.cells
  const len = cells.length
  const prevPrefix = prevMeta?.prefixHashes
  const prevValid = prevPrefix ? (prevMeta.prefixValidCount ?? prevPrefix.length) : 0
  const reusableCount =
    prevPrefix && minChangedIndex > 0 ? Math.min(prevValid, len, minChangedIndex) : 0

  const canSharePrefixBuffer =
    targetCellsMeta !== undefined &&
    prevPrefix !== undefined &&
    prevPrefix.length === len &&
    minChangedIndex - reusableCount < REVISION_BLOCK_STRIDE

  let h = reusableCount > 0 ? prevPrefix![reusableCount - 1]! : FNV_CELLS_HEADER
  if (canSharePrefixBuffer) {
    targetCellsMeta.prefixHashes = prevPrefix
    targetCellsMeta.prefixValidCount = reusableCount
    for (let i = reusableCount; i < len; i += 1) {
      if (i > 0) h = fnvFeedChar(h, 44) // ','
      const cell = cells[i]!
      h = fnvFeedCellIdHashPair(h, cell.id, cell.contentHash)
    }
  } else {
    const prefixHashes = len > 0 ? new Int32Array(len) : undefined
    if (prefixHashes && reusableCount > 0) {
      prefixHashes.set(prevPrefix!.subarray(0, reusableCount), 0)
    }
    for (let i = reusableCount; i < len; i += 1) {
      if (i > 0) h = fnvFeedChar(h, 44) // ','
      const cell = cells[i]!
      h = fnvFeedCellIdHashPair(h, cell.id, cell.contentHash)
      if (prefixHashes) prefixHashes[i] = h
    }
    if (prefixHashes) {
      const meta = targetCellsMeta ?? getOrCreateCellsArrayMeta(cells)
      meta.prefixHashes = prefixHashes
      meta.prefixValidCount = len
    }
  }

  const cachedSuffix = getNotebookRevisionSuffix(document)
  if (cachedSuffix !== null) {
    return formatFnvHash(fnvFeedCodes(h, cachedSuffix))
  }

  h = fnvFeedRaw(h, '],"metadata":')
  h = fnvFeedCanonicalValue(h, document.metadata)
  h = fnvFeedRaw(h, ',"nbformat":')
  h = fnvFeedCanonicalValue(h, document.nbformat)
  h = fnvFeedRaw(h, ',"nbformat_minor":')
  h = fnvFeedCanonicalValue(h, document.nbformatMinor)
  h = fnvFeedChar(h, 125) // '}'
  return formatFnvHash(h)
}

function withRevision(
  input: Omit<NotebookDocument, 'revision'>,
  prevCells?: readonly NotebookCell[],
  minChangedIndex = 0,
  trustedCellHashes = false,
  prevMetaOverride?: CellsArrayMeta,
  targetCellsMeta?: CellsArrayMeta
): NotebookDocument {
  const cells = trustedCellHashes ? input.cells : ensureCellsContentHashes(input.cells)
  const document = cells === input.cells ? input : { ...input, cells }
  const prevMeta =
    cells === input.cells
      ? (prevMetaOverride ?? (prevCells ? getCellsArrayMeta(prevCells) : undefined))
      : undefined
  return {
    ...document,
    revision: computeNotebookRevision(document, prevMeta, minChangedIndex, targetCellsMeta)
  }
}

function serializeNotebookBody(document: Omit<NotebookDocument, 'revision'>): JsonObject {
  return {
    ...cloneJsonObject(document.extra === EMPTY_OWNED_JSON ? undefined : document.extra),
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
  return withRevision(
    {
      nbformat: numberValue(input.nbformat) ?? 4,
      nbformatMinor: numberValue(input.nbformat_minor) ?? 5,
      metadata: isJsonObject(input.metadata)
        ? cloneJsonObject(input.metadata)
        : markOwnedJsonObject({}),
      cells: cellsRaw.map((cell, index) => normalizeCell(cell, index, seen)),
      extra: pickClonedExtra(input, NOTEBOOK_KEYS)
    },
    undefined,
    0,
    true
  )
}

export function serializeNotebook(document: NotebookDocument): JsonObject {
  return serializeNotebookBody(document)
}

export function updateNotebookMetadata(
  document: NotebookDocument,
  metadata: JsonObject
): NotebookDocument {
  return withRevision(
    { ...document, metadata: cloneJsonObject(metadata) },
    document.cells,
    document.cells.length
  )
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

function normalizeNotebookHostProvenance(
  host: NotebookExecutionHostProvenance | undefined
): NotebookExecutionHostProvenance | undefined {
  if (!host) return undefined
  const hostId = nonEmptyString(host.hostId)
  return {
    kind: host.kind,
    ...(hostId ? { hostId } : {})
  }
}

function normalizeNotebookSourcePackages(
  packages: readonly NotebookSourcePackageProvenance[] | undefined
): NotebookSourcePackageProvenance[] | undefined {
  if (!packages?.length) return undefined
  const normalized: NotebookSourcePackageProvenance[] = []
  for (const pkg of packages) {
    const name = nonEmptyString(pkg.name)
    const source = nonEmptyString(pkg.source)
    const ref = nonEmptyString(pkg.ref)
    if (!name || !source || !ref) continue
    const sha256 = nonEmptyString(pkg.sha256)
    normalized.push({ name, source, ref, ...(sha256 ? { sha256 } : {}) })
  }
  return normalized.length > 0 ? normalized : undefined
}

function buildManagedEnvironmentProvenance(
  kernel: NotebookExecutionKernelInfo,
  interpreterVersion: string,
  phiVersion: string
): ManagedNotebookEnvironmentProvenance {
  const env = kernel.environment
  const host = normalizeNotebookHostProvenance(kernel.host)
  const sourcePackages = normalizeNotebookSourcePackages(env?.sourcePackages)
  return {
    managed: true,
    envId: nonEmptyString(env?.envId) ?? 'unknown',
    lockSha256: nonEmptyString(env?.lockSha256) ?? 'unknown',
    ref: nonEmptyString(env?.ref) ?? 'unknown',
    interpreterVersion,
    phiVersion,
    ...(host ? { host } : {}),
    ...(sourcePackages ? { sourcePackages } : {})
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
  const host = normalizeNotebookHostProvenance(kernel?.host)
  return {
    managed: false,
    kernelName: resolvedKernelName,
    displayName: resolvedDisplayName,
    interpreterVersion,
    phiVersion,
    ...(host ? { host } : {})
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
  const hostJson: JsonObject | undefined = environment.host
    ? {
        kind: environment.host.kind,
        ...(environment.host.hostId ? { hostId: environment.host.hostId } : {})
      }
    : undefined
  const serialized: JsonObject = environment.managed
    ? {
        managed: true,
        envId: environment.envId,
        lockSha256: environment.lockSha256,
        ref: environment.ref,
        interpreterVersion: environment.interpreterVersion,
        phiVersion: environment.phiVersion,
        ...(hostJson ? { host: hostJson } : {}),
        ...(environment.sourcePackages?.length
          ? {
              sourcePackages: environment.sourcePackages.map((pkg) => ({
                name: pkg.name,
                source: pkg.source,
                ref: pkg.ref,
                ...(pkg.sha256 ? { sha256: pkg.sha256 } : {})
              }))
            }
          : {})
      }
    : {
        managed: false,
        kernelName: environment.kernelName,
        displayName: environment.displayName,
        interpreterVersion: environment.interpreterVersion,
        phiVersion: environment.phiVersion,
        ...(hostJson ? { host: hostJson } : {})
      }
  return markOwnedJsonObject({
    ...cloned,
    phi: {
      ...phiMetadata,
      environment: serialized
    }
  })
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
  const seen = new Set<string>()
  for (let i = 0; i < nextCells.length; i += 1) seen.add(nextCells[i]!.id)
  nextCells.splice(boundedIndex, 0, createCell(input, 0, seen))
  return withRevision({ ...document, cells: nextCells }, document.cells, boundedIndex)
}

export function updateNotebookCell(
  document: NotebookDocument,
  cellId: string,
  patch: Partial<
    Pick<NotebookCell, 'source' | 'metadata' | 'cellType' | 'executionCount' | 'outputs'>
  >
): NotebookDocument {
  const prevCellsMeta = getCellsArrayMeta(document.cells)
  const targetIndex =
    prevCellsMeta?.idMap !== undefined
      ? (prevCellsMeta.idMap.get(cellId) ?? -1)
      : findCellIndexById(document.cells, cellId)
  if (targetIndex < 0) {
    throw new Error(`Notebook cell not found: ${cellId}`)
  }
  const cell = document.cells[targetIndex]!

  const isSourceOnlyPatch =
    (patch.cellType === undefined || patch.cellType === cell.cellType) &&
    patch.metadata === undefined &&
    patch.outputs === undefined &&
    (!('executionCount' in patch) || (patch.executionCount ?? null) === cell.executionCount)

  if (isSourceOnlyPatch) {
    const nextSource = patch.source ?? cell.source
    const cachedCellPrefix = getOwnedCellPrefix(cell) ?? computeCellPrefixHash(cell)
    if (mruOwnedCellRef !== cell) {
      spillMruOwnedCellIfNeeded()
    }
    const nextCell: NotebookCell = {
      id: cell.id,
      cellType: cell.cellType,
      source: nextSource,
      metadata: cell.metadata,
      executionCount: cell.executionCount,
      outputs: cell.outputs,
      extra: cell.extra,
      contentHash: finalizeCellHashFromPrefix(cachedCellPrefix, nextSource)
    }
    setTransientMruOwnedCellPrefix(nextCell, cachedCellPrefix)

    const activePrevMeta = prevCellsMeta ?? getCellsArrayMeta(document.cells)
    if (mruCellsRef !== document.cells) {
      spillMruCellsIfNeeded()
    }
    const nextCells = document.cells.slice()
    nextCells[targetIndex] = nextCell
    const nextMeta: CellsArrayMeta = { idMap: activePrevMeta?.idMap }
    setTransientMruCellsMeta(nextCells, nextMeta)
    return withRevision(
      { ...document, cells: nextCells },
      document.cells,
      targetIndex,
      true,
      activePrevMeta,
      nextMeta
    )
  }

  const cellType = patch.cellType ?? cell.cellType
  const outputs =
    cellType === 'code'
      ? patch.outputs !== undefined
        ? patch.outputs.length > 0
          ? patch.outputs.map(cloneNotebookOutput)
          : []
        : cell.cellType === 'code'
          ? cell.outputs
          : []
      : cell.outputs.length === 0
        ? cell.outputs
        : []
  const nextCell = createOwnedCell({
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
  })
  const nextCells = document.cells.slice()
  nextCells[targetIndex] = nextCell
  const activePrevMeta = prevCellsMeta ?? getCellsArrayMeta(document.cells)
  const nextMeta: CellsArrayMeta = { idMap: activePrevMeta?.idMap }
  mruCellsRef = nextCells
  mruCellsMeta = nextMeta
  cellsArrayMetaCache.set(nextCells, nextMeta)
  return withRevision(
    { ...document, cells: nextCells },
    document.cells,
    targetIndex,
    true,
    activePrevMeta,
    nextMeta
  )
}

export function moveNotebookCell(
  document: NotebookDocument,
  cellId: string,
  targetIndex: number
): NotebookDocument {
  const fromIndex = findCellIndexById(document.cells, cellId)
  if (fromIndex < 0) {
    throw new Error(`Notebook cell not found: ${cellId}`)
  }
  const cells = [...document.cells]
  const [cell] = cells.splice(fromIndex, 1)
  const boundedIndex = Math.max(0, Math.min(targetIndex, cells.length))
  cells.splice(boundedIndex, 0, cell!)
  return withRevision({ ...document, cells }, document.cells, Math.min(fromIndex, boundedIndex))
}

export function deleteNotebookCell(document: NotebookDocument, cellId: string): NotebookDocument {
  const targetIndex = findCellIndexById(document.cells, cellId)
  if (targetIndex < 0) {
    throw new Error(`Notebook cell not found: ${cellId}`)
  }
  const cells = document.cells.slice()
  cells.splice(targetIndex, 1)
  return withRevision({ ...document, cells }, document.cells, targetIndex)
}

export function clearNotebookCellOutput(
  document: NotebookDocument,
  cellId: string
): NotebookDocument {
  const targetIndex = findCellIndexById(document.cells, cellId)
  const targetCell = targetIndex >= 0 ? document.cells[targetIndex] : undefined
  const metadata = cloneJsonObject(targetCell?.metadata)
  if (isJsonObject(metadata.phi)) {
    delete metadata.phi.executionStartedAt
    delete metadata.phi.executionCompletedAt
    delete metadata.phi.executionDurationMs
    delete metadata.phi.executionEnvironment
  }
  return updateNotebookCell(document, cellId, { executionCount: null, outputs: [], metadata })
}

export function cellContentHash(cell: Omit<NotebookCell, 'contentHash'>): string {
  const cachedPrefix = getOwnedCellPrefix(cell as NotebookCell)
  const prefixHash = cachedPrefix !== undefined ? cachedPrefix : computeCellPrefixHash(cell)
  return finalizeCellHashFromPrefix(prefixHash, cell.source)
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
  return formatFnvHash(fnvFeedCanonicalValue(FNV_OFFSET_BASIS, value))
}
