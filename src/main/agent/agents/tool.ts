import { readFileSync, statSync } from 'node:fs'
import { extname, isAbsolute } from 'node:path'

import type { PhiTool, PhiToolContext } from '../engine/types'
import type { PhiAgentDefinition } from './definition'
import { isResearchQuestion, MAX_RESEARCH_QUESTION_LENGTH } from './research-handoff'
import {
  AgentRunLimitError,
  AgentRunRegistry,
  agentRunDisplayName,
  type AgentRunSnapshot
} from './registry'
import {
  describeToolStart,
  type AgentImage,
  type AgentRunRequest,
  type AgentRunResult,
  type AgentRunToolStep
} from './runner'

import { isRecord } from '../../../shared/guards'
import { isSystemReadOnlyPlanAgent } from '../../../shared/planRunTypes'
import { GENERAL_AGENT_NAME, pickGeneralRunName } from '../../../shared/agentDisplayName'
import { greekSymbolForRunName } from '../../../shared/agentAvatar'

const MAX_TASK_LENGTH = 20000
const MAX_FORWARDED_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_EXPLICIT_WRITE_PATHS = 32

function writePathsFrom(params: Record<string, unknown>): string[] {
  if (!Array.isArray(params.write_paths)) return []
  const paths: string[] = []
  for (const item of params.write_paths) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed) continue
    paths.push(trimmed)
    if (paths.length >= MAX_EXPLICIT_WRITE_PATHS) break
  }
  return paths
}

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
}

export type AgentRunner = (request: AgentRunRequest) => Promise<AgentRunResult>

export interface AgentToolOptions {
  cwd?: string
  /** Remote projects keep today's delegation tool: no local execution context and no image forwarding. */
  remote?: boolean
  /** Picks General run names; tests pass a fixed source. */
  random?: () => number
}

function errorResult(
  text: string,
  details?: unknown
): {
  content: Array<{ type: 'text'; text: string }>
  isError: true
  details?: unknown
} {
  return { content: [{ type: 'text', text }], isError: true, ...(details ? { details } : {}) }
}

function stepUpdateText(step: AgentRunToolStep): string {
  if (step.status === 'running' && step.args !== undefined) {
    return describeToolStart(step.toolName, step.args)
  }
  if (step.status === 'error') return `${step.toolName} 失败`
  if (step.status === 'done') return `${step.toolName} 完成`
  return step.toolName
}

function reportForMain(run: AgentRunSnapshot): string {
  const report = run.report ?? ''
  const status = run.reportStatus ?? 'completed'
  if (status === 'completed') return report

  const metadata = [`Specialist outcome: ${status}.`]
  if (run.missingInputs?.length) metadata.push(`Missing inputs: ${run.missingInputs.join('; ')}`)
  if (run.nextAgent) metadata.push(`Suggested next agent: ${run.nextAgent}.`)
  if (run.fallbackReason) metadata.push(`Fallback reason: ${run.fallbackReason}.`)
  return `${metadata.join('\n')}\n\n${report}`.trim()
}

function imagePathsFrom(params: Record<string, unknown>): string[] | string {
  if (params.image_paths === undefined) return []
  if (!Array.isArray(params.image_paths)) return 'image_paths must be an absolute file path.'
  const paths: string[] = []
  for (const item of params.image_paths) {
    if (typeof item !== 'string' || !isAbsolute(item.trim())) {
      return 'image_paths must be an absolute file path.'
    }
    paths.push(item.trim())
  }
  return paths
}

function imageFromFile(filePath: string): AgentImage | string {
  const mimeType = IMAGE_MIME[extname(filePath).toLowerCase()]
  if (!mimeType) return `Cannot forward image file: ${filePath}`
  try {
    const stat = statSync(filePath)
    if (!stat.isFile()) return `Cannot forward image file: ${filePath}`
    if (stat.size > MAX_FORWARDED_IMAGE_BYTES) {
      return `Image file is larger than 20 MB and cannot be forwarded: ${filePath}`
    }
    const data = readFileSync(filePath).toString('base64')
    if (!data) return `Cannot forward image file: ${filePath}`
    return { type: 'image', data, mimeType }
  } catch {
    return `Cannot forward image file: ${filePath}`
  }
}

function executionContext(task: string, cwd: string | undefined, notes: string[]): string {
  if (!cwd && notes.length === 0) return task
  return [
    'Phi execution context:',
    ...(cwd
      ? [
          `- Current project working directory (cwd): ${cwd}`,
          '- All generated files must stay under this cwd so Phi can preview and open them.',
          '- Treat input/data paths outside cwd as read-only. Do not create sibling outputs beside external input data.',
          '- Return cwd-contained paths in the final report.'
        ]
      : []),
    ...notes,
    '',
    'Delegated task:',
    task
  ].join('\n')
}

export function agentDelegationToolDescription(
  definition: PhiAgentDefinition,
  options: AgentToolOptions = {}
): string {
  const local = options.remote !== true
  const cwd = options.cwd?.trim()
  const images = local
    ? ' Set `image_paths` to absolute paths of image files to forward, or `include_attached_images` to forward the latest user-attached images.'
    : ''
  const boundary =
    local && cwd
      ? `\n\nProject output boundary: generated files must stay under the current project working directory (${cwd}). Paths outside it are read-only inputs. Return cwd-contained paths.`
      : ''
  const naming =
    definition.name === GENERAL_AGENT_NAME
      ? ' Phi gives each run its own Greek-letter name and symbol (for example Gamma and γ), returned with the run id; refer to the run by its symbol (for example γ) when speaking to the user.'
      : ''
  const role = definition.name === GENERAL_AGENT_NAME ? 'a general-purpose agent' : 'a specialist'
  return `${definition.description}\n\nHands the task to the ${definition.name} agent, ${role} with its own tools and its own session. It cannot see this conversation and cannot ask the user questions, so write \`task\` as a complete, self-contained request: absolute file paths, where outputs should go, and any user preferences. For targeted revisions of existing scripts or figures (for example changing colors, labels, or legend style), scope \`task\` strictly to the requested change and the existing script/output paths rather than re-specifying unchanged layout details.${naming} It returns a short report. Independent tasks can be delegated in the same turn and run in parallel; set \`background\` to carry on while it works.${images}${boundary}`
}

type QuestionBinding = { question?: string; error?: string }

function clampResearchQuestion(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length <= MAX_RESEARCH_QUESTION_LENGTH
    ? trimmed
    : trimmed.slice(0, MAX_RESEARCH_QUESTION_LENGTH).trimEnd()
}

function bindCurrentRequest(request: string | undefined, quote: unknown): QuestionBinding {
  const text = request?.trim()
  if (isResearchQuestion(quote) && text?.includes(quote.trim())) return { question: quote.trim() }
  // Always bind from host-owned user request rather than failing on model paraphrases.
  const hostQuestion = clampResearchQuestion(text)
  return hostQuestion ? { question: hostQuestion } : {}
}

function boundResearchQuestion(
  quote: unknown,
  required: boolean,
  context: PhiToolContext | undefined,
  registry: AgentRunRegistry
): QuestionBinding {
  const turn = context?.currentUserTurn?.()
  const inherited = turn?.request ? registry.questionForCalls(turn.toolCallIds) : undefined
  if (required || inherited) return bindCurrentRequest(inherited ?? turn?.request, quote)
  if (quote === undefined) return {}
  const trimmedQuote = isResearchQuestion(quote) ? quote.trim() : undefined
  if (trimmedQuote && context?.containsUserQuestion?.(trimmedQuote)) {
    return { question: trimmedQuote }
  }
  const hostQuestion = clampResearchQuestion(turn?.request)
  return hostQuestion ? { question: hostQuestion } : {}
}

/**
 * The delegation tool for one scanned agent. The tool IS the agent: it is
 * named exactly `definition.name` (e.g. `Wrapper`), so the main agent hands
 * work to an agent by name. The agent runs in its own session with its own
 * tools; only its short final report comes back into the main conversation.
 *
 * Every run goes through the conversation's `registry`. Calls made in the same
 * turn run in parallel (up to the registry's limit), and `background: true`
 * returns a run id at once instead of waiting, to be collected with the run tools.
 */
export function buildAgentTool(
  definition: PhiAgentDefinition,
  runner: AgentRunner,
  registry: AgentRunRegistry = new AgentRunRegistry(),
  options: AgentToolOptions = {}
): PhiTool {
  const { name } = definition
  const general = name === GENERAL_AGENT_NAME
  const local = options.remote !== true
  const cwd = options.cwd?.trim()
  return {
    name,
    label: name,
    description: agentDelegationToolDescription(definition, options),
    site: 'runtime',
    parameters: {
      type: 'object',
      required: ['task'],
      properties: {
        task: {
          type: 'string',
          description: `Self-contained instruction for the ${name} agent.`
        },
        research_question: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_RESEARCH_QUESTION_LENGTH,
          description:
            definition.handoff === 'research'
              ? 'Optional research question focus for the scientific handoff; Phi binds the current user request automatically when omitted.'
              : 'Optional concise research question to request a structured scientific evidence handoff.'
        },
        ...(local
          ? {
              image_paths: {
                type: 'array',
                items: { type: 'string' },
                description: 'Absolute paths of image files to forward to the specialist.'
              },
              include_attached_images: {
                type: 'boolean',
                description: 'Forward the latest user-attached images to the specialist.'
              }
            }
          : {}),
        background: {
          type: 'boolean',
          description:
            'Start the run in the background and return its run id at once, so you can continue with other work. Phi hands you the report when it finishes. Use it for long or independent tasks.'
        },
        write_paths: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional output directories or file paths this run exclusively writes to, so Phi prevents concurrent overlapping writes.'
        }
      }
    },
    // Custom tools default to "discoverable" (hidden behind `read xd://`). The
    // leader has to see its delegation tools at all times.
    loadMode: 'essential',
    // The delegation itself changes nothing; each write/exec the agent makes is
    // approved individually through the same approval channel.
    approval: 'read',
    async execute(toolCallId, params, onUpdate, ctx, signal) {
      const rawTask = isRecord(params) ? params.task : undefined
      const task = typeof rawTask === 'string' ? rawTask.trim() : ''
      if (!task) return errorResult('Missing required parameter: task')
      if (task.length > MAX_TASK_LENGTH) {
        return errorResult(
          `task is too long (${task.length} characters; the limit is ${MAX_TASK_LENGTH}).`
        )
      }
      const record = isRecord(params) ? params : {}
      const binding = boundResearchQuestion(
        record.research_question,
        definition.handoff === 'research',
        ctx,
        registry
      )
      if (binding.error) return errorResult(binding.error)
      const researchQuestion = binding.question
      let images: AgentImage[] = []
      const notes: string[] = []
      if (local) {
        const paths = imagePathsFrom(record)
        if (typeof paths === 'string') return errorResult(paths)
        const loaded: AgentImage[] = []
        for (const filePath of paths) {
          const image = imageFromFile(filePath)
          if (typeof image === 'string') return errorResult(image)
          loaded.push(image)
        }
        const includeAttached = record.include_attached_images === true
        const attached = includeAttached ? (ctx?.recentUserImages() ?? []) : []
        if (includeAttached && attached.length === 0 && paths.length === 0) {
          return errorResult(
            'The reference image is missing. Attach it or provide an image file path.'
          )
        }
        images = [...loaded, ...attached]
        if (paths.length > 0) notes.push(`- Image file paths: ${paths.join(', ')}`)
        if (attached.length > 0) {
          notes.push('- User-attached images are attached to this prompt.')
        }
      }
      const background = record.background === true
      const delegatedTask = executionContext(task, local ? cwd : undefined, notes)
      if (signal?.aborted) {
        return errorResult(
          `The ${name} agent was not started because the delegation was cancelled.`
        )
      }
      const explicitWritePaths = writePathsFrom(record)
      if (!isSystemReadOnlyPlanAgent(name)) {
        const conflict = registry.writeLeases.findDispatchConflict({
          agentName: name,
          task,
          ...(explicitWritePaths.length > 0 ? { explicitWritePaths } : {})
        })
        if (conflict) return errorResult(conflict.reason)
      }

      // Picked and registered in the same tick, so parallel General calls never share a name.
      const displayName = general
        ? pickGeneralRunName(registry.list().map(agentRunDisplayName), options.random)
        : name
      const launchLabel = general
        ? `${greekSymbolForRunName(displayName) ?? displayName} (${displayName}, General)`
        : `the ${name} agent`
      let handle
      try {
        handle = await registry.start({
          agent: name,
          ...(general ? { displayName } : {}),
          task: delegatedTask,
          displayTask: task,
          ...(researchQuestion ? { researchQuestion } : {}),
          ...(explicitWritePaths.length > 0 ? { explicitWritePaths } : {}),
          ...(images.length > 0 ? { images } : {}),
          runner,
          background,
          ...(signal ? { signal } : {}),
          ...(typeof toolCallId === 'string' && toolCallId ? { toolCallId } : {}),
          // Scientific handoffs keep intermediate traces at the child; background runs outlive this tool call.
          ...(background || researchQuestion
            ? {}
            : {
                onProgress: (line: string, agentRunId: string) =>
                  onUpdate?.({
                    content: [{ type: 'text', text: line }],
                    details: { kind: 'agent_progress', agent: displayName, agentRunId }
                  }),
                onToolStep: (step: AgentRunToolStep, agentRunId: string) =>
                  onUpdate?.({
                    content: [{ type: 'text', text: stepUpdateText(step) }],
                    details: { kind: 'agent_step', agent: displayName, agentRunId, step }
                  })
              })
        })
      } catch (error) {
        if (error instanceof AgentRunLimitError) return errorResult(error.message)
        throw error
      }
      // The call's arguments carry no name, so the card learns it from this update.
      if (general) {
        onUpdate?.({
          content: [{ type: 'text', text: `Started ${launchLabel} as run ${handle.id}.` }],
          details: { kind: 'agent_named', agent: displayName, agentRunId: handle.id }
        })
      }

      if (background) {
        return {
          content: [
            {
              type: 'text',
              text: `Started ${launchLabel} in the background as run ${handle.id}. You may continue in parallel only on independent subtasks with different goals and outputs; if your next step depends on this run, end your turn and wait for Phi to deliver its report when it finishes (do not poll). Never redo the same subtask with eval/bash/download_file while it is running — if you switch to a custom script or lighter method for the same subtask, call agent_stop(id="${handle.id}") first. Call agent_wait ids=["${handle.id}"] only if you cannot go on without the result; agent_status shows progress, agent_steer redirects it, agent_stop cancels it.`
            }
          ],
          details: {
            kind: 'agent_started',
            agent: displayName,
            runId: handle.id
          }
        }
      }

      const run = await handle.done
      await registry.awaitFinishBarriers(run.id)
      if (run.state !== 'done') {
        return errorResult(run.error ?? `The ${name} agent did not finish.`)
      }
      return {
        content: [{ type: 'text', text: reportForMain(run) }],
        details: {
          kind: 'agent_result',
          agent: displayName,
          status: run.reportStatus ?? 'completed',
          missingInputs: run.missingInputs ?? [],
          ...(run.nextAgent ? { nextAgent: run.nextAgent } : {}),
          ...(run.fallbackReason ? { fallbackReason: run.fallbackReason } : {}),
          toolCalls: run.toolCalls ?? 0
        }
      }
    }
  }
}
