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
import { GENERAL_AGENT_NAME, pickGeneralRunName } from '../../../shared/agentDisplayName'
import { greekSymbolForRunName } from '../../../shared/agentAvatar'

const MAX_TASK_LENGTH = 20000
const MAX_FORWARDED_IMAGE_BYTES = 20 * 1024 * 1024
const WRAPPER_TASK_REGISTRY = new WeakMap<AgentRunRegistry, Map<string, string>>()
const EXPLICIT_WRAPPER_ID_RES = [
  /(?:^|[\s'"`(,:])((?:nf-core|local)\/(?:modules|subworkflows|workflows|pipelines)\/[a-z0-9][a-z0-9._/-]*)/giu,
  /(?:^|[\s'"`(,:])(nf-core\/(?!modules\b|subworkflows\b|workflows\b|pipelines\b)[a-z0-9][a-z0-9._-]*)(?![A-Za-z0-9._/-])/giu,
  /(?:^|[\s'"`(,:])((?:module|subworkflow|workflow)-(?:nf-core|local)-[a-z0-9][a-z0-9._-]*)/giu,
  /(?:^|[\s'"`(,:])(module-[a-z0-9][a-z0-9._-]*)/giu
] as const

function stripExecutionContext(task: string): string {
  const marker = '\nDelegated task:\n'
  const idx = task.indexOf(marker)
  return idx >= 0 ? task.slice(idx + marker.length) : task
}

function normalizeWrapperTask(task: string): string {
  return stripExecutionContext(task).replace(/\s+/g, ' ').trim().toLowerCase()
}

function canonicalizeWrapperId(rawId: string): string {
  const cleaned = rawId.replace(/[.,;:!?)]+$/, '').toLowerCase()
  const packageMatch = cleaned.match(/^(module|subworkflow|workflow)-(nf-core|local)-(.+)$/)
  if (packageMatch) {
    const [, kind, scope, rest] = packageMatch
    return `${scope}/${kind}s/${rest.replace(/[/_]+/g, '-')}`
  }
  const pathMatch = cleaned.match(
    /^(nf-core|local)\/(modules|subworkflows|workflows|pipelines)\/(.+)$/
  )
  if (pathMatch) {
    const [, scope, kind, rest] = pathMatch
    return `${scope}/${kind}/${rest.replace(/[/_]+/g, '-')}`
  }
  return cleaned
}

function extractExplicitWrapperIds(task: string): Set<string> {
  const ids = new Set<string>()
  const body = stripExecutionContext(task)
  for (const re of EXPLICIT_WRAPPER_ID_RES) {
    re.lastIndex = 0
    for (const match of body.matchAll(re)) {
      const id = match[1] ? canonicalizeWrapperId(match[1]) : ''
      if (id) ids.add(id)
    }
  }
  return ids
}

function findDuplicateActiveWrapperRun(
  registry: AgentRunRegistry,
  rawTask: string
): { id: string; state: string; detail: string } | undefined {
  const activeRuns = registry
    .list()
    .filter((run) => run.agent === 'Wrapper' && (run.state === 'queued' || run.state === 'running'))
  const recorded = WRAPPER_TASK_REGISTRY.get(registry)
  if (recorded) {
    const activeIds = new Set(activeRuns.map((run) => run.id))
    for (const runId of recorded.keys()) {
      if (!activeIds.has(runId)) recorded.delete(runId)
    }
  }
  if (activeRuns.length === 0) return undefined

  const incomingNorm = normalizeWrapperTask(rawTask)
  const incomingIds = extractExplicitWrapperIds(rawTask)

  for (const run of activeRuns) {
    const existingTask = recorded?.get(run.id) ?? run.task
    const existingNorm = normalizeWrapperTask(existingTask)
    if (incomingNorm && incomingNorm === existingNorm) {
      return { id: run.id, state: run.state, detail: 'task' }
    }
    if (incomingIds.size > 0) {
      const existingIds = extractExplicitWrapperIds(existingTask)
      for (const id of incomingIds) {
        if (existingIds.has(id)) {
          return { id: run.id, state: run.state, detail: `wrapper (${id})` }
        }
      }
    }
  }
  return undefined
}

function recordActiveWrapperTask(registry: AgentRunRegistry, runId: string, rawTask: string): void {
  let map = WRAPPER_TASK_REGISTRY.get(registry)
  if (!map) {
    map = new Map()
    WRAPPER_TASK_REGISTRY.set(registry, map)
  }
  map.set(runId, rawTask)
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
  return `${definition.description}\n\nHands the task to the ${definition.name} agent, ${role} with its own tools and its own session. It cannot see this conversation and cannot ask the user questions, so write \`task\` as a complete, self-contained request: absolute file paths, where outputs should go, and any user preferences.${naming} It returns a short report. Independent tasks can be delegated in the same turn and run in parallel; set \`background\` to carry on while it works.${images}${boundary}`
}

type QuestionBinding = { question?: string; error?: string }

function bindCurrentRequest(request: string | undefined, quote: unknown): QuestionBinding {
  const text = request?.trim()
  if (quote !== undefined && (!isResearchQuestion(quote) || !text?.includes(quote.trim()))) {
    return { error: 'Quote the current user research request verbatim in research_question.' }
  }
  // Preserve the qualifiers in a short request; never truncate a longer one.
  if (isResearchQuestion(text)) return { question: text }
  if (isResearchQuestion(quote)) return { question: quote.trim() }
  return {
    error:
      'This specialist needs a concise verbatim passage from the current user request in research_question.'
  }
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
  if (isResearchQuestion(quote) && context?.containsUserQuestion?.(quote.trim()))
    return { question: quote.trim() }
  return {
    error:
      'For research_question, quote a concise passage from the user’s original or clarified research request. Include the delegated instructions separately in task.'
  }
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
              ? 'This specialist always returns a scientific handoff. For a long user request, quote its relevant research question verbatim. Put the approved design, subquestion and paths in task.'
              : 'For scientific analysis, quote the relevant research question verbatim from a user message. Put clarifications, the delegated subquestion and file paths in task. This selects a concise evidence handoff.'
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
      if (name === 'Wrapper') {
        const duplicate = findDuplicateActiveWrapperRun(registry, task)
        if (duplicate) {
          return errorResult(
            `An active Wrapper run (${duplicate.id}) is already ${duplicate.state} for the same ${duplicate.detail}. ` +
              `Do not dispatch a duplicate Wrapper run: use agent_status(id="${duplicate.id}") to check progress, ` +
              `agent_wait(ids=["${duplicate.id}"]) if you need its result now, ` +
              `agent_steer(id="${duplicate.id}", ...) to adjust it, or ` +
              `agent_stop(id="${duplicate.id}") first before starting a replacement.`
          )
        }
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
          ...(researchQuestion ? { researchQuestion } : {}),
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
      if (name === 'Wrapper') recordActiveWrapperTask(registry, handle.id, task)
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
