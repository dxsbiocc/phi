import type { SimpleStreamOptions, Tool } from '@oh-my-pi/pi-ai'
import { integrity, NATIVE_EVENT_BYTES, object } from './rpc-native-sse'
import {
  PHI_THINKING_LOOP_INTERRUPTED_FIELD,
  isSyntheticEmptyRedactedThinkingBlock
} from './thinking-loop-guard'

// Pinned 19.7.1 Tool contract, not AgentTool / wrapped execution state.
const toolFields = {
  name: true,
  description: true,
  parameters: true,
  strict: true,
  deferLoading: true,
  customFormat: true,
  customWireName: true,
  native: true,
  examples: true
} satisfies Record<keyof Tool, true>
export const NATIVE_TOOL_WIRE_KEYS = Object.freeze(Object.keys(toolFields))

// auth-gateway/caller-options.ts WIRE_OPTION_KEYS. Incoming headers are
// deliberately ignored by Phi's existing gateway authority policy; never
// serialize secrets from that local bag just to have the desktop immediately
// discard them.
export const NATIVE_OPTION_WIRE_KEYS = Object.freeze([
  'temperature',
  'topP',
  'topK',
  'minP',
  'presencePenalty',
  'frequencyPenalty',
  'repetitionPenalty',
  'stopSequences',
  'maxTokens',
  'prewarm',
  'reasoning',
  'disableReasoning',
  'forceReasoningOff',
  'hideThinkingSummary',
  'reasoningSummary',
  'thinkingProgressUpdates',
  'thinkingBudgets',
  'toolChoice',
  'taskBudget',
  'include',
  'anthropicCompaction',
  'anthropicPrefixMismatchBehavior',
  'sessionId',
  'promptCacheKey',
  'promptCache',
  'statefulResponses',
  'acceptEmptyResponse',
  'loopGuard',
  'omitDemotedReasoning',
  'userProfileId',
  'initiatorOverride',
  'metadata',
  'requestMetadata',
  'serviceTier',
  'openrouterVariant',
  'codexAccessPrograms',
  'cacheRetention',
  'anthropicCacheKeepalive',
  'storeResponses',
  'cachedContent',
  'guardrailIdentifier',
  'guardrailVersion',
  'guardrailTrace',
  'kimiApiFormat',
  'syntheticApiFormat',
  'preferWebsockets',
  'streamFunctionCallArguments',
  'maxHttpAttempts',
  'maxRetryDelayMs',
  'streamFirstEventTimeoutMs',
  'streamIdleTimeoutMs'
] as const satisfies readonly (keyof SimpleStreamOptions)[])

// Saved sessions may still contain the old names. Keep their tool history
// callable without changing the journal or sending invalid function names.
const LEGACY_PHI_TOOL_NAMES = new Set([
  'lib.audit',
  'lib.find',
  'lib.list',
  'lib.remove',
  'lib.save',
  'lib.update',
  'notebook.delete_cell',
  'notebook.insert_cell',
  'notebook.list',
  'notebook.read',
  'notebook.run_cell',
  'notebook.save',
  'notebook.update_cell'
])

function currentToolName(name: string): string {
  return LEGACY_PHI_TOOL_NAMES.has(name) ? name.replace('.', '_') : name
}

function currentMessageToolNames(message: unknown): unknown {
  if (!object(message)) return message
  if (message.role === 'toolResult') {
    // Strip local UI/persistence `details` (e.g. OMP 19.7.1 bash `details.trace`,
    // which can carry >100k AST/replay JSON nodes across a few commands) before
    // crossing the SSH tunnel and model gateway. LLM providers consume `content`.
    const sanitized = Object.hasOwn(message, 'details')
      ? Object.fromEntries(Object.entries(message).filter(([key]) => key !== 'details'))
      : message
    return typeof sanitized.toolName === 'string'
      ? { ...sanitized, toolName: currentToolName(sanitized.toolName) }
      : sanitized
  }
  if (message.role !== 'assistant') return message
  const hasInternalField =
    Object.hasOwn(message, 'fallbackCreditHandle') ||
    Object.hasOwn(message, PHI_THINKING_LOOP_INTERRUPTED_FIELD)
  const sanitized = hasInternalField
    ? Object.fromEntries(
        Object.entries(message).filter(
          ([key]) => key !== 'fallbackCreditHandle' && key !== PHI_THINKING_LOOP_INTERRUPTED_FIELD
        )
      )
    : message
  if (!Array.isArray(sanitized.content)) return sanitized
  const filteredContent = sanitized.content.filter(
    (block) => !isSyntheticEmptyRedactedThinkingBlock(block)
  )
  return {
    ...sanitized,
    content: filteredContent.map((block) =>
      object(block) && block.type === 'toolCall' && typeof block.name === 'string'
        ? { ...block, name: currentToolName(block.name) }
        : block
    )
  }
}

function pick(record: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(
    fields.filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]])
  )
}
function tools(value: unknown): unknown[] {
  integrity(Array.isArray(value))
  return value.map((tool) => {
    integrity(
      object(tool) &&
        typeof tool.name === 'string' &&
        typeof tool.description === 'string' &&
        object(tool.parameters)
    )
    const result = pick(tool, NATIVE_TOOL_WIRE_KEYS)
    result.name = currentToolName(tool.name)
    if (Object.hasOwn(tool, 'customFormat')) {
      integrity(
        object(tool.customFormat) &&
          ['lark', 'regex'].includes(String(tool.customFormat.syntax)) &&
          typeof tool.customFormat.definition === 'string'
      )
      result.customFormat = pick(tool.customFormat, ['syntax', 'definition'])
    }
    if (Object.hasOwn(tool, 'native')) {
      integrity(object(tool.native) && tool.native.type === 'computer')
      result.native = { type: tool.native.type }
    }
    if (Object.hasOwn(tool, 'examples')) {
      integrity(Array.isArray(tool.examples))
      result.examples = tool.examples.map((example) => {
        integrity(object(example))
        return pick(example, ['caption', 'call', 'bad', 'good', 'note'])
      })
    }
    return result
  })
}

function projectToolChoice(choice: unknown): unknown {
  if (!object(choice)) return choice
  if (typeof choice.name === 'string') {
    return { ...choice, name: currentToolName(choice.name) }
  }
  if (object(choice.function) && typeof choice.function.name === 'string') {
    return {
      ...choice,
      function: { ...choice.function, name: currentToolName(choice.function.name) }
    }
  }
  return choice
}

/** Project only the already serialized native request, never the SDK's live objects. */
export function projectNativeWireBody(body: unknown, modelId: string): string {
  integrity(typeof body === 'string' && Buffer.byteLength(body) <= NATIVE_EVENT_BYTES)
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    integrity(false)
  }
  integrity(
    object(value) &&
      value.modelId === modelId &&
      value.stream === true &&
      object(value.context) &&
      Array.isArray(value.context.messages)
  )
  const context = pick(value.context, ['systemPrompt', 'messages'])
  if (typeof context.systemPrompt === 'string') {
    context.systemPrompt = [context.systemPrompt]
  }
  context.messages = value.context.messages.map(currentMessageToolNames)
  for (const key of ['tools', 'inactiveTools'])
    if (value.context[key] !== undefined) context[key] = tools(value.context[key])
  integrity(value.options === undefined || object(value.options))
  const options = pick(value.options ?? {}, NATIVE_OPTION_WIRE_KEYS)
  if (options.toolChoice !== undefined) {
    options.toolChoice = projectToolChoice(options.toolChoice)
  }
  const projected = JSON.stringify({ modelId, context, options, stream: true })
  integrity(Buffer.byteLength(projected) <= NATIVE_EVENT_BYTES)
  return projected
}
