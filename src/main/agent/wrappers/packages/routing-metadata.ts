/**
 * Pure, Zero-Runtime-Dependency Structured Routing Metadata Extraction & Inference.
 *
 * Shared by the standalone plain-Node registry builder (`scripts/packages/build-registry.ts`,
 * `src/main/agent/wrappers/packages/builder.ts`) and `CapabilityIndexStore` collectors so
 * published `index.json` and runtime index views use identical derivation rules without
 * pulling Electron/Bun/OMP dependencies into standalone Node bundles.
 */

import { parse as parseYaml } from 'yaml'

import type { WrapperPackageDependency, WrapperPackageKind } from './builder'

export type RoutingWrapperKind = 'module' | 'subworkflow' | 'workflow'

export const VALID_WRAPPER_KINDS = new Set<string>(['module', 'subworkflow', 'workflow'])

/**
 * Multi-token tool families that must not be split at the first hyphen when
 * deriving `familyId` / `primaryTool` from module IDs.
 */
export const COMPOUND_TOOL_FAMILIES = [
  'cellranger-arc',
  'cellranger-multi',
  'cellranger-atac',
  'ea-utils',
  'gatk4-spark',
  'picard-tools',
  'r-seurat',
  'r-deseq2',
  'r-edger'
] as const

function kindFromCategory(category?: string): RoutingWrapperKind | undefined {
  const cat = category?.trim().toLowerCase()
  if (cat === 'modules' || cat === 'module') return 'module'
  if (cat === 'subworkflows' || cat === 'subworkflow') return 'subworkflow'
  if (cat === 'workflows' || cat === 'workflow') return 'workflow'
  return undefined
}

function kindFromId(id: string): RoutingWrapperKind | undefined {
  const lowerId = id.trim().toLowerCase()
  if (/^(?:module[-_]|(?:[^/]+\/)?modules\/)/.test(lowerId)) return 'module'
  if (/^(?:subworkflow[-_]|(?:[^/]+\/)?subworkflows\/)/.test(lowerId)) return 'subworkflow'
  if (/^(?:workflow[-_]|(?:[^/]+\/)?workflows\/)/.test(lowerId)) return 'workflow'
  return undefined
}

/**
 * Resolves wrapperKind with fail-closed conflict detection (§3.2):
 * if explicit `wrapperKind`, `category`, and canonical `id` prefix disagree,
 * returns `undefined` so the caller excludes it from proactive recommendations
 * until verified by direct detail inspection.
 */
export function inferWrapperKind(input: {
  id: string
  category?: string
  wrapperKind?: unknown
}): RoutingWrapperKind | undefined {
  const explicitRaw = typeof input.wrapperKind === 'string' ? input.wrapperKind.trim() : ''
  // Unrecognized non-empty explicit wrapperKind -> fail-closed (§3.2)
  if (explicitRaw && !VALID_WRAPPER_KINDS.has(explicitRaw)) return undefined
  const explicitKind = explicitRaw ? (explicitRaw as RoutingWrapperKind) : undefined
  const catRaw = input.category?.trim()
  const catKind = kindFromCategory(catRaw)
  // Unrecognized non-empty category -> fail-closed
  if (catRaw && !catKind) return undefined
  const idKind = kindFromId(input.id)

  const candidates = [explicitKind, catKind, idKind].filter(
    (k): k is RoutingWrapperKind => k !== undefined
  )
  if (candidates.length === 0) return undefined
  const first = candidates[0]!
  if (candidates.some((k) => k !== first)) return undefined
  return first
}

export function extractIncludedToolsFromDependsOn(
  dependsOn: readonly { type?: unknown; id?: unknown }[],
  initialTools?: Iterable<string>
): string[] | undefined {
  const includedToolSet = new Set<string>(initialTools ?? [])
  for (const dep of dependsOn) {
    if (typeof dep.id !== 'string' || dep.id.startsWith('support-')) continue
    if (dep.type !== undefined && dep.type !== 'wrapper') continue
    if (dep.id.startsWith('module-')) {
      const modMeta = inferModuleFamilyAndOperation(dep.id, 'module')
      if (modMeta.primaryTool && includedToolSet.size < 32) {
        includedToolSet.add(modMeta.primaryTool)
      }
    }
  }
  return includedToolSet.size > 0 ? [...includedToolSet] : undefined
}

export function inferModuleFamilyAndOperation(
  id: string,
  wrapperKind: RoutingWrapperKind | undefined,
  tools?: readonly string[]
): { familyId?: string; primaryTool?: string; operation?: string } {
  if (wrapperKind !== 'module') return {}
  const body = id
    .trim()
    .toLowerCase()
    .replace(/^(?:(?:[^/]+\/)?modules\/|module-nf-core-|module-local-|module-)/, '')
  if (!body) return {}

  for (const compound of COMPOUND_TOOL_FAMILIES) {
    if (body === compound) return { familyId: compound, primaryTool: compound }
    if (body.startsWith(`${compound}-`)) {
      const op = body.slice(compound.length + 1)
      return { familyId: compound, primaryTool: compound, ...(op ? { operation: op } : {}) }
    }
  }

  if (tools && tools.length > 0) {
    const normalizedTools = tools
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.includes('-'))
      .sort((a, b) => b.length - a.length)
    for (const tool of normalizedTools) {
      if (body === tool) return { familyId: tool, primaryTool: tool }
      if (body.startsWith(`${tool}-`)) {
        const op = body.slice(tool.length + 1)
        return { familyId: tool, primaryTool: tool, ...(op ? { operation: op } : {}) }
      }
    }
  }

  const dashIndex = body.indexOf('-')
  if (dashIndex <= 0) return { familyId: body, primaryTool: body }
  const family = body.slice(0, dashIndex)
  const operation = body.slice(dashIndex + 1)
  return {
    familyId: family,
    primaryTool: family,
    ...(operation ? { operation } : {})
  }
}

export function inferSubworkflowStage(
  id: string,
  summary: string,
  steps: readonly string[]
): string | undefined {
  const hay = `${id} ${summary} ${steps.join(' ')}`.toLowerCase()
  if (/\b(?:fastp|trimgalore|cutadapt|trim)\b/.test(hay) && /\bfastqc\b/.test(hay)) return 'qc_trim'
  if (/\bfastqc\b/.test(hay) || /\bmultiqc\b/.test(hay)) return 'qc'
  if (
    /\bbam[-_](?:sort[-_])?stats\b/.test(hay) ||
    (/\bflagstat\b/.test(hay) && /\bidxstats\b/.test(hay))
  ) {
    return /(?:^|[-_/])sort(?:[-_/]|$)/.test(id) || steps.some((s) => /sort/.test(s))
      ? 'bam_sort_stats'
      : 'bam_stats'
  }
  if (/\b(?:markduplicates|markdup|dedup|umicollapse)\b/.test(hay)) return 'bam_dedup'
  if (/\b(?:bwa|bowtie2?|star|hisat2|minimap2|salmon|kallisto)\b/.test(hay))
    return 'alignment_quant'
  if (/\b(?:gatk|bcftools|freebayes|mutect|strelka|variant|vcf)\b/.test(hay))
    return 'variant_calling'
  if (/\b(?:macs2|peaks?|atac|chip)\b/.test(hay)) return 'peak_calling'
  return undefined
}

export function extractUseAvoidClauses(text: string): {
  useWhen?: string[]
  avoidWhen?: string[]
} {
  if (!text) return {}
  const useWhen: string[] = []
  const avoidWhen: string[] = []
  const useMatch = /\bUse (?:for|when)\b[:\s]+([^.\n]{4,220})/i.exec(text)
  if (useMatch?.[1]) useWhen.push(useMatch[1].trim())
  const avoidMatch = /\b(?:Do not|Don't|Never) use (?:for|when)\b[:\s]+([^.\n]{4,220})/i.exec(text)
  if (avoidMatch?.[1]) avoidWhen.push(avoidMatch[1].trim())
  return {
    ...(useWhen.length > 0 ? { useWhen } : {}),
    ...(avoidWhen.length > 0 ? { avoidWhen } : {})
  }
}

export interface ExtractedWrapperRoutingMetadata {
  wrapperKind?: RoutingWrapperKind
  familyId?: string
  primaryTool?: string
  operation?: string
  stage?: string
  requiredSteps?: string[]
  optionalSteps?: string[]
  includedTools?: string[]
  tools?: string[]
  tags?: string[]
  inputs?: string[]
  outputs?: string[]
}

const IGNORED_IO_NAMES = new Set([
  'meta',
  'meta2',
  'meta3',
  'versions',
  'multiqc_files',
  'outdir',
  'publish_dir_mode'
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanToken(raw: unknown, maxLen = 64): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('$') || trimmed.includes('\n')) return undefined
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen)
}

function addIoSlot(rawName: string, rawDescOrPattern: unknown, out: Set<string>, cap = 16): void {
  if (out.size >= cap) return
  const lowerName = rawName.trim().toLowerCase()
  if (
    !lowerName ||
    lowerName.startsWith('$') ||
    lowerName.startsWith('versions') ||
    IGNORED_IO_NAMES.has(lowerName)
  ) {
    return
  }
  if (/^[a-z][a-z0-9_-]{1,40}$/.test(lowerName)) {
    out.add(lowerName)
  }
  if (isRecord(rawDescOrPattern) && typeof rawDescOrPattern.pattern === 'string') {
    for (const m of rawDescOrPattern.pattern.toLowerCase().matchAll(/[a-z0-9]{2,12}/g)) {
      const tok = m[0]
      if (tok && tok !== 'yml' && tok !== 'yaml' && out.size < cap) out.add(tok)
    }
  }
}

function collectMetaIoEntries(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectMetaIoEntries(item, out)
    return
  }
  if (!isRecord(node)) return
  for (const [key, val] of Object.entries(node)) {
    addIoSlot(key, val, out)
    if (Array.isArray(val)) collectMetaIoEntries(val, out)
  }
}

function parseYamlObject(buf: Buffer | undefined): Record<string, unknown> | undefined {
  if (!buf) return undefined
  try {
    const parsed: unknown = parseYaml(buf.toString('utf8'))
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function collectMetaTools(tools: unknown, toolSet: Set<string>): void {
  if (!Array.isArray(tools)) return
  for (const toolEntry of tools) {
    if (typeof toolEntry === 'string') {
      const t = cleanToken(toolEntry, 48)?.toLowerCase()
      if (t && toolSet.size < 24) toolSet.add(t)
      continue
    }
    if (!isRecord(toolEntry)) continue
    for (const toolKey of Object.keys(toolEntry)) {
      const t = cleanToken(toolKey, 48)?.toLowerCase()
      if (t && t !== 'description' && t !== 'homepage' && toolSet.size < 24) toolSet.add(t)
    }
  }
}

function collectMetaYmlFields(
  metaYml: Record<string, unknown> | undefined,
  sets: {
    tagSet: Set<string>
    toolSet: Set<string>
    stepSet: Set<string>
    componentToolSet: Set<string>
    inputSet: Set<string>
    outputSet: Set<string>
  }
): void {
  if (!metaYml) return
  if (Array.isArray(metaYml.keywords)) {
    for (const kw of metaYml.keywords) {
      const cleaned = cleanToken(kw, 48)?.toLowerCase()
      if (cleaned && sets.tagSet.size < 24) sets.tagSet.add(cleaned)
    }
  }
  collectMetaTools(metaYml.tools, sets.toolSet)
  if (Array.isArray(metaYml.components)) {
    for (const comp of metaYml.components) {
      const c = cleanToken(comp, 96)?.toLowerCase().replace(/\//g, '-')
      if (c && sets.stepSet.size < 48) sets.stepSet.add(c)
      if (c && sets.componentToolSet.size < 48) sets.componentToolSet.add(c)
    }
  }
  collectMetaIoEntries(metaYml.input, sets.inputSet)
  collectMetaIoEntries(metaYml.output, sets.outputSet)
}

function collectWrapperYamlIo(
  wrapperYaml: Record<string, unknown> | undefined,
  inputSet: Set<string>,
  outputSet: Set<string>
): void {
  if (!wrapperYaml) return
  if (Array.isArray(wrapperYaml.params)) {
    for (const p of wrapperYaml.params) {
      if (!isRecord(p) || typeof p.name !== 'string') continue
      if (p.kind === 'output') addIoSlot(p.name, p, outputSet)
      else if (p.kind === 'input' || p.type === 'path' || p.type === 'file') {
        addIoSlot(p.name, p, inputSet)
      }
    }
  }
  if (Array.isArray(wrapperYaml.outputs)) {
    for (const o of wrapperYaml.outputs) {
      if (isRecord(o) && typeof o.name === 'string') addIoSlot(o.name, o, outputSet)
      else if (typeof o === 'string') addIoSlot(o, undefined, outputSet)
    }
  }
}

export function extractWrapperRoutingMetadata(params: {
  id: string
  summary: string
  kind: WrapperPackageKind
  root: string
  files: ReadonlyMap<string, Buffer>
  dependsOn: readonly WrapperPackageDependency[]
}): ExtractedWrapperRoutingMetadata {
  const { id, summary, kind, root, files, dependsOn } = params
  if (kind === 'support') return {}

  const wrapperYaml = parseYamlObject(files.get(`${root}/wrapper/wrapper.yaml`))
  const metaYml =
    parseYamlObject(files.get(`${root}/meta.yml`)) ??
    parseYamlObject(files.get(`${root}/meta.yaml`))

  const toolSet = new Set<string>()
  const tagSet = new Set<string>()
  const inputSet = new Set<string>()
  const outputSet = new Set<string>()
  const stepSet = new Set<string>()
  const optionalStepSet = new Set<string>()
  const componentToolSet = new Set<string>()

  collectMetaYmlFields(metaYml, {
    tagSet,
    toolSet,
    stepSet,
    componentToolSet,
    inputSet,
    outputSet
  })
  collectWrapperYamlIo(wrapperYaml, inputSet, outputSet)

  // Per §3.2: meta.yml components declare subworkflow steps; dependsOn establishes "includedTools" only.
  const combinedIncludedSeed = new Set<string>([...toolSet, ...componentToolSet])
  const includedTools =
    kind === 'subworkflow' || kind === 'workflow'
      ? extractIncludedToolsFromDependsOn(dependsOn, combinedIncludedSeed)
      : undefined
  const addYamlSteps = (raw: unknown, max: number, target: Set<string>): void => {
    if (!Array.isArray(raw)) return
    for (const s of raw.slice(0, max)) {
      if (typeof s === 'string' && s.trim()) target.add(s.trim())
    }
  }
  addYamlSteps(wrapperYaml?.requiredSteps, 48, stepSet)
  addYamlSteps(wrapperYaml?.optionalSteps, 32, optionalStepSet)

  const tools = toolSet.size > 0 ? [...toolSet] : undefined
  const moduleMeta = kind === 'module' ? inferModuleFamilyAndOperation(id, 'module', tools) : {}
  if (moduleMeta.primaryTool && !toolSet.has(moduleMeta.primaryTool)) {
    toolSet.add(moduleMeta.primaryTool)
  }
  const finalTools = toolSet.size > 0 ? [...toolSet] : undefined
  const requiredSteps =
    (kind === 'subworkflow' || kind === 'workflow') && stepSet.size > 0 ? [...stepSet] : undefined
  const optionalSteps =
    (kind === 'subworkflow' || kind === 'workflow') && optionalStepSet.size > 0
      ? [...optionalStepSet]
      : undefined
  const stage =
    kind === 'subworkflow'
      ? inferSubworkflowStage(id, summary, requiredSteps ?? includedTools ?? [])
      : undefined

  return {
    wrapperKind: kind,
    ...(moduleMeta.familyId ? { familyId: moduleMeta.familyId } : {}),
    ...(moduleMeta.primaryTool ? { primaryTool: moduleMeta.primaryTool } : {}),
    ...(moduleMeta.operation ? { operation: moduleMeta.operation } : {}),
    ...(stage ? { stage } : {}),
    ...(requiredSteps ? { requiredSteps } : {}),
    ...(optionalSteps ? { optionalSteps } : {}),
    ...(includedTools ? { includedTools } : {}),
    ...(finalTools ? { tools: finalTools } : {}),
    ...(tagSet.size > 0 ? { tags: [...tagSet] } : {}),
    ...(inputSet.size > 0 ? { inputs: [...inputSet] } : {}),
    ...(outputSet.size > 0 ? { outputs: [...outputSet] } : {})
  }
}
