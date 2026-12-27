export const LOOP_WARN_IDENTICAL_FAILURES = 2
export const LOOP_BLOCK_IDENTICAL_FAILURES = 2
export const LOOP_WARN_CONSECUTIVE_ERRORS = 3
export const LOOP_WARN_READONLY_BLIND_SCAN = 5
export const LOOP_BLOCK_READONLY_BLIND_SCAN = 8
export const MAX_PENDING_CALL_ARGS = 128

const MAX_ARG_FINGERPRINT_CHARS = 512
const MAX_ERROR_FINGERPRINT_CHARS = 200
const MAX_TRACKED_FAILED_CALLS = 256
const MAX_NORMALIZE_DEPTH = 6
const MAX_CACHEABLE_TEXT_CHARS = 16_384
const MAX_MEMO_CACHE_ENTRIES = 256

const POLLING_OR_STATUS_TOOLS = new Set(
  'wait await poll status ask_user_question todo todo_write'.split(' ')
)
const POLLING_OR_STATUS_NAME_RE = /(?:^|_)(?:wait|poll|status|watch|progress|logs?)(?:$|_)/iu

const READ_ONLY_SCAN_TOOLS = new Set('read glob grep find ls ast_grep'.split(' '))
const READ_ONLY_BLIND_SCAN_ERROR_RE =
  /\b(?:enoent|eacces|eperm|timed?\s*out|timeout)\b|no such file|does not exist|path not found|file not found|outside the current project|did not approve access outside|not mounted|permission denied/iu

const STATE_MODIFYING_TOOLS = new Set(
  (
    'edit write multi_edit ast_edit patch apply_patch ' +
    'notebook_insert_cell notebook_update_cell notebook_delete_cell notebook_save ' +
    'notebook_edit notebook_write notebook_create notebook_run_cell notebook_exec notebook_run_all ' +
    'env_build env_request env_setup_wsl capability_install download_file skill_run eval Wrapper General'
  ).split(' ')
)
const STATE_MODIFYING_NAME_RE =
  /(?:^|_)(?:write|edit|patch|create|delete|remove|install|build|setup|apply|update|save|download|extract|mkdir|mv|cp|rm)(?:$|_)/iu

const SHELL_MUTATION_OPERATOR_RE =
  />>?|\b(?:tee|rm|rmdir|mv|cp|mkdir|touch|chmod|chown|ln|install|tar|unzip|gunzip|gzip|bzip2|xz|wget|dd)\b|\bsed\s+-[^\s]*i|\bfind\b[^\n]*(?:-delete|-exec)\b|\bcurl\b[^\n]*\s-(?:[oO]|-output)\b|\bgit\s+(?:add|commit|checkout|switch|reset|revert|merge|rebase|stash|clean|apply|cherry-pick|pull|push|mv|rm)\b/iu

// Strip both fd-prefixed (`2>/dev/null`, `2>&1`) and bare (`>/dev/null`, `>&2`, `&>/dev/null`)
// harmless redirects while preserving real file redirects like `> file.txt` or `>/dev/null.txt`.
const SHELL_HARMLESS_REDIRECT_RE =
  /(?:(?<=^|[\s;&|])\d+)?(?:>&\d+|>>?\s*\/dev\/null)(?=$|[\s;&|])|&>>?\s*\/dev\/null(?=$|[\s;&|])/gu

const READ_ONLY_SHELL_COMMANDS = new Set(
  (
    'ls ll la cat head tail wc pwd echo printf which type command env printenv uname whoami id ' +
    'df du ps stat file find rg grep egrep fgrep awk cut sort uniq tr sed diff cmp md5sum ' +
    'sha256sum shasum realpath readlink dirname basename test [ true false date git'
  ).split(' ')
)
const READ_ONLY_GIT_SUBCOMMANDS = new Set(
  'status log diff show branch tag rev-parse ls-files describe'.split(' ')
)

const STACK_FRAME_LINE_RE = /^(?:at\s+\S|File\s+"[^"]+",\s*line\s+\d+|[~^|\s]+$)/u
const ISO_TIMESTAMP_RE =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gu
const CLOCK_TIME_RE = /\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/gu
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu
const PID_KV_RE = /\bpid\s*[:=]\s*\d+\b/giu
const BRACKET_PID_RE = /\[\d{2,}\]/gu
const HEX_ADDR_RE = /\b0x[0-9a-f]{4,}\b/giu
const LINE_COL_RE = /:\d+:\d+\b/gu
const LINE_NUM_RE = /\bline\s+\d+\b/giu
const DURATION_RE = /\b\d+(?:\.\d+)?\s*(?:ms|msec|s|sec|secs|seconds)\b/giu

const FROZEN_ARG_KEY_CACHE = new WeakMap<object, string>()
const NORMALIZED_ERROR_KEY_CACHE = new Map<string, string>()
const POLLING_TOOL_CACHE = new Map<string, boolean>()
const READ_ONLY_SHELL_CACHE = new Map<string, boolean>()

export interface LoopGuardCheckInput {
  toolCallId?: string
  toolName: string
  args: unknown
  activeTools: ReadonlySet<string>
}

export interface LoopGuardResultInput extends LoopGuardCheckInput {
  resultText: string
  isError: boolean
}

function setBoundedCache<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.size >= MAX_MEMO_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
}

function stringField(record: unknown, key: string): string {
  if (!record || typeof record !== 'object') return ''
  const value = (record as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

function envInspectionToolNames(activeTools: ReadonlySet<string>): string {
  return activeTools.has('check_environment')
    ? '`check_environment` / `env_diagnose`'
    : '`env_diagnose`'
}

function loopRecoveryFixExamples(activeTools: ReadonlySet<string>): string {
  const unrestricted = activeTools.size === 0
  const candidates: string[] = []
  if (unrestricted || activeTools.has('edit')) candidates.push('`edit`')
  if (unrestricted || activeTools.has('write')) candidates.push('`write`')
  if (activeTools.has('env_build')) {
    candidates.push('`env_build`')
  } else if (activeTools.has('env_request')) {
    candidates.push('`env_request`')
  }
  if (unrestricted || activeTools.has('capability_install')) candidates.push('`capability_install`')
  if (candidates.length === 0) return 'a different strategy or tool'
  if (candidates.length === 1) return candidates[0]!
  return `${candidates.slice(0, -1).join(', ')}, or ${candidates[candidates.length - 1]}`
}

function isRestrictedReadOnlySession(activeTools: ReadonlySet<string>): boolean {
  return (
    activeTools.size > 0 &&
    !activeTools.has('bash') &&
    !activeTools.has('powershell') &&
    !activeTools.has('write') &&
    !activeTools.has('eval')
  )
}

function isReadOnlyBlindScanError(toolName: string, resultText: string): boolean {
  return READ_ONLY_SCAN_TOOLS.has(toolName) && READ_ONLY_BLIND_SCAN_ERROR_RE.test(resultText)
}

function fnv1aHashHex(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x050c5d1f
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 ^= (code + i) & 0xffff
    h2 = Math.imul(h2, 0x01000193) >>> 0
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
}

function normalizeTrimmedLfString(value: string): string {
  const normalizedLf = value.includes('\r') ? value.replace(/\r\n?/g, '\n') : value
  const len = normalizedLf.length
  if (len === 0) return ''
  if (normalizedLf.charCodeAt(0) > 32 && normalizedLf.charCodeAt(len - 1) > 32) {
    return normalizedLf
  }
  return normalizedLf.trim()
}

function serializeNormalizedArgValue(
  value: unknown,
  depth: number,
  seen: Set<object> | null
): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'string') return JSON.stringify(normalizeTrimmedLfString(value))
  if (typeof value === 'number') {
    return Number.isFinite(value) ? JSON.stringify(value) : JSON.stringify(String(value))
  }
  if (typeof value !== 'object') return JSON.stringify(String(value))
  if (depth >= MAX_NORMALIZE_DEPTH) return '"[max-depth]"'
  const activeSeen = seen ?? new Set<object>()
  if (activeSeen.has(value)) return '"[circular]"'
  activeSeen.add(value)
  try {
    if (Array.isArray(value)) {
      if (value.length === 0) return '[]'
      let out = '['
      for (let i = 0; i < value.length; i += 1) {
        if (i > 0) out += ','
        out += serializeNormalizedArgValue(value[i], depth + 1, activeSeen)
      }
      return `${out}]`
    }
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
    if (keys.length === 0) return '{}'
    if (keys.length > 1) keys.sort()
    let out = '{'
    let emitted = false
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!
      const entry = record[key]
      if (entry === undefined) continue
      if (emitted) out += ','
      emitted = true
      out += `${JSON.stringify(key)}:${serializeNormalizedArgValue(entry, depth + 1, activeSeen)}`
    }
    return `${out}}`
  } finally {
    activeSeen.delete(value)
  }
}

export function normalizeToolArgsKey(args: unknown): string {
  if (args === undefined || args === null) return '{}'
  const isObj = typeof args === 'object'
  const isFrozenObj = isObj && Object.isFrozen(args)
  if (isFrozenObj) {
    const hit = FROZEN_ARG_KEY_CACHE.get(args)
    if (hit !== undefined) return hit
  }
  let canonical: string
  try {
    canonical = serializeNormalizedArgValue(args, 0, null)
  } catch {
    canonical = String(args)
  }
  const result =
    canonical.length <= MAX_ARG_FINGERPRINT_CHARS
      ? canonical
      : `${canonical.slice(0, 240)}#len=${canonical.length}#h=${fnv1aHashHex(canonical)}`
  if (isFrozenObj) {
    FROZEN_ARG_KEY_CACHE.set(args, result)
  }
  return result
}

export function toolCallFingerprint(toolName: string, args: unknown): string {
  return `${toolName}:${normalizeToolArgsKey(args)}`
}

function stripAnsiEscapes(text: string): string {
  const firstEsc = text.indexOf('\x1b')
  if (firstEsc === -1) return text
  let out = text.slice(0, firstEsc)
  let i = firstEsc
  let chunkStart = firstEsc
  while (i < text.length) {
    if (text.charCodeAt(i) === 27 && text.charCodeAt(i + 1) === 91) {
      if (i > chunkStart) out += text.slice(chunkStart, i)
      i += 2
      while (i < text.length && (text.charCodeAt(i) < 64 || text.charCodeAt(i) > 126)) i += 1
      i += 1
      chunkStart = i
      continue
    }
    i += 1
  }
  if (chunkStart < text.length) out += text.slice(chunkStart)
  return out
}

function computeNormalizedToolErrorKey(resultText: string): string {
  const stripped = stripAnsiEscapes(resultText)
  const cleaned = (stripped.includes('\r') ? stripped.replace(/\r\n?/g, '\n') : stripped).trim()
  if (!cleaned) return 'unknown_error'

  const rawLines = cleaned.split('\n')
  const lines: string[] = []
  let hasTraceback = false
  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmedLine = rawLines[i]!.trim()
    if (!trimmedLine) continue
    if (!hasTraceback && trimmedLine.startsWith('Traceback (most recent call last):')) {
      hasTraceback = true
    }
    lines.push(trimmedLine)
  }
  if (lines.length === 0) return 'unknown_error'

  let core: string
  if (hasTraceback) {
    let tail: string | undefined
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (!STACK_FRAME_LINE_RE.test(lines[i]!)) {
        tail = lines[i]
        break
      }
    }
    core = tail ?? lines[lines.length - 1]!
  } else {
    let firstMeaningful: string | undefined
    let secondMeaningful: string | undefined
    for (let i = 0; i < lines.length; i += 1) {
      const candidate = lines[i]!
      if (STACK_FRAME_LINE_RE.test(candidate)) continue
      if (firstMeaningful === undefined) {
        firstMeaningful = candidate
      } else {
        secondMeaningful = candidate
        break
      }
    }
    if (firstMeaningful !== undefined) {
      core =
        secondMeaningful !== undefined
          ? `${firstMeaningful} | ${secondMeaningful}`
          : firstMeaningful
    } else {
      core = lines.length > 1 ? `${lines[0]!} | ${lines[1]!}` : lines[0]!
    }
  }

  const normalized = core
    .replace(ISO_TIMESTAMP_RE, '<ts>')
    .replace(CLOCK_TIME_RE, '<time>')
    .replace(UUID_RE, '<uuid>')
    .replace(PID_KV_RE, 'pid=<n>')
    .replace(BRACKET_PID_RE, '[<n>]')
    .replace(HEX_ADDR_RE, '<hex>')
    .replace(LINE_COL_RE, ':<line>:<col>')
    .replace(LINE_NUM_RE, 'line <n>')
    .replace(DURATION_RE, '<dur>')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_ERROR_FINGERPRINT_CHARS)

  return normalized || 'unknown_error'
}

export function normalizeToolErrorKey(resultText: string): string {
  if (!resultText) return 'unknown_error'
  const cacheable = resultText.length <= MAX_CACHEABLE_TEXT_CHARS
  if (cacheable) {
    const hit = NORMALIZED_ERROR_KEY_CACHE.get(resultText)
    if (hit !== undefined) return hit
  }
  const computed = computeNormalizedToolErrorKey(resultText)
  if (cacheable) {
    setBoundedCache(NORMALIZED_ERROR_KEY_CACHE, resultText, computed)
  }
  return computed
}

export function toolErrorFingerprint(toolName: string, resultText: string): string {
  return `${toolName}:${normalizeToolErrorKey(resultText)}`
}

export function isPollingOrStatusTool(toolName: string): boolean {
  if (POLLING_OR_STATUS_TOOLS.has(toolName)) return true
  const cached = POLLING_TOOL_CACHE.get(toolName)
  if (cached !== undefined) return cached
  const matched = POLLING_OR_STATUS_NAME_RE.test(toolName)
  setBoundedCache(POLLING_TOOL_CACHE, toolName, matched)
  return matched
}

function isReadOnlyShellCommand(command: string): boolean {
  if (!command) return true
  const cacheable = command.length <= MAX_ARG_FINGERPRINT_CHARS
  if (cacheable) {
    const hit = READ_ONLY_SHELL_CACHE.get(command)
    if (hit !== undefined) return hit
  }
  const trimmed = command.replace(SHELL_HARMLESS_REDIRECT_RE, ' ').trim()
  let readOnly = true
  if (trimmed) {
    if (SHELL_MUTATION_OPERATOR_RE.test(trimmed)) {
      readOnly = false
    } else {
      const segments = trimmed
        .split(/(?:&&|\|\||[;|\n])/u)
        .map((part) => part.trim())
        .filter(Boolean)
      for (const segment of segments) {
        const tokens = segment.split(/\s+/u).filter(Boolean)
        let index = 0
        while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index]!)) index += 1
        const binary = tokens[index]?.replace(/^.*\//, '')
        if (!binary || !READ_ONLY_SHELL_COMMANDS.has(binary)) {
          readOnly = false
          break
        }
        if (binary === 'git') {
          const subcommand = tokens[index + 1]
          if (!subcommand || !READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) {
            readOnly = false
            break
          }
        }
      }
    }
  }
  if (cacheable) {
    setBoundedCache(READ_ONLY_SHELL_CACHE, command, readOnly)
  }
  return readOnly
}

export function isStateModifyingToolCall(toolName: string, args: unknown): boolean {
  if (STATE_MODIFYING_TOOLS.has(toolName)) return true
  const firstCode = toolName.charCodeAt(0)
  if (firstCode >= 65 && firstCode <= 90 && /^[A-Z][A-Za-z0-9_-]*$/.test(toolName)) return true
  if (toolName === 'bash' || toolName === 'powershell') {
    const command = stringField(args, 'command')
    return !isReadOnlyShellCommand(command)
  }
  return STATE_MODIFYING_NAME_RE.test(toolName)
}

/** Host callback for an actual denied call; warning text is never a blocker. */
export interface ToolLoopHardBlock {
  toolCallId: string
}

export interface ToolLoopGuardOptions {
  onHardBlockChange?: (block: ToolLoopHardBlock | undefined) => void
  /** Subagents cannot ask the user questions; direct them to report `status: "blocked"` instead. */
  isSubagent?: boolean
}

interface PendingToolCallEntry {
  readonly args: unknown
  readonly callKey?: string
}

export class ToolLoopGuard {
  // Track only when a caller needs terminal run classification. Exact successful
  // retries can resolve a block; unrelated tool successes cannot.
  private readonly unresolvedHardBlocks = new Map<string, ToolLoopHardBlock>()
  private readonly hardBlockRecoveryCandidates = new Map<string, ToolLoopHardBlock>()
  private hardBlockOverflow = false
  private readonly onHardBlockChange?: (block: ToolLoopHardBlock | undefined) => void
  private readonly isSubagent: boolean
  constructor(
    optionsOrCallback?: ((block: ToolLoopHardBlock | undefined) => void) | ToolLoopGuardOptions
  ) {
    if (typeof optionsOrCallback === 'function') {
      this.onHardBlockChange = optionsOrCallback
      this.isSubagent = false
    } else {
      this.onHardBlockChange = optionsOrCallback?.onHardBlockChange
      this.isSubagent = optionsOrCallback?.isSubagent === true
    }
  }

  private blockedFallbackClause(
    activeTools: ReadonlySet<string>,
    failingToolName?: string
  ): string {
    const hasQuestion = activeTools.has('ask_user_question')
    const hasForm = activeTools.has('ask_user_form')
    if (failingToolName === 'ask_user_form') {
      return hasQuestion
        ? 'or fix the A2UI payload to match the 12-component catalog or fall back to `ask_user_question`'
        : 'or fix the A2UI payload to match the 12-component catalog'
    }
    if (this.isSubagent && !hasQuestion && !hasForm) {
      return 'or return your final report with `status: "blocked"` naming the exact blocker'
    }
    if (hasForm && !hasQuestion) {
      return 'or ask the user via `ask_user_form` if blocked'
    }
    if (hasQuestion && hasForm) {
      return 'or ask the user via `ask_user_question` / `ask_user_form` if blocked'
    }
    return 'or ask the user via `ask_user_question` if blocked'
  }

  private markHardBlocked(input: LoopGuardCheckInput, precomputedCallKey?: string): void {
    this.markCallBlocked(input.toolCallId)
    if (!this.onHardBlockChange || !input.toolCallId) return
    const key = precomputedCallKey ?? toolCallFingerprint(input.toolName, input.args)
    const block = { toolCallId: input.toolCallId }
    if (
      !this.unresolvedHardBlocks.has(key) &&
      this.unresolvedHardBlocks.size >= MAX_PENDING_CALL_ARGS
    )
      this.hardBlockOverflow = true
    else this.unresolvedHardBlocks.set(key, block)
    this.onHardBlockChange(block)
  }

  private resolveHardBlock(callKey: string, candidate: ToolLoopHardBlock | undefined): void {
    if (!candidate || this.unresolvedHardBlocks.get(callKey) !== candidate) return
    this.unresolvedHardBlocks.delete(callKey)
    if (!this.hardBlockOverflow && this.unresolvedHardBlocks.size === 0)
      this.onHardBlockChange?.(undefined)
  }
  private readonly callFailures = new Map<string, number>()
  private readonly errorStreaks = new Map<string, { errorKey: string; count: number }>()
  private readonly blockedCallIds = new Set<string>()
  private readonly pendingCalls = new Map<string, PendingToolCallEntry>()
  private readOnlyBlindScanErrors = 0

  reset(): void {
    this.callFailures.clear()
    this.errorStreaks.clear()
    this.blockedCallIds.clear()
    this.pendingCalls.clear()
    this.hardBlockRecoveryCandidates.clear()
    this.readOnlyBlindScanErrors = 0
  }

  markCallBlocked(toolCallId: string | undefined): void {
    if (!toolCallId) return
    this.blockedCallIds.delete(toolCallId)
    this.blockedCallIds.add(toolCallId)
    while (this.blockedCallIds.size > MAX_PENDING_CALL_ARGS) {
      const oldest = this.blockedCallIds.values().next().value
      if (oldest === undefined) break
      this.blockedCallIds.delete(oldest)
    }
    this.pendingCalls.delete(toolCallId)
    this.hardBlockRecoveryCandidates.delete(toolCallId)
  }

  private rememberPendingCall(
    toolCallId: string | undefined,
    args: unknown,
    callKey?: string
  ): void {
    if (!toolCallId) return
    this.pendingCalls.delete(toolCallId)
    this.hardBlockRecoveryCandidates.delete(toolCallId)
    this.pendingCalls.set(toolCallId, { args, callKey })
    while (this.pendingCalls.size > MAX_PENDING_CALL_ARGS) {
      const oldest = this.pendingCalls.keys().next().value
      if (oldest === undefined) break
      this.pendingCalls.delete(oldest)
      this.hardBlockRecoveryCandidates.delete(oldest)
    }
  }

  private takePendingCall(toolCallId: string | undefined): PendingToolCallEntry | undefined {
    if (!toolCallId) return undefined
    const entry = this.pendingCalls.get(toolCallId)
    if (entry !== undefined) {
      this.pendingCalls.delete(toolCallId)
    }
    return entry
  }

  checkBeforeToolCall(input: LoopGuardCheckInput): string | undefined {
    if (isPollingOrStatusTool(input.toolName)) {
      this.rememberPendingCall(input.toolCallId, input.args)
      return undefined
    }
    if (
      isRestrictedReadOnlySession(input.activeTools) &&
      READ_ONLY_SCAN_TOOLS.has(input.toolName) &&
      this.readOnlyBlindScanErrors >= LOOP_BLOCK_READONLY_BLIND_SCAN
    ) {
      this.markHardBlocked(input)
      const inspectHint = input.activeTools.has('inspect_dataset')
        ? ' Use `inspect_dataset` on existing workspace files if tabular summary stats are needed, or'
        : ''
      return (
        `Phi loop guard blocked further read-only blind scanning (\`${input.toolName}\` after ${this.readOnlyBlindScanErrors} path/search failures): ` +
        'this read-only session has no `bash`, Python/R execution, or `write` tools.' +
        `${inspectHint} stop probing missing/outside paths immediately and return your final report with \`status: "blocked"\` naming the required execution capability or missing input${this.isSubagent && !input.activeTools.has('ask_user_question') && !input.activeTools.has('ask_user_form') ? '.' : ' (or call `ask_user_question` / `ask_user_form` if available).'}`
      )
    }
    const callKey = toolCallFingerprint(input.toolName, input.args)
    const priorFailures = this.callFailures.get(callKey) ?? 0
    if (priorFailures < LOOP_BLOCK_IDENTICAL_FAILURES) {
      this.rememberPendingCall(input.toolCallId, input.args, callKey)
      const block = this.unresolvedHardBlocks.get(callKey)
      if (block && input.toolCallId) this.hardBlockRecoveryCandidates.set(input.toolCallId, block)
      return undefined
    }
    this.markHardBlocked(input, callKey)
    const envTools = envInspectionToolNames(input.activeTools)
    return (
      `Phi loop guard blocked a redundant repeat of \`${input.toolName}\`: this exact invocation has already failed ` +
      `${priorFailures} times in this run with no intervening state-modifying step. ` +
      'Do NOT retry the same call verbatim. Inspect the root cause, change parameters or strategy, ' +
      `apply a fix first (e.g. ${loopRecoveryFixExamples(input.activeTools)}), ` +
      `run ${envTools} if the issue is environmental, ${this.blockedFallbackClause(input.activeTools, input.toolName)}.`
    )
  }

  recordToolResult(input: LoopGuardResultInput): string | undefined {
    const pending = this.takePendingCall(input.toolCallId)
    const recoveryCandidate = input.toolCallId
      ? this.hardBlockRecoveryCandidates.get(input.toolCallId)
      : undefined
    if (input.toolCallId) this.hardBlockRecoveryCandidates.delete(input.toolCallId)
    if (input.toolCallId && this.blockedCallIds.delete(input.toolCallId)) return undefined
    const effectiveArgs = pending !== undefined ? pending.args : input.args
    const callKey = pending?.callKey ?? toolCallFingerprint(input.toolName, effectiveArgs)
    if (!input.isError) {
      this.resolveHardBlock(callKey, recoveryCandidate)
      this.callFailures.delete(callKey)
      this.errorStreaks.delete(input.toolName)
      if (isStateModifyingToolCall(input.toolName, effectiveArgs)) {
        this.callFailures.clear()
        this.errorStreaks.clear()
        this.readOnlyBlindScanErrors = 0
      }
      return undefined
    }

    const nextCallCount = (this.callFailures.get(callKey) ?? 0) + 1
    this.callFailures.delete(callKey)
    this.callFailures.set(callKey, nextCallCount)
    if (this.callFailures.size > MAX_TRACKED_FAILED_CALLS) {
      const oldest = this.callFailures.keys().next().value
      if (oldest !== undefined) this.callFailures.delete(oldest)
    }

    const errorKey = normalizeToolErrorKey(input.resultText)
    const previous = this.errorStreaks.get(input.toolName)
    const nextErrorCount = previous && previous.errorKey === errorKey ? previous.count + 1 : 1
    this.errorStreaks.set(input.toolName, { errorKey, count: nextErrorCount })

    const readOnlyScanFailure =
      isRestrictedReadOnlySession(input.activeTools) &&
      isReadOnlyBlindScanError(input.toolName, input.resultText)
    if (readOnlyScanFailure) {
      this.readOnlyBlindScanErrors += 1
    }

    const identicalRepeat = nextCallCount >= LOOP_WARN_IDENTICAL_FAILURES
    const repeatedErrorStreak = nextErrorCount >= LOOP_WARN_CONSECUTIVE_ERRORS
    const blindScanThrashing =
      readOnlyScanFailure && this.readOnlyBlindScanErrors >= LOOP_WARN_READONLY_BLIND_SCAN

    if (!identicalRepeat && !repeatedErrorStreak && !blindScanThrashing) return undefined

    const envTools = envInspectionToolNames(input.activeTools)
    if (blindScanThrashing) {
      const inspectNote = input.activeTools.has('inspect_dataset')
        ? ' Use `inspect_dataset` for fast tabular/matrix summaries, or'
        : ''
      return (
        `Loop guard warning: ${this.readOnlyBlindScanErrors} read-only path/search calls have failed in this restricted read-only session (no \`bash\`, script execution, or \`write\` tools available).` +
        `${inspectNote} Stop blind-scanning missing or outside-project paths; if completing this task requires script execution or missing files, finish immediately with \`status: "blocked"\` and state what is needed.`
      )
    }

    if (identicalRepeat) {
      const blockNote = isPollingOrStatusTool(input.toolName)
        ? 'Stop repeating the same failing check.'
        : 'Do NOT retry this exact call verbatim again (the next identical repeat will be blocked).'
      return (
        `Loop guard warning: \`${input.toolName}\` has failed ${nextCallCount} times with identical arguments. ` +
        `${blockNote} Inspect the root cause, change your parameters or approach, ` +
        `run ${envTools} if environmental, ${this.blockedFallbackClause(input.activeTools, input.toolName)}.`
      )
    }

    return (
      `Loop guard warning: \`${input.toolName}\` has failed ${nextErrorCount} consecutive times with the same error signature. ` +
      'Stop blind retries and do NOT repeat the same failing pattern—inspect the root cause, switch strategy, ' +
      `run ${envTools} if environmental, ${this.blockedFallbackClause(input.activeTools, input.toolName)}.`
    )
  }
}
