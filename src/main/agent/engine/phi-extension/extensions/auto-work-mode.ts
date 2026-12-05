import type { ExtensionAPI, ExtensionFactory, ToolDefinition } from '@oh-my-pi/pi-coding-agent'

import type { PhiExtensionHost } from '../host'

export const ENTER_PLAN_MODE_TOOL_NAME = 'enter_plan_mode'

const parameters = {
  type: 'object',
  additionalProperties: false,
  required: ['execute', 'reason'],
  properties: {
    execute: { type: 'boolean' },
    reason: { type: 'string', minLength: 1, maxLength: 200 }
  }
} as ToolDefinition['parameters']

function planModeResult(execute: boolean): string {
  return execute
    ? 'Planning and execution mode is now active. Investigate read-only, decide whether prior literature retrieval is needed, formulate competing hypotheses and call ask_user_question only when scientific causes or analytical strategy are genuinely uncertain, then submit a multi-step structured plan (2+ substantive steps) through propose_plan_steps for user review.'
    : 'Plan review mode is now active. Investigate read-only, decide whether prior literature retrieval is needed, formulate competing hypotheses and call ask_user_question only when scientific causes or analytical strategy are genuinely uncertain, then write the plan under local:// and submit it through xd://propose for user review.'
}

/**
 * Rejects the call only when its response is known to hold other tool calls.
 * Cursor runs tools while the response streams, before `assistant_message`
 * fires, so an unseen response cannot count as mixed.
 */
function registerExclusiveCallGate(pi: ExtensionAPI): () => boolean {
  let mixed = false
  pi.on('assistant_message', (event) => {
    const toolCalls = event.message.content.filter((part) => part.type === 'toolCall')
    mixed =
      toolCalls.length > 1 && toolCalls.some((part) => part.name === ENTER_PLAN_MODE_TOOL_NAME)
  })
  pi.on('turn_end', () => {
    mixed = false
  })
  return () => !mixed
}

export function createAutoWorkModeExtension(host: PhiExtensionHost): ExtensionFactory {
  return (pi) => {
    const consumeExclusiveCall = registerExclusiveCallGate(pi)
    const definition: ToolDefinition & { concurrency: 'exclusive' } = {
      name: ENTER_PLAN_MODE_TOOL_NAME,
      label: 'Enter plan mode',
      description:
        'Switch this automatic-mode turn into read-only planning. Inspect the workspace read-only first—do NOT call this for straightforward questions, direct edits, or single-step scripts/analyses. Call this tool alone only when the task genuinely needs upfront review or multi-step orchestration (2+ distinct steps, parallel branches, competing scientific hypotheses requiring user choice before expensive compute, or high-risk changes). Use execute=false for a Markdown plan review; use execute=true for structured verifiable multi-step workflows (2+ substantive steps; 1-step auto plans exit back to direct execution).',
      parameters,
      loadMode: 'essential',
      approval: 'read',
      strict: true,
      concurrency: 'exclusive',
      execute: async (_toolCallId, input) => {
        if (!consumeExclusiveCall()) {
          return {
            content: [
              {
                type: 'text',
                text: 'enter_plan_mode must be the only tool call in its assistant response. Retry it alone.'
              }
            ],
            isError: true
          }
        }
        if (!host.enterAutoPlanMode || host.planModeActive()) {
          return {
            content: [{ type: 'text', text: 'Automatic work mode is not active.' }],
            isError: true
          }
        }
        const value = input as { execute?: unknown; reason?: unknown }
        const reason = typeof value.reason === 'string' ? value.reason.trim() : ''
        if (typeof value.execute !== 'boolean' || !reason || Array.from(reason).length > 200) {
          return {
            content: [{ type: 'text', text: 'Reason must contain 1 to 200 characters.' }],
            isError: true
          }
        }
        await host.enterAutoPlanMode({ execute: value.execute, reason })
        return { content: [{ type: 'text', text: planModeResult(value.execute) }] }
      }
    }
    pi.registerTool(definition)
  }
}
