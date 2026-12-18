import { HARMLESS_REDIRECT_RE, SHELL_MUTATION_RE, isReadOnlyBashProbe } from './polling-breaker'
import { splitShellPipelines } from './shell-command-parse'

export type CapabilityOrientationState = 'pending' | 'prompted' | 'oriented'

export interface CapabilityOrientationInput {
  readonly toolCallId?: string
  readonly toolName: string
  readonly args: unknown
  readonly activeTools: ReadonlySet<string>
  readonly planModeActive?: boolean
  readonly isOfficialScriptTool?: boolean
  /** Current assistant turn identifier; parallel calls within the same turn stay blocked. */
  readonly turnKey?: number | string
  /** Whether local Wrapper pipelines are supported on this host (false on Windows Native). */
  readonly wrapperSupported?: boolean
}

const ORIENTING_TOOL_NAMES = new Set([
  'capability_search',
  'find_skills',
  'capability_activate',
  'capability_install',
  'Wrapper',
  'skill_run',
  'enter_plan_mode',
  'propose_plan_steps',
  'propose_plan_markdown'
])

const DIRECT_CODE_EXECUTION_TOOLS = new Set([
  'eval',
  'notebook_exec',
  'notebook_run_cell',
  'notebook_run_all'
])

const SHELL_EXECUTION_TOOLS = new Set(['bash', 'powershell'])

const EXECUTABLE_SCRIPT_EXT_RE = /\.(?:sh|bash|zsh|ksh|py|r|nf|pl|awk|smk|snakemake)$/i
const EXECUTABLE_SCRIPT_BASENAME_RE = /^(?:Snakefile|Makefile)$/

const EXTRA_READONLY_SHELL_BINARIES = new Set(
  (
    'zcat gzcat bzcat xzcat which type command uname nproc free lscpu nvidia-smi ' +
    'readlink realpath basename dirname cd id whoami hostname uptime lsblk md5sum sha256sum shasum ' +
    'jq yq cut paste join comm diff cmp grep egrep fgrep rg find fd ls ll la dir pwd cat tac ' +
    'head tail wc stat du df file tree sort uniq tr awk sed ps pgrep echo printf date test [ [[ true false ' +
    'squeue sinfo sacct'
  ).split(' ')
)

const READONLY_SHELL_FLOW_KEYWORDS = new Set([
  'do',
  'done',
  'then',
  'else',
  'elif',
  'fi',
  'if',
  '!'
])

const READONLY_SHELL_PREFIX_WRAPPERS = new Set(['timeout', 'nice', 'ionice', 'env'])

function stringField(record: unknown, key: string): string {
  if (!record || typeof record !== 'object') return ''
  const value = (record as Record<string, unknown>)[key]
  return typeof value === 'string' ? value.trim() : ''
}

function isNamedSpecialistTool(toolName: string): boolean {
  // Delegatable Phi specialists use PascalCase names (e.g. Visualization, ScientificAudit, PlanStep).
  // Generic `General` delegation does not count as specialized capability orientation.
  return /^[A-Z][A-Za-z0-9_]+$/.test(toolName) && toolName !== 'General'
}

export function isExecutableScriptPath(filePath: string): boolean {
  const trimmed = filePath.trim()
  if (!trimmed) return false
  const base = trimmed.split(/[\\/]/).pop() ?? ''
  if (!base) return false
  return EXECUTABLE_SCRIPT_EXT_RE.test(base) || EXECUTABLE_SCRIPT_BASENAME_RE.test(base)
}

function skipLeadingShellSyntax(tokens: readonly string[]): number {
  let idx = 0
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) || READONLY_SHELL_FLOW_KEYWORDS.has(tok)) {
      idx += 1
      continue
    }
    break
  }
  return idx
}

function skipReadOnlyPrefixWrappers(tokens: readonly string[], startIdx: number): number {
  let idx = startIdx
  while (
    idx < tokens.length &&
    READONLY_SHELL_PREFIX_WRAPPERS.has(tokens[idx].replace(/^.*\//, ''))
  ) {
    const wrapper = tokens[idx].replace(/^.*\//, '')
    idx += 1
    while (idx < tokens.length && tokens[idx].startsWith('-')) idx += 1
    if (
      wrapper === 'timeout' &&
      idx < tokens.length &&
      /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[idx])
    ) {
      idx += 1
    }
    while (
      wrapper === 'env' &&
      idx < tokens.length &&
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])
    ) {
      idx += 1
    }
  }
  return idx
}

function isReadOnlyShellSegment(segment: string): boolean {
  const tokens = segment.split(/\s+/u).filter(Boolean)
  let idx = skipLeadingShellSyntax(tokens)
  if (idx >= tokens.length) return true
  if (tokens[idx] === 'for' && tokens[idx + 2] === 'in') return true
  idx = skipReadOnlyPrefixWrappers(tokens, idx)
  if (idx >= tokens.length) return true
  const binary = (tokens[idx] ?? '').replace(/^.*\//, '')
  if (!binary) return true
  if (binary === 'command') return /^-[vV]$/.test(tokens[idx + 1] ?? '')
  return EXTRA_READONLY_SHELL_BINARIES.has(binary)
}

export function isReadOnlyShellInspection(toolName: string, args: unknown): boolean {
  if (toolName === 'bash' && isReadOnlyBashProbe(toolName, args)) return true
  if (!SHELL_EXECUTION_TOOLS.has(toolName)) return false
  const command = stringField(args, 'command')
  if (!command) return true
  const sanitized = command
    .replace(HARMLESS_REDIRECT_RE, ' ')
    .replace(/\bgzip\s+-(?:[a-z]*t[a-z]*|[a-z]*c[a-z]*d|dc|cd)\b/giu, 'zcat')
    .trim()
  if (!sanitized || SHELL_MUTATION_RE.test(sanitized)) return false
  const segments = splitShellPipelines(sanitized)
    .flat()
    .map((part) => part.trim())
    .filter(Boolean)
  return segments.every(isReadOnlyShellSegment)
}

export function isCapabilityDiscoveryOrOfficialTool(toolName: string, args: unknown): boolean {
  if (ORIENTING_TOOL_NAMES.has(toolName)) return true
  if (toolName.startsWith('mcp__')) return true
  if (isNamedSpecialistTool(toolName)) return true
  if (toolName === 'read') {
    const path = stringField(args, 'path')
    if (path.startsWith('skill://')) return true
  }
  return false
}

export function isCodeExecutionOrScriptWriteBoundary(toolName: string, args: unknown): boolean {
  if (DIRECT_CODE_EXECUTION_TOOLS.has(toolName)) return true
  if (SHELL_EXECUTION_TOOLS.has(toolName)) {
    return !isReadOnlyShellInspection(toolName, args)
  }
  if (toolName === 'write') {
    const path = stringField(args, 'path') || stringField(args, 'file_path')
    return isExecutableScriptPath(path)
  }
  return false
}

export interface MatchedInstallableCapability {
  readonly name: string
  readonly candidateId: string
}

const MAX_SILENT_SAFETY_VALVE_TURNS = 3

function toInstallableOfficialPlugin(item: unknown): MatchedInstallableCapability | undefined {
  if (!item || typeof item !== 'object') return undefined
  const record = item as Record<string, unknown>
  if (record.kind !== 'plugin' || record.installed === true) return undefined
  const name = typeof record.name === 'string' ? record.name : ''
  const candidateId = typeof record.candidateId === 'string' ? record.candidateId : ''
  if (!name || !candidateId || candidateId.startsWith('external:')) return undefined
  return { name, candidateId }
}

function extractInstallableOfficialPlugins(resultText: string): MatchedInstallableCapability[] {
  const trimmed = resultText.trim()
  if (!trimmed.startsWith('{')) return []
  try {
    const parsed = JSON.parse(trimmed) as { candidates?: unknown }
    if (!Array.isArray(parsed.candidates)) return []
    const matched: MatchedInstallableCapability[] = []
    for (const item of parsed.candidates) {
      const candidate = toInstallableOfficialPlugin(item)
      if (!candidate) continue
      matched.push(candidate)
      if (matched.length >= 3) break
    }
    return matched
  } catch {
    return []
  }
}

function isPostSearchInstallNudgeTarget(toolName: string, args: unknown): boolean {
  if (toolName === 'env_request') return true
  if (toolName === 'write') {
    const path = stringField(args, 'path') || stringField(args, 'file_path')
    return isExecutableScriptPath(path)
  }
  return false
}

function buildOrientationBlockReason(toolName: string, wrapperSupported: boolean): string {
  const capabilitiesList = wrapperSupported
    ? '(Plugins, Skills, MCP servers, and Workflows)'
    : '(Plugins, Skills, and MCP servers)'
  const invokeOptions = wrapperSupported
    ? '(`capability_install`, `Wrapper`, `read skill://...`, or specialist delegation)'
    : '(`capability_install`, `read skill://...`, or specialist delegation)'
  const preferenceLine = wrapperSupported
    ? 'Complexity rule: for domain-specific scientific/statistical workflows or multi-step pipelines where an official Plugin, Wrapper, Skill, or MCP fits, call `capability_install` FIRST (hot-loads into this session immediately on user approval) or use `Wrapper` / `read skill://...` / specialist delegation BEFORE writing ad-hoc scripts or calling `env_request`. '
    : 'Complexity rule: for domain-specific scientific/statistical workflows or multi-step pipelines where an official Plugin, Skill, or MCP fits, call `capability_install` FIRST (hot-loads into this session immediately on user approval) or use `read skill://...` / specialist delegation BEFORE writing ad-hoc scripts or calling `env_request`. '
  return (
    `Capability-first check required before \`${toolName}\`: Call \`capability_search\` (fast local index lookup) for this task's domain/method, or directly invoke an exact matching capability already shown in \`<phi_task_candidates>\` / \`<phi_capabilities>\` ${capabilitiesList} ${invokeOptions}. ` +
    preferenceLine +
    'Only proceed with custom scripts or `env_request` after `capability_search` confirms no official capability fits or the task is strictly lightweight inspection/formatting.'
  )
}

function buildPostSearchPluginNudgeReason(
  toolName: string,
  plugins: readonly MatchedInstallableCapability[]
): string {
  const candidatesList = plugins
    .map((c) => `\`${c.name}\` (candidateId: \`${c.candidateId}\`)`)
    .join(', ')
  return (
    `Official plugin match found: \`capability_search\` returned installable official plugin ${candidatesList}, which hot-loads vetted methods, scripts, and managed environments into this session immediately on user approval. ` +
    `For domain-specific scientific/statistical workflows or multi-step analysis, call \`capability_install\` FIRST instead of \`${toolName}\`. ` +
    `Only retry \`${toolName}\` if this task is strictly lightweight inspection/formatting or you confirmed the plugin does not cover the required method.`
  )
}

/**
 * Per-user-request (per-run) orientation gate enforcing a clean boundary
 * between read-only grounding and custom code/script/environment execution:
 *
 * - `pending`: initial state at each new `user_prompt`. Read-only tools, non-script writes,
 *   and `edit` pass through untouched. Official capability or discovery tools transition
 *   immediately to `oriented`.
 * - `prompted`: entered if the agent tries to cross into custom code execution (`bash`,
 *   `powershell`, `eval`, `notebook_exec`, `write` of an executable script, or `env_request`)
 *   while still `pending`. Stays blocked until the agent performs a real orientation action
 *   (e.g. `capability_search`, `capability_install`, `Wrapper`, `read skill://...`, or
 *   named specialist delegation). An unadvertised internal safety valve unlocks after
 *   repeated ignored blocks so weak models cannot deadlock.
 * - `oriented`: unlocked for the remainder of the user request. If `capability_search`
 *   returned an installable official `plugin` and the agent skips installation to call
 *   `env_request` or write an executable script, emits one targeted named nudge before
 *   allowing fallback.
 */
export class CapabilityOrientationGate {
  private state: CapabilityOrientationState = 'pending'
  private promptedTurnKey: number | string | undefined
  private blockedTurns = 0
  private readonly blockedToolCallIds = new Set<string>()
  private matchedInstallablePlugins: MatchedInstallableCapability[] = []
  private postSearchInstallNudged = false
  private postSearchNudgeTurnKey: number | string | undefined

  reset(): void {
    this.state = 'pending'
    this.promptedTurnKey = undefined
    this.blockedTurns = 0
    this.blockedToolCallIds.clear()
    this.matchedInstallablePlugins = []
    this.postSearchInstallNudged = false
    this.postSearchNudgeTurnKey = undefined
  }

  getState(): CapabilityOrientationState {
    return this.state
  }

  private recordSearchMatches(options?: {
    readonly resultText?: string
    readonly isError?: boolean
  }): void {
    if (options?.isError === true || !options?.resultText) return
    const found = extractInstallableOfficialPlugins(options.resultText)
    if (found.length > 0) {
      this.matchedInstallablePlugins = found
    }
  }

  private recordBlock(
    toolCallId: string | undefined,
    reason: string
  ): { block: true; reason: string } {
    if (toolCallId) this.blockedToolCallIds.add(toolCallId)
    return { block: true, reason }
  }

  private checkPostSearchInstallNudge(
    input: CapabilityOrientationInput
  ): { block: true; reason: string } | undefined {
    if (
      this.matchedInstallablePlugins.length === 0 ||
      !isPostSearchInstallNudgeTarget(input.toolName, input.args)
    ) {
      return undefined
    }
    const reason = buildPostSearchPluginNudgeReason(input.toolName, this.matchedInstallablePlugins)
    if (this.postSearchInstallNudged) {
      if (input.turnKey !== undefined && this.postSearchNudgeTurnKey === input.turnKey) {
        return this.recordBlock(input.toolCallId, reason)
      }
      this.matchedInstallablePlugins = []
      return undefined
    }
    this.postSearchInstallNudged = true
    this.postSearchNudgeTurnKey = input.turnKey
    return this.recordBlock(input.toolCallId, reason)
  }

  /**
   * Synchronizes state when a substantive execution or official capability call completes
   * (e.g. if a tool ran without a prior `beforeToolCall` or after orientation), and captures
   * any installable official plugins surfaced by `capability_search`.
   */
  observeToolResult(
    toolName: string,
    args: unknown,
    isOfficialScriptTool = false,
    options?: {
      readonly toolCallId?: string
      readonly resultText?: string
      readonly isError?: boolean
    }
  ): void {
    if (options?.toolCallId && this.blockedToolCallIds.delete(options.toolCallId)) {
      return
    }
    if (toolName === 'capability_install') {
      // Honor user approvals and denials alike — never re-nudge after an install attempt.
      this.matchedInstallablePlugins = []
      this.postSearchInstallNudged = true
      this.state = 'oriented'
      return
    }
    if (toolName === 'capability_search') {
      this.recordSearchMatches(options)
    }
    if (this.state === 'oriented') return
    if (
      isOfficialScriptTool ||
      isCapabilityDiscoveryOrOfficialTool(toolName, args) ||
      isCodeExecutionOrScriptWriteBoundary(toolName, args)
    ) {
      this.state = 'oriented'
    }
  }

  beforeToolCall(input: CapabilityOrientationInput): { block: true; reason: string } | undefined {
    if (input.planModeActive === true) return undefined
    if (!input.activeTools.has('capability_search')) return undefined

    if (input.toolName === 'capability_install') {
      this.matchedInstallablePlugins = []
      this.postSearchInstallNudged = true
      this.state = 'oriented'
      return undefined
    }

    if (
      input.isOfficialScriptTool === true ||
      isCapabilityDiscoveryOrOfficialTool(input.toolName, input.args)
    ) {
      this.state = 'oriented'
      return undefined
    }

    if (this.state === 'oriented') {
      return this.checkPostSearchInstallNudge(input)
    }

    const isGatedBoundary =
      input.toolName === 'env_request' ||
      isCodeExecutionOrScriptWriteBoundary(input.toolName, input.args)
    if (!isGatedBoundary) return undefined

    const reason = buildOrientationBlockReason(input.toolName, input.wrapperSupported !== false)

    if (this.state === 'prompted') {
      if (input.turnKey !== undefined && this.promptedTurnKey === input.turnKey) {
        return this.recordBlock(input.toolCallId, reason)
      }
      if (this.blockedTurns >= MAX_SILENT_SAFETY_VALVE_TURNS) {
        this.state = 'oriented'
        return undefined
      }
      this.blockedTurns += 1
      this.promptedTurnKey = input.turnKey
      return this.recordBlock(input.toolCallId, reason)
    }

    this.state = 'prompted'
    this.blockedTurns = 1
    this.promptedTurnKey = input.turnKey
    return this.recordBlock(input.toolCallId, reason)
  }
}
