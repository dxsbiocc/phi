import type {
  PhiWebsiteCatalogResult,
  PhiWrapperCatalogDetail,
  PhiWrapperCatalogGroup,
  PhiWrapperCatalogTool,
  PhiWrapperGroupsPage,
  PhiWrapperGroupsQuery,
  PhiWrapperToolsPage,
  PhiWrapperToolsQuery
} from '../../../../../shared/phiWebsiteCatalogTypes'
import type { ResourceIconRef } from '../../../../../shared/resourceIconTypes'
import {
  LEADING_NUMBER_WORDS,
  canonicalWrapperSlugKey,
  normalizeWrapperPackageSlug,
  wrapperFamilyName
} from '../../../../../shared/wrapperPackageNames'
export { canonicalWrapperSlugKey }
import type { WrapperCompositionManifest } from '../../../../../shared/wrapperCompositionManifestTypes'
import type { CatalogBrowseGroup } from '../../../components/catalog/CatalogBrowseLayout'
import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
import { stripCaseInsensitiveSpacePrefix } from './wrapperFamily'
import type { WrapperFlowGraph } from './wrapperFlow'
import { buildWrapperParamsFlowGraph } from './wrapperFlow'
import { parseWrapperNextflowDag } from './wrapperNextflowDag'
import { wrapperChoiceIcon, type WrapperCatalogChoice } from './wrapperCatalog'
import { wrapperCopy } from './wrapperCopy'
import { parseWrapperCompositionId } from './wrapperView'

export interface OfficialWrapperCatalogApi {
  listOfficialWrapperGroups?: (
    query: PhiWrapperGroupsQuery
  ) => Promise<PhiWebsiteCatalogResult<PhiWrapperGroupsPage>>
  listOfficialWrapperTools?: (
    query: PhiWrapperToolsQuery
  ) => Promise<PhiWebsiteCatalogResult<PhiWrapperToolsPage>>
  getOfficialWrapperDetail?: (
    id: string
  ) => Promise<PhiWebsiteCatalogResult<PhiWrapperCatalogDetail>>
}

export type OfficialWrapperLoad<T> = { source: 'official'; data: T } | { source: 'fallback' }

/** The website client accepts at most 100 items per page; larger suites read further pages. */
export const OFFICIAL_WRAPPER_SUITE_PAGE_SIZE = 100

async function loadOfficial<T>(
  request: (() => Promise<PhiWebsiteCatalogResult<T>>) | undefined
): Promise<OfficialWrapperLoad<T>> {
  if (!request) return { source: 'fallback' } as const
  try {
    const result = await request()
    return result.status === 'available'
      ? ({ source: 'official', data: result.data } as const)
      : ({ source: 'fallback' } as const)
  } catch {
    return { source: 'fallback' } as const
  }
}

export function loadOfficialWrapperGroups(
  api: OfficialWrapperCatalogApi,
  query: PhiWrapperGroupsQuery
): Promise<OfficialWrapperLoad<PhiWrapperGroupsPage>> {
  return loadOfficial(
    api.listOfficialWrapperGroups ? () => api.listOfficialWrapperGroups!(query) : undefined
  )
}

export function loadOfficialWrapperTools(
  api: OfficialWrapperCatalogApi,
  query: PhiWrapperToolsQuery
): Promise<OfficialWrapperLoad<PhiWrapperToolsPage>> {
  return loadOfficial(
    api.listOfficialWrapperTools ? () => api.listOfficialWrapperTools!(query) : undefined
  )
}

export function loadOfficialWrapperDetail(
  api: OfficialWrapperCatalogApi,
  id: string
): Promise<OfficialWrapperLoad<PhiWrapperCatalogDetail>> {
  return loadOfficial(
    api.getOfficialWrapperDetail ? () => api.getOfficialWrapperDetail!(id) : undefined
  )
}

/** The split view lists every tool in a suite, so follow the service's pages when it has more. */
export async function loadOfficialWrapperSuiteTools(
  api: OfficialWrapperCatalogApi,
  suite: string
): Promise<OfficialWrapperLoad<PhiWrapperCatalogTool[]>> {
  const first = await loadOfficialWrapperTools(
    api,
    officialWrapperToolsQuery(suite, '', 0, OFFICIAL_WRAPPER_SUITE_PAGE_SIZE)
  )
  if (first.source === 'fallback') return first
  const tools = [...first.data.items]
  const pageCount = Math.max(1, first.data.pageCount)
  for (let page = 1; page < pageCount; page += 1) {
    const next = await loadOfficialWrapperTools(
      api,
      officialWrapperToolsQuery(suite, '', page, OFFICIAL_WRAPPER_SUITE_PAGE_SIZE)
    )
    if (next.source === 'fallback') return next
    tools.push(...next.data.items)
  }
  return { source: 'official', data: tools }
}

export function officialWrapperDefaultToolId(
  tools: readonly Pick<PhiWrapperCatalogTool, 'id'>[],
  current?: string
): string | undefined {
  return current && tools.some((tool) => tool.id === current) ? current : tools[0]?.id
}

/** Short list labels drop the redundant suite prefix ("SAMtools sort" → "sort"). */
export function officialWrapperToolShortName(suite: string, name: string): string {
  return stripCaseInsensitiveSpacePrefix(suite, name)
}

interface CachedOfficialToolCorpus {
  readonly snapshot: readonly PhiWrapperCatalogTool[]
  readonly corpus: BigramPostingCorpus<PhiWrapperCatalogTool>
}

const OFFICIAL_TOOL_CORPUS_CACHE = new WeakMap<
  readonly PhiWrapperCatalogTool[],
  CachedOfficialToolCorpus
>()

function sameOfficialToolRefs(
  left: readonly PhiWrapperCatalogTool[],
  right: readonly PhiWrapperCatalogTool[]
): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

export function filterOfficialWrapperTools(
  tools: readonly PhiWrapperCatalogTool[],
  query: string
): PhiWrapperCatalogTool[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...tools]
  let corpus: BigramPostingCorpus<PhiWrapperCatalogTool>
  const hit = OFFICIAL_TOOL_CORPUS_CACHE.get(tools)
  if (hit && sameOfficialToolRefs(hit.snapshot, tools)) {
    corpus = hit.corpus
  } else {
    corpus = buildBigramPostingCorpus(tools, (tool) =>
      `${tool.name}\n${tool.id}\n${tool.summary ?? ''}`.toLowerCase()
    )
    OFFICIAL_TOOL_CORPUS_CACHE.set(tools, {
      snapshot: tools.slice(),
      corpus
    })
  }
  return queryBigramPostingCorpus(corpus, needle)
}

export function officialWrapperGroupsQuery(
  query: string,
  categoryId: string,
  page: number,
  pageSize: number
): PhiWrapperGroupsQuery {
  const normalized = query.trim()
  return {
    ...(normalized ? { q: normalized } : {}),
    ...(categoryId === 'all' ? {} : { category: categoryId }),
    page: page + 1,
    pageSize
  }
}

export function officialWrapperToolsQuery(
  suite: string,
  query: string,
  page: number,
  pageSize: number
): PhiWrapperToolsQuery {
  const normalized = query.trim()
  return {
    group: suite,
    ...(normalized ? { q: normalized } : {}),
    page: page + 1,
    pageSize
  }
}

/** Category ids and labels are service data. Only the synthetic "all" entry is localized here. */
export function officialWrapperCategoryGroups(
  page: Pick<PhiWrapperGroupsPage, 'categories' | 'total'>
): CatalogBrowseGroup[] {
  return [
    { id: 'all', label: wrapperCopy.allWrapperGroups, count: page.total },
    ...page.categories.map((category) => ({
      id: category.id,
      label: category.label,
      count: category.count
    }))
  ]
}

const PACKAGE_KIND_BY_TIER: Readonly<Record<string, string>> = {
  modules: 'module',
  subworkflows: 'subworkflow',
  workflows: 'workflow'
}

const CONVENTIONAL_WRAPPER_PACKAGE_ID = /^(module|subworkflow|workflow)-(nf-core|local)-(.+)$/

function safeWrapperTreeSegment(segment: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(segment)
}

function formatWrapperPackageId(kind: string, provider: string, names: readonly string[]): string {
  return `${kind}-${provider}-${names.join('-')}`
    .toLowerCase()
    .replace(/_/g, '-')
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

/**
 * Signed wrapper registries derive module and subworkflow package ids from their source directory
 * (`resources/wrappers/<tier>/<provider>/<dir>/wrapper`), which may keep leading digits (`3d-dna`)
 * even when `wrapper.yaml` spells them out (`local/modules/three-d-dna`).
 *
 * When `expectedToolId` (`<provider>/<tier>/<name...>`) is supplied, the path's tier, provider,
 * and canonicalized name slug must match `expectedToolId` so a mismatched path cannot redirect
 * installation to a different provider or package.
 */
export function officialWrapperRegistryIdFromPath(
  path: string | undefined,
  expectedToolId?: string
): string | undefined {
  if (!path) return undefined
  const treeRoot = /^resources\/wrappers\/(.+)\/wrapper$/.exec(path.trim())?.[1]
  if (!treeRoot) return undefined
  const segments = treeRoot.split('/')
  if (segments.length < 2 || !segments.every(safeWrapperTreeSegment)) return undefined
  const [tier, ...rest] = segments
  const kind = PACKAGE_KIND_BY_TIER[tier ?? '']
  if (!kind || rest.length === 0) return undefined

  let expectedProvider: string | undefined
  let expectedTier: string | undefined
  let expectedCanonicalKey: string | undefined
  if (expectedToolId && expectedToolId.includes('/')) {
    const [rawProvider, rawTier, ...rawNames] = expectedToolId.split('/')
    if (!rawProvider || !rawTier || rawNames.length === 0) return undefined
    expectedProvider = normalizeWrapperPackageSlug(rawProvider)
    expectedTier = rawTier
    expectedCanonicalKey = canonicalWrapperSlugKey(rawNames.join('-'))
    if (tier !== expectedTier) return undefined
  } else if (expectedToolId) {
    expectedProvider = normalizeWrapperPackageSlug(expectedToolId)
  }

  if (tier === 'workflows') {
    const firstNormalized = normalizeWrapperPackageSlug(rest[0] ?? '')
    const hasProviderPrefix =
      rest.length >= 2 &&
      (expectedProvider
        ? firstNormalized === expectedProvider
        : rest[0] === 'nf-core' || rest[0] === 'local')
    if (hasProviderPrefix) {
      const pathProvider = firstNormalized
      const pathNames = rest.slice(1)
      if (expectedProvider && pathProvider !== expectedProvider) return undefined
      if (
        expectedCanonicalKey &&
        canonicalWrapperSlugKey(pathNames.join('-')) !== expectedCanonicalKey
      ) {
        return undefined
      }
      return formatWrapperPackageId(kind, pathProvider, pathNames)
    }
    if (!expectedProvider) return undefined
    if (expectedCanonicalKey && canonicalWrapperSlugKey(rest.join('-')) !== expectedCanonicalKey) {
      return undefined
    }
    return formatWrapperPackageId(kind, expectedProvider, rest)
  }

  const [rawPathProvider, ...names] = rest
  if (!rawPathProvider || names.length === 0) return undefined
  const pathProvider = normalizeWrapperPackageSlug(rawPathProvider)
  if (expectedProvider && pathProvider !== expectedProvider) return undefined
  if (expectedCanonicalKey && canonicalWrapperSlugKey(names.join('-')) !== expectedCanonicalKey) {
    return undefined
  }
  return formatWrapperPackageId(kind, pathProvider, names)
}

/** Website wrapper ids are canonical paths; registry ids use the package-manager convention. */
export function officialWrapperRegistryId(id: string): string {
  const [provider, tier, ...name] = id.split('/')
  const kind = PACKAGE_KIND_BY_TIER[tier ?? '']
  if (!provider || !kind || name.length === 0) return id
  return formatWrapperPackageId(kind, provider, name)
}

export interface OfficialWrapperToolChoice {
  tool: PhiWrapperCatalogTool
  choice: WrapperCatalogChoice
}

interface ChoiceIdentity {
  kind: string
  provider: string
  slugs: string[]
  canonicalKeys: string[]
}

const choiceIdentityCache = new WeakMap<
  WrapperCatalogChoice,
  { id: string; cachedId: string | undefined; identity: ChoiceIdentity | undefined }
>()

function computeChoiceIdentity(choice: WrapperCatalogChoice): ChoiceIdentity | undefined {
  let kind: string | undefined
  let provider: string | undefined
  const slugs: string[] = []
  const idMatch = CONVENTIONAL_WRAPPER_PACKAGE_ID.exec(choice.id)
  if (idMatch) {
    kind = idMatch[1]!
    provider = idMatch[2]!
    slugs.push(normalizeWrapperPackageSlug(idMatch[3]!))
  }
  if (choice.cached?.id) {
    const parsed = parseWrapperCompositionId(choice.cached.id)
    const cachedKind = PACKAGE_KIND_BY_TIER[parsed.tier]
    if (cachedKind && parsed.provider && parsed.name) {
      kind ??= cachedKind
      provider ??= normalizeWrapperPackageSlug(parsed.provider)
      const cachedSlug = normalizeWrapperPackageSlug(parsed.name)
      if (cachedSlug && !slugs.includes(cachedSlug)) slugs.push(cachedSlug)
    }
  }
  if (!kind || !provider || slugs.length === 0) return undefined
  const canonicalKeys = [...new Set(slugs.map(canonicalWrapperSlugKey).filter(Boolean))]
  return { kind, provider, slugs, canonicalKeys }
}

function parseChoiceIdentity(choice: WrapperCatalogChoice): ChoiceIdentity | undefined {
  const cachedId = choice.cached?.id
  const hit = choiceIdentityCache.get(choice)
  if (hit && hit.id === choice.id && hit.cachedId === cachedId) {
    return hit.identity
  }
  const identity = computeChoiceIdentity(choice)
  choiceIdentityCache.set(choice, { id: choice.id, cachedId, identity })
  return identity
}

function parseToolIdentity(tool: Pick<PhiWrapperCatalogTool, 'id' | 'path'>):
  | {
      kind: string
      provider: string
      canonicalKey: string
      familyRegistryId?: string
    }
  | undefined {
  const [rawProvider, tier, ...name] = tool.id.split('/')
  const kind = PACKAGE_KIND_BY_TIER[tier ?? '']
  if (!rawProvider || !kind || name.length === 0) return undefined
  const provider = normalizeWrapperPackageSlug(rawProvider)
  const canonicalKey = canonicalWrapperSlugKey(name.join('-'))
  if (!provider || !canonicalKey) return undefined
  const familyRegistryId =
    tier === 'subworkflows' && name.length > 1
      ? formatWrapperPackageId(kind, provider, name.slice(0, 1))
      : undefined
  return { kind, provider, canonicalKey, familyRegistryId }
}

interface IndexedRegistryChoice {
  idx: number
  choice: WrapperCatalogChoice
  identity: ChoiceIdentity
}

interface RegistryChoiceIndex {
  length: number
  first: WrapperCatalogChoice | undefined
  last: WrapperCatalogChoice | undefined
  byId: Map<string, WrapperCatalogChoice>
  byCanonicalIdentity: Map<string, WrapperCatalogChoice | null>
  byFirstSegment: Map<string, IndexedRegistryChoice[]>
}

const EMPTY_INDEXED_CHOICES: readonly IndexedRegistryChoice[] = []
const registryChoiceIndexCache = new WeakMap<readonly WrapperCatalogChoice[], RegistryChoiceIndex>()

function firstHyphenSegment(value: string): string {
  const dash = value.indexOf('-')
  return dash === -1 ? value : value.slice(0, dash)
}

function buildRegistryChoiceIndex(
  registryChoices: readonly WrapperCatalogChoice[]
): RegistryChoiceIndex {
  const byId = new Map<string, WrapperCatalogChoice>()
  const byCanonicalIdentity = new Map<string, WrapperCatalogChoice | null>()
  const byFirstSegment = new Map<string, IndexedRegistryChoice[]>()
  for (let idx = 0; idx < registryChoices.length; idx += 1) {
    const choice = registryChoices[idx]!
    byId.set(choice.id, choice)
    const identity = parseChoiceIdentity(choice)
    if (!identity) continue
    for (let k = 0; k < identity.canonicalKeys.length; k += 1) {
      const composite = `${identity.kind}:${identity.provider}:${identity.canonicalKeys[k]!}`
      byCanonicalIdentity.set(composite, byCanonicalIdentity.has(composite) ? null : choice)
    }
    const entry: IndexedRegistryChoice = { idx, choice, identity }
    const seenSegments = new Set<string>()
    for (let s = 0; s < identity.slugs.length; s += 1) {
      seenSegments.add(firstHyphenSegment(identity.slugs[s]!))
    }
    for (let k = 0; k < identity.canonicalKeys.length; k += 1) {
      seenSegments.add(firstHyphenSegment(identity.canonicalKeys[k]!))
    }
    for (const seg of seenSegments) {
      const bucket = byFirstSegment.get(seg)
      if (bucket) bucket.push(entry)
      else byFirstSegment.set(seg, [entry])
    }
  }
  return {
    length: registryChoices.length,
    first: registryChoices[0],
    last: registryChoices[registryChoices.length - 1],
    byId,
    byCanonicalIdentity,
    byFirstSegment
  }
}

function getRegistryChoiceIndex(
  registryChoices: readonly WrapperCatalogChoice[]
): RegistryChoiceIndex {
  const cached = registryChoiceIndexCache.get(registryChoices)
  if (
    cached &&
    cached.length === registryChoices.length &&
    cached.first === registryChoices[0] &&
    cached.last === registryChoices[registryChoices.length - 1]
  ) {
    return cached
  }
  const index = buildRegistryChoiceIndex(registryChoices)
  registryChoiceIndexCache.set(registryChoices, index)
  return index
}

/**
 * Browse metadata supplies presentation only. Registry/install state is copied exclusively from
 * the matching PackageRegistryEntryView-backed choice.
 */
export function officialWrapperToolChoices(
  tools: readonly PhiWrapperCatalogTool[],
  registryChoices: readonly WrapperCatalogChoice[]
): OfficialWrapperToolChoice[] {
  const { byId, byCanonicalIdentity } = getRegistryChoiceIndex(registryChoices)

  return tools.map((tool) => {
    const pathRegistryId = officialWrapperRegistryIdFromPath(tool.path, tool.id)
    const idRegistryId = officialWrapperRegistryId(tool.id)
    const toolIdentity = parseToolIdentity(tool)
    const canonicalMatch = toolIdentity
      ? (byCanonicalIdentity.get(
          `${toolIdentity.kind}:${toolIdentity.provider}:${toolIdentity.canonicalKey}`
        ) ?? undefined)
      : undefined
    const familyMatch = toolIdentity?.familyRegistryId
      ? byId.get(toolIdentity.familyRegistryId)
      : undefined
    const registryChoice =
      (pathRegistryId ? byId.get(pathRegistryId) : undefined) ??
      byId.get(idRegistryId) ??
      canonicalMatch ??
      familyMatch
    const resolvedId = registryChoice?.id ?? pathRegistryId ?? idRegistryId
    return {
      tool,
      choice: {
        ...(registryChoice ?? {
          id: resolvedId,
          installed: false,
          selected: false,
          enabled: false
        }),
        id: resolvedId,
        title: tool.name,
        summary: tool.summary ?? '',
        metadata: tool.source,
        category: tool.categoryLabel,
        version: tool.version
      }
    }
  })
}

export function officialWrapperDetailManifest(
  detail: PhiWrapperCatalogDetail
): WrapperCompositionManifest {
  return {
    id: detail.id,
    name: detail.name,
    summary: detail.summary ?? '',
    params: Object.fromEntries(
      detail.inputs.map((param) => [
        param.name,
        {
          kind: param.kind === 'option' ? ('option' as const) : ('input' as const),
          type: param.type ?? param.kind ?? 'value',
          required: param.required ?? false,
          ...(param.description ? { description: param.description } : {})
        }
      ])
    ),
    outputs: Object.fromEntries(
      detail.outputs.map((output) => [
        output.name,
        {
          type: output.type ?? output.kind ?? 'value',
          path: output.name,
          primary: false
        }
      ])
    )
  }
}

export function officialWrapperDetailGraph(detail: PhiWrapperCatalogDetail): WrapperFlowGraph {
  const tier = parseWrapperCompositionId(detail.id).tier || detail.category
  if ((tier === 'workflows' || tier === 'subworkflows') && detail.dag) {
    const parsed = parseWrapperNextflowDag(detail.dag)
    if (parsed) return parsed
  }
  const declaredInputs = detail.inputs.filter((param) => param.kind === 'input')
  const nonOutputInputs =
    declaredInputs.length > 0
      ? declaredInputs
      : detail.inputs.filter((param) => param.kind !== 'output' && param.kind !== 'option')
  const inputLabels =
    nonOutputInputs.length > 0
      ? nonOutputInputs.map((param) => param.name)
      : detail.structure.inputs
  return buildWrapperParamsFlowGraph({
    name: detail.structure.process || detail.name,
    inputLabels,
    outputLabels: detail.structure.outputs
  })
}

export function officialWrapperGroupRowDetails(group: PhiWrapperCatalogGroup): string {
  return wrapperCopy.toolCount(group.count)
}

function normalizeDisplaySuiteTitle(suite: string): string {
  return suite.replace(/^(two|three|four)-(d)(?=-|$)/i, (_, word: string, dim: string) => {
    const digit = LEADING_NUMBER_WORDS[word.toLowerCase()] ?? word
    return `${digit}${dim.toLowerCase()}`
  })
}

/**
 * Canonical display title for a catalog group row. Multi-tool suites keep `group.suite`;
 * single-tool groups display the canonical package family name when `group.suite` is a truncated
 * prefix (e.g. `reference` → `reference-genome-fetch`) or a spelled-out leading-digit slug
 * (`three-d-dna` → `3d-dna`) so Discover matches the Wrappers sidebar.
 */
export function officialWrapperGroupTitle(
  group: Pick<PhiWrapperCatalogGroup, 'suite' | 'count'>,
  choices?: readonly OfficialWrapperToolChoice[]
): string {
  if (group.count === 1 && choices?.length === 1) {
    const family = wrapperFamilyName(choices[0]!.choice.id)
    if (family && family !== choices[0]!.choice.id) {
      const suiteSlug = normalizeWrapperPackageSlug(group.suite)
      if (
        !suiteSlug ||
        family === suiteSlug ||
        family.startsWith(`${suiteSlug}-`) ||
        canonicalWrapperSlugKey(family) === canonicalWrapperSlugKey(suiteSlug)
      ) {
        return family
      }
    }
  }
  return normalizeDisplaySuiteTitle(group.suite)
}

function syntheticGroupToolChoice(
  group: PhiWrapperCatalogGroup,
  choice: WrapperCatalogChoice
): OfficialWrapperToolChoice {
  return {
    tool: {
      id: choice.cached?.id ?? choice.id,
      name: choice.title,
      summary: choice.summary,
      category: group.category,
      categoryLabel: group.categoryLabel,
      path: '',
      version: choice.version ?? choice.registryEntry?.version ?? '',
      source: choice.metadata,
      suite: group.suite
    },
    choice
  }
}

export interface OfficialWrapperGroupResolution {
  choices?: OfficialWrapperToolChoice[]
  authoritative: boolean
}

function groupAllowedKinds(group: PhiWrapperCatalogGroup): ReadonlySet<string> {
  const categoryKeys = Object.keys(group.categories)
  const tiers = categoryKeys.length > 0 ? categoryKeys : group.category ? [group.category] : []
  return new Set(
    tiers.map((tier) => PACKAGE_KIND_BY_TIER[tier]).filter((kind): kind is string => Boolean(kind))
  )
}

function groupSuiteTarget(suite: string): {
  provider?: string
  slug: string
  canonicalKey: string
} {
  if (!suite.includes('/')) {
    const slug = normalizeWrapperPackageSlug(suite)
    return { slug, canonicalKey: canonicalWrapperSlugKey(slug) }
  }
  const [rawProvider, ...rawRest] = suite.split('/')
  const slug = normalizeWrapperPackageSlug(rawRest.join('-'))
  return {
    provider: normalizeWrapperPackageSlug(rawProvider ?? ''),
    slug,
    canonicalKey: canonicalWrapperSlugKey(slug)
  }
}

function mergeIndexedChoices(
  left: readonly IndexedRegistryChoice[],
  right: readonly IndexedRegistryChoice[]
): readonly IndexedRegistryChoice[] {
  if (left.length === 0) return right
  if (right.length === 0) return left
  const merged: IndexedRegistryChoice[] = []
  let i = 0
  let j = 0
  while (i < left.length && j < right.length) {
    const a = left[i]!
    const b = right[j]!
    if (a.idx < b.idx) {
      merged.push(a)
      i += 1
    } else if (b.idx < a.idx) {
      merged.push(b)
      j += 1
    } else {
      merged.push(a)
      i += 1
      j += 1
    }
  }
  while (i < left.length) merged.push(left[i++]!)
  while (j < right.length) merged.push(right[j++]!)
  return merged
}

function candidatesForGroupTarget(
  index: RegistryChoiceIndex,
  target: { slug: string; canonicalKey: string }
): readonly IndexedRegistryChoice[] {
  const segA = firstHyphenSegment(target.slug)
  const segB = target.canonicalKey ? firstHyphenSegment(target.canonicalKey) : ''
  const listA = index.byFirstSegment.get(segA) ?? EMPTY_INDEXED_CHOICES
  if (!segB || segB === segA) return listA
  return mergeIndexedChoices(listA, index.byFirstSegment.get(segB) ?? EMPTY_INDEXED_CHOICES)
}

function matchRegistryChoicesToGroup(
  registryChoices: readonly WrapperCatalogChoice[],
  allowedKinds: ReadonlySet<string>,
  target: { provider?: string; slug: string; canonicalKey: string }
): { exact: WrapperCatalogChoice[]; prefix: WrapperCatalogChoice[] } {
  const exact: WrapperCatalogChoice[] = []
  const prefix: WrapperCatalogChoice[] = []
  const candidates = candidatesForGroupTarget(getRegistryChoiceIndex(registryChoices), target)
  if (candidates.length === 0) return { exact, prefix }
  const slugPrefix = `${target.slug}-`
  const canonicalPrefix = target.canonicalKey ? `${target.canonicalKey}-` : ''
  for (let i = 0; i < candidates.length; i += 1) {
    const { choice, identity } = candidates[i]!
    if (allowedKinds.size > 0 && !allowedKinds.has(identity.kind)) continue
    if (target.provider && identity.provider !== target.provider) continue
    const isExact =
      identity.slugs.includes(target.slug) ||
      (Boolean(target.canonicalKey) && identity.canonicalKeys.includes(target.canonicalKey))
    const isPrefix =
      !isExact &&
      (identity.slugs.some((slug) => slug.startsWith(slugPrefix)) ||
        (canonicalPrefix.length > 0 &&
          identity.canonicalKeys.some((key) => key.startsWith(canonicalPrefix))))
    if (isExact) {
      exact.push(choice)
      prefix.push(choice)
    } else if (isPrefix) {
      prefix.push(choice)
    }
  }
  return { exact, prefix }
}

/**
 * Resolves a group row's installable tool choices from cached suite tools when available, or
 * synchronously from the loaded package registry when the slug match is unambiguous.
 */
export function officialWrapperGroupChoices(
  group: PhiWrapperCatalogGroup,
  registryChoices: readonly WrapperCatalogChoice[],
  cachedTools?: readonly PhiWrapperCatalogTool[]
): OfficialWrapperGroupResolution {
  if (cachedTools) {
    return {
      choices: officialWrapperToolChoices(cachedTools, registryChoices),
      authoritative: true
    }
  }
  const target = groupSuiteTarget(group.suite)
  if (registryChoices.length === 0 || group.count <= 0 || !target.slug) {
    return { choices: undefined, authoritative: false }
  }
  const { exact, prefix } = matchRegistryChoicesToGroup(
    registryChoices,
    groupAllowedKinds(group),
    target
  )
  if (group.count === 1 && exact.length === 1) {
    return { choices: [syntheticGroupToolChoice(group, exact[0]!)], authoritative: true }
  }
  if (prefix.length === group.count) {
    return {
      choices: prefix.map((choice) => syntheticGroupToolChoice(group, choice)),
      authoritative: false
    }
  }
  return { choices: undefined, authoritative: false }
}

export function officialWrapperGroupIcon(
  choices: readonly OfficialWrapperToolChoice[] | undefined
): ResourceIconRef | undefined {
  return choices
    ?.map(({ choice }) => wrapperChoiceIcon(choice))
    .find((icon): icon is ResourceIconRef => Boolean(icon))
}

export function shouldResetOfficialWrapperCatalog({
  open,
  wasOpen,
  resetEpoch,
  lastResetEpoch
}: {
  open: boolean
  wasOpen: boolean
  resetEpoch: number
  lastResetEpoch: number
}): boolean {
  return (!wasOpen && open) || resetEpoch !== lastResetEpoch
}
