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
export const MAX_PROMPT_HARNESS_CONTINUATIONS = 6
export const LONG_FOREGROUND_TOOL_THRESHOLD_MS = 25_000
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
  'propose_plan_steps',
  'propose_plan_markdown',
  'capability_install',
  'env_build',
  'env_request',
  'env_setup_wsl'
])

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

const NEXT_ACTION_LINE_RE =
  /(?:^|\n)\s*(?:推荐下一步|建议下一步|Suggested next(?: action| step)?|(?:Recommended )?Next steps?)\s*[：:][^\n]*$/giu
const PHI_NEXT_ACTION_TAG_RE = /<phi_next_action>[\s\S]*?<\/phi_next_action>/giu
const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/gu

const USER_QUESTION_ENDING_RE =
  /[?？]\s*$|(?:\b(?:would you like|should i|do you want|let me know if|please confirm)\b|请告诉我|请确认|是否需要|需要我[^。！\n]*吗|你希望我)/iu

const ZH_UNFINISHED_NARRATION_RE =
  /(?:(?:^|[。！？；\n]\s*)(?:我|咱们)?(?:先|接下来|下面|现在|马上|立即|准备|开始|继续)(?:去|来)?(?:核对|检查|查看|读取|验证|核实|运行|执行|测试|分析|看看|确认|排查|下载|解压|构建|搜索|检索|查找|安装|配置|调用|尝试|处理|统计|计算|绘制|生成|还原|比对|筛选|汇总|定位)|(?:让我|容我)先?(?:核对|检查|查看|读取|验证|运行|分析|看看|确认|排查|搜索|检索|尝试|统计)|正在(?:核对|检查|查看|读取|验证|运行|分析|下载|解压|处理|统计|检索)|先[^。！？\n]{1,48}再(?:决定|判断|继续|处理|分析|选择|还原|确认))/u

const EN_UNFINISHED_NARRATION_RE =
  /(?:\b(?:let me|i'll|i will|next,?\s+i(?:'ll| will)|now\s+i(?:'ll| will)|first,?\s+(?:let me|i'll|i will)|i am going to|going to)\s+(?:first\s+|now\s+)?(?:check|inspect|verify|read|run|execute|test|analyze|analyse|look\s+at|examine|confirm|search|download|extract|build|install|query|compute|count|parse|probe|investigate)\b|\bfirst\s+(?:check|inspect|verify|examine|read)\b[^.!?\n]{1,80}\bbefore\s+deciding\b)/iu

const UNBACKED_BACKGROUND_CLAIM_RE =
  /(?:已在后台运行|已挂入后台|正在后台(?:运行|执行)|后台执行中|\brunning in the background\b|\bstarted in the background\b)/iu

export type PrematureStopKind =
  'unfinished_narration' | 'truncated_turn' | 'unbacked_background_claim'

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

export function isUserWaitOrReviewTool(toolName: string): boolean {
  return USER_WAIT_OR_REVIEW_TOOLS.has(toolName)
}

export function isBackgroundToolInvocation(
  toolName: string,
  args: unknown,
  resultText = ''
): boolean {
  if (!args || typeof args !== 'object') return false
  const record = args as Record<string, unknown>
  if (record.background === true || record.async === true) return true
  return (
    (toolName === 'bash' || toolName === 'eval') && /backgrounded|job[_\s-]?id/iu.test(resultText)
  )
}

export function isAdHocCodeOrDownloadCall(toolName: string, args: unknown): boolean {
  if (toolName === 'eval') return true
  if (toolName !== 'bash') return false
  const command = stringField(args, 'command')
  return AD_HOC_BASH_SCRIPT_RE.test(command) || command.includes('\n')
}

function envInspectionToolNames(activeTools: ReadonlySet<string>): string {
  return activeTools.has('check_environment')
    ? '`check_environment` / `env_diagnose`'
    : '`env_diagnose`'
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
  const step3 = activeTools.has('env_build')
    ? '(3) prepare or extend reproducible managed environments via `env_build` (e.g. `phi:python@1`, `phi:r@1`, `phi:nextflow@1`) or `env_request`.'
    : activeTools.has('env_request')
      ? '(3) extend reproducible managed environments via `env_request` (e.g. against `phi:python@1` or `phi:r@1`) after checking `env_diagnose`.'
      : '(3) confirm available runtimes with `env_diagnose` before running domain code.'
  return (
    'Phi blocked unmanaged host package installation (`%pip`, `pip install`, `conda/mamba install`, or `install.packages`) in `eval`/`bash`. ' +
    'Follow Phi’s capability and environment workflow instead: ' +
    '(1) call `capability_search` first to check for official Phi Wrappers, Skills, Plugins, or MCP Connectors (and `capability_install` if one fits); ' +
    `(2) inspect runtimes with ${envInspectionToolNames(activeTools)}; ` +
    step3
  )
}

export function preRoutedCapabilityBlockReason(
  input: PreRoutedCapabilityGateInput
): string | undefined {
  if (input.toolName === 'eval') return undefined
  const actionable = input.preRoutedCapabilities.filter((cap) => cap.type !== 'wrapper')
  if (actionable.length === 0 || input.discoveredCapabilities || input.preCallGateBlockedInRun) {
    return undefined
  }
  if (!isAdHocCodeOrDownloadCall(input.toolName, input.input)) return undefined
  const hasInstalledMatch = actionable.some((cap) => cap.installed)
  if (!hasManagedEcosystemTools(input.activeTools) && !hasInstalledMatch) return undefined

  const listed = actionable
    .slice(0, 3)
    .map((cap) => {
      const status = cap.installed ? 'installed' : 'available'
      const action = cap.action.trim()
      const suffix = action ? ` -> ${action}` : cap.installed ? '' : ' -> call capability_search'
      return `- [${status}] ${cap.type}: ${cap.title} (${cap.id})${suffix}`
    })
    .join('\n')

  return (
    'Phi paused ad-hoc script/download execution once because matching Phi capabilities were pre-routed for this request:\n' +
    `${listed}\n` +
    'Check or use a matching installed capability (or call `capability_search` / `capability_install`) first before writing custom code. ' +
    'If none of these fit after checking, you may proceed with custom execution.'
  )
}

function stripTrailingSuggestions(raw: string): string {
  return raw.replace(PHI_NEXT_ACTION_TAG_RE, '').replace(NEXT_ACTION_LINE_RE, '').trim()
}

function tailSegment(prose: string): string {
  const paragraphs = prose
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean)
  const lastParagraph = paragraphs.at(-1) ?? prose.trim()
  return lastParagraph.slice(-360)
}

function isLengthStopReason(stopReason: string | undefined): boolean {
  return stopReason === 'length' || stopReason === 'max_tokens'
}

function shouldSkipPrematureStop(input: PrematureStopInput): boolean {
  return (
    input.signalAborted ||
    (input.stopReason !== 'stop' && !isLengthStopReason(input.stopReason)) ||
    input.hasToolCalls ||
    input.awaitingUserOrBackground ||
    input.consecutiveContinuations >= MAX_CONSECUTIVE_HARNESS_CONTINUATIONS ||
    input.totalContinuations >= MAX_PROMPT_HARNESS_CONTINUATIONS
  )
}

function isTruncatedOutput(
  toolCallsInRun: number,
  cleaned: string,
  prose: string,
  hasNonTextOutput: boolean
): boolean {
  if (!hasNonTextOutput && cleaned.length === 0) return true
  const unclosedFence = (cleaned.match(/```/g)?.length ?? 0) % 2 === 1
  if (unclosedFence) return true
  if (toolCallsInRun <= 0) return false
  return /[:：,，、…]\s*$/u.test(prose) || /\.\.\.\s*$/.test(prose)
}

function hasUnfinishedNarrationTail(prose: string): boolean {
  const tail = tailSegment(prose)
  if (!tail || USER_QUESTION_ENDING_RE.test(tail)) return false
  return ZH_UNFINISHED_NARRATION_RE.test(tail) || EN_UNFINISHED_NARRATION_RE.test(tail)
}

export function inspectPrematureStop(input: PrematureStopInput): PrematureStopDecision {
  if (shouldSkipPrematureStop(input)) return { continue: false }

  if (isLengthStopReason(input.stopReason)) {
    return {
      continue: true,
      kind: 'truncated_turn',
      additionalContext:
        '<phi_execution_harness>\n' +
        'Premature stop detected: the previous response hit the model output length limit (`length` / `max_tokens`) before finishing. ' +
        'Continue directly from where the response was cut off without repeating completed tool calls or already-delivered sections, and deliver a complete final answer.\n' +
        '</phi_execution_harness>'
    }
  }

  const cleaned = stripTrailingSuggestions(input.text)
  const prose = cleaned.replace(FENCED_CODE_BLOCK_RE, ' ').trim()

  if (isTruncatedOutput(input.toolCallsInRun, cleaned, prose, Boolean(input.hasNonTextOutput))) {
    return {
      continue: true,
      kind: 'truncated_turn',
      additionalContext:
        '<phi_execution_harness>\n' +
        'Premature stop detected: the previous response ended empty or mid-output while the task is still incomplete. ' +
        'Continue from the retained conversation and tool outputs without repeating completed steps, execute the remaining verification or tool calls, and deliver a complete verified answer.\n' +
        '</phi_execution_harness>'
    }
  }

  if (!input.backgroundJobStarted && UNBACKED_BACKGROUND_CLAIM_RE.test(prose)) {
    return {
      continue: true,
      kind: 'unbacked_background_claim',
      additionalContext:
        '<phi_execution_harness>\n' +
        'Premature stop detected: your reply stated that work is running in the background, but no background delegation (`background: true`) or async command (`async: true`) was started. ' +
        'Actually launch the background job or finish executing the step now before ending the turn.\n' +
        '</phi_execution_harness>'
    }
  }

  if (hasUnfinishedNarrationTail(prose)) {
    return {
      continue: true,
      kind: 'unfinished_narration',
      additionalContext:
        '<phi_execution_harness>\n' +
        'Premature stop detected: your previous message narrated an unfinished next action without invoking any tool or completing the user’s request. ' +
        'Do not stop after announcing what you plan to inspect or decide next—execute the next tool call now (preferring Phi capabilities, managed environments, or background jobs for long steps), or call `ask_user_question` only if a genuine user decision blocks progress.\n' +
        '</phi_execution_harness>'
    }
  }

  return { continue: false }
}

function capabilityOrMissingDepNotice(input: ToolResultGuidanceInput): string | undefined {
  if (!hasManagedEcosystemTools(input.activeTools)) return undefined
  const inspectTools = envInspectionToolNames(input.activeTools)
  const hasEnvBuild = input.activeTools.has('env_build')
  const hasEnvRequest = input.activeTools.has('env_request')
  if (
    (input.toolName === 'eval' || input.toolName === 'bash') &&
    MISSING_DEP_ERROR_RE.test(input.resultText)
  ) {
    const envAction = hasEnvBuild
      ? 'prepare or extend a managed environment via `env_build` (`phi:python@1`, `phi:r@1`, `phi:nextflow@1`) or `env_request`.'
      : hasEnvRequest
        ? 'extend a managed environment via `env_request` (e.g. `phi:python@1` or `phi:r@1`).'
        : 'verify available runtimes and packages.'
    const matchedWrappers =
      input.matchedMissingCapabilities && input.matchedMissingCapabilities.length > 0
        ? '\nMatched official Phi Wrapper(s):\n' +
          input.matchedMissingCapabilities
            .slice(0, 3)
            .map((cap) => {
              const status = cap.installed ? 'installed' : 'available'
              const action = cap.action.trim()
              return `- [${status}] ${cap.type}: ${cap.title} (${cap.id})${action ? ` -> ${action}` : ''}`
            })
            .join('\n')
        : ''
    return (
      'Missing library or command detected in ad-hoc execution. Do NOT hack around missing dependencies with raw scripts: ' +
      '(1) call `capability_search` to check whether an official Phi Wrapper, Skill, Plugin, or MCP Connector already solves this step (and `capability_install` if appropriate); ' +
      `(2) otherwise run ${inspectTools}, then ${envAction}${matchedWrappers}`
    )
  }
  if (
    !input.discoveredCapabilitiesOrEnv &&
    input.capabilityNudgeCount < MAX_CAPABILITY_NUDGES_PER_PROMPT &&
    input.adHocExecutionCount >= 1 &&
    isAdHocCodeOrDownloadCall(input.toolName, input.args)
  ) {
    const envAction = hasEnvBuild
      ? ' + `env_build` / `env_request`'
      : hasEnvRequest
        ? ' + `env_request`'
        : ''
    const downloadAction = input.activeTools.has('download_file')
      ? 'use `download_file` for direct file downloads and '
      : ''
    const todoClause = input.activeTools.has('todo')
      ? '; (3) use `todo` only for lightweight direct-mode multi-step tracking (use `enter_plan_mode` when upfront approval, isolated contexts, or formal audit contracts are needed)'
      : ''
    return (
      'Capability & environment check: you ran ad-hoc code/commands without checking Phi’s tool or environment ecosystem. ' +
      'Before writing further custom scripts: (1) check whether a loaded `<skills>`, `<phi_agents>` specialist, or `capability_search` module genuinely fits the exact subtask (weigh fixed-contract pipeline cost/rigidity against custom script flexibility—skip heavy Wrappers for lightweight queries or exploratory scripts); ' +
      `(2) ${downloadAction}use ${inspectTools}${envAction} when domain packages are needed${todoClause}.`
    )
  }
  return undefined
}

function longForegroundNotice(input: ToolResultGuidanceInput): string | undefined {
  if (input.toolName !== 'bash' && input.toolName !== 'eval') return undefined
  const asyncCall =
    Boolean(input.args && typeof input.args === 'object') &&
    (input.args as Record<string, unknown>).async === true
  if (asyncCall || input.durationMs < LONG_FOREGROUND_TOOL_THRESHOLD_MS) return undefined
  const seconds = Math.round(input.durationMs / 1000)
  return (
    `Long foreground execution (${seconds}s) detected. To avoid multi-minute turn stalls or timeouts, ` +
    'run heavy downloads, decompressions, or long computations in the background: use `download_file` for downloads, ' +
    'delegate pipelines/heavy steps to a specialist with `background: true`, or pass `async: true` (when `wait` is available).'
  )
}

export function inspectToolResultGuidance(input: ToolResultGuidanceInput): {
  guidance?: string
  incrementCapabilityNudge?: boolean
} {
  const notices: string[] = []
  const capabilityNotice = capabilityOrMissingDepNotice(input)
  if (capabilityNotice) notices.push(capabilityNotice)
  const slowNotice = longForegroundNotice(input)
  if (slowNotice) notices.push(slowNotice)
  if (input.loopNotice) notices.push(input.loopNotice)
  if (input.pollingNotice) notices.push(input.pollingNotice)
  if (notices.length === 0) return {}
  return {
    guidance: `<phi_execution_harness>\n${notices.join('\n')}\n</phi_execution_harness>`,
    ...(capabilityNotice ? { incrementCapabilityNudge: true } : {})
  }
}
