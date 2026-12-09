import type { PhiTool } from '../engine/types'

import {
  agentRunDisplayName,
  isFinalAgentRunState,
  type AgentRunCancelCause,
  type AgentRunSnapshot,
  type AgentRunState,
  type AgentSteerSource,
  type AgentWaitOptions,
  type AgentWaitResult
} from './registry'

import { isRecord } from '../../../shared/guards'
import { errorMessage } from '../../../shared/errorCodes'

/** Public control surface shared by the synchronous local registry and the owned RPC adapter. */

export interface AgentRunToolRegistry {
  get(id: string): AgentRunSnapshot | undefined | Promise<AgentRunSnapshot | undefined>
  list(): readonly AgentRunSnapshot[] | Promise<readonly AgentRunSnapshot[]>
  stop(id: string, cause?: AgentRunCancelCause): boolean | Promise<boolean>
  stopAndSettle?(
    id: string,
    cause?: AgentRunCancelCause,
    graceMs?: number
  ): Promise<{ stopped: boolean; settled: boolean; state: AgentRunState }>
  markReported(id: string): boolean | void | Promise<boolean | void>
  steer(id: string, message: string, source?: AgentSteerSource): Promise<void>
  wait(ids: string[] | undefined, options: AgentWaitOptions): Promise<AgentWaitResult>
}

const DEFAULT_WAIT_SECONDS = 120
const MAX_WAIT_SECONDS = 600
const MAX_REPORT_LENGTH = 20000
const MAX_TASK_PREVIEW = 100
const LONG_STEP_WARNING_MS = 30_000

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: true }

function text(value: string): ToolResult {
  return { content: [{ type: 'text', text: value }] }
}

function errorResult(value: string): ToolResult {
  return { content: [{ type: 'text', text: value }], isError: true }
}

function stringParam(params: unknown, key: string): string {
  const value = isRecord(params) ? params[key] : undefined
  return typeof value === 'string' ? value.trim() : ''
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  return minutes < 60
    ? `${minutes}m${seconds % 60}s`
    : `${Math.floor(minutes / 60)}h${minutes % 60}m`
}

function elapsed(run: AgentRunSnapshot, now: number): string {
  return formatDuration((run.completedAt ?? now) - run.startedAt)
}

function oneLine(value: string, limit: number): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat
}

function appendRunProgressLines(lines: string[], run: AgentRunSnapshot, now: number): void {
  if (run.state === 'running' && run.lastStep) {
    const stepSuffix =
      run.currentStepStartedAt !== undefined
        ? ` (running ${formatDuration(now - run.currentStepStartedAt)})`
        : ''
    lines.push(`  doing: ${run.lastStep}${stepSuffix}`)
  }
  if ((run.pendingSteerCount ?? 0) > 0) {
    lines.push(`  pending steers: ${run.pendingSteerCount} (queued until current tool finishes)`)
  }
}

function describeRun(run: AgentRunSnapshot, now: number): string {
  const lines = [
    `- ${run.id} · ${agentRunDisplayName(run)} · ${run.state}${run.background ? ' (background)' : ''} · ${elapsed(run, now)}`,
    `  task: ${oneLine(run.task, MAX_TASK_PREVIEW)}`
  ]
  appendRunProgressLines(lines, run, now)
  if (run.reportStatus && run.reportStatus !== 'completed') {
    lines.push(`  outcome: ${run.reportStatus}`)
  }
  if (run.missingInputs?.length) lines.push(`  missing: ${run.missingInputs.join('; ')}`)
  if (run.nextAgent) lines.push(`  next agent: ${run.nextAgent}`)
  if (run.fallbackReason) lines.push(`  fallback reason: ${run.fallbackReason}`)
  if (run.error) lines.push(`  ${run.error}`)
  return lines.join('\n')
}

function formatSteerResponse(id: string, run: AgentRunSnapshot | undefined, now: number): string {
  if (run?.state === 'queued') {
    return `Buffered your message for ${id}. It will be delivered as soon as the run starts.`
  }
  const base = `Sent your message to ${id}. It will read it after its current tool call.`
  if (run?.state !== 'running' || run.currentStepStartedAt === undefined) return base
  const stepMs = now - run.currentStepStartedAt
  if (stepMs < LONG_STEP_WARNING_MS) return base
  const stepLabel = oneLine(run.lastStep ?? 'a tool call', 80)
  return (
    `${base} Note: ${id} has been inside \`${stepLabel}\` for ${formatDuration(stepMs)}; ` +
    `this steer is queued and will NOT interrupt the running command. ` +
    `Call agent_stop(id="${id}") if you need immediate cancellation.`
  )
}

function withReport(run: AgentRunSnapshot, now: number): string {
  const head = describeRun(run, now)
  if (!run.report) return head
  const report =
    run.report.length > MAX_REPORT_LENGTH
      ? `${run.report.slice(0, MAX_REPORT_LENGTH)}\n… (report truncated)`
      : run.report
  return `${head}\n  report:\n${report}`
}

function idList(params: unknown): string[] | undefined {
  const value = isRecord(params) ? params.ids : undefined
  if (!Array.isArray(value)) return undefined
  const ids = value.filter((id): id is string => typeof id === 'string' && id.trim() !== '')
  return ids.length > 0 ? ids.map((id) => id.trim()) : undefined
}

function waitSeconds(params: unknown): number {
  const value = isRecord(params) ? params.timeout_seconds : undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
    return DEFAULT_WAIT_SECONDS
  return Math.min(value, MAX_WAIT_SECONDS)
}

function tool(
  name: string,
  description: string,
  parameters: PhiTool['parameters'],
  execute: (params: unknown, signal: AbortSignal | undefined) => Promise<ToolResult>
): PhiTool {
  return {
    name,
    label: name,
    description,
    parameters,
    site: 'runtime',
    // The leader has to see these at all times, and they only manage runs it already started.
    loadMode: 'essential',
    approval: 'read',
    async execute(_toolCallId, params, _onUpdate, _ctx, signal) {
      return execute(params, signal)
    }
  }
}

function isToolOriginRun(run: AgentRunSnapshot | undefined): run is AgentRunSnapshot {
  return run !== undefined && run.origin !== 'host'
}

async function resolveWaitTargets(
  registry: AgentRunToolRegistry,
  requested: string[] | undefined
): Promise<{ ok: true; ids: string[] } | { ok: false; error: string }> {
  if (requested) {
    for (const id of requested) {
      const run = await registry.get(id)
      if (!isToolOriginRun(run)) return { ok: false, error: `Unknown run: ${id}.` }
    }
    return { ok: true, ids: requested }
  }
  const runs = await registry.list()
  const ids = runs
    .filter((run) => isToolOriginRun(run) && !isFinalAgentRunState(run.state))
    .map((run) => run.id)
  return { ok: true, ids }
}

function buildAgentStatusTool(registry: AgentRunToolRegistry): PhiTool {
  return tool(
    'agent_status',
    'Shows the agent runs of this conversation (id, agent, state, what each is doing). Pass `id` to see one run in full, including its report once it has finished.',
    {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'A run id such as run_1. Omit to list every run.' }
      }
    },
    async (params) => {
      const now = Date.now()
      const id = stringParam(params, 'id')
      if (id) {
        const run = await registry.get(id)
        if (!isToolOriginRun(run)) return errorResult(`Unknown run: ${id}.`)
        await registry.markReported(id)
        return text(withReport(run, now))
      }
      const runs = (await registry.list()).filter(isToolOriginRun)
      if (runs.length === 0) return text('No agent runs in this conversation yet.')
      return text(runs.map((run) => describeRun(run, now)).join('\n'))
    }
  )
}

function buildAgentWaitTool(registry: AgentRunToolRegistry): PhiTool {
  return tool(
    'agent_wait',
    'Waits for agent runs to finish and returns their reports (default 120s, at most 600s). Only use when you strictly need a brief synchronous barrier; for long-running background runs, end your turn and let Phi wake you automatically with `<phi_agent_run_finished>` instead of calling `agent_wait` in a loop.',
    {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Run ids to wait for. Omit to wait for every unfinished run.'
        },
        timeout_seconds: { type: 'number', description: 'How long to wait, in seconds.' },
        mode: {
          type: 'string',
          enum: ['all', 'any'],
          description: '`all` (default) waits for every run; `any` returns when the first finishes.'
        }
      }
    },
    async (params, signal) => {
      const target = await resolveWaitTargets(registry, idList(params))
      if (!target.ok) return errorResult(target.error)
      if (target.ids.length === 0) return text('There are no unfinished agent runs to wait for.')

      const mode = isRecord(params) && params.mode === 'any' ? 'any' : 'all'
      let result: AgentWaitResult
      try {
        result = await registry.wait(target.ids, {
          timeoutMs: waitSeconds(params) * 1000,
          mode,
          ...(signal ? { signal } : {})
        })
      } catch (error) {
        return errorResult(errorMessage(error))
      }
      const runs = result.runs.filter(isToolOriginRun)
      if (runs.length === 0) return text('There are no unfinished agent runs to wait for.')

      const now = Date.now()
      for (const run of runs) await registry.markReported(run.id)
      const lines = runs.map((run) => withReport(run, now))
      const pending = runs.filter((run) => !isFinalAgentRunState(run.state))
      if (pending.length > 0) {
        lines.push(
          `${pending.length} run(s) still running (${pending.map((run) => run.id).join(', ')}). End your turn now to let Phi automatically wake you via <phi_agent_run_finished> when it finishes (do not call agent_wait in a loop), or continue on an unrelated independent subtask.`
        )
      }
      return text(lines.join('\n'))
    }
  )
}

function buildAgentSteerTool(registry: AgentRunToolRegistry): PhiTool {
  return tool(
    'agent_steer',
    'Sends a message to a running agent. It reads it after its current tool call and adjusts course, so use it to correct or refine a run without restarting it. Write the message as an instruction to that agent.',
    {
      type: 'object',
      required: ['id', 'message'],
      properties: {
        id: { type: 'string', description: 'The run id.' },
        message: { type: 'string', description: 'What the agent should do differently.' }
      }
    },
    async (params) => {
      const id = stringParam(params, 'id')
      const message = stringParam(params, 'message')
      if (!id) return errorResult('Missing required parameter: id')
      if (!message) return errorResult('Missing required parameter: message')
      const run = await registry.get(id)
      if (!isToolOriginRun(run)) return errorResult(`Unknown run: ${id}.`)
      try {
        await registry.steer(id, message, 'main_agent')
      } catch (error) {
        return errorResult(errorMessage(error))
      }
      const updated = await registry.get(id)
      return text(formatSteerResponse(id, updated, Date.now()))
    }
  )
}

function buildAgentStopTool(registry: AgentRunToolRegistry): PhiTool {
  return tool(
    'agent_stop',
    'Cancels a queued or running agent run. Work it already did (files written, jobs started) is not undone.',
    {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'The run id.' },
        reason: {
          type: 'string',
          description: 'Concise reason why the run is being cancelled (optional).'
        }
      }
    },
    async (params) => {
      const id = stringParam(params, 'id')
      if (!id) return errorResult('Missing required parameter: id')
      const reason = stringParam(params, 'reason')
      const run = await registry.get(id)
      if (!isToolOriginRun(run)) return errorResult(`Unknown run: ${id}.`)
      const cause: AgentRunCancelCause = { actor: 'main_agent', ...(reason ? { reason } : {}) }
      const displayName = agentRunDisplayName(run)
      if (registry.stopAndSettle) {
        const result = await registry.stopAndSettle(id, cause)
        if (!result.stopped) return errorResult(`Run ${id} has already finished (${result.state}).`)
        return text(
          result.settled
            ? `Stopped ${id} (${displayName}) — confirmed cancelled and cleaned up. Safe to take over its target paths.`
            : `Cancellation sent to ${id} (${displayName}), still terminating in-flight processes. Check agent_status(id="${id}") before mutating its target paths.`
        )
      }
      if (!(await registry.stop(id, cause))) {
        return errorResult(`Run ${id} has already finished (${run.state}).`)
      }
      return text(`Stopping ${id} (${displayName}).`)
    }
  )
}

/**
 * The main agent's handles on its specialists' runs: look at them, wait for
 * them, redirect one mid-flight, or cancel it. They only ever act on runs that
 * this conversation started through a delegation tool.
 */
export function buildAgentRunTools(registry: AgentRunToolRegistry): PhiTool[] {
  return [
    buildAgentStatusTool(registry),
    buildAgentWaitTool(registry),
    buildAgentSteerTool(registry),
    buildAgentStopTool(registry)
  ]
}
