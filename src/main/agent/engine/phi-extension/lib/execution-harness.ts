export {
  LOOP_BLOCK_IDENTICAL_FAILURES,
  LOOP_WARN_CONSECUTIVE_ERRORS,
  LOOP_WARN_IDENTICAL_FAILURES,
  ToolLoopGuard,
  isPollingOrStatusTool,
  isStateModifyingToolCall,
  normalizeToolArgsKey,
  normalizeToolErrorKey,
  toolCallFingerprint,
  toolErrorFingerprint,
  type LoopGuardCheckInput,
  type LoopGuardResultInput
} from './tool-loop-guard'
export {
  inspectToolPreflight,
  toolPreflightReason,
  type ToolPreflightKind,
  type ToolPreflightResult
} from './tool-preflight'
import {
  extractBashCommandTerms,
  extractEnvRequestPackageNames,
  extractMissingDependencyTerms,
  extractWriteScriptCommandTerms,
  midRunWrapperBlockReason
} from './midrun-wrapper-gate'
import {
  inspectOrphanBackgroundRunsOnStop as inspectOrphanBackgroundRunsOnStopCore,
  inspectOrphanWrapperOnStop as inspectOrphanWrapperOnStopCore,
  type OrphanWrapperStopInput as ActiveOrphanWrapperStopInput
} from './active-wrapper-guard'
export {
  POLL_BLOCK_UNCHANGED_PROBES,
  POLL_BLOCK_WAIT_TIMEOUTS,
  POLL_WARN_UNCHANGED_PROBES,
  POLL_WARN_WAIT_TIMEOUTS,
  PollingCircuitBreaker,
  isReadOnlyBashProbe,
  type PollingAfterToolResultInput,
  type PollingBeforeToolCallInput
} from './polling-breaker'

export {
  extractBashCommandTerms,
  extractEnvRequestPackageNames,
  extractMissingDependencyTerms,
  extractWriteScriptCommandTerms,
  midRunWrapperBlockReason
}
export {
  activeWrapperOverlapBlockReason,
  extractActiveWrapperTargets,
  type ActiveWrapperOverlapInput,
  type ActiveWrapperRunInfo,
  type ActiveWrapperTargets
} from './active-wrapper-guard'

export type OrphanWrapperStopInput = Omit<
  ActiveOrphanWrapperStopInput,
  'maxConsecutiveContinuations' | 'maxPromptContinuations'
>

export function inspectOrphanWrapperOnStop(
  input: OrphanWrapperStopInput
): { continue: false } | { continue: true; additionalContext: string } {
  return inspectOrphanWrapperOnStopCore({
    ...input,
    maxConsecutiveContinuations: MAX_CONSECUTIVE_HARNESS_CONTINUATIONS,
    maxPromptContinuations: MAX_PROMPT_HARNESS_CONTINUATIONS
  })
}

export function inspectOrphanBackgroundRunsOnStop(
  input: OrphanWrapperStopInput
): { continue: false } | { continue: true; additionalContext: string } {
  return inspectOrphanBackgroundRunsOnStopCore({
    ...input,
    maxConsecutiveContinuations: MAX_CONSECUTIVE_HARNESS_CONTINUATIONS,
    maxPromptContinuations: MAX_PROMPT_HARNESS_CONTINUATIONS
  })
}

export const MAX_CONSECUTIVE_HARNESS_CONTINUATIONS = 3
export const MAX_INCOMPLETE_TODO_CONSECUTIVE_CONTINUATIONS = 2
export const MAX_PROMPT_HARNESS_CONTINUATIONS = 6
export const MAX_CAPABILITY_NUDGES_PER_PROMPT = 2

const PHI_CAPABILITY_DISCOVERY_TOOLS = new Set([
  'capability_search',
  'capability_install',
  'find_skills',
  'skill_run',
  'Wrapper'
])

const PHI_ENV_OR_GENERAL_TOOLS = new Set([
  'check_environment',
  'env_diagnose',
  'env_build',
  'env_request',
  'env_setup_wsl',
  'download_file',
  'General'
])

const USER_WAIT_OR_REVIEW_TOOLS = new Set([
  'ask_user_question',
  'enter_plan_mode',
  'propose',
  'propose_plan_steps',
  'propose_plan_markdown'
])

const NON_ERROR_USER_DENIED_OR_DEFERRED_RE =
  /"requiresSessionRefresh"\s*:\s*true|用户(?:拒绝|取消)|操作已取消|\buser\s+(?:denied|declined|rejected|cancelled|canceled)\b|\b(?:denied|declined|rejected)\s+by\s+(?:the\s+)?user\b/iu

const ERROR_USER_DENIED_OR_DEFERRED_RE =
  /requiresSessionRefresh|\b(?:policy_updated_deny|tool_policy_denied)\b|用户(?:拒绝|取消)|操作已取消|构建已中止|\buser\s+(?:denied|declined|rejected|cancelled|canceled|must\s+build\s+it\s+first)\b|\b(?:denied|declined|rejected)\s+by\s+(?:the\s+)?user\b|\bapproval\s+(?:is\s+unavailable\s+or\s+)?(?:denied|declined|rejected|cancelled|canceled)\b|\bpreparation\s+was\s+declined\b/iu

const BACKGROUND_WAKEUP_PROMPT_RE =
  /^<phi_(?:agent_run_finished|wrapper_run_finished|plan_run_finished|research_plan_paused|shell_jobs?_finished)>/u

const INCOMPLETE_TODO_STATUSES = new Set(['pending', 'in_progress'])

const MANAGED_ENV_OR_CAPABILITY_TOOLS = ['capability_search', 'env_build', 'env_request'] as const

const EVAL_PIP_INSTALL_RE =
  /(?:^|\n)\s*%(?:pip|conda|mamba)\b|\bsubprocess\.(?:run|check_call|check_output|Popen)\s*\([^)]*\b(?:pip|conda|mamba)\b[^)]*\binstall\b/u
const BASH_PACKAGE_INSTALL_RE =
  /(?:^|[;&|\n]\s*)(?:(?:sudo\s+)?(?:python\d*(?:\.\d+)?\s+-m\s+)?(?:uv\s+)?pip\d*\s+install|(?:conda|mamba|micromamba)\s+(?:install|create)|Rscript\b[^\n]*(?:install\.packages|BiocManager::install)\s*\()/u
const INSTALL_DRY_FLAG_RE = /\s(?:--help|-h|--version|-V|--dry-run)\b/u

export const MISSING_DEP_ERROR_RE =
  /\b(?:ModuleNotFoundError|ImportError|No module named|command not found|not recognized as an internal or external command)\b|there is no package called|\/bin\/(?:ba|da|z)?sh:\s*(?:\d+:\s*)?[^\s:'"`]+:\s*not found\b/iu

const AD_HOC_BASH_SCRIPT_RE =
  /\b(?:python\d*(?:\.\d+)?|Rscript|perl|ruby|curl|wget|aria2c)\b|<<['"]?EOF/u

export type PrematureStopKind =
  'unfinished_narration' | 'truncated_turn' | 'unbacked_background_claim' | 'incomplete_todos'

export type PrematureStopDecision =
  { continue: false } | { continue: true; kind: PrematureStopKind; additionalContext: string }

export interface PrematureStopInput {
  text: string
  stopReason?: string
  hasToolCalls: boolean
  hasNonTextOutput?: boolean
  toolCallsInRun: number
  awaitingUserOrBackground: boolean
  backgroundJobStarted: boolean
  planModeActive?: boolean
  incompleteTodoCount?: number
  incompleteTodoSamples?: readonly string[]
  consecutiveContinuations: number
  totalContinuations: number
  signalAborted: boolean
}

export interface PreRoutedCapabilityHint {
  type: string
  id: string
  title: string
  installed: boolean
  action: string
}

export interface PreRoutedCapabilityGateInput {
  toolName: string
  input: unknown
  activeTools: ReadonlySet<string>
  preRoutedCapabilities: readonly PreRoutedCapabilityHint[]
  discoveredCapabilities: boolean
  preCallGateBlockedInRun: boolean
}

export interface ToolResultGuidanceInput {
  toolName: string
  args: unknown
  resultText: string
  isError: boolean
  durationMs: number
  activeTools: ReadonlySet<string>
  discoveredCapabilitiesOrEnv: boolean
  adHocExecutionCount: number
  capabilityNudgeCount: number
  loopNotice?: string
  pollingNotice?: string
  matchedMissingCapabilities?: readonly PreRoutedCapabilityHint[]
}

function stringField(record: unknown, key: string): string {
  if (!record || typeof record !== 'object') return ''
  const value = (record as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

function hasManagedEcosystemTools(activeTools: ReadonlySet<string>): boolean {
  return MANAGED_ENV_OR_CAPABILITY_TOOLS.some((name) => activeTools.has(name))
}

export function isPhiCapabilityDiscoveryTool(toolName: string): boolean {
  if (toolName === 'General') return false
  if (PHI_CAPABILITY_DISCOVERY_TOOLS.has(toolName)) return true
  if (toolName.startsWith('mcp__')) return true
  return /^[A-Z][A-Za-z0-9_-]*$/.test(toolName)
}

export function isPhiEcosystemDiscoveryTool(toolName: string): boolean {
  if (PHI_ENV_OR_GENERAL_TOOLS.has(toolName)) return true
  return isPhiCapabilityDiscoveryTool(toolName)
}

export type BeforeAgentStartPromptKind =
  'user_prompt' | 'stop_continuation' | 'background_or_system_wakeup'

export function classifyBeforeAgentStartPrompt(prompt: unknown): BeforeAgentStartPromptKind {
  if (typeof prompt !== 'string') return 'user_prompt'
  const trimmed = prompt.trimStart()
  if (
    trimmed.startsWith('<phi_execution_harness>') ||
    trimmed.startsWith('The previous response was interrupted by the provider connection.') ||
    trimmed.startsWith('<system-reminder>\nYou stopped with ')
  ) {
    return 'stop_continuation'
  }
  if (
    BACKGROUND_WAKEUP_PROMPT_RE.test(trimmed) ||
    trimmed.startsWith(
      "Resume the user's latest intent. Re-read kept recent messages above the summary"
    )
  ) {
    return 'background_or_system_wakeup'
  }
  return 'user_prompt'
}

export function isUserWaitOrReviewTool(toolName: string): boolean {
  return USER_WAIT_OR_REVIEW_TOOLS.has(toolName)
}

export function isUserDeniedOrDeferredToolOutcome(input: {
  isError: boolean
  resultText: string
  details?: unknown
}): boolean {
  const { isError, resultText, details } = input
  if (details && typeof details === 'object') {
    const record = details as {
      requiresSessionRefresh?: unknown
      declined?: unknown
      status?: unknown
      message?: unknown
    }
    if (record.requiresSessionRefresh === true || record.declined === true) return true
    if (
      record.status === 'declined' ||
      record.status === 'aborted' ||
      record.status === 'cancelled' ||
      record.status === 'denied'
    ) {
      return true
    }
    if (
      record.status === 'notReady' &&
      typeof record.message === 'string' &&
      ERROR_USER_DENIED_OR_DEFERRED_RE.test(record.message)
    ) {
      return true
    }
  }
  return isError
    ? ERROR_USER_DENIED_OR_DEFERRED_RE.test(resultText)
    : NON_ERROR_USER_DENIED_OR_DEFERRED_RE.test(resultText)
}

export function isBackgroundToolInvocation(
  toolName: string,
  args: unknown,
  _resultText = '',
  details?: unknown
): boolean {
  void _resultText
  if (args && typeof args === 'object') {
    const record = args as Record<string, unknown>
    if (record.background === true || record.async === true) return true
  }
  if ((toolName === 'bash' || toolName === 'eval') && details && typeof details === 'object') {
    const d = details as Record<string, unknown>
    if (d.background === true || (typeof d.jobId === 'string' && d.jobId.trim().length > 0)) {
      return true
    }
  }
  return false
}

export function isAdHocCodeOrDownloadCall(toolName: string, args: unknown): boolean {
  if (toolName === 'eval') return true
  if (toolName !== 'bash') return false
  const command = stringField(args, 'command')
  return AD_HOC_BASH_SCRIPT_RE.test(command) || command.includes('\n')
}

export function unmanagedPackageInstallReason(
  toolName: string,
  input: unknown,
  activeTools: ReadonlySet<string>
): string | undefined {
  if (!hasManagedEcosystemTools(activeTools)) return undefined
  if (toolName === 'eval') {
    const code = stringField(input, 'code') || stringField(input, 'source')
    return EVAL_PIP_INSTALL_RE.test(code) && !INSTALL_DRY_FLAG_RE.test(code)
      ? unmanagedInstallMessage(activeTools)
      : undefined
  }
  if (toolName === 'bash') {
    const command = stringField(input, 'command')
    return BASH_PACKAGE_INSTALL_RE.test(command) && !INSTALL_DRY_FLAG_RE.test(command)
      ? unmanagedInstallMessage(activeTools)
      : undefined
  }
  return undefined
}

function unmanagedInstallMessage(activeTools: ReadonlySet<string>): string {
  const alternatives = [
    ...(activeTools.has('capability_search') ? ['`capability_search` (for Phi modules)'] : []),
    ...(activeTools.has('env_request') ? ['`env_request`'] : []),
    ...(activeTools.has('env_build') ? ['`env_build`'] : [])
  ]
  const altClause =
    alternatives.length > 0
      ? `Use ${alternatives.join(' / ')} instead.`
      : 'Use Phi-managed environment tools instead.'
  return (
    'Phi blocked unmanaged host package installation (`pip`/`conda`/`mamba`/`install.packages`). ' +
    altClause
  )
}

/** @deprecated Heuristic pre-routing gate removed; always returns undefined. */
export function preRoutedCapabilityBlockReason(
  input: PreRoutedCapabilityGateInput
): string | undefined {
  void input
  return undefined
}

function isLengthStopReason(stopReason: string | undefined): boolean {
  return stopReason === 'length' || stopReason === 'max_tokens'
}

function shouldSkipPrematureStop(input: PrematureStopInput): boolean {
  return (
    input.signalAborted ||
    (input.stopReason !== 'stop' && !isLengthStopReason(input.stopReason)) ||
    input.hasToolCalls ||
    input.consecutiveContinuations >= MAX_CONSECUTIVE_HARNESS_CONTINUATIONS ||
    input.totalContinuations >= MAX_PROMPT_HARNESS_CONTINUATIONS
  )
}

export function extractIncompleteTodosFromToolResult(details: unknown): string[] | undefined {
  if (!details || typeof details !== 'object') return undefined
  const record = details as { phases?: unknown; todos?: unknown }
  const collectFromTasks = (tasks: readonly unknown[]): string[] => {
    const incomplete: string[] = []
    for (const task of tasks) {
      if (!task || typeof task !== 'object') continue
      const item = task as { content?: unknown; status?: unknown }
      const status = typeof item.status === 'string' ? item.status.trim() : ''
      const content = typeof item.content === 'string' ? item.content.trim() : ''
      if (content && INCOMPLETE_TODO_STATUSES.has(status)) {
        incomplete.push(content)
      }
    }
    return incomplete
  }
  if (Array.isArray(record.phases)) {
    const incomplete: string[] = []
    for (const phase of record.phases) {
      if (!phase || typeof phase !== 'object') continue
      const tasks = (phase as { tasks?: unknown }).tasks
      if (Array.isArray(tasks)) incomplete.push(...collectFromTasks(tasks))
    }
    return incomplete
  }
  if (Array.isArray(record.todos)) {
    return collectFromTasks(record.todos)
  }
  return undefined
}

export function inspectPrematureStop(input: PrematureStopInput): PrematureStopDecision {
  if (shouldSkipPrematureStop(input)) return { continue: false }

  if (isLengthStopReason(input.stopReason)) {
    return {
      continue: true,
      kind: 'truncated_turn',
      additionalContext:
        '<phi_execution_harness>\n' +
        'Response truncated by model output length limit (`length` / `max_tokens`). ' +
        'Continue directly from where it stopped without repeating completed work.\n' +
        '</phi_execution_harness>'
    }
  }

  if (input.awaitingUserOrBackground) return { continue: false }

  if (!input.hasNonTextOutput && input.text.trim().length === 0) {
    return {
      continue: true,
      kind: 'truncated_turn',
      additionalContext:
        '<phi_execution_harness>\n' +
        'Previous response ended empty. Continue and deliver the answer without repeating completed work.\n' +
        '</phi_execution_harness>'
    }
  }

  const incompleteTodoCount = input.incompleteTodoCount ?? 0
  if (
    incompleteTodoCount > 0 &&
    !input.backgroundJobStarted &&
    !input.planModeActive &&
    input.consecutiveContinuations < MAX_INCOMPLETE_TODO_CONSECUTIVE_CONTINUATIONS
  ) {
    const samples = (input.incompleteTodoSamples ?? []).filter(Boolean).slice(0, 5)
    const sampleSummary = samples.length > 0 ? `: ${samples.join('; ')}` : ''
    return {
      continue: true,
      kind: 'incomplete_todos',
      additionalContext:
        '<phi_execution_harness>\n' +
        `${incompleteTodoCount} todo item(s) remain pending or in_progress${sampleSummary}. ` +
        'Do not end the turn while unfinished todo items remain. Execute the next pending/in_progress task directly via tools, update completed/dropped/blocked items with `todo`, or call `ask_user_question` if a missing user decision genuinely blocks progress.\n' +
        '</phi_execution_harness>'
    }
  }

  return { continue: false }
}

function capabilityOrMissingDepNotice(input: ToolResultGuidanceInput): string | undefined {
  if (!hasManagedEcosystemTools(input.activeTools)) return undefined
  if (
    (input.toolName === 'eval' || input.toolName === 'bash') &&
    MISSING_DEP_ERROR_RE.test(input.resultText)
  ) {
    const envTools = [
      ...(input.activeTools.has('env_request') ? ['`env_request`'] : []),
      ...(input.activeTools.has('env_build') ? ['`env_build`'] : [])
    ]
    if (input.activeTools.has('capability_search')) {
      const envClause =
        envTools.length > 0 ? ` or provision packages via ${envTools.join(' / ')}` : ''
      return (
        'Missing library or command detected. Check `capability_search` for an official Phi module' +
        `${envClause} instead of host installs.`
      )
    }
    if (envTools.length > 0) {
      return `Missing library or command detected. Provision packages via ${envTools.join(' / ')} instead of host installs.`
    }
  }
  return undefined
}

export function inspectToolResultGuidance(input: ToolResultGuidanceInput): {
  guidance?: string
  incrementCapabilityNudge?: boolean
} {
  const notices: string[] = []
  const capabilityNotice = capabilityOrMissingDepNotice(input)
  if (capabilityNotice) notices.push(capabilityNotice)
  if (input.loopNotice) notices.push(input.loopNotice)
  if (input.pollingNotice) notices.push(input.pollingNotice)
  if (notices.length === 0) return {}
  return {
    guidance: `<phi_execution_harness>\n${notices.join('\n')}\n</phi_execution_harness>`
  }
}
