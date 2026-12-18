/**
 * Deterministic, byte-stable renderer for the unified L0 `<phi_capabilities>`
 * view shared by local (in-process) and remote (SSH RPC) sessions.
 *
 * Pure module inside `phi-extension/lib` so it stays free of Node/Electron/SDK
 * dependencies and obeys the kernel boundary contract.
 */

import { sanitizeCapabilityMetadataText } from './capability-discovery-types'
import { stableCompare } from './capability-text-utils'
import { isCapabilityCompatibleWithProfile, type ExecutionProfile } from './execution-profile'

export const DIRECT_NATIVE_MCP_THRESHOLD = 24
export const MAX_ACTIVE_NATIVE_MCP = 32
export const MAX_INLINE_WRAPPERS = 40
export const MAX_CAPABILITY_SUMMARY_CHARS = 80
export const MAX_GROUPED_SUMMARY_CHARS = 65
/** Tight UTF-8 byte budget for grouped `<phi_capabilities>` before folding installable sections. */
export const MAX_GROUPED_L0_CHARS = 4500

function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4
      i += 1
    } else bytes += 3
  }
  return bytes
}
export const CAPABILITY_ACTIVATE_TOOL_NAME = 'capability_activate'

export interface CapabilityMcpToolSummary {
  /** Full wire tool name (e.g. `mcp__pubmed_search_articles` or `mcp__pubmed__search_articles`). */
  readonly name: string
  /** Whether the tool is currently exposed as a top-level native tool. */
  readonly active: boolean
  /** Explicit MCP server name (when known from `mcpServerName` or `label`). */
  readonly server?: string
  /** Explicit MCP short tool name (when known from `mcpToolName` or `label`). */
  readonly tool?: string
  /** Optional server-level summary for grouped L0 rendering. */
  readonly serverSummary?: string
  /** Explicit execution locality (e.g. `desktop_host_bound` for stdio vs `desktop_remote_safe`). */
  readonly executionLocality?: string
}

export interface CapabilityWrapperSummary {
  readonly id: string
  readonly title?: string
  readonly summary?: string
  readonly wrapperKind?: 'module' | 'subworkflow' | 'workflow'
  readonly platforms?: readonly string[]
  readonly executionLocality?: string
  readonly tools?: readonly string[]
}

export interface CapabilitySkillSummary {
  readonly name: string
  readonly description?: string
  readonly filePath?: string
  readonly hide?: boolean
  readonly attachTo?: readonly string[]
  readonly platforms?: readonly string[]
}

export interface CapabilitySpecialistSummary {
  readonly name: string
  readonly description?: string
  readonly delegation?: string
  readonly platforms?: readonly string[]
}

export interface CapabilityCatalogSummaryItem {
  readonly id: string
  readonly name?: string
  readonly summary?: string
  readonly entry?: string
  readonly platforms?: readonly string[]
  readonly executionLocality?: string
  readonly authRequired?: boolean
}

export interface CapabilitiesBlockInput {
  readonly mcpTools?: readonly CapabilityMcpToolSummary[]
  readonly unavailableMcpServers?: readonly string[]
  readonly wrappers?: readonly CapabilityWrapperSummary[]
  readonly skills?: readonly CapabilitySkillSummary[]
  readonly specialists?: readonly CapabilitySpecialistSummary[]
  readonly maxInlineWrappers?: number
}

export interface GroupedCapabilitiesBlockInput {
  readonly executionProfile?: Pick<
    ExecutionProfile,
    'platform' | 'hostKind' | 'wrapperSupported' | 'activeTools'
  >
  readonly installedPlugins?: readonly CapabilitySpecialistSummary[]
  readonly installablePlugins?: readonly CapabilityCatalogSummaryItem[]
  readonly installedSkills?: readonly CapabilitySkillSummary[]
  readonly installableSkills?: readonly CapabilityCatalogSummaryItem[]
  readonly mcpTools?: readonly CapabilityMcpToolSummary[]
  readonly mcpServerSummaries?: Readonly<Record<string, string>>
  readonly unavailableMcpServers?: readonly string[]
  readonly installableMcp?: readonly CapabilityCatalogSummaryItem[]
  readonly installedWorkflows?: readonly CapabilityWrapperSummary[]
  readonly installableWorkflows?: readonly CapabilityCatalogSummaryItem[]
  readonly maxChars?: number
}

export interface ProjectableCatalogPackage {
  readonly type: string
  readonly id: string
  readonly title?: string
  readonly summary?: string
  readonly entry?: string
  readonly category?: string
  readonly wrapperKind?: string
  readonly installed?: boolean
  readonly platforms?: readonly string[]
  readonly executionLocality?: string
  readonly authRequired?: boolean
}

export function projectCatalogPackagesForGroupedBlock(
  catalogPackages: readonly ProjectableCatalogPackage[] | undefined
): Pick<
  GroupedCapabilitiesBlockInput,
  | 'installablePlugins'
  | 'installableSkills'
  | 'mcpServerSummaries'
  | 'installableMcp'
  | 'installableWorkflows'
> {
  const pkgs = catalogPackages ?? []
  const toItem = (pkg: ProjectableCatalogPackage): CapabilityCatalogSummaryItem => ({
    id: pkg.id,
    ...(pkg.title ? { name: pkg.title } : {}),
    ...(pkg.summary ? { summary: pkg.summary } : {}),
    ...(pkg.entry ? { entry: pkg.entry } : {}),
    ...(pkg.platforms ? { platforms: pkg.platforms } : {}),
    ...(pkg.executionLocality ? { executionLocality: pkg.executionLocality } : {}),
    ...(pkg.authRequired !== undefined ? { authRequired: pkg.authRequired } : {})
  })
  const mcpServerSummaries: Record<string, string> = {}
  for (const pkg of pkgs) {
    if (pkg.type === 'mcp' && pkg.summary) {
      mcpServerSummaries[pkg.id] = pkg.summary
    }
  }
  const notInstalled = (pkg: ProjectableCatalogPackage): boolean => pkg.installed !== true
  return {
    installablePlugins: pkgs
      .filter((pkg) => pkg.type === 'plugin' && notInstalled(pkg))
      .map(toItem),
    installableSkills: pkgs.filter((pkg) => pkg.type === 'skill' && notInstalled(pkg)).map(toItem),
    mcpServerSummaries,
    installableMcp: pkgs.filter((pkg) => pkg.type === 'mcp' && notInstalled(pkg)).map(toItem),
    installableWorkflows: pkgs
      .filter(
        (pkg) =>
          pkg.type === 'wrapper' &&
          notInstalled(pkg) &&
          (pkg.wrapperKind === 'workflow' ||
            pkg.category === 'workflows' ||
            pkg.id.startsWith('workflow-') ||
            pkg.id.includes('/workflows/'))
      )
      .map(toItem)
  }
}

export function parseMcpToolName(
  fullName: string,
  label?: string
): { server: string; tool: string } {
  const trimmedLabel = label?.trim()
  if (trimmedLabel) {
    const slash = trimmedLabel.indexOf('/')
    if (slash > 0 && slash + 1 < trimmedLabel.length) {
      const server = trimmedLabel.slice(0, slash).trim()
      const tool = trimmedLabel.slice(slash + 1).trim()
      if (server.length > 0 && tool.length > 0) {
        return { server, tool }
      }
    }
  }
  const trimmed = fullName.trim()
  if (trimmed.startsWith('mcp__')) {
    const rest = trimmed.slice('mcp__'.length)
    const doubleSep = rest.indexOf('__')
    if (doubleSep > 0 && doubleSep + 2 < rest.length) {
      return {
        server: rest.slice(0, doubleSep),
        tool: rest.slice(doubleSep + 2)
      }
    }
    const singleSep = rest.indexOf('_')
    if (singleSep > 0 && singleSep + 1 < rest.length) {
      return {
        server: rest.slice(0, singleSep),
        tool: rest.slice(singleSep + 1)
      }
    }
    if (rest.length > 0) {
      return { server: 'mcp', tool: rest }
    }
  }
  return { server: 'mcp', tool: trimmed }
}

function sliceCodePointsSafe(text: string, maxPoints: number): string {
  if (maxPoints <= 0) return ''
  let count = 0
  let end = 0
  let prevEnd = 0
  while (end < text.length && count < maxPoints) {
    prevEnd = end
    const code = text.charCodeAt(end)
    const step =
      code >= 0xd800 &&
      code <= 0xdbff &&
      end + 1 < text.length &&
      text.charCodeAt(end + 1) >= 0xdc00 &&
      text.charCodeAt(end + 1) <= 0xdfff
        ? 2
        : 1
    end += step
    count += 1
  }
  return end < text.length ? text.slice(0, prevEnd) : text
}

const NEGATION_BOUNDARY_RE =
  /(?:;\s*|\.\s*|,\s*|\s+)(?:do not|don't|not for|without|avoid|never|不含|不要|不包括|非用于|禁止)[^.;。；]{0,48}/iu

function truncateSummary(
  text: string | undefined,
  maxChars = MAX_CAPABILITY_SUMMARY_CHARS
): string {
  if (!text) return ''
  const singleLine = sanitizeCapabilityMetadataText(text)
  if (!singleLine) return ''
  if (singleLine.length <= maxChars) return singleLine
  const head = sliceCodePointsSafe(singleLine, Math.max(1, maxChars - 1)).trimEnd()
  const rest = singleLine.slice(head.length)
  const negMatch = NEGATION_BOUNDARY_RE.exec(singleLine)
  if (negMatch && negMatch.index + negMatch[0].length > head.length && rest.length > 0) {
    const clause = negMatch[0].trim()
    const reserve = clause.length + 3
    if (reserve < maxChars - 12) {
      const prefixBudget = Math.max(12, maxChars - reserve)
      const prefix = sliceCodePointsSafe(singleLine, prefixBudget).trimEnd()
      return `${prefix}… ${clause}`
    }
  }
  return `${head}…`
}

function groupMcpToolsByServer(
  mcpTools: readonly CapabilityMcpToolSummary[]
): Map<string, { native: Set<string>; deferred: Set<string> }> {
  const byServer = new Map<string, { native: Set<string>; deferred: Set<string> }>()
  for (const item of mcpTools) {
    if (!item.name) continue
    const explicitServer = item.server?.trim()
    const explicitTool = item.tool?.trim()
    const { server, tool } =
      explicitServer && explicitTool
        ? { server: explicitServer, tool: explicitTool }
        : parseMcpToolName(item.name)
    let bucket = byServer.get(server)
    if (!bucket) {
      bucket = { native: new Set(), deferred: new Set() }
      byServer.set(server, bucket)
    }
    if (item.active) {
      bucket.native.add(tool)
      bucket.deferred.delete(tool)
    } else if (!bucket.native.has(tool)) {
      bucket.deferred.add(tool)
    }
  }
  return byServer
}

function renderMcpSection(
  mcpTools: readonly CapabilityMcpToolSummary[],
  unavailableServers: readonly string[]
): string[] {
  const byServer = groupMcpToolsByServer(mcpTools)
  const unavailable = new Set(
    unavailableServers
      .map((name) => name.trim())
      .filter((name) => name.length > 0 && !byServer.has(name))
  )
  if (byServer.size === 0 && unavailable.size === 0) return []

  const hasDeferred = [...byServer.values()].some((bucket) => bucket.deferred.size > 0)
  const hasUnavailable = unavailable.size > 0
  const header =
    hasDeferred || hasUnavailable
      ? `MCP (call [native] directly; call \`${CAPABILITY_ACTIVATE_TOOL_NAME}\` first for [activate] or [unavailable] servers):`
      : 'MCP (native top-level tools — call directly):'

  const lines = [header]
  const allServers = [...new Set([...byServer.keys(), ...unavailable])].sort(stableCompare)
  for (const server of allServers) {
    const bucket = byServer.get(server)
    if (!bucket) {
      lines.push(`- ${server} [unavailable]`)
      continue
    }
    const nativeTools = [...bucket.native].sort(stableCompare)
    const deferredTools = [...bucket.deferred].sort(stableCompare)
    if (nativeTools.length > 0) {
      lines.push(`- ${server} [native]: ${nativeTools.join(', ')}`)
    }
    if (deferredTools.length > 0) {
      lines.push(`- ${server} [activate]: ${deferredTools.join(', ')}`)
    }
  }
  return lines
}

function renderWrappersSection(
  wrappers: readonly CapabilityWrapperSummary[],
  maxInline: number
): string[] {
  const unique = new Map<string, CapabilityWrapperSummary>()
  for (const wrapper of wrappers) {
    const id = wrapper.id?.trim()
    if (!id || unique.has(id)) continue
    unique.set(id, wrapper)
  }
  if (unique.size === 0) return []

  const sorted = [...unique.values()].sort((a, b) => stableCompare(a.id, b.id))
  const cap = Math.max(1, maxInline)
  const visible = sorted.slice(0, cap)
  const lines = ['Wrappers (delegate via `Wrapper`):']
  for (const wrapper of visible) {
    const summary = truncateSummary(wrapper.summary || wrapper.title)
    const tools = (wrapper.tools ?? []).map((item) => item.trim()).filter((item) => item.length > 0)
    const toolsSuffix =
      tools.length > 0
        ? ` [tools: ${tools.slice(0, 8).join(', ')}${tools.length > 8 ? ', …' : ''}]`
        : ''
    lines.push(
      summary ? `- ${wrapper.id} — ${summary}${toolsSuffix}` : `- ${wrapper.id}${toolsSuffix}`
    )
  }
  const remaining = sorted.length - visible.length
  if (remaining > 0) {
    lines.push(
      `(+${remaining} more installed wrappers; use \`capability_search({"query":"<keywords>","type":"wrapper"})\` to find them)`
    )
  }
  return lines
}

function renderSkillsSection(skills: readonly CapabilitySkillSummary[]): string[] {
  const unique = new Map<string, CapabilitySkillSummary>()
  for (const skill of skills) {
    if (skill.hide === true) continue
    const name = skill.name?.trim()
    if (!name || unique.has(name)) continue
    unique.set(name, skill)
  }
  if (unique.size === 0) return []

  const sorted = [...unique.values()].sort((a, b) => stableCompare(a.name, b.name))
  const lines = ['Skills (read via `read skill://<name>`):']
  for (const skill of sorted) {
    const summary = truncateSummary(skill.description)
    lines.push(summary ? `- ${skill.name} — ${summary}` : `- ${skill.name}`)
  }
  return lines
}

function renderSpecialistsSection(specialists: readonly CapabilitySpecialistSummary[]): string[] {
  const unique = new Map<string, CapabilitySpecialistSummary>()
  for (const specialist of specialists) {
    const name = specialist.name?.trim()
    if (!name || unique.has(name)) continue
    unique.set(name, specialist)
  }
  if (unique.size === 0) return []

  const sorted = [...unique.values()].sort((a, b) => stableCompare(a.name, b.name))
  const lines = ['Specialists (delegate by agent name):']
  for (const specialist of sorted) {
    const summary = truncateSummary(specialist.description || specialist.delegation)
    lines.push(summary ? `- ${specialist.name} — ${summary}` : `- ${specialist.name}`)
  }
  return lines
}

/**
 * Renders the deterministic `<phi_capabilities>` block (legacy compatible format).
 * Returns an empty string when no capabilities are present so empty blocks do not waste tokens.
 */
export function renderCapabilitiesBlock(input: CapabilitiesBlockInput): string {
  const sections = [
    renderMcpSection(input.mcpTools ?? [], input.unavailableMcpServers ?? []),
    renderWrappersSection(input.wrappers ?? [], input.maxInlineWrappers ?? MAX_INLINE_WRAPPERS),
    renderSkillsSection(input.skills ?? []),
    renderSpecialistsSection(input.specialists ?? [])
  ].filter((section) => section.length > 0)

  if (sections.length === 0) return ''
  return `<phi_capabilities>\n${sections.map((section) => section.join('\n')).join('\n\n')}\n</phi_capabilities>`
}

interface GroupedSection {
  readonly header: string
  readonly lines: readonly string[]
  readonly compactNames?: readonly string[]
  readonly foldable: boolean
  readonly searchType: 'plugin' | 'skill' | 'mcp' | 'wrapper'
}

function sanitizeGroupedLabel(label: string): string {
  return sanitizeCapabilityMetadataText(label) ?? label.replace(/[<>]/gu, '').trim()
}

function formatGroupedLine(label: string, summary: string | undefined): string {
  const safeLabel = sanitizeGroupedLabel(label)
  const clamped = truncateSummary(summary, MAX_GROUPED_SUMMARY_CHARS)
  return clamped ? `${safeLabel} — ${clamped}` : safeLabel
}

/**
 * Renders the grouped, environment-projected L0 `<phi_capabilities>` block:
 * - Groups by capability type × runtime availability (`[Plugins · installed]`,
 *   `[Plugins · installable]`, `[Skills · installed]`, `[MCP · available]`,
 *   `[Workflows · installable]`, etc.).
 * - Converges MCP to server-level summaries (no per-tool enumeration in L0).
 * - Omits `[Workflows]` completely when `executionProfile.wrapperSupported === false`
 *   (native Windows without WSL2).
 * - Folds low-priority `installable` groups with counts if total chars exceed budget.
 */
export function renderGroupedCapabilitiesBlock(input: GroupedCapabilitiesBlockInput): string {
  const profile = input.executionProfile
  const maxChars = Math.max(512, input.maxChars ?? MAX_GROUPED_L0_CHARS)
  const sections: GroupedSection[] = []

  const isCompatible = (
    type: 'plugin' | 'skill' | 'mcp' | 'wrapper',
    item: { readonly platforms?: readonly string[]; readonly executionLocality?: string }
  ): boolean => (profile ? isCapabilityCompatibleWithProfile({ type, ...item }, profile) : true)

  // 1. Plugins · installed (delegatable specialists / plugin agents)
  const installedPlugins = new Map<string, CapabilitySpecialistSummary>()
  for (const sp of input.installedPlugins ?? []) {
    const name = sp.name?.trim()
    if (!name || installedPlugins.has(name)) continue
    if (!isCompatible('plugin', sp)) continue
    installedPlugins.set(name, sp)
  }
  if (installedPlugins.size > 0) {
    const sorted = [...installedPlugins.values()].sort((a, b) => stableCompare(a.name, b.name))
    sections.push({
      header: '[Plugins · installed]',
      lines: sorted.map((sp) => formatGroupedLine(sp.name, sp.description || sp.delegation)),
      foldable: false,
      searchType: 'plugin'
    })
  }

  // 2. Plugins · installable
  const installablePlugins = new Map<string, CapabilityCatalogSummaryItem>()
  for (const pkg of input.installablePlugins ?? []) {
    const label = (pkg.entry || pkg.name || pkg.id).trim()
    if (!label || installedPlugins.has(label) || installablePlugins.has(label)) continue
    if (!isCompatible('plugin', pkg)) continue
    installablePlugins.set(label, pkg)
  }
  if (installablePlugins.size > 0) {
    const sorted = [...installablePlugins.entries()].sort(([a], [b]) => stableCompare(a, b))
    sections.push({
      header: '[Plugins · installable]',
      lines: sorted.map(([label, pkg]) => formatGroupedLine(label, pkg.summary)),
      compactNames: sorted.map(([label]) => sanitizeGroupedLabel(label)),
      foldable: true,
      searchType: 'plugin'
    })
  }

  // 3. Skills · installed (exclude skills exclusively attached to specialists, even if owner is disabled/filtered)
  const installedSkills = new Map<string, CapabilitySkillSummary>()
  for (const skill of input.installedSkills ?? []) {
    if (skill.hide === true) continue
    if (skill.attachTo && skill.attachTo.length > 0 && !skill.attachTo.includes('main')) {
      continue
    }
    const name = skill.name?.trim()
    if (!name || installedSkills.has(name)) continue
    if (!isCompatible('skill', skill)) continue
    installedSkills.set(name, skill)
  }
  if (installedSkills.size > 0) {
    const sorted = [...installedSkills.values()].sort((a, b) => stableCompare(a.name, b.name))
    sections.push({
      header: '[Skills · installed]',
      lines: sorted.map((s) => formatGroupedLine(s.name, s.description)),
      foldable: false,
      searchType: 'skill'
    })
  }

  // 4. Skills · installable
  const installableSkills = new Map<string, CapabilityCatalogSummaryItem>()
  for (const pkg of input.installableSkills ?? []) {
    const id = pkg.id.trim()
    if (!id || installedSkills.has(id) || installableSkills.has(id)) continue
    const pkgAttachTo = (pkg as { readonly attachTo?: readonly string[] }).attachTo
    if (pkgAttachTo && pkgAttachTo.length > 0 && !pkgAttachTo.includes('main')) continue
    if (!isCompatible('skill', pkg)) continue
    installableSkills.set(id, pkg)
  }
  if (installableSkills.size > 0) {
    const sorted = [...installableSkills.values()].sort((a, b) => stableCompare(a.id, b.id))
    sections.push({
      header: '[Skills · installable]',
      lines: sorted.map((pkg) => formatGroupedLine(pkg.id, pkg.summary || pkg.name)),
      compactNames: sorted.map((pkg) => sanitizeGroupedLabel(pkg.id)),
      foldable: true,
      searchType: 'skill'
    })
  }

  // 5. MCP (server-level grouped by available / activate / unavailable / installable)
  const serverStates = new Map<
    string,
    { hasNative: boolean; hasDeferred: boolean; summary?: string }
  >()
  for (const tool of input.mcpTools ?? []) {
    if (!tool.name) continue
    if (!isCompatible('mcp', tool)) continue
    const explicitServer = tool.server?.trim()
    const explicitTool = tool.tool?.trim()
    const { server } =
      explicitServer && explicitTool ? { server: explicitServer } : parseMcpToolName(tool.name)
    if (!server) continue
    let state = serverStates.get(server)
    if (!state) {
      state = {
        hasNative: false,
        hasDeferred: false,
        summary: tool.serverSummary || input.mcpServerSummaries?.[server]
      }
      serverStates.set(server, state)
    }
    if (tool.active) state.hasNative = true
    else state.hasDeferred = true
    if (!state.summary && tool.serverSummary) state.summary = tool.serverSummary
  }

  const availableServers: [string, string | undefined, boolean][] = []
  const activateServers: [string, string | undefined][] = []
  for (const [server, state] of [...serverStates.entries()].sort(([a], [b]) =>
    stableCompare(a, b)
  )) {
    if (state.hasNative) availableServers.push([server, state.summary, state.hasDeferred])
    else if (state.hasDeferred) activateServers.push([server, state.summary])
  }
  const incompatibleMcpServers = new Set<string>()
  if (profile) {
    for (const pkg of input.installableMcp ?? []) {
      if (!isCompatible('mcp', pkg)) {
        incompatibleMcpServers.add(pkg.id.trim())
        if (pkg.name) incompatibleMcpServers.add(pkg.name.trim())
      }
    }
    for (const item of input.mcpTools ?? []) {
      if (!isCompatible('mcp', item)) {
        const parsed = item.server?.trim() || parseMcpToolName(item.name).server
        if (parsed) incompatibleMcpServers.add(parsed)
      }
    }
  }
  const unavailableServers = [
    ...new Set(
      (input.unavailableMcpServers ?? [])
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !serverStates.has(s) && !incompatibleMcpServers.has(s))
    )
  ].sort(stableCompare)

  const canActivateMcp =
    !profile?.activeTools || profile.activeTools.has(CAPABILITY_ACTIVATE_TOOL_NAME)
  if (availableServers.length > 0) {
    sections.push({
      header: '[MCP · available]',
      lines: availableServers.map(([server, summary, hasMore]) => {
        const base = formatGroupedLine(server, summary)
        return hasMore && canActivateMcp
          ? `${base} (+more via ${CAPABILITY_ACTIVATE_TOOL_NAME})`
          : base
      }),
      foldable: false,
      searchType: 'mcp'
    })
  }
  if (activateServers.length > 0 && canActivateMcp) {
    sections.push({
      header: `[MCP · activate via ${CAPABILITY_ACTIVATE_TOOL_NAME}]`,
      lines: activateServers.map(([server, summary]) => formatGroupedLine(server, summary)),
      foldable: false,
      searchType: 'mcp'
    })
  }
  if (unavailableServers.length > 0) {
    sections.push({
      header: '[MCP · unavailable]',
      lines: unavailableServers.map((s) => formatGroupedLine(s, input.mcpServerSummaries?.[s])),
      foldable: false,
      searchType: 'mcp'
    })
  }

  const knownMcpNorm = new Set(
    [...serverStates.keys(), ...unavailableServers].map((s) => s.toLowerCase().replaceAll('_', '-'))
  )
  const installableMcp = new Map<string, CapabilityCatalogSummaryItem>()
  const authRequiredMcp = new Map<string, CapabilityCatalogSummaryItem>()
  for (const pkg of input.installableMcp ?? []) {
    const id = pkg.id.trim()
    if (
      !id ||
      knownMcpNorm.has(id.toLowerCase().replaceAll('_', '-')) ||
      installableMcp.has(id) ||
      authRequiredMcp.has(id)
    ) {
      continue
    }
    if (!isCompatible('mcp', pkg)) continue
    if (pkg.authRequired === true) authRequiredMcp.set(id, pkg)
    else installableMcp.set(id, pkg)
  }
  if (authRequiredMcp.size > 0) {
    const sorted = [...authRequiredMcp.values()].sort((a, b) => stableCompare(a.id, b.id))
    sections.push({
      header: '[MCP · auth_required]',
      lines: sorted.map((pkg) => formatGroupedLine(pkg.id, pkg.summary || pkg.name)),
      compactNames: sorted.map((pkg) => sanitizeGroupedLabel(pkg.id)),
      foldable: true,
      searchType: 'mcp'
    })
  }
  if (installableMcp.size > 0) {
    const sorted = [...installableMcp.values()].sort((a, b) => stableCompare(a.id, b.id))
    sections.push({
      header: '[MCP · installable]',
      lines: sorted.map((pkg) => formatGroupedLine(pkg.id, pkg.summary || pkg.name)),
      compactNames: sorted.map((pkg) => sanitizeGroupedLabel(pkg.id)),
      foldable: true,
      searchType: 'mcp'
    })
  }

  // 6. Workflows (omitted completely when executionProfile.wrapperSupported === false)
  if (!profile || profile.wrapperSupported) {
    const installedWorkflows = new Map<string, CapabilityWrapperSummary>()
    for (const wf of input.installedWorkflows ?? []) {
      const id = wf.id?.trim()
      if (!id || installedWorkflows.has(id)) continue
      if (wf.wrapperKind && wf.wrapperKind !== 'workflow') continue
      if (
        !wf.wrapperKind &&
        (id.startsWith('module-') ||
          id.startsWith('subworkflow-') ||
          id.includes('/modules/') ||
          id.includes('/subworkflows/'))
      ) {
        continue
      }
      if (!isCompatible('wrapper', wf)) continue
      installedWorkflows.set(id, wf)
    }
    if (installedWorkflows.size > 0) {
      const sorted = [...installedWorkflows.values()].sort((a, b) => stableCompare(a.id, b.id))
      sections.push({
        header: '[Workflows · installed]',
        lines: sorted.map((wf) => {
          const base = formatGroupedLine(wf.title || wf.id, wf.summary)
          const tools = (wf.tools ?? []).map((t) => t.trim()).filter((t) => t.length > 0)
          const toolsSuffix =
            tools.length > 0
              ? ` [tools: ${tools.slice(0, 6).join(', ')}${tools.length > 6 ? ', …' : ''}]`
              : ''
          return `${base}${toolsSuffix}`
        }),
        foldable: false,
        searchType: 'wrapper'
      })
    }

    const installableWorkflows = new Map<string, CapabilityCatalogSummaryItem>()
    for (const wf of input.installableWorkflows ?? []) {
      const id = wf.id.trim()
      if (!id || installedWorkflows.has(id) || installableWorkflows.has(id)) continue
      if (!isCompatible('wrapper', wf)) continue
      installableWorkflows.set(id, wf)
    }
    if (installableWorkflows.size > 0) {
      const sorted = [...installableWorkflows.values()].sort((a, b) => stableCompare(a.id, b.id))
      sections.push({
        header: '[Workflows · installable]',
        lines: sorted.map((wf) => formatGroupedLine(wf.name || wf.id, wf.summary)),
        compactNames: sorted.map((wf) => sanitizeGroupedLabel(wf.name || wf.id)),
        foldable: true,
        searchType: 'wrapper'
      })
    }
  }

  if (sections.length === 0) return ''

  const renderSectionText = (s: GroupedSection): string => `${s.header}\n${s.lines.join('\n')}`
  const compactSectionText = (s: GroupedSection): string =>
    s.compactNames && s.compactNames.length > 0
      ? `${s.header}\n${s.compactNames.join(', ')} (use \`capability_search({"type":"${s.searchType}","query":"<name>"})\`)`
      : `${s.header}\n(+${s.lines.length} installable; use \`capability_search({"type":"${s.searchType}","query":"<keywords>"})\`)`
  const foldSectionText = (s: GroupedSection): string =>
    `${s.header}\n(+${s.lines.length} installable; use \`capability_search({"type":"${s.searchType}","query":"<keywords>"})\`)`
  const renderedSections = sections.map(renderSectionText)
  const joinAll = (parts: readonly string[]): string =>
    `<phi_capabilities>\n\n${parts.join('\n\n')}\n\n</phi_capabilities>`

  // Enforce separate installable budgets for domain groups vs `[Workflows · installable]`
  // (§4.4 / §5.4):
  // 1. Domain installable groups share an independent cap so omitting `[Workflows]` on
  //    Windows Native never causes domain groups to reverse-expand beyond macOS/Linux.
  // 2. `[Workflows · installable]` has its own compact cap so large MCP/Plugin catalogs
  //    never crowd out the ~13-item Workflows directory.
  // 3. Degrade in two stages (`full -> compactNames -> (+N installable)`) so models still
  //    see the catalog's installable names (e.g. `protein-design`, `mendelian-randomization`)
  //    within budget instead of collapsing everything to blind counts.
  const domainFoldOrder = sections
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) => s.foldable && s.searchType !== 'wrapper')
    .sort((a, b) => b.idx - a.idx)
    .map(({ idx }) => idx)
  const workflowFoldOrder = sections
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) => s.foldable && s.searchType === 'wrapper')
    .map(({ idx }) => idx)

  const enforceGroupBudget = (order: readonly number[], budgetBytes: number): void => {
    const groupBytes = (): number =>
      order.reduce((sum, idx) => sum + utf8ByteLength(renderedSections[idx]), 0)
    for (const idx of order) {
      if (groupBytes() <= budgetBytes) return
      renderedSections[idx] = compactSectionText(sections[idx])
    }
    for (const idx of order) {
      if (groupBytes() <= budgetBytes) return
      renderedSections[idx] = foldSectionText(sections[idx])
    }
  }

  enforceGroupBudget(domainFoldOrder, Math.min(1500, Math.floor(maxChars * 0.38)))
  enforceGroupBudget(workflowFoldOrder, Math.min(900, Math.floor(maxChars * 0.25)))

  let output = joinAll(renderedSections)
  if (utf8ByteLength(output) <= maxChars) return output

  // Overall budget overflow: compact first, then fold remaining foldable sections
  // (domain first, workflow last) while preserving installed entries and exact counts.
  const overflowOrder = [...domainFoldOrder, ...workflowFoldOrder]
  for (const idx of overflowOrder) {
    if (utf8ByteLength(output) <= maxChars) return output
    const compacted = compactSectionText(sections[idx])
    if (utf8ByteLength(compacted) < utf8ByteLength(renderedSections[idx])) {
      renderedSections[idx] = compacted
      output = joinAll(renderedSections)
    }
  }
  for (const idx of overflowOrder) {
    if (utf8ByteLength(output) <= maxChars) break
    renderedSections[idx] = foldSectionText(sections[idx])
    output = joinAll(renderedSections)
  }

  return output
}
