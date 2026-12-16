import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'

import {
  MATRIX_VALUE_SEMANTICS,
  type MatrixValueSemantics
} from '../../../../shared/scientificContextTypes'
import type {
  WrapperCompositionManifest,
  WrapperCompositionOutput,
  WrapperCompositionParam,
  WrapperOutputScientificContext,
  WrapperOutputSharedAsset
} from '../../../../shared/wrapperCompositionManifestTypes'

import { isRecord } from '../../../../shared/guards'
/**
 * Parser for the minimal per-wrapper manifest described in
 * resources/skills/create-wrapper/references/guide.md section 3 — NOT the
 * package manifest `packages/manifest.ts` parse (that one describes the
 * distributable tree unit; this one describes a single
 * `wrapper/wrapper.yaml` adapter beside a vendored nf-core module or
 * subworkflow). The shape itself lives in `shared/wrapperCompositionManifestTypes.ts`
 * so the renderer can use it too — see that file's own header comment.
 */
export type {
  WrapperCompositionManifest,
  WrapperCompositionOutput,
  WrapperCompositionParam,
  WrapperOutputSharedAsset
} from '../../../../shared/wrapperCompositionManifestTypes'

const WRAPPER_ID = /^[a-z][a-z0-9-]*\/(?:modules|subworkflows|workflows)\/[a-z][a-z0-9-]*$/
const PARAM_NAME = /^[a-z][a-z0-9_]*$/
const ASSET_KIND = /^[a-z][a-z0-9_-]{1,63}$/
const TOP_LEVEL_KEYS = new Set(['id', 'name', 'summary', 'params', 'outputs'])
const PARAM_KEYS = new Set([
  'kind',
  'type',
  'required',
  'description',
  'minimum',
  'maximum',
  'enum',
  'assetKind'
])
const OUTPUT_KEYS = new Set([
  'type',
  'path',
  'primary',
  'assertions',
  'scientificContext',
  'sharedAsset'
])
const SHARED_ASSET_KEYS = new Set(['kind', 'keyParams', 'labelParams'])
const SCIENTIFIC_CONTEXT_KEYS = new Set([
  'valueSemantics',
  'rowIdType',
  'organismParam',
  'referenceAssemblyParam',
  'samplesheetParam'
])
const ALLOWED_MATRIX_SEMANTICS = new Set<string>(MATRIX_VALUE_SEMANTICS)
const ASSERTION_KEYS = new Set([
  'nonEmpty',
  'format',
  'minDataRows',
  'minColumns',
  'requiredColumns'
])
const ASSERTION_FORMATS = new Set(['tsv', 'csv', 'json'])

function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`${path}.${key} is an unknown field`)
  }
}

function requiredText(value: unknown, path: string, options: { maxLength?: number } = {}): string {
  if (typeof value !== 'string' || value.length < 1) {
    throw new Error(`${path} must be a non-empty string`)
  }
  if (options.maxLength !== undefined && value.length > options.maxLength) {
    throw new Error(`${path} must be 1-${options.maxLength} characters`)
  }
  return value
}

function validateParamRanges(key: string, type: string, value: Record<string, unknown>): void {
  for (const range of ['minimum', 'maximum'] as const) {
    const constraint = value[range]
    if (constraint === undefined) continue
    if (typeof constraint !== 'number' || !Number.isFinite(constraint)) {
      throw new Error(`wrapper.yaml.params.${key}.${range} must be a finite number`)
    }
    if (type !== 'integer' && type !== 'number') {
      throw new Error(
        `wrapper.yaml.params.${key}.${range} is only allowed for numeric types integer and number`
      )
    }
  }
}

function validateParamAssetKind(
  key: string,
  kind: WrapperCompositionParam['kind'],
  value: Record<string, unknown>
): void {
  const assetKind = value.assetKind
  if (assetKind === undefined) return
  if (kind !== 'input') {
    throw new Error(
      `wrapper.yaml.params.${key}.assetKind is only allowed for params with kind: input`
    )
  }
  if (typeof assetKind !== 'string' || !ASSET_KIND.test(assetKind)) {
    throw new Error(`wrapper.yaml.params.${key}.assetKind must match ^[a-z][a-z0-9_-]{1,63}$`)
  }
}

function optionalParamFields(value: Record<string, unknown>): Partial<WrapperCompositionParam> {
  return {
    ...(value.description !== undefined ? { description: value.description as string } : {}),
    ...(value.minimum !== undefined ? { minimum: value.minimum as number } : {}),
    ...(value.maximum !== undefined ? { maximum: value.maximum as number } : {}),
    ...(value.enum !== undefined ? { enum: value.enum as string[] } : {}),
    ...(value.assetKind !== undefined ? { assetKind: value.assetKind as string } : {})
  }
}

function parseManifestParam(key: string, value: unknown): WrapperCompositionParam {
  if (!isRecord(value)) throw new Error(`wrapper.yaml params.${key} must be a mapping`)
  if (!PARAM_NAME.test(key)) {
    throw new Error(`wrapper.yaml params.${key} name must match ^[a-z][a-z0-9_]*$`)
  }
  assertKnownKeys(value, PARAM_KEYS, `wrapper.yaml.params.${key}`)
  if (value.kind !== 'input' && value.kind !== 'output' && value.kind !== 'option') {
    throw new Error(`wrapper.yaml params.${key}.kind must be input, output, or option`)
  }
  const type = requiredText(value.type, `wrapper.yaml.params.${key}.type`)
  if (value.required !== undefined && typeof value.required !== 'boolean') {
    throw new Error(`wrapper.yaml.params.${key}.required must be a boolean`)
  }
  if (value.description !== undefined && typeof value.description !== 'string') {
    throw new Error(`wrapper.yaml.params.${key}.description must be a string`)
  }
  validateParamRanges(key, type, value)
  validateParamAssetKind(key, value.kind, value)
  if (
    value.enum !== undefined &&
    (!Array.isArray(value.enum) || !value.enum.every((item) => typeof item === 'string'))
  ) {
    throw new Error(`wrapper.yaml.params.${key}.enum must be a list of strings`)
  }
  return {
    kind: value.kind,
    type,
    required: value.required ?? false,
    ...optionalParamFields(value)
  }
}

function validateAssertionCounts(key: string, raw: Record<string, unknown>): void {
  for (const countKey of ['minDataRows', 'minColumns'] as const) {
    const count = raw[countKey]
    if (
      count !== undefined &&
      (typeof count !== 'number' || !Number.isInteger(count) || count < 0)
    ) {
      throw new Error(
        `wrapper.yaml outputs.${key}.assertions.${countKey} must be a non-negative integer`
      )
    }
  }
}

function buildOutputAssertions(
  raw: Record<string, unknown>
): NonNullable<WrapperCompositionOutput['assertions']> {
  return {
    ...(raw.nonEmpty !== undefined ? { nonEmpty: raw.nonEmpty as boolean } : {}),
    ...(raw.format !== undefined ? { format: raw.format as 'tsv' | 'csv' | 'json' } : {}),
    ...(raw.minDataRows !== undefined ? { minDataRows: raw.minDataRows as number } : {}),
    ...(raw.minColumns !== undefined ? { minColumns: raw.minColumns as number } : {}),
    ...(raw.requiredColumns !== undefined
      ? { requiredColumns: raw.requiredColumns as string[] }
      : {})
  }
}

function parseOutputAssertions(key: string, raw: unknown): WrapperCompositionOutput['assertions'] {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new Error(`wrapper.yaml outputs.${key}.assertions must be a mapping`)
  assertKnownKeys(raw, ASSERTION_KEYS, `wrapper.yaml.outputs.${key}.assertions`)
  if (raw.nonEmpty !== undefined && typeof raw.nonEmpty !== 'boolean') {
    throw new Error(`wrapper.yaml outputs.${key}.assertions.nonEmpty must be a boolean`)
  }
  if (
    raw.format !== undefined &&
    (typeof raw.format !== 'string' || !ASSERTION_FORMATS.has(raw.format))
  ) {
    throw new Error(`wrapper.yaml outputs.${key}.assertions.format must be tsv, csv, or json`)
  }
  validateAssertionCounts(key, raw)
  if (
    raw.requiredColumns !== undefined &&
    (!Array.isArray(raw.requiredColumns) ||
      !raw.requiredColumns.every((col) => typeof col === 'string' && col.trim().length > 0))
  ) {
    throw new Error(
      `wrapper.yaml outputs.${key}.assertions.requiredColumns must be a list of non-empty strings`
    )
  }
  return buildOutputAssertions(raw)
}

function validateContextParamNames(key: string, raw: Record<string, unknown>): void {
  for (const paramRef of ['organismParam', 'referenceAssemblyParam', 'samplesheetParam'] as const) {
    const refVal = raw[paramRef]
    if (refVal !== undefined && (typeof refVal !== 'string' || !PARAM_NAME.test(refVal))) {
      throw new Error(
        `wrapper.yaml outputs.${key}.scientificContext.${paramRef} must be a valid parameter name`
      )
    }
  }
}

function buildOutputScientificContext(
  raw: Record<string, unknown>
): WrapperOutputScientificContext {
  const ctx: WrapperOutputScientificContext = {}
  if (raw.valueSemantics !== undefined) {
    ctx.valueSemantics = raw.valueSemantics as MatrixValueSemantics
  }
  if (raw.rowIdType !== undefined) ctx.rowIdType = (raw.rowIdType as string).trim()
  if (raw.organismParam !== undefined) ctx.organismParam = raw.organismParam as string
  if (raw.referenceAssemblyParam !== undefined) {
    ctx.referenceAssemblyParam = raw.referenceAssemblyParam as string
  }
  if (raw.samplesheetParam !== undefined) ctx.samplesheetParam = raw.samplesheetParam as string
  return ctx
}

function parseOutputScientificContext(
  key: string,
  raw: unknown
): WrapperOutputScientificContext | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) {
    throw new Error(`wrapper.yaml outputs.${key}.scientificContext must be a mapping`)
  }
  assertKnownKeys(raw, SCIENTIFIC_CONTEXT_KEYS, `wrapper.yaml.outputs.${key}.scientificContext`)
  if (
    raw.valueSemantics !== undefined &&
    (typeof raw.valueSemantics !== 'string' || !ALLOWED_MATRIX_SEMANTICS.has(raw.valueSemantics))
  ) {
    throw new Error(
      `wrapper.yaml outputs.${key}.scientificContext.valueSemantics must be one of: ${MATRIX_VALUE_SEMANTICS.join(', ')}`
    )
  }
  if (
    raw.rowIdType !== undefined &&
    (typeof raw.rowIdType !== 'string' || raw.rowIdType.trim().length === 0)
  ) {
    throw new Error(
      `wrapper.yaml outputs.${key}.scientificContext.rowIdType must be a non-empty string`
    )
  }
  validateContextParamNames(key, raw)
  return buildOutputScientificContext(raw)
}

function parseSharedAssetParamNames(
  path: string,
  raw: unknown,
  options: { nonEmpty?: boolean; forbidOutdir?: boolean } = {}
): string[] {
  if (!Array.isArray(raw)) {
    throw new Error(`${path} must be a list of parameter names`)
  }
  if (options.nonEmpty && raw.length === 0) {
    throw new Error(`${path} must be a non-empty list of parameter names`)
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !PARAM_NAME.test(item)) {
      throw new Error(`${path} contains invalid parameter name: ${String(item)}`)
    }
    if (options.forbidOutdir && item === 'outdir') {
      throw new Error(`${path} must not include outdir`)
    }
    if (seen.has(item)) {
      throw new Error(`${path} contains duplicate parameter name: ${item}`)
    }
    seen.add(item)
    result.push(item)
  }
  return result
}

function parseOutputSharedAsset(key: string, raw: unknown): WrapperOutputSharedAsset | undefined {
  if (raw === undefined) return undefined
  const basePath = `wrapper.yaml.outputs.${key}.sharedAsset`
  if (!isRecord(raw)) {
    throw new Error(`${basePath} must be a mapping`)
  }
  assertKnownKeys(raw, SHARED_ASSET_KEYS, basePath)
  if (typeof raw.kind !== 'string' || !ASSET_KIND.test(raw.kind)) {
    throw new Error(`${basePath}.kind must match ^[a-z][a-z0-9_-]{1,63}$`)
  }
  const keyParams = parseSharedAssetParamNames(`${basePath}.keyParams`, raw.keyParams, {
    nonEmpty: true,
    forbidOutdir: true
  })
  const labelParams =
    raw.labelParams !== undefined
      ? parseSharedAssetParamNames(`${basePath}.labelParams`, raw.labelParams)
      : undefined
  return {
    kind: raw.kind,
    keyParams,
    ...(labelParams !== undefined ? { labelParams } : {})
  }
}

function validateSharedAssetParamRefList(
  path: string,
  paramNames: readonly string[],
  params: Record<string, WrapperCompositionParam>
): void {
  for (const paramName of paramNames) {
    const declared = Object.prototype.hasOwnProperty.call(params, paramName)
      ? params[paramName]
      : undefined
    if (!declared) {
      throw new Error(`${path} references undeclared parameter: ${paramName}`)
    }
    if (declared.kind === 'output') {
      throw new Error(`${path} cannot reference output parameter: ${paramName}`)
    }
  }
}

function validateSharedAssetRefs(
  params: Record<string, WrapperCompositionParam>,
  outputs: Record<string, WrapperCompositionOutput>
): void {
  for (const [outputKey, output] of Object.entries(outputs)) {
    const sharedAsset = output.sharedAsset
    if (!sharedAsset) continue
    validateSharedAssetParamRefList(
      `wrapper.yaml.outputs.${outputKey}.sharedAsset.keyParams`,
      sharedAsset.keyParams,
      params
    )
    if (sharedAsset.labelParams) {
      validateSharedAssetParamRefList(
        `wrapper.yaml.outputs.${outputKey}.sharedAsset.labelParams`,
        sharedAsset.labelParams,
        params
      )
    }
  }
}

function parseManifestOutput(key: string, value: unknown): WrapperCompositionOutput {
  if (!isRecord(value)) throw new Error(`wrapper.yaml outputs.${key} must be a mapping`)
  assertKnownKeys(value, OUTPUT_KEYS, `wrapper.yaml.outputs.${key}`)
  const type = requiredText(value.type, `wrapper.yaml.outputs.${key}.type`)
  const path = requiredText(value.path, `wrapper.yaml.outputs.${key}.path`)
  if (value.primary !== undefined && typeof value.primary !== 'boolean') {
    throw new Error(`wrapper.yaml.outputs.${key}.primary must be a boolean`)
  }
  const assertions = parseOutputAssertions(key, value.assertions)
  const scientificContext = parseOutputScientificContext(key, value.scientificContext)
  const sharedAsset = parseOutputSharedAsset(key, value.sharedAsset)
  return {
    type,
    path,
    primary: value.primary ?? false,
    ...(assertions ? { assertions } : {}),
    ...(scientificContext ? { scientificContext } : {}),
    ...(sharedAsset ? { sharedAsset } : {})
  }
}

export function parseWrapperCompositionManifest(yamlText: string): WrapperCompositionManifest {
  const doc: unknown = parseYaml(yamlText)
  if (!isRecord(doc)) throw new Error('wrapper.yaml must be a mapping')
  assertKnownKeys(doc, TOP_LEVEL_KEYS, 'wrapper.yaml')

  const { id, name, summary, params, outputs } = doc
  if (typeof id !== 'string' || !WRAPPER_ID.test(id)) {
    throw new Error(
      'wrapper.yaml.id must have format <provider>/<kind>/<name>, where kind is modules, subworkflows, or workflows'
    )
  }
  const parsedName = requiredText(name, 'wrapper.yaml.name', { maxLength: 80 })
  const parsedSummary = requiredText(summary, 'wrapper.yaml.summary', { maxLength: 300 })
  if (!isRecord(params)) throw new Error('wrapper.yaml missing required field: params')
  if (!isRecord(outputs)) throw new Error('wrapper.yaml missing required field: outputs')

  const parsedParams: Record<string, WrapperCompositionParam> = {}
  for (const [key, value] of Object.entries(params)) {
    parsedParams[key] = parseManifestParam(key, value)
  }

  const parsedOutputs: Record<string, WrapperCompositionOutput> = {}
  for (const [key, value] of Object.entries(outputs)) {
    parsedOutputs[key] = parseManifestOutput(key, value)
  }

  if (!Object.values(parsedOutputs).some((output) => output.primary)) {
    throw new Error('wrapper.yaml.outputs must contain at least one output with primary: true')
  }

  validateSharedAssetRefs(parsedParams, parsedOutputs)

  return {
    id,
    name: parsedName,
    summary: parsedSummary,
    params: parsedParams,
    outputs: parsedOutputs
  }
}

const TOOL_SELECTOR_PARAM_RE =
  /(?:^|_)(?:aligner|quantifier|mapper|caller|assembler|trimmer|tool|tools|method|engine|backend|algorithm|profiler|classifier|predictor|pseudo_aligner)(?:$|_)/iu

const NON_TOOL_ENUM_VALUES = new Set([
  'none',
  'auto',
  'default',
  'true',
  'false',
  'all',
  'custom',
  'other',
  'manual',
  'skip'
])

const INDEX_ASSET_KIND_RE = /^([a-z][a-z0-9-]{1,31})_(?:index|idx|db|database)$/iu
const NEXTFLOW_SCHEMA_MAX_BYTES = 256 * 1024
const TOOL_OPTIONS_SECTION_RE = /^([a-z][a-z0-9_]{1,48})_options$/iu
const GENERIC_SCHEMA_OPTIONS_SECTIONS = new Set([
  'input_output',
  'reference_genome',
  'institutional_config',
  'generic',
  'max_job_request',
  'general',
  'other',
  'process',
  'pipeline',
  'output',
  'input',
  'resource',
  'resources',
  'advanced',
  'runtime',
  'container',
  'reporting',
  'notification',
  'qc',
  'quality_control',
  'filtering',
  'trimming',
  'alignment',
  'quantification',
  'annotation',
  'downstream',
  'visualization',
  'sequencing',
  'read',
  'reads',
  'sample',
  'samples',
  'genome',
  'genomes',
  'reference',
  'references',
  'database',
  'databases',
  'index',
  'indices',
  'indexes',
  'skip',
  'optional',
  'extra',
  'additional',
  'custom',
  'default',
  'defaults',
  'common',
  'shared',
  'global',
  'local',
  'remote',
  'debug',
  'test',
  'testing'
])

function extractNextflowSchemaTools(
  dirs: readonly (string | undefined)[],
  addTool: (raw: string | undefined) => void
): void {
  let schemaPath: string | undefined
  for (const dir of dirs) {
    if (!dir) continue
    const candidate = join(dir, 'nextflow_schema.json')
    if (existsSync(candidate)) {
      schemaPath = candidate
      break
    }
  }
  if (!schemaPath) return
  try {
    if (statSync(schemaPath).size > NEXTFLOW_SCHEMA_MAX_BYTES) return
    const parsed = JSON.parse(readFileSync(schemaPath, 'utf8')) as unknown
    if (!isRecord(parsed)) return

    const addSelectorEnum = (props: unknown): void => {
      if (!isRecord(props)) return
      for (const [propName, propDef] of Object.entries(props)) {
        if (!TOOL_SELECTOR_PARAM_RE.test(propName) || !isRecord(propDef)) continue
        if (!Array.isArray(propDef.enum)) continue
        for (const value of propDef.enum) {
          if (typeof value !== 'string') continue
          addTool(value)
          if (value.includes('_')) {
            for (const part of value.split('_')) addTool(part)
          }
        }
      }
    }

    addSelectorEnum(parsed.properties)
    const defs = isRecord(parsed.$defs)
      ? parsed.$defs
      : isRecord(parsed.definitions)
        ? parsed.definitions
        : undefined
    if (!defs) return
    for (const [sectionKey, sectionDef] of Object.entries(defs)) {
      if (!isRecord(sectionDef)) continue
      addSelectorEnum(sectionDef.properties)
      const secMatch = TOOL_OPTIONS_SECTION_RE.exec(sectionKey)
      if (!secMatch?.[1]) continue
      const stem = secMatch[1].toLowerCase()
      if (GENERIC_SCHEMA_OPTIONS_SECTIONS.has(stem)) continue
      if (stem.includes('_')) {
        const head = stem.split('_')[0]
        if (head && !GENERIC_SCHEMA_OPTIONS_SECTIONS.has(head)) addTool(head)
      } else {
        addTool(stem)
      }
    }
  } catch {
    // Fault-tolerant: malformed or unreadable nextflow_schema.json must never break discovery.
  }
}

/**
 * Extracts concrete underlying bioinformatics tool names declared by a wrapper's
 * structured `wrapper.yaml` schema (`toolFamily`, tool-selector param enums such
 * as `aligner: [starsolo, cellranger, alevin, ...]`, and tool-specific index
 * `assetKind` such as `star_index`), plus sibling `nextflow_schema.json` when
 * `wrapperDir`/`componentDir` is supplied. Used to populate exact tool-to-wrapper
 * lookup indices without hardcoding wrapper IDs.
 */
export function extractWrapperManifestTools(
  manifest: Pick<WrapperCompositionManifest, 'params' | 'outputs'>,
  toolFamily?: string,
  options?: { wrapperDir?: string; componentDir?: string }
): string[] {
  const tools = new Set<string>()
  const addTool = (raw: string | undefined): void => {
    if (!raw) return
    const normalized = raw.trim().toLowerCase()
    if (normalized.length < 2 || normalized.length > 64) return
    if (NON_TOOL_ENUM_VALUES.has(normalized)) return
    if (!/^[a-z][a-z0-9._+-]*$/u.test(normalized)) return
    tools.add(normalized)
  }

  addTool(toolFamily)

  for (const [paramName, param] of Object.entries(manifest.params ?? {})) {
    if (TOOL_SELECTOR_PARAM_RE.test(paramName) && Array.isArray(param.enum)) {
      for (const value of param.enum) {
        if (typeof value !== 'string') continue
        addTool(value)
        // Compound selector values like `star_salmon` or `star_rsem` expose both engines.
        if (value.includes('_')) {
          for (const part of value.split('_')) addTool(part)
        }
      }
    }
    if (typeof param.assetKind === 'string') {
      const idxMatch = INDEX_ASSET_KIND_RE.exec(param.assetKind.trim())
      if (idxMatch?.[1]) addTool(idxMatch[1])
    }
  }

  for (const output of Object.values(manifest.outputs ?? {})) {
    const assetKind = output.sharedAsset?.kind
    if (typeof assetKind === 'string') {
      const idxMatch = INDEX_ASSET_KIND_RE.exec(assetKind.trim())
      if (idxMatch?.[1]) addTool(idxMatch[1])
    }
  }

  if (options?.wrapperDir || options?.componentDir) {
    extractNextflowSchemaTools([options.wrapperDir, options.componentDir], addTool)
  }

  return [...tools].slice(0, 32)
}
