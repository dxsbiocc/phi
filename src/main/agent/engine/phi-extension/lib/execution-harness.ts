import {
  PHI_THINKING_RECOVERY_CLAMP_TAG,
  isStrictNoThinkingRecoveryDowngradeEnv
} from './thinking-loop-guard'
import {
  PHI_THINKING_CHECKPOINT_CLOSE_TAG,
  PHI_THINKING_CHECKPOINT_OPEN_TAG,
  PHI_THINKING_RECOVERY_STAGE1_TAG,
  distillPreLoopThinkingInsights
} from './thinking-loop-distill'
import {
  extractCommandSubstitutions,
  extractQuoteAwareHeredocs,
  stripHeredocBodiesQuoteAware
} from './shell-command-parse'
import {
  detectHeredocInterpreters,
  detectUnmanagedPackageInstall,
  extractNestedShellCommand,
  hasRPackageInstallCall,
  hasUnmanagedPythonInstallCall,
  splitCommandChains,
  splitPipeStages,
  stageCommandBasename,
  stripSudoAndEnvWrappers,
  tokenizeSimpleCommand,
  unquoteToken,
  type HeredocInterpreterKind
} from './shell-stage-parse'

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
  CapabilityOrientationGate,
  isCapabilityDiscoveryOrOfficialTool,
  isCodeExecutionOrScriptWriteBoundary,
  isExecutableScriptPath,
  isReadOnlyShellInspection,
  type CapabilityOrientationInput,
  type CapabilityOrientationState
} from './capability-orientation-gate'

export const MAX_CONSECUTIVE_HARNESS_CONTINUATIONS = 3
export const MAX_INCOMPLETE_TODO_CONSECUTIVE_CONTINUATIONS = 2
export const MAX_THINKING_LOOP_CONSECUTIVE_CONTINUATIONS = 2
export const MAX_PROMPT_HARNESS_CONTINUATIONS = 6
export const MAX_RUN_THINKING_RECOVERY_CONTINUATIONS = 24
export const WRAPPER_DRIFT_BASH_THRESHOLD = 3
export const TODO_STALE_TOOL_CALL_THRESHOLD = 6

const WRAPPER_TROUBLESHOOTING_BASH_RE =
  /(?:wrappers\/(?:runs|bundles)\/|wrun_[0-9a-f-]+|\.nextflow\.log|\b(?:docker|podman)\s+(?:run|inspect|exec|pull|logs)\b|\b(?:singularity|apptainer)\s+(?:exec|run|pull|inspect)\b)/iu

const USER_WAIT_OR_REVIEW_TOOLS = new Set([
  'ask_user_question',
  'ask_user_form',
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

function isUnmanagedPackageInstallStage(stage: string, depth: number): boolean {
  const tokens = stripSudoAndEnvWrappers(tokenizeSimpleCommand(stage))
  if (tokens.length === 0) return false
  const cmd = stageCommandBasename(tokens[0])
  const args = tokens.slice(1).map(unquoteToken)
  if (detectUnmanagedPackageInstall(cmd, args, stage) !== undefined) return true
  if (depth < 3) {
    const nested = extractNestedShellCommand(cmd, args)
    if (nested) return isUnmanagedBashPackageInstall(nested, depth + 1)
  }
  return false
}

function isUnmanagedHeredocBody(
  kind: HeredocInterpreterKind,
  bodyText: string,
  depth: number
): boolean {
  if (!bodyText.trim()) return false
  if (kind === 'shell') {
    return depth < 3 && isUnmanagedBashPackageInstall(bodyText, depth + 1)
  }
  if (kind === 'r') return hasRPackageInstallCall(bodyText)
  return hasUnmanagedPythonInstallCall(bodyText)
}

function hasUnmanagedInterpreterHeredoc(command: string, depth: number): boolean {
  for (const block of extractQuoteAwareHeredocs(command)) {
    for (const kind of detectHeredocInterpreters(block.headerLine)) {
      if (isUnmanagedHeredocBody(kind, block.body, depth)) return true
    }
  }
  return false
}

export function isUnmanagedBashPackageInstall(command: string, depth = 0): boolean {
  if (!command.trim()) return false
  const stripped = stripHeredocBodiesQuoteAware(command)
  for (const chain of splitCommandChains(stripped)) {
    for (const stage of splitPipeStages(chain)) {
      if (isUnmanagedPackageInstallStage(stage, depth)) return true
    }
  }
  if (depth < 3) {
    for (const sub of extractCommandSubstitutions(stripped)) {
      if (isUnmanagedBashPackageInstall(sub, depth + 1)) return true
    }
  }
  return hasUnmanagedInterpreterHeredoc(command, depth)
}

export const MISSING_DEP_ERROR_RE =
  /\b(?:ModuleNotFoundError|ImportError|No module named|command not found|not recognized as an internal or external command)\b|there is no package called|\/bin\/(?:ba|da|z)?sh:\s*(?:\d+:\s*)?[^\s:'"`]+:\s*not found\b/iu

export type PrematureStopKind = 'truncated_turn' | 'incomplete_todos' | 'thinking_loop'

export type PrematureStopDecision =
  { continue: false } | { continue: true; kind: PrematureStopKind; additionalContext: string }

export interface PrematureStopInput {
  text: string
  stopReason?: string
  hasToolCalls: boolean
  hasNonTextOutput?: boolean
  thinkingLoopInterrupted?: boolean
  /** True when the pure-thinking turn ended specifically due to `length` / `max_tokens`. */
  thinkingLoopHitMaxTokens?: boolean
  thinkingLoopExcerpt?: string
  /** Reasoning text captured strictly before the first detected repetition boundary. */
  thinkingLoopPreLoopPrefix?: string
  /** True when the settled assistant turn already executed under a one-shot recovery clamp. */
  recoveryClampApplied?: boolean
  /**
   * When false (or `PHI_DISABLE_THINKING_RECOVERY_DOWNGRADE=1`), disables the
   * 2nd-attempt one-shot recovery clamp/downgrade and stops after 1 soft retry
   * so thinking-level benchmarks remain strictly comparable.
   */
  allowRecoveryDowngrade?: boolean
  toolCallsInRun: number
  awaitingUserOrBackground: boolean
  backgroundJobStarted: boolean
  planModeActive?: boolean
  incompleteTodoCount?: number
  incompleteTodoSamples?: readonly string[]
  consecutiveContinuations: number
  /**
   * Consecutive pure-thinking failures (separate from `truncated_turn` / `incomplete_todos`
   * continuations so a prior text truncation never skips the 1st soft thinking-loop retry).
   * Falls back to `consecutiveContinuations` when omitted.
   */
  consecutiveThinkingFailures?: number
  totalContinuations: number
  /**
   * Run-scoped count of thinking-loop recovery continuations, decoupled from
   * `MAX_PROMPT_HARNESS_CONTINUATIONS` so long multi-step runs that make tool
   * progress never terminate abruptly on a 7th isolated thinking hiccup.
   */
  thinkingContinuationsInRun?: number
  signalAborted: boolean
}

export interface ToolResultGuidanceInput {
  toolName: string
  resultText: string
  activeTools: ReadonlySet<string>
  loopNotice?: string
  pollingNotice?: string
  wrapperDriftNotice?: string
  todoSyncNotice?: string
}

export function isWrapperTroubleshootingBashCall(toolName: string, args: unknown): boolean {
  if (toolName !== 'bash' && toolName !== 'powershell') return false
  if (args && typeof args === 'object' && (args as { async?: unknown }).async === true) {
    return false
  }
  const command = stringField(args, 'command')
  return Boolean(command && WRAPPER_TROUBLESHOOTING_BASH_RE.test(command))
}

function stringField(record: unknown, key: string): string {
  if (!record || typeof record !== 'object') return ''
  const value = (record as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

function hasManagedEcosystemTools(activeTools: ReadonlySet<string>): boolean {
  return MANAGED_ENV_OR_CAPABILITY_TOOLS.some((name) => activeTools.has(name))
}

export type BeforeAgentStartPromptKind =
  'user_prompt' | 'stop_continuation' | 'background_or_system_wakeup'

export function classifyBeforeAgentStartPrompt(prompt: unknown): BeforeAgentStartPromptKind {
  if (typeof prompt !== 'string') return 'user_prompt'
  const trimmed = prompt.trimStart()
  if (
    trimmed.startsWith('<phi_execution_harness>') ||
    trimmed.includes('\n\n<phi_execution_harness>\n') ||
    trimmed.startsWith('<system-injection>\n') ||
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

export function unmanagedPackageInstallReason(
  toolName: string,
  input: unknown,
  activeTools: ReadonlySet<string>
): string | undefined {
  if (!hasManagedEcosystemTools(activeTools)) return undefined
  if (toolName === 'eval') {
    const code = stringField(input, 'code') || stringField(input, 'source')
    return hasUnmanagedPythonInstallCall(code) || hasRPackageInstallCall(code)
      ? unmanagedInstallMessage(activeTools)
      : undefined
  }
  if (toolName === 'bash') {
    const command = stringField(input, 'command')
    return isUnmanagedBashPackageInstall(command) ? unmanagedInstallMessage(activeTools) : undefined
  }
  return undefined
}

function unmanagedInstallMessage(activeTools: ReadonlySet<string>): string {
  const alternatives = [
    ...(activeTools.has('env_diagnose')
      ? ['`env_diagnose(topic="managed", package="<pkg>")` (to reuse an existing managed env)']
      : []),
    ...(activeTools.has('capability_search') ? ['`capability_search` (for Phi modules)'] : []),
    ...(activeTools.has('env_request') ? ['`env_request`'] : []),
    ...(activeTools.has('env_build') ? ['`env_build`'] : [])
  ]
  const altClause =
    alternatives.length > 0
      ? `Use ${alternatives.join(' / ')} instead.`
      : 'Use Phi-managed environment tools instead.'
  const rClause = activeTools.has('env_request')
    ? ' For R packages request `r-<lowercase>` names (e.g. `env_request(packages=["r-omicwas"], environment="phi:r@1")`); packages that exist only on CRAN are built from CRAN source automatically.'
    : ''
  return (
    'Phi blocked unmanaged host package installation (`pip`/`conda`/`mamba`/`install.packages`). ' +
    altClause +
    rClause
  )
}

function isLengthStopReason(stopReason: string | undefined): boolean {
  return stopReason === 'length' || stopReason === 'max_tokens'
}

function shouldSkipPrematureStop(input: PrematureStopInput): boolean {
  return (
    input.signalAborted ||
    (input.stopReason !== 'stop' && !isLengthStopReason(input.stopReason)) ||
    input.hasToolCalls ||
    input.consecutiveContinuations >= MAX_CONSECUTIVE_HARNESS_CONTINUATIONS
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

function buildThinkingRecoveryDecision(
  input: PrematureStopInput,
  isPureThinkingLengthStop: boolean
): PrematureStopDecision {
  const thinkingTotal = input.thinkingContinuationsInRun ?? input.totalContinuations
  if (
    input.awaitingUserOrBackground ||
    input.recoveryClampApplied ||
    thinkingTotal >= MAX_RUN_THINKING_RECOVERY_CONTINUATIONS
  ) {
    return { continue: false }
  }
  const allowRecoveryDowngrade =
    input.allowRecoveryDowngrade ?? !isStrictNoThinkingRecoveryDowngradeEnv()
  const maxContinuations = allowRecoveryDowngrade ? MAX_THINKING_LOOP_CONSECUTIVE_CONTINUATIONS : 1
  const thinkingFailures = input.consecutiveThinkingFailures ?? input.consecutiveContinuations
  if (thinkingFailures >= maxContinuations) return { continue: false }

  if (thinkingFailures === 0) {
    const distilled = distillPreLoopThinkingInsights(
      input.thinkingLoopPreLoopPrefix ?? input.thinkingLoopExcerpt
    )
    const checkpointBlock = distilled
      ? `\n\n${PHI_THINKING_CHECKPOINT_OPEN_TAG}\n${distilled}\n${PHI_THINKING_CHECKPOINT_CLOSE_TAG}`
      : ''
    const reasonLine =
      isPureThinkingLengthStop || input.thinkingLoopHitMaxTokens
        ? 'The previous turn exhausted the model output length limit (`length` / `max_tokens`) during internal reasoning without producing any visible response or tool call.'
        : 'The previous turn was interrupted because internal reasoning entered a repetitive or excessively long thinking loop without producing a response or tool call.'
    return {
      continue: true,
      kind: 'thinking_loop',
      additionalContext:
        '<phi_execution_harness>\n' +
        `${PHI_THINKING_RECOVERY_STAGE1_TAG}\n` +
        reasonLine +
        ' The aborted reasoning block was rolled back to keep context clean.' +
        checkpointBlock +
        '\n\nDo not re-derive from scratch or keep deliberating in circles — commit to one concrete action now: invoke the single next tool call directly, deliver your final answer, or ask the user if a missing decision blocks progress.\n' +
        '</phi_execution_harness>'
    }
  }

  return {
    continue: true,
    kind: 'thinking_loop',
    additionalContext:
      '<phi_execution_harness>\n' +
      `${PHI_THINKING_RECOVERY_CLAMP_TAG}\n` +
      'This is the second consecutive turn that ended in pure internal reasoning without producing any visible response or tool call. ' +
      'Prior aborted reasoning attempts have been rolled back cleanly, and a one-shot thinking clamp is active for this recovery turn only (session thinking level is unchanged).' +
      '\n\nTie-breaker rule — stop deliberating immediately (/no_think): if deciding between plausible approaches, pick the simplest verifiable tool call or check and execute it now, or emit a concise direct response.\n' +
      '</phi_execution_harness>'
  }
}

function buildNonThinkingStopDecision(
  input: PrematureStopInput,
  hasVisibleText: boolean
): PrematureStopDecision {
  if (input.totalContinuations >= MAX_PROMPT_HARNESS_CONTINUATIONS) return { continue: false }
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
  if (!input.hasNonTextOutput && !hasVisibleText) {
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
        'Do not end the turn while unfinished todo items remain. Execute the next pending/in_progress task directly via tools, update completed/dropped/blocked items with `todo`, or call `ask_user_question` / `ask_user_form` if a missing user decision genuinely blocks progress.\n' +
        '</phi_execution_harness>'
    }
  }
  return { continue: false }
}

export function inspectPrematureStop(input: PrematureStopInput): PrematureStopDecision {
  if (shouldSkipPrematureStop(input)) return { continue: false }
  const hasVisibleText = input.text.trim().length > 0
  const isPureThinkingLengthStop =
    isLengthStopReason(input.stopReason) && !hasVisibleText && !input.hasNonTextOutput
  const isPureThinkingFailure =
    (Boolean(input.thinkingLoopInterrupted) || isPureThinkingLengthStop) &&
    !hasVisibleText &&
    !input.hasNonTextOutput
  return isPureThinkingFailure
    ? buildThinkingRecoveryDecision(input, isPureThinkingLengthStop)
    : buildNonThinkingStopDecision(input, hasVisibleText)
}

function capabilityOrMissingDepNotice(input: ToolResultGuidanceInput): string | undefined {
  if (!hasManagedEcosystemTools(input.activeTools)) return undefined
  if (
    (input.toolName === 'eval' || input.toolName === 'bash') &&
    MISSING_DEP_ERROR_RE.test(input.resultText)
  ) {
    const envTools = [
      ...(input.activeTools.has('env_diagnose')
        ? ['`env_diagnose(topic="managed", package="<pkg>")`']
        : []),
      ...(input.activeTools.has('env_request') ? ['`env_request`'] : []),
      ...(input.activeTools.has('env_build') ? ['`env_build`'] : [])
    ]
    if (input.activeTools.has('capability_search')) {
      const envClause =
        envTools.length > 0 ? ` or reuse/provision packages via ${envTools.join(' / ')}` : ''
      return (
        'Missing library or command detected. Check `capability_search` for an official Phi module' +
        `${envClause} instead of host installs.`
      )
    }
    if (envTools.length > 0) {
      return `Missing library or command detected. Reuse or provision packages via ${envTools.join(' / ')} instead of host installs.`
    }
  }
  return undefined
}

export function inspectToolResultGuidance(input: ToolResultGuidanceInput): {
  guidance?: string
} {
  const notices: string[] = []
  const capabilityNotice = capabilityOrMissingDepNotice(input)
  if (capabilityNotice) notices.push(capabilityNotice)
  if (input.loopNotice) notices.push(input.loopNotice)
  if (input.pollingNotice) notices.push(input.pollingNotice)
  if (input.wrapperDriftNotice) notices.push(input.wrapperDriftNotice)
  if (input.todoSyncNotice) notices.push(input.todoSyncNotice)
  if (notices.length === 0) return {}
  return {
    guidance: `<phi_execution_harness>\n${notices.join('\n')}\n</phi_execution_harness>`
  }
}
