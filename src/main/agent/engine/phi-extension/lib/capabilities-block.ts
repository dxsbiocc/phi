/**
 * Deterministic, byte-stable renderer for the unified L0 `<phi_capabilities>`
 * view shared by local (in-process) and remote (SSH RPC) sessions.
 *
 * Pure module inside `phi-extension/lib` so it stays free of Node/Electron/SDK
 * dependencies and obeys the kernel boundary contract.
 */

export const DIRECT_NATIVE_MCP_THRESHOLD = 24
export const MAX_ACTIVE_NATIVE_MCP = 32
export const MAX_INLINE_WRAPPERS = 40
export const MAX_CAPABILITY_SUMMARY_CHARS = 80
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
  /** Explicit execution locality (e.g. `desktop_host_bound` for stdio vs `desktop_remote_safe`). */
  readonly executionLocality?: string
}

export interface CapabilityWrapperSummary {
  readonly id: string
  readonly title?: string
  readonly summary?: string
  readonly tools?: readonly string[]
}

export interface CapabilitySkillSummary {
  readonly name: string
  readonly description?: string
  readonly filePath?: string
  readonly hide?: boolean
  readonly attachTo?: readonly string[]
}

export interface CapabilitySpecialistSummary {
  readonly name: string
  readonly description?: string
  readonly delegation?: string
}

export interface CapabilitiesBlockInput {
  readonly mcpTools?: readonly CapabilityMcpToolSummary[]
  readonly unavailableMcpServers?: readonly string[]
  readonly wrappers?: readonly CapabilityWrapperSummary[]
  readonly skills?: readonly CapabilitySkillSummary[]
  readonly specialists?: readonly CapabilitySpecialistSummary[]
  readonly maxInlineWrappers?: number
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

function stableCompare(a: string, b: string): number {
  return a.localeCompare(b, 'en')
}

function truncateSummary(
  text: string | undefined,
  maxChars = MAX_CAPABILITY_SUMMARY_CHARS
): string {
  if (!text) return ''
  const singleLine = text.replace(/\s+/gu, ' ').trim()
  if (!singleLine) return ''
  if (singleLine.length <= maxChars) return singleLine
  return `${singleLine.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

function renderMcpSection(
  mcpTools: readonly CapabilityMcpToolSummary[],
  unavailableServers: readonly string[]
): string[] {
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
    const tools = (wrapper.tools ?? [])
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
    const toolsSuffix =
      tools.length > 0
        ? ` [tools: ${tools.slice(0, 8).join(', ')}${tools.length > 8 ? ', …' : ''}]`
        : ''
    lines.push(summary ? `- ${wrapper.id} — ${summary}${toolsSuffix}` : `- ${wrapper.id}${toolsSuffix}`)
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
 * Renders the deterministic `<phi_capabilities>` block. Returns an empty string
 * when no capabilities are present so empty blocks do not waste tokens.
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
