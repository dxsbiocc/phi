export const LOOP_WARN_IDENTICAL_FAILURES = 2
export const LOOP_BLOCK_IDENTICAL_FAILURES = 2
export const LOOP_WARN_CONSECUTIVE_ERRORS = 3
export const MAX_PENDING_CALL_ARGS = 128

const MAX_ARG_FINGERPRINT_CHARS = 512
const MAX_ERROR_FINGERPRINT_CHARS = 200
const MAX_TRACKED_FAILED_CALLS = 256
const MAX_NORMALIZE_DEPTH = 6

const POLLING_OR_STATUS_TOOLS = new Set(
  'wait await poll status ask_user_question todo todo_write'.split(' ')
)
const POLLING_OR_STATUS_NAME_RE = /(?:^|_)(?:wait|poll|status|watch|progress|logs?)(?:$|_)/iu

const STATE_MODIFYING_TOOLS = new Set(
  (
    'edit write multi_edit ast_edit patch apply_patch ' +
    'notebook_insert_cell notebook_update_cell notebook_delete_cell notebook_save ' +
    'notebook_edit notebook_write notebook_create notebook_run_cell ' +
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

function normalizeArgValue(value: unknown, depth: number, seen: Set<object>): unknown {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'string') return value.replace(/\r\n?/g, '\n').trim()
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value !== 'object') return value === undefined ? null : String(value)
  if (depth >= MAX_NORMALIZE_DEPTH) return '[max-depth]'
  if (seen.has(value)) return '[circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((item) => normalizeArgValue(item, depth + 1, seen))
    }
    const record = value as Record<string, unknown>
    const normalized: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      const entry = record[key]
      if (entry === undefined) continue
      normalized[key] = normalizeArgValue(entry, depth + 1, seen)
    }
    return normalized
  } finally {
    seen.delete(value)
  }
}

export function normalizeToolArgsKey(args: unknown): string {
  let canonical: string
  try {
    canonical = JSON.stringify(normalizeArgValue(args ?? {}, 0, new Set())) ?? '{}'
  } catch {
    canonical = String(args)
  }
  if (canonical.length <= MAX_ARG_FINGERPRINT_CHARS) return canonical
  return `${canonical.slice(0, 240)}#len=${canonical.length}#h=${fnv1aHashHex(canonical)}`
}

export function toolCallFingerprint(toolName: string, args: unknown): string {
  return `${toolName}:${normalizeToolArgsKey(args)}`
}

function stripAnsiEscapes(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 27 && text[i + 1] === '[') {
      i += 2
      while (i < text.length && (text.charCodeAt(i) < 64 || text.charCodeAt(i) > 126)) i += 1
      continue
    }
    out += text[i]
  }
  return out
}

export function normalizeToolErrorKey(resultText: string): string {
  const cleaned = stripAnsiEscapes(resultText).replace(/\r\n?/g, '\n').trim()
  if (!cleaned) return 'unknown_error'
  const lines = cleaned
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return 'unknown_error'

  let core: string
  if (lines.some((line) => line.startsWith('Traceback (most recent call last):'))) {
    const tail = [...lines].reverse().find((line) => !STACK_FRAME_LINE_RE.test(line))
    core = tail ?? lines[lines.length - 1]
  } else {
    const meaningful = lines.filter((line) => !STACK_FRAME_LINE_RE.test(line))
    core = (meaningful.length > 0 ? meaningful : lines).slice(0, 2).join(' | ')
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

export function toolErrorFingerprint(toolName: string, resultText: string): string {
  return `${toolName}:${normalizeToolErrorKey(resultText)}`
}

export function isPollingOrStatusTool(toolName: string): boolean {
  return POLLING_OR_STATUS_TOOLS.has(toolName) || POLLING_OR_STATUS_NAME_RE.test(toolName)
}

function isReadOnlyShellCommand(command: string): boolean {
  const trimmed = command.replace(SHELL_HARMLESS_REDIRECT_RE, ' ').trim()
  if (!trimmed) return true
  if (SHELL_MUTATION_OPERATOR_RE.test(trimmed)) return false
  const segments = trimmed
    .split(/(?:&&|\|\||[;|\n])/u)
    .map((part) => part.trim())
    .filter(Boolean)
  if (segments.length === 0) return true
  for (const segment of segments) {
    const tokens = segment.split(/\s+/u).filter(Boolean)
    let index = 0
    while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) index += 1
    const binary = tokens[index]?.replace(/^.*\//, '')
    if (!binary || !READ_ONLY_SHELL_COMMANDS.has(binary)) return false
    if (binary === 'git') {
      const subcommand = tokens[index + 1]
      if (!subcommand || !READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) return false
    }
  }
  return true
}

export function isStateModifyingToolCall(toolName: string, args: unknown): boolean {
  if (STATE_MODIFYING_TOOLS.has(toolName)) return true
  if (/^[A-Z][A-Za-z0-9_-]*$/.test(toolName)) return true
  if (toolName === 'bash' || toolName === 'powershell') {
    const command = stringField(args, 'command')
    return !isReadOnlyShellCommand(command)
  }
  return STATE_MODIFYING_NAME_RE.test(toolName)
}

export class ToolLoopGuard {
  private readonly callFailures = new Map<string, number>()
  private readonly errorStreaks = new Map<string, { errorKey: string; count: number }>()
  private readonly blockedCallIds = new Set<string>()
  private readonly pendingCallArgs = new Map<string, unknown>()

  reset(): void {
    this.callFailures.clear()
    this.errorStreaks.clear()
    this.blockedCallIds.clear()
    this.pendingCallArgs.clear()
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
    this.pendingCallArgs.delete(toolCallId)
  }

  private rememberPendingCallArgs(toolCallId: string | undefined, args: unknown): void {
    if (!toolCallId) return
    this.pendingCallArgs.delete(toolCallId)
    this.pendingCallArgs.set(toolCallId, args)
    while (this.pendingCallArgs.size > MAX_PENDING_CALL_ARGS) {
      const oldest = this.pendingCallArgs.keys().next().value
      if (oldest === undefined) break
      this.pendingCallArgs.delete(oldest)
    }
  }

  private takePendingCallArgs(toolCallId: string | undefined): unknown {
    if (!toolCallId || !this.pendingCallArgs.has(toolCallId)) return undefined
    const args = this.pendingCallArgs.get(toolCallId)
    this.pendingCallArgs.delete(toolCallId)
    return args
  }

  checkBeforeToolCall(input: LoopGuardCheckInput): string | undefined {
    if (isPollingOrStatusTool(input.toolName)) {
      this.rememberPendingCallArgs(input.toolCallId, input.args)
      return undefined
    }
    const callKey = toolCallFingerprint(input.toolName, input.args)
    const priorFailures = this.callFailures.get(callKey) ?? 0
    if (priorFailures < LOOP_BLOCK_IDENTICAL_FAILURES) {
      this.rememberPendingCallArgs(input.toolCallId, input.args)
      return undefined
    }
    this.markCallBlocked(input.toolCallId)
    const envTools = envInspectionToolNames(input.activeTools)
    return (
      `Phi loop guard blocked a redundant repeat of \`${input.toolName}\`: this exact invocation has already failed ` +
      `${priorFailures} times in this run with no intervening state-modifying step. ` +
      'Do NOT retry the same call verbatim. Inspect the root cause, change parameters or strategy, ' +
      `apply a fix first (e.g. \`edit\`, \`write\`, \`env_build\`, or \`capability_install\`), ` +
      `run ${envTools} if the issue is environmental, or ask the user via \`ask_user_question\` if blocked.`
    )
  }

  recordToolResult(input: LoopGuardResultInput): string | undefined {
    const preRewriteArgs = this.takePendingCallArgs(input.toolCallId)
    if (input.toolCallId && this.blockedCallIds.delete(input.toolCallId)) return undefined
    const effectiveArgs = preRewriteArgs !== undefined ? preRewriteArgs : input.args
    const callKey = toolCallFingerprint(input.toolName, effectiveArgs)
    if (!input.isError) {
      this.callFailures.delete(callKey)
      this.errorStreaks.delete(input.toolName)
      if (isStateModifyingToolCall(input.toolName, effectiveArgs)) {
        this.callFailures.clear()
        this.errorStreaks.clear()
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

    const identicalRepeat = nextCallCount >= LOOP_WARN_IDENTICAL_FAILURES
    const repeatedErrorStreak = nextErrorCount >= LOOP_WARN_CONSECUTIVE_ERRORS
    if (!identicalRepeat && !repeatedErrorStreak) return undefined

    const envTools = envInspectionToolNames(input.activeTools)
    if (identicalRepeat) {
      const blockNote = isPollingOrStatusTool(input.toolName)
        ? 'Stop repeating the same failing check.'
        : 'Do NOT retry this exact call verbatim again (the next identical repeat will be blocked).'
      return (
        `Loop guard warning: \`${input.toolName}\` has failed ${nextCallCount} times with identical arguments. ` +
        `${blockNote} Inspect the root cause, change your parameters or approach, ` +
        `run ${envTools} if environmental, or ask the user via \`ask_user_question\` if blocked.`
      )
    }

    return (
      `Loop guard warning: \`${input.toolName}\` has failed ${nextErrorCount} consecutive times with the same error signature. ` +
      'Stop blind retries and do NOT repeat the same failing pattern—inspect the root cause, switch strategy, ' +
      `run ${envTools} if environmental, or ask the user via \`ask_user_question\` if blocked.`
    )
  }
}
