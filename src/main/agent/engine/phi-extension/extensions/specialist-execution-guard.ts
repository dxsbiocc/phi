import type {
  ExtensionFactory,
  ToolCallEvent,
  ToolCallEventResult,
  ToolResultEvent,
  ToolResultEventResult
} from '@oh-my-pi/pi-coding-agent'

import type { WriteLeaseStore } from '../../../agents/write-leases'
import { ToolLoopGuard, toolPreflightReason } from '../lib/execution-harness'
import type { ToolLoopHardBlock } from '../lib/tool-loop-guard'
import { VisualPolishLoopGuard } from '../lib/visual-polish-guard'

export interface SpecialistExecutionGuardOptions {
  /**
   * When true, only guard contexts with `ctx.agent.kind === 'sub'` (for shared
   * multi-agent hosts such as remote RPC that also mount the main execution harness).
   * Defaults to false because in-process Phi specialist sessions run in their own
   * dedicated AgentSession.
   */
  subagentOnly?: boolean
  onHardBlockChange?: (block: ToolLoopHardBlock | undefined) => void
  /** Session-scoped active write lease store for bidirectional sibling write protection. */
  writeLeases?: WriteLeaseStore
  /** Current subagent runId used to exclude self leases and record observed write paths. */
  agentRunId?: string
  /** Working directory used to normalize relative vs absolute script paths in loop guards. */
  cwd?: string
}

interface SpecialistGuardState {
  guard: ToolLoopGuard
  visualPolishGuard: VisualPolishLoopGuard
  warnedSoftRunIds: Set<string>
  pendingSoftNotices: Map<string, string>
}

interface SpecialistLeaseContext {
  writeLeases: WriteLeaseStore
  agentRunId: string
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

function createGuardState(options: SpecialistExecutionGuardOptions): SpecialistGuardState {
  return {
    guard: new ToolLoopGuard({
      onHardBlockChange: options.onHardBlockChange,
      isSubagent: true
    }),
    visualPolishGuard: new VisualPolishLoopGuard(options.cwd ? { cwd: options.cwd } : undefined),
    warnedSoftRunIds: new Set<string>(),
    pendingSoftNotices: new Map<string, string>()
  }
}

function handleSpecialistToolCall(
  state: SpecialistGuardState,
  event: ToolCallEvent,
  activeTools: ReadonlySet<string>,
  leaseContext?: SpecialistLeaseContext
): ToolCallEventResult | undefined {
  const preflightReason = toolPreflightReason(event.toolName, event.input)
  if (preflightReason) {
    state.guard.markCallBlocked(event.toolCallId)
    return { block: true, reason: preflightReason }
  }
  const loopReason = state.guard.checkBeforeToolCall({
    toolCallId: event.toolCallId,
    toolName: event.toolName,
    args: event.input,
    activeTools
  })
  if (loopReason) return { block: true, reason: loopReason }
  const polishReason = state.visualPolishGuard.checkBeforeToolCall({
    toolName: event.toolName,
    args: event.input
  })
  if (polishReason) {
    state.guard.markCallBlocked(event.toolCallId)
    return { block: true, reason: polishReason }
  }
  if (!leaseContext) return undefined

  const conflict = leaseContext.writeLeases.findSiblingOverlapConflict({
    selfRunId: leaseContext.agentRunId,
    toolName: event.toolName,
    args: event.input,
    warnedSoftRunIds: state.warnedSoftRunIds
  })
  if (conflict?.block) {
    state.guard.markCallBlocked(event.toolCallId)
    return { block: true, reason: conflict.message }
  }
  if (conflict && !conflict.block) {
    state.warnedSoftRunIds.add(conflict.runId)
    state.pendingSoftNotices.set(event.toolCallId, conflict.message)
  }
  return undefined
}

function handleSpecialistToolResult(
  state: SpecialistGuardState,
  event: ToolResultEvent,
  activeTools: ReadonlySet<string>
): ToolResultEventResult | undefined {
  const softNotice = state.pendingSoftNotices.get(event.toolCallId)
  state.pendingSoftNotices.delete(event.toolCallId)
  const loopNotice = state.guard.recordToolResult({
    toolCallId: event.toolCallId,
    toolName: event.toolName,
    args: event.input,
    resultText: extractResultText(event.content),
    isError: event.isError,
    activeTools
  })
  const polishNotice = state.visualPolishGuard.recordToolResult({
    toolName: event.toolName,
    args: event.input,
    content: event.content,
    isError: event.isError
  })
  const notices = [softNotice, loopNotice, polishNotice].filter((entry): entry is string =>
    Boolean(entry)
  )
  if (notices.length === 0) return undefined
  return {
    additionalContext: `<phi_execution_harness>\n${notices.join('\n')}\n</phi_execution_harness>`
  }
}

/**
 * Isolated preflight + loop-guard + sibling write-lease extension for specialist subagent
 * sessions. Blocks deterministic argument errors, redundant failing retry loops, and sibling
 * hard write-lease collisions without triggering main-agent-only gates or continuations.
 */
export function createSpecialistExecutionGuardExtension(
  options: SpecialistExecutionGuardOptions = {}
): ExtensionFactory {
  const subagentOnly = options.subagentOnly === true
  const leaseContext: SpecialistLeaseContext | undefined =
    options.writeLeases && options.agentRunId
      ? { writeLeases: options.writeLeases, agentRunId: options.agentRunId }
      : undefined
  return (pi) => {
    const defaultState = createGuardState(options)
    const statesBySession = new WeakMap<object, SpecialistGuardState>()

    const stateFor = (ctx: unknown): SpecialistGuardState => {
      const key = sessionGuardKey(ctx)
      if (!key) return defaultState
      let state = statesBySession.get(key)
      if (!state) {
        state = createGuardState(options)
        statesBySession.set(key, state)
      }
      return state
    }

    const activeToolSet = (): ReadonlySet<string> => {
      try {
        return new Set(pi.getActiveTools?.() ?? [])
      } catch {
        return new Set()
      }
    }

    pi.on('before_agent_start', (_event, ctx) => {
      if (!shouldGuardContext(ctx, subagentOnly)) return undefined
      const state = stateFor(ctx)
      state.guard.reset()
      state.visualPolishGuard.reset()
      state.pendingSoftNotices.clear()
      return undefined
    })

    pi.on('session_shutdown', (_event, ctx) => {
      if (!shouldGuardContext(ctx, subagentOnly)) return
      const key = sessionGuardKey(ctx)
      if (key) {
        statesBySession.delete(key)
      } else {
        defaultState.guard.reset()
        defaultState.visualPolishGuard.reset()
        defaultState.warnedSoftRunIds.clear()
        defaultState.pendingSoftNotices.clear()
      }
    })

    pi.on('tool_call', (event, ctx) =>
      shouldGuardContext(ctx, subagentOnly)
        ? handleSpecialistToolCall(stateFor(ctx), event, activeToolSet(), leaseContext)
        : undefined
    )

    pi.on('tool_execution_start', (event, ctx) => {
      if (shouldGuardContext(ctx, subagentOnly) && leaseContext) {
        leaseContext.writeLeases.observeWritePaths(
          leaseContext.agentRunId,
          event.toolName,
          event.args
        )
      }
    })

    pi.on('tool_result', (event, ctx) =>
      shouldGuardContext(ctx, subagentOnly)
        ? handleSpecialistToolResult(stateFor(ctx), event, activeToolSet())
        : undefined
    )
  }
}
