import { extractReadOnlyShellBinaries, isReadOnlyBashProbe } from './polling-breaker'

export type CapabilityOrientationState = 'pending' | 'oriented'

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
  'propose',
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

export function isReadOnlyShellInspection(toolName: string, args: unknown): boolean {
  if (toolName === 'bash' && isReadOnlyBashProbe(toolName, args)) return true
  if (!SHELL_EXECUTION_TOOLS.has(toolName)) return false
  const command = stringField(args, 'command')
  if (!command) return true
  return extractReadOnlyShellBinaries(command, EXTRA_READONLY_SHELL_BINARIES) !== undefined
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

/**
 * Session-scoped capability orientation tracker:
 *
 * - Never hard-blocks `bash`, `powershell`, `eval`, `notebook_exec`, `write`, or `env_request`
 *   with synthetic tool errors. Capability discovery is handled proactively via
 *   `<phi_capabilities>` and `<phi_task_candidates>` (including silent task-file refresh)
 *   plus explicit `capability_search`, without overriding model decisions via `isError: true`.
 * - Tracks session orientation across turns (`continue`, `user_message_retry`, debugging)
 *   without resetting on every `user_prompt`.
 */
export class CapabilityOrientationGate {
  private state: CapabilityOrientationState = 'pending'

  reset(): void {
    this.state = 'pending'
  }

  getState(): CapabilityOrientationState {
    return this.state
  }

  /**
   * Synchronizes orientation state when a substantive execution or official capability call completes.
   */
  observeToolResult(toolName: string, args: unknown, isOfficialScriptTool = false): void {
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

    if (
      input.isOfficialScriptTool === true ||
      isCapabilityDiscoveryOrOfficialTool(input.toolName, input.args)
    ) {
      this.state = 'oriented'
    }
    return undefined
  }
}
