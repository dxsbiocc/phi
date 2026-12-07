import type {
  ExtensionFactory,
  ToolCallEvent,
  ToolCallEventResult,
  ToolResultEvent,
  ToolResultEventResult
} from '@oh-my-pi/pi-coding-agent'

import { ToolLoopGuard, toolPreflightReason } from '../lib/execution-harness'
import type { ToolLoopHardBlock } from '../lib/tool-loop-guard'

export interface SpecialistExecutionGuardOptions {
  /**
   * When true, only guard contexts with `ctx.agent.kind === 'sub'` (for shared
   * multi-agent hosts such as remote RPC that also mount the main execution harness).
   * Defaults to false because in-process Phi specialist sessions run in their own
   * dedicated AgentSession.
   */
  subagentOnly?: boolean
  onHardBlockChange?: (block: ToolLoopHardBlock | undefined) => void
}

function extractResultText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((item) =>
      item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string'
        ? String((item as { text: string }).text)
        : ''
    )
    .join('\n')
}

function shouldGuardContext(ctx: unknown, subagentOnly: boolean): boolean {
  if (!subagentOnly) return true
  if (!ctx || typeof ctx !== 'object') return false
  const agent = (ctx as { agent?: { kind?: unknown } }).agent
  return agent?.kind === 'sub'
}

function sessionGuardKey(ctx: unknown): object | undefined {
  if (!ctx || typeof ctx !== 'object') return undefined
  const manager = (ctx as { sessionManager?: unknown }).sessionManager
  return manager && typeof manager === 'object' ? manager : undefined
}

function handleSpecialistToolCall(
  guard: ToolLoopGuard,
  event: ToolCallEvent,
  activeTools: ReadonlySet<string>
): ToolCallEventResult | undefined {
  const preflightReason = toolPreflightReason(event.toolName, event.input)
  if (preflightReason) {
    guard.markCallBlocked(event.toolCallId)
    return { block: true, reason: preflightReason }
  }
  const loopReason = guard.checkBeforeToolCall({
    toolCallId: event.toolCallId,
    toolName: event.toolName,
    args: event.input,
    activeTools
  })
  return loopReason ? { block: true, reason: loopReason } : undefined
}

function handleSpecialistToolResult(
  guard: ToolLoopGuard,
  event: ToolResultEvent,
  activeTools: ReadonlySet<string>
): ToolResultEventResult | undefined {
  const loopNotice = guard.recordToolResult({
    toolCallId: event.toolCallId,
    toolName: event.toolName,
    args: event.input,
    resultText: extractResultText(event.content),
    isError: event.isError,
    activeTools
  })
  if (!loopNotice) return undefined
  return {
    additionalContext: `<phi_execution_harness>\n${loopNotice}\n</phi_execution_harness>`
  }
}

/**
 * Isolated preflight + loop-guard extension for specialist subagent sessions.
 * Blocks deterministic argument errors and redundant failing retry loops without
 * triggering main-agent-only package-install gates, capability nudges, or
 * session_stop continuations.
 */
export function createSpecialistExecutionGuardExtension(
  options: SpecialistExecutionGuardOptions = {}
): ExtensionFactory {
  const subagentOnly = options.subagentOnly === true
  return (pi) => {
    const defaultGuard = new ToolLoopGuard({
      onHardBlockChange: options.onHardBlockChange,
      isSubagent: true
    })
    const guardsBySession = new WeakMap<object, ToolLoopGuard>()

    const guardFor = (ctx: unknown): ToolLoopGuard => {
      const key = sessionGuardKey(ctx)
      if (!key) return defaultGuard
      let guard = guardsBySession.get(key)
      if (!guard) {
        guard = new ToolLoopGuard({
          onHardBlockChange: options.onHardBlockChange,
          isSubagent: true
        })
        guardsBySession.set(key, guard)
      }
      return guard
    }

    const activeToolSet = (): ReadonlySet<string> => {
      try {
        return new Set(pi.getActiveTools?.() ?? [])
      } catch {
        return new Set()
      }
    }

    pi.on('before_agent_start', (_event, ctx) => {
      if (shouldGuardContext(ctx, subagentOnly)) guardFor(ctx).reset()
      return undefined
    })

    pi.on('session_shutdown', (_event, ctx) => {
      if (!shouldGuardContext(ctx, subagentOnly)) return
      const key = sessionGuardKey(ctx)
      if (key) guardsBySession.delete(key)
      else defaultGuard.reset()
    })

    pi.on('tool_call', (event, ctx) =>
      shouldGuardContext(ctx, subagentOnly)
        ? handleSpecialistToolCall(guardFor(ctx), event, activeToolSet())
        : undefined
    )

    pi.on('tool_result', (event, ctx) =>
      shouldGuardContext(ctx, subagentOnly)
        ? handleSpecialistToolResult(guardFor(ctx), event, activeToolSet())
        : undefined
    )
  }
}
