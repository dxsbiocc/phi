import { isStateModifyingToolCall } from './tool-loop-guard'

export const POLL_WARN_WAIT_TIMEOUTS = 2
export const POLL_BLOCK_WAIT_TIMEOUTS = 2
export const POLL_WARN_UNCHANGED_PROBES = 4
export const POLL_BLOCK_UNCHANGED_PROBES = 6

const MAX_DIGEST_OUTPUT_CHARS = 200
const STILL_RUNNING_RE = /still running/i

export const HARMLESS_REDIRECT_RE =
  /(?:(?<=^|[\s;&|])\d+)?(?:>&\d+|>>?\s*\/dev\/null)(?=$|[\s;&|])|&>>?\s*\/dev\/null(?=$|[\s;&|])/gu
export const SHELL_MUTATION_RE =
  />>?|\b(?:tee|rm|rmdir|mv|cp|mkdir|touch|chmod|chown|ln|install|tar|unzip|gunzip|gzip|bzip2|xz|wget|dd)\b|\bsed\s+-[^\s]*i|\bfind\b[^\n]*(?:-delete|-exec|-execdir|-ok|-okdir)\b|\bcurl\b[^\n]*\s-(?:[oO]|-output)\b/iu
const PROBE_BASH_BINARIES = new Set(
  (
    'sleep ps pgrep ls ll la echo printf stat du df tail head cat wc date find ' +
    'grep egrep fgrep rg pwd test [ [[ true false sort uniq cut tr awk sed file tree'
  ).split(' ')
)
const BUSY_WAIT_BINARIES = new Set(['sleep', 'echo', 'printf'])
const VOLATILE_DURATION_RE =
  /\b\d+h\d+m(?:\d+s)?\b|\b\d+m\d+s\b|\b\d+(?:\.\d+)?\s*(?:ms|msec|s|sec|secs|seconds|min|mins|hr|hrs)\b/giu
const VOLATILE_TIMESTAMP_RE =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b|\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/gu

export interface PollingBeforeToolCallInput {
  toolName: string
  args: unknown
  hasActiveBackgroundRuns: boolean
}

export interface PollingAfterToolResultInput extends PollingBeforeToolCallInput {
  resultText: string
  isError: boolean
}

function commandFromArgs(args: unknown): string {
  if (!args || typeof args !== 'object') return ''
  const command = (args as { command?: unknown }).command
  return typeof command === 'string' ? command.trim() : ''
}

function parseBashProbeBinaries(command: string): string[] | undefined {
  const trimmed = command.replace(HARMLESS_REDIRECT_RE, ' ').trim()
  if (!trimmed || SHELL_MUTATION_RE.test(trimmed)) return undefined
  const segments = trimmed
    .split(/(?:&&|\|\||[;|\n])/u)
    .map((part) => part.trim())
    .filter(Boolean)
  if (segments.length === 0) return undefined
  const binaries: string[] = []
  for (const segment of segments) {
    const tokens = segment.split(/\s+/u).filter(Boolean)
    let index = 0
    while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) index += 1
    const binary = tokens[index]?.replace(/^.*\//, '')
    if (!binary || !PROBE_BASH_BINARIES.has(binary)) return undefined
    binaries.push(binary)
  }
  return binaries
}

export function isReadOnlyBashProbe(toolName: string, args: unknown): boolean {
  if (toolName !== 'bash') return false
  return parseBashProbeBinaries(commandFromArgs(args)) !== undefined
}

function isSleepOrEchoBashProbe(args: unknown): boolean {
  const binaries = parseBashProbeBinaries(commandFromArgs(args))
  return binaries !== undefined && binaries.some((binary) => BUSY_WAIT_BINARIES.has(binary))
}

function stripVolatileTiming(text: string): string {
  return text
    .replace(VOLATILE_TIMESTAMP_RE, '<ts>')
    .replace(VOLATILE_DURATION_RE, '<dur>')
    .replace(/\s+/g, ' ')
    .trim()
}

function probeDigest(toolName: string, args: unknown, resultText: string): string {
  if (toolName === 'agent_status') {
    return `agent_status:${stripVolatileTiming(resultText)}`
  }
  const command = commandFromArgs(args).replace(/\s+/g, ' ')
  const sample = stripVolatileTiming(resultText.slice(0, MAX_DIGEST_OUTPUT_CHARS))
  return `bash:${command}:${sample}`
}

/**
 * O(1) polling circuit breaker that stops busy-wait loops over active background
 * subagents (`agent_wait` timeout loops, unchanged `agent_status` polls, or
 * read-only `bash` liveness probes) and steers Main to end its turn for
 * `<phi_agent_run_finished>` event-driven wakeup.
 */
export class PollingCircuitBreaker {
  private consecutiveWaitTimeouts = 0
  private consecutiveUnchangedProbes = 0
  private lastStatusDigest = ''

  reset(): void {
    this.consecutiveWaitTimeouts = 0
    this.consecutiveUnchangedProbes = 0
    this.lastStatusDigest = ''
  }

  beforeToolCall(input: PollingBeforeToolCallInput): { block: true; reason: string } | undefined {
    if (
      input.toolName === 'agent_wait' &&
      this.consecutiveWaitTimeouts >= POLL_BLOCK_WAIT_TIMEOUTS
    ) {
      return {
        block: true,
        reason:
          `Phi blocked \`agent_wait\` because it already timed out ${this.consecutiveWaitTimeouts} consecutive times with background runs still active. ` +
          'Stop polling: summarize current progress and end your turn now so Phi wakes you automatically via `<phi_agent_run_finished>` when the background run completes.'
      }
    }
    const isProbe =
      input.toolName === 'agent_status' || isReadOnlyBashProbe(input.toolName, input.args)
    if (
      input.hasActiveBackgroundRuns &&
      isProbe &&
      this.consecutiveUnchangedProbes >= POLL_BLOCK_UNCHANGED_PROBES
    ) {
      return {
        block: true,
        reason:
          `Phi blocked repeated read-only status probe \`${input.toolName}\` after ${this.consecutiveUnchangedProbes} consecutive probes showed no progress while background subagents are active. ` +
          'Stop spinning in status/liveness checks: summarize current progress and end your turn so Phi wakes you via `<phi_agent_run_finished>` (or call `agent_steer` / `agent_stop` if intervention is needed).'
      }
    }
    return undefined
  }

  afterToolResult(input: PollingAfterToolResultInput): string | undefined {
    const readOnlyProbe = isReadOnlyBashProbe(input.toolName, input.args)
    if (
      !input.isError &&
      (input.toolName === 'agent_steer' ||
        input.toolName === 'agent_stop' ||
        (!readOnlyProbe && isStateModifyingToolCall(input.toolName, input.args)))
    ) {
      this.reset()
      return undefined
    }
    if (input.toolName === 'agent_wait' && !input.isError) {
      return this.recordWaitResult(input.resultText)
    }
    if (
      input.hasActiveBackgroundRuns &&
      !input.isError &&
      (input.toolName === 'agent_status' || readOnlyProbe)
    ) {
      return this.recordProbeResult(input.toolName, input.args, input.resultText)
    }
    return undefined
  }

  private recordWaitResult(resultText: string): string | undefined {
    if (!STILL_RUNNING_RE.test(resultText)) {
      this.reset()
      return undefined
    }
    this.consecutiveWaitTimeouts += 1
    if (this.consecutiveWaitTimeouts >= POLL_WARN_WAIT_TIMEOUTS) {
      return (
        `Polling guard: \`agent_wait\` has timed out ${this.consecutiveWaitTimeouts} consecutive times while background run(s) remain active. ` +
        'Do NOT call `agent_wait` again: report current progress to the user and end your turn so Phi automatically wakes you via `<phi_agent_run_finished>` when the run completes.'
      )
    }
    return undefined
  }

  private recordProbeResult(
    toolName: string,
    args: unknown,
    resultText: string
  ): string | undefined {
    const digest = probeDigest(toolName, args, resultText)
    const busyWait = toolName === 'bash' && isSleepOrEchoBashProbe(args)
    if (busyWait || digest === this.lastStatusDigest) {
      this.consecutiveUnchangedProbes += 1
    } else {
      this.lastStatusDigest = digest
      this.consecutiveUnchangedProbes = 1
    }
    if (this.consecutiveUnchangedProbes === POLL_WARN_UNCHANGED_PROBES) {
      return (
        `Polling guard: ${this.consecutiveUnchangedProbes} consecutive status/liveness probes showed no new progress while background run(s) are active. ` +
        'Stop polling and end your turn so Phi notifies you via `<phi_agent_run_finished>` when the run finishes (or use `agent_steer` / `agent_stop` if intervention is needed).'
      )
    }
    return undefined
  }
}
